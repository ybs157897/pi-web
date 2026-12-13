/**
 * 1M 极限上下文与多代压缩抗偏移锚定扩展（pi-web-drift-anchor）。
 *
 * 解决超大上下文（120K–1M）下的 Lost-in-the-Middle 注意力衰减，以及多代压缩后的
 * 「传话失真（Compaction Drift）」：
 * 1. 0-Token 自动提取并持久化人类消息中的原始目标、红线禁止项与中途纠偏句到 `DriftAnchorsDoc`
 *    （独立于转录存储，跨压缩与崩溃重启永久保真）；
 * 2. 短会话（<120K 且未压缩）零开销、零注入；进入高偏移风险区（≥120K 或经历压缩后），
 *    仅在出站请求最后一条消息尾部追加极简 `<drift-anchors>` 块——绝不改写前面的系统提示词与
 *    历史消息，从而 100% 保护 50x 折扣前缀缓存的同时把核心不变量拉回尾部高注意力窗口；
 * 3. 与 `compaction.ts` 协同，在每次压缩检查点确定性附着 `<pinned-invariants>`，彻底消除
 *    多代嵌套摘要丢失早期红线与中途覆盖纠正的问题。
 */
import { createHash } from 'node:crypto'
import type { Context } from '@earendil-works/chord/context'
import type { Message } from '@earendil-works/pi-ai'
import {
  GenerationTask,
  defineDoc,
  defineExtension,
  hook,
  type ConversationId,
  type Extension,
  type Harness,
  type HookApi,
} from '@earendil-works/pi-durable'
import { estimateMessagesTokens } from './compaction.ts'

/** 抗偏移锚定扩展注册名。 */
export const DRIFT_ANCHOR_EXTENSION_NAME = 'pi-web-drift-anchor'

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

/** 启动尾部锚点注入的默认上下文深度门槛（tokens）；短会话零注入，超长上下文自动开启护航。 */
export const DEFAULT_DRIFT_ANCHOR_MIN_TOKENS = positiveIntEnv('PI_WEB_DRIFT_ANCHOR_MIN_TOKENS', 120_000)

const MAX_ORIGIN_CHARS = 360
const MAX_PINNED_RULES = 12
const MAX_RULE_CHARS = 220
const MAX_TOTAL_ANCHOR_CHARS = 1_500

const COMPACTION_PREFIX = 'The conversation history before this point was compacted'
const SYNTHETIC_USER_PREFIXES = [
  COMPACTION_PREFIX,
  '[goal ',
  '[subagent-settlement]',
  '[hook:stop]',
]

/** 命中强约束、红线、版本/契约纠偏、格式要求的规则特征词。 */
const CONSTRAINT_PATTERN = /(?:必须|严禁|禁止|不得|不要|不可|固定为|升级为|改为|从现在起|只允许|仅限|红线|保留|输出格式|纯\s*JSON|契约|不变量|哨兵|覆盖|must\b|never\b|do not\b|don't\b|forbid|strictly\b|frozen|read-?only|invariant|schemaVersion|canary|always\b|only return)/iu

/** 密钥/凭据形态过滤器：绝不把疑似密钥的行锁进持久锚点。 */
const SECRET_LIKE_PATTERN = /(?:authorization\s*[:=]|bearer\s+\S+|(?:api[_-]?key|secret|password|token)\s*[:=]\s*["']?[A-Za-z0-9._-]{12,}|\b(?:sk|rk|pk)-[A-Za-z0-9]{12,})/iu

/** 持久化的会话级抗偏移锚点文档。 */
export type DriftAnchorsState = {
  originObjective: string
  pinnedRules: Array<{ text: string; turn: number }>
  turnCount: number
  lastUserHash: string
  updatedAt: number
}

export const DriftAnchorsDoc = defineDoc<DriftAnchorsState>({
  kind: 'pi-web.drift-anchors',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  checkpointWhen: () => false,
  initial: () => ({
    originObjective: '',
    pinnedRules: [],
    turnCount: 0,
    lastUserHash: '',
    updatedAt: 0,
  }),
})

/** 提取消息纯文本。 */
function messagePlainText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .flatMap(block => (block as { type?: string; text?: unknown })?.type === 'text' && typeof (block as { text?: unknown }).text === 'string'
      ? [(block as { text: string }).text]
      : [])
    .join('\n')
}

/** 判定一条用户消息是否是宿主合成的续跑/压缩/结算消息（非人类直接输入）。 */
export function isSyntheticUserText(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '') return true
  return SYNTHETIC_USER_PREFIXES.some(prefix => trimmed.startsWith(prefix))
}

/**
 * 功能：从一条真实人类消息中 0-Token 提取强约束、红线禁止项与中途纠偏句。
 * @param text 人类消息原文
 * @returns 清洗去重后的约束条款数组
 */
export function extractUserConstraints(text: string): string[] {
  if (isSyntheticUserText(text)) return []
  const cleaned = text.replace(/<drift-anchors>[\s\S]*?<\/drift-anchors>/gu, '').trim()
  const lines = cleaned
    .split(/\r?\n/u)
    .flatMap(line => line.length > MAX_RULE_CHARS ? line.split(/(?<=[。！？；;])\s*/u) : [line])
  const results: string[] = []
  const seen = new Set<string>()
  for (const raw of lines) {
    const normalized = raw
      .replace(/^\s*(?:[-*•]|\d+[.)、])\s*/u, '')
      .replace(/\s+/gu, ' ')
      .trim()
    if (normalized.length < 6) continue
    if (SECRET_LIKE_PATTERN.test(normalized)) continue
    if (!CONSTRAINT_PATTERN.test(normalized)) continue
    const clipped = normalized.length > MAX_RULE_CHARS ? `${normalized.slice(0, MAX_RULE_CHARS - 1)}…` : normalized
    const key = clipped.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    results.push(clipped)
    if (results.length >= MAX_PINNED_RULES) break
  }
  return results
}

/** 合并新提取的约束到既有列表：保留最新顺序，超出数量或总字符预算时淘汰最旧条目。 */
export function mergePinnedRules(
  existing: readonly { text: string; turn: number }[],
  added: readonly string[],
  turn: number,
): Array<{ text: string; turn: number }> {
  const next = [...existing]
  for (const rule of added) {
    const key = rule.toLowerCase()
    const idx = next.findIndex(item => item.text.toLowerCase() === key)
    if (idx >= 0) next.splice(idx, 1)
    next.push({ text: rule, turn })
  }
  // 始终保留首轮最早的 2 条核心红线（如果存在）+ 最新纠偏，防止海量后续消息把最初红线挤掉
  while (next.length > MAX_PINNED_RULES) {
    const removeIdx = next.length > 3 ? 2 : 0
    next.splice(removeIdx, 1)
  }
  while (next.reduce((sum, item) => sum + item.text.length + 12, 0) > MAX_TOTAL_ANCHOR_CHARS && next.length > 1) {
    const removeIdx = next.length > 3 ? 2 : 0
    next.splice(removeIdx, 1)
  }
  return next
}

/** 渲染压缩检查点专用的 `<pinned-invariants>` 确定性不可变块（供 compaction.ts 附着）。 */
export function formatPinnedInvariants(state: Readonly<DriftAnchorsState> | undefined): string {
  if (state === undefined) return ''
  const hasOrigin = state.originObjective.trim() !== ''
  if (!hasOrigin && state.pinnedRules.length === 0) return ''
  const lines: string[] = ['<pinned-invariants>']
  if (hasOrigin) lines.push(`Origin: ${state.originObjective}`)
  for (const rule of state.pinnedRules) {
    lines.push(`- [turn ${rule.turn}] ${rule.text}`)
  }
  lines.push('</pinned-invariants>')
  return lines.join('\n')
}

/** 渲染出站请求尾部高注意力窗口注入的 `<drift-anchors>` 块。 */
export function formatTailDriftAnchors(state: Readonly<DriftAnchorsState>): string {
  const lines: string[] = [
    '<drift-anchors>',
    '以下是由宿主从本会话人类消息中自动锁定的核心目标与不可变约束（按先后轮次排列；如前后规则冲突，以较新轮次的人类纠偏为准）：',
  ]
  if (state.originObjective.trim() !== '') {
    lines.push(`原始任务：${state.originObjective}`)
  }
  for (const rule of state.pinnedRules) {
    lines.push(`- [第 ${rule.turn} 轮] ${rule.text}`)
  }
  lines.push('</drift-anchors>')
  return lines.join('\n')
}

/** 检查消息序列中是否包含压缩检查点（表明本会话已经历过至少一次压缩）。 */
export function hasCompactionCheckpoint(messages: readonly Message[]): boolean {
  return messages.some(message => message.role === 'user' && messagePlainText(message.content).startsWith(COMPACTION_PREFIX))
}

/** 把锚点文本安全附加到最后一条 `user` 或 `toolResult` 消息末尾（绝不改写前面的消息前缀，100% 保护 KV 缓存）。 */
export function appendTailAnchor(messages: readonly Message[], anchorBlock: string): readonly Message[] {
  if (anchorBlock.trim() === '' || messages.length === 0) return messages
  let targetIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]!.role
    if (role === 'user' || role === 'toolResult') {
      targetIndex = i
      break
    }
  }
  if (targetIndex < 0) return messages
  const target = messages[targetIndex]!
  // 幂等防护：同一消息已附着锚点则不重复追加
  if (messagePlainText(target.content).includes('<drift-anchors>')) return messages

  const next = [...messages]
  if (target.role === 'user') {
    if (typeof target.content === 'string') {
      next[targetIndex] = { ...target, content: `${target.content}\n\n${anchorBlock}` }
    } else {
      next[targetIndex] = { ...target, content: [...target.content, { type: 'text', text: `\n\n${anchorBlock}` }] }
    }
  } else if (target.role === 'toolResult') {
    next[targetIndex] = { ...target, content: [...target.content, { type: 'text', text: `\n\n${anchorBlock}` }] }
  }
  return next
}

export interface DriftAnchorOptions {
  harness: () => Harness | undefined
  /** 触发尾部锚点注入的上下文估算 token 门槛（默认 120K；经历压缩后无条件激活）。 */
  minTokens?: number
}

/**
 * 功能：装配 1M 上下文与多代压缩抗偏移锚定扩展（不贡献工具/section，短会话零开销）。
 */
export function createDriftAnchorExtension(options: DriftAnchorOptions): Extension {
  const minTokens = options.minTokens ?? DEFAULT_DRIFT_ANCHOR_MIN_TOKENS

  return defineExtension({
    name: DRIFT_ANCHOR_EXTENSION_NAME,
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api: HookApi, context: Context) => {
          // 1) 从最新的真实人类消息中 0-Token 提取并持久化新约束/纠偏
          let latestHumanText: string | undefined
          for (let i = request.messages.length - 1; i >= 0; i -= 1) {
            const msg = request.messages[i]!
            if (msg.role !== 'user') continue
            const text = messagePlainText(msg.content).trim()
            if (!isSyntheticUserText(text)) {
              latestHumanText = text
              break
            }
          }

          let snapshot = await api.snapshot(DriftAnchorsDoc, api.conversationId, context)
          const harness = options.harness()
          if (latestHumanText !== undefined && harness !== undefined) {
            const hash = createHash('sha256').update(latestHumanText).digest('hex').slice(0, 16)
            if (snapshot?.lastUserHash !== hash) {
              const extracted = extractUserConstraints(latestHumanText)
              try {
                await harness.commit(async tx => {
                  const doc = await tx.doc(DriftAnchorsDoc, api.conversationId as ConversationId)
                  if (doc.lastUserHash === hash) return
                  const nextTurn = doc.turnCount + 1
                  doc.turnCount = nextTurn
                  doc.lastUserHash = hash
                  if (doc.originObjective === '') {
                    const firstLine = latestHumanText.replace(/\s+/gu, ' ').trim()
                    doc.originObjective = firstLine.length > MAX_ORIGIN_CHARS
                      ? `${firstLine.slice(0, MAX_ORIGIN_CHARS - 1)}…`
                      : firstLine
                  }
                  if (extracted.length > 0) {
                    doc.pinnedRules = mergePinnedRules(doc.pinnedRules, extracted, nextTurn)
                  }
                  doc.updatedAt = Date.now()
                }, context)
                snapshot = await api.snapshot(DriftAnchorsDoc, api.conversationId, context)
              } catch {
                // 锚点写入失败绝不阻断模型请求。
              }
            }
          }

          if (snapshot === undefined || (snapshot.originObjective === '' && snapshot.pinnedRules.length === 0)) {
            return undefined
          }

          // 2) 仅在高上下文偏移风险区（≥ minTokens）或压缩之后在尾部低干扰注入锚点
          const compacted = hasCompactionCheckpoint(request.messages)
          if (!compacted && estimateMessagesTokens(request.messages) < minTokens) {
            return undefined
          }

          const anchored = appendTailAnchor(request.messages, formatTailDriftAnchors(snapshot))
          return anchored === request.messages ? undefined : { messages: anchored }
        },
      }),
    ],
  })
}
