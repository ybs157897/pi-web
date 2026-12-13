/**
 * 0-Token 轨迹评分卡（Run Scorecard）与高频行为统计。
 *
 * 每次用户提交结算后，在后台以纯确定性规则读取本次 Run 的条目与轨迹采集切片，
 * 计算费用/Token/缓存命中率、浪费与质量异常信号、以及高频工具/命令/序列模式，
 * 落盘到 `<dataDir>/telemetry/`（runs.jsonl + patterns.json），全程零模型调用、
 * 不阻塞会话运行，为持续性能优化与后续自我迭代提供量化基线。
 */
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai'
import type { Conversation, ConversationId, EntryRecord, Harness, Submission } from '@earendil-works/pi-durable'
import type { AuditSignal, AuditSignalCode, OptimizationHint, RunScorecard, TelemetryOverview } from '../../shared/types.ts'
import { TRAJECTORY_CAPTURE_DIR, drainTrajectoryCapture } from './trajectory.ts'
import { META } from '../runtime/helpers.ts'

/** 数据目录下存放遥测评分卡与模式统计的子目录。 */
export const TELEMETRY_DIR = 'telemetry'
/** 历次 Run 评分卡 JSONL 文件名。 */
export const TELEMETRY_RUNS_FILE = 'runs.jsonl'
/** 高频模式聚合 JSON 文件名。 */
export const TELEMETRY_PATTERNS_FILE = 'patterns.json'
/** 关闭时等待在途审计落盘的上限毫秒数。 */
export const RUN_AUDIT_DRAIN_MS = 10_000

/** 规则阈值（集中声明，便于基于实测校准）。 */
const OVERSIZED_TOOL_RESULT_CHARS = 8_192
const BLIND_SEARCH_STREAK_LIMIT = 4
const EXCESSIVE_ROUNDS_LIMIT = 16
/** 含 Goal 持久目标或经历压缩的长任务采用更宽松的轮次警戒阈值，不误伤正常多里程碑推进。 */
const LONG_TASK_EXCESSIVE_ROUNDS_LIMIT = 60
const LOW_CACHE_HIT_RATIO = 0.5
const HIGH_SIDECALL_TOKEN_RATIO = 0.2
/** 简单任务（≤4 轮、≤3 工具）单次 Run 输出超过此阈值即标记过度推理风险。 */
const OVERTHINKING_OUTPUT_TOKENS = 1_800
const RECENT_RUNS_STORED = 50
const TOP_ITEMS_LIMIT = 20

const READ_TOOL_NAMES = new Set(['read', 'read_file', 'view'])
const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'write_file', 'edit_file', 'apply_patch'])
const SEARCH_TOOL_NAMES = new Set(['grep', 'glob', 'list_files', 'search_files'])
const SHELL_TOOL_NAMES = new Set(['bash', 'pwsh'])
const VERIFY_TOOL_NAMES = new Set(['bash', 'pwsh', 'codemode', 'shell_session'])

/** 持久化在 patterns.json 里的聚合结构。 */
export interface TelemetryPatternsState {
  version: 1
  totalRuns: number
  totalTokens: number
  totalCost: number
  cacheHitRatioSum: number
  cacheMeasurableRuns: number
  llmRoundsSum: number
  scoreSum: number
  signalCounts: Partial<Record<AuditSignalCode, number>>
  tools: Record<string, { count: number; errorCount: number }>
  shellCommands: Record<string, number>
  toolSequences: Record<string, number>
  recentRuns: RunScorecard[]
  updatedAt: number
}

/** 构造空的聚合状态。 */
export function emptyPatternsState(now = Date.now()): TelemetryPatternsState {
  return {
    version: 1,
    totalRuns: 0,
    totalTokens: 0,
    totalCost: 0,
    cacheHitRatioSum: 0,
    cacheMeasurableRuns: 0,
    llmRoundsSum: 0,
    scoreSum: 0,
    signalCounts: {},
    tools: {},
    shellCommands: {},
    toolSequences: {},
    recentRuns: [],
    updatedAt: now,
  }
}

/** 从一条 shell 命令提取脱敏的规范前缀（如 `npm run test`、`git log`、`npx vitest`、`rg`）。 */
export function extractShellPrefix(command: string): string | undefined {
  const firstSegment = command
    .split(/(?:&&|\|\||;|\||\n)/u)[0]
    ?.trim()
  if (!firstSegment) return undefined
  const tokens = firstSegment.split(/\s+/u).filter(Boolean)
  // 跳过前导环境变量赋值（如 NODE_ENV=test / PI_WEB_PORT=4317）
  let index = 0
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index]!)) index += 1
  const binary = tokens[index]
  if (!binary) return undefined
  const base = binary.split('/').at(-1)?.split('\\').at(-1)?.replace(/\.exe$/iu, '') ?? binary
  if (!/^[A-Za-z0-9._-]+$/u.test(base)) return undefined
  const sub = tokens[index + 1]
  const sub2 = tokens[index + 2]
  // 常见双/三段子命令保留结构词，不保留路径或任意参数值
  const withSub = new Set(['git', 'npm', 'pnpm', 'yarn', 'npx', 'tsx', 'docker', 'kubectl', 'cargo', 'go', 'python', 'python3', 'pytest', 'vitest', 'node'])
  if (withSub.has(base) && sub !== undefined && /^[a-z][a-z0-9:_-]{0,31}$/u.test(sub)) {
    if ((base === 'npm' || base === 'pnpm' || base === 'yarn') && sub === 'run' && sub2 !== undefined && /^[a-z0-9:._-]{1,40}$/iu.test(sub2)) {
      return `${base} run ${sub2}`
    }
    return `${base} ${sub}`
  }
  return base
}

/** 从工具调用参数中提取文件路径（与 compaction.ts 口径一致）。 */
function argumentPath(argumentsValue: unknown): string | undefined {
  if (typeof argumentsValue !== 'object' || argumentsValue === null || Array.isArray(argumentsValue)) return undefined
  const record = argumentsValue as Record<string, unknown>
  for (const key of ['path', 'file_path', 'filePath', 'file']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim().split('\\').join('/')
  }
  return undefined
}

/** 计算工具结果的纯文本字符长度。 */
function toolResultChars(message: ToolResultMessage): number {
  let total = 0
  for (const block of message.content) {
    if (block.type === 'text') total += block.text.length
  }
  return total
}

/** 计算数值数组的中位数（P50），空数组返回 undefined。 */
function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}

/** 单次 Run 评分卡计算的纯输入。 */
export interface EvaluateRunInput {
  conversationId: string
  submissionId: string
  workspaceId: string | null
  status: 'done' | 'unanswered'
  reason?: string
  startedAt: number
  endedAt: number
  messages: readonly Message[]
  /** 本次 Run 窗口内观察到的不同 catalog 哈希数（>1 表示中途工具或模型目录变化导致缓存失效）。 */
  catalogChanges?: number
  /** 本次 Run 期间发生的上下文压缩次数。 */
  compactionCount?: number
  /** 本次 Run 窗口内的旁路调用汇总。 */
  sideCalls?: {
    count: number
    totalTokens: number
    costTotal: number
    purposes: Record<string, number>
  }
}

/**
 * 功能：纯确定性计算一次 Run 的评分卡、浪费/异常信号与高频行为指纹（0 Token）。
 * @param input 本次 Run 的消息片段、起止时间与可选轨迹摘要
 * @returns 完整的 RunScorecard
 */
export function evaluateRunScorecard(input: EvaluateRunInput): RunScorecard {
  const durationMs = Math.max(0, input.endedAt - input.startedAt)
  let llmRounds = 0
  let toolCalls = 0
  let toolErrors = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let totalTokens = 0
  let costTotal = 0
  let outputCostTotal = 0
  let peakContextTokens = 0
  const ttfts: number[] = []
  const toolsUsed: Record<string, number> = {}
  const toolErrorCounts: Record<string, number> = {}
  const toolOrder: string[] = []
  const shellCommands: string[] = []
  const touchedPathSet = new Set<string>()

  // 规则检测追踪状态
  const readCountSinceEdit = new Map<string, number>()
  const repeatedReadPaths = new Set<string>()
  let editedAnyFile = false
  let ranVerification = false
  let oversizedToolCount = 0
  let maxToolOutputChars = 0
  let blindSearchStreak = 0
  let maxBlindSearchStreak = 0
  let consecutiveErrorTool: string | undefined
  let consecutiveErrorStreak = 0
  const retryLoopTools = new Set<string>()
  // tool_search 动态加载延迟工具会按预期向 catalog 追加工具，不能误报为 cache_break。
  let toolSearchLoads = 0

  for (const message of input.messages) {
    // 压缩检查点消息出现时，清零此前文件读取计数：压缩后重新读取核对文件属于必要保真行为，不是重复浪费。
    if (message.role === 'user') {
      const text = typeof message.content === 'string'
        ? message.content
        : message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
      if (text.startsWith('The conversation history before this point was compacted')) {
        readCountSinceEdit.clear()
      }
      continue
    }
    if (message.role === 'assistant') {
      const assistant = message as AssistantMessage & { ttftMs?: number }
      llmRounds += 1
      const usage = assistant.usage
      if (usage !== undefined) {
        inputTokens += usage.input ?? 0
        outputTokens += usage.output ?? 0
        cacheReadTokens += usage.cacheRead ?? 0
        cacheWriteTokens += usage.cacheWrite ?? 0
        totalTokens += usage.totalTokens ?? ((usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0))
        costTotal += usage.cost?.total ?? 0
        outputCostTotal += usage.cost?.output ?? 0
        const roundContext = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
        if (roundContext > peakContextTokens) peakContextTokens = roundContext
      }
      if (typeof assistant.ttftMs === 'number' && Number.isFinite(assistant.ttftMs)) {
        ttfts.push(assistant.ttftMs)
      }
      const calls = assistant.content.filter((block): block is ToolCall => block.type === 'toolCall')
      for (const call of calls) {
        toolCalls += 1
        toolsUsed[call.name] = (toolsUsed[call.name] ?? 0) + 1
        toolOrder.push(call.name)

        const path = argumentPath(call.arguments)
        if (path !== undefined) touchedPathSet.add(path)

        if (READ_TOOL_NAMES.has(call.name) && path !== undefined) {
          const next = (readCountSinceEdit.get(path) ?? 0) + 1
          readCountSinceEdit.set(path, next)
          if (next >= 2) repeatedReadPaths.add(path)
        } else if (WRITE_TOOL_NAMES.has(call.name)) {
          editedAnyFile = true
          if (path !== undefined) readCountSinceEdit.set(path, 0)
        }

        if (VERIFY_TOOL_NAMES.has(call.name)) ranVerification = true

        if (SHELL_TOOL_NAMES.has(call.name)) {
          const cmd = (call.arguments as { command?: unknown } | undefined)?.command
          if (typeof cmd === 'string') {
            const prefix = extractShellPrefix(cmd)
            if (prefix !== undefined) shellCommands.push(prefix)
          }
        }

        if (SEARCH_TOOL_NAMES.has(call.name)) {
          blindSearchStreak += 1
          if (blindSearchStreak > maxBlindSearchStreak) maxBlindSearchStreak = blindSearchStreak
        } else {
          blindSearchStreak = 0
        }
      }
      continue
    }

    if (message.role === 'toolResult') {
      const chars = toolResultChars(message)
      if (chars > maxToolOutputChars) maxToolOutputChars = chars
      if (chars > OVERSIZED_TOOL_RESULT_CHARS) oversizedToolCount += 1

      if (!message.isError && message.toolName === 'tool_search') {
        const loaded = (message.details as { loaded?: unknown } | undefined)?.loaded
        const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
        if ((Array.isArray(loaded) && loaded.length > 0) || /^(?:Loaded|已加载)\s+\d+/u.test(text.trim())) {
          toolSearchLoads += 1
        }
      }

      if (message.isError) {
        toolErrors += 1
        toolErrorCounts[message.toolName] = (toolErrorCounts[message.toolName] ?? 0) + 1
        if (consecutiveErrorTool === message.toolName) {
          consecutiveErrorStreak += 1
        } else {
          consecutiveErrorTool = message.toolName
          consecutiveErrorStreak = 1
        }
        if (consecutiveErrorStreak >= 2) retryLoopTools.add(message.toolName)
      } else {
        consecutiveErrorTool = undefined
        consecutiveErrorStreak = 0
      }
    }
  }

  // 提取 2-gram 工具转换序列（去重保留当次出现模式，过滤连续相同工具自循环以便聚焦工作流）
  const toolSequences: string[] = []
  for (let i = 0; i + 1 < toolOrder.length; i += 1) {
    const a = toolOrder[i]!
    const b = toolOrder[i + 1]!
    if (a !== b) toolSequences.push(`${a}→${b}`)
  }

  const promptInputDenominator = inputTokens + cacheReadTokens + cacheWriteTokens
  const cacheHitRatio = promptInputDenominator > 0 ? cacheReadTokens / promptInputDenominator : 0

  const sideCalls = input.sideCalls ?? { count: 0, totalTokens: 0, costTotal: 0, purposes: {} }
  const signals: AuditSignal[] = []

  if (input.status !== 'done') {
    signals.push({
      code: 'aborted_run',
      severity: 'warn',
      summary: `本次运行未正常完成（${input.reason ?? 'unanswered'}）`,
    })
  }
  const expectedCatalogCount = 1 + toolSearchLoads
  if ((input.catalogChanges ?? 0) > expectedCatalogCount) {
    signals.push({
      code: 'cache_break',
      severity: 'warn',
      summary: `单次运行中工具/系统目录非预期变更 ${input.catalogChanges} 次，可能导致前缀缓存失效`,
    })
  } else if (llmRounds >= 3 && promptInputDenominator >= 8_000 && cacheHitRatio < LOW_CACHE_HIT_RATIO) {
    signals.push({
      code: 'cache_break',
      severity: 'warn',
      summary: `多轮会话缓存命中率偏低（${Math.round(cacheHitRatio * 100)}%）`,
    })
  }
  if (repeatedReadPaths.size > 0) {
    const sample = [...repeatedReadPaths].slice(0, 3).join(', ')
    signals.push({
      code: 'repeat_file_read',
      severity: 'info',
      summary: `同一文件在未修改前被重复读取（${repeatedReadPaths.size} 个路径）`,
      detail: sample,
    })
  }
  if (retryLoopTools.size > 0) {
    signals.push({
      code: 'tool_retry_loop',
      severity: 'warn',
      summary: `工具连续报错重试：${[...retryLoopTools].join(', ')}`,
    })
  }
  if (oversizedToolCount > 0) {
    signals.push({
      code: 'oversized_tool_output',
      severity: 'warn',
      summary: `存在 ${oversizedToolCount} 次超大工具输出（峰值 ${maxToolOutputChars} 字符），推高后续轮次输入成本`,
    })
  }
  if (maxBlindSearchStreak >= BLIND_SEARCH_STREAK_LIMIT) {
    signals.push({
      code: 'blind_search_spread',
      severity: 'info',
      summary: `连续 ${maxBlindSearchStreak} 次宽泛检索未收敛，建议先查索引或用 codemode 批量聚拢`,
    })
  }
  const compactionCount = input.compactionCount ?? (sideCalls.purposes['compaction-summary'] ?? 0)
  const isLongTask = compactionCount > 0
    || (toolsUsed.create_goal ?? 0) > 0
    || (toolsUsed.update_goal ?? 0) > 0
    || (toolsUsed.get_goal ?? 0) > 0
  const roundLimit = isLongTask ? LONG_TASK_EXCESSIVE_ROUNDS_LIMIT : EXCESSIVE_ROUNDS_LIMIT
  if (llmRounds >= roundLimit) {
    signals.push({
      code: 'excessive_rounds',
      severity: 'warn',
      summary: `单次任务往返 ${llmRounds} 轮，建议合并只读查询或拆分任务`,
    })
  }
  if (editedAnyFile && !ranVerification && input.status === 'done') {
    signals.push({
      code: 'unverified_edit',
      severity: 'info',
      summary: '修改了文件但未运行任何验证命令（构建/测试/类型检查）',
    })
  }
  const combinedTokens = totalTokens + sideCalls.totalTokens
  if (sideCalls.count > 0 && combinedTokens > 0 && sideCalls.totalTokens / combinedTokens > HIGH_SIDECALL_TOKEN_RATIO) {
    signals.push({
      code: 'high_sidecall_ratio',
      severity: 'info',
      summary: `旁路调用占比 ${Math.round((sideCalls.totalTokens / combinedTokens) * 100)}%（${sideCalls.count} 次）`,
    })
  }
  const outputCostShare = costTotal > 0 ? outputCostTotal / costTotal : 0
  if (
    input.status === 'done'
    && llmRounds <= 4
    && toolCalls <= 3
    && outputTokens >= OVERTHINKING_OUTPUT_TOKENS
    && (costTotal === 0 || outputCostShare >= 0.6)
  ) {
    const shareText = costTotal > 0 ? `，占本轮费用 ${Math.round(outputCostShare * 100)}%` : ''
    signals.push({
      code: 'overthinking_output',
      severity: 'info',
      summary: `简单任务输出/推理 token 偏高（${outputTokens} tok${shareText}），日常编码可适当降低思考档位以提速降费`,
    })
  }

  // 确定性健康分（100 分起，按告警严重度扣分，下限 0）
  const penaltyByCode: Record<AuditSignalCode, number> = {
    aborted_run: 25,
    cache_break: 15,
    tool_retry_loop: 15,
    oversized_tool_output: 12,
    excessive_rounds: 12,
    repeat_file_read: 6,
    blind_search_spread: 8,
    unverified_edit: 10,
    high_sidecall_ratio: 6,
    overthinking_output: 5,
  }
  const totalPenalty = signals.reduce((sum, signal) => sum + penaltyByCode[signal.code], 0)
  const score = Math.max(0, 100 - totalPenalty)

  const ttftP50Ms = median(ttfts)
  const ttftMaxMs = ttfts.length > 0 ? Math.max(...ttfts) : undefined

  return {
    id: randomUUID(),
    conversationId: input.conversationId,
    submissionId: input.submissionId,
    workspaceId: input.workspaceId,
    recordedAt: input.endedAt,
    durationMs,
    status: input.status,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    llmRounds,
    toolCalls,
    toolErrors,
    ...(compactionCount > 0 ? { compactions: compactionCount } : {}),
    ...(ttftP50Ms === undefined ? {} : { ttftP50Ms }),
    ...(ttftMaxMs === undefined ? {} : { ttftMaxMs }),
    usage: {
      input: inputTokens,
      output: outputTokens,
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
      totalTokens,
      costTotal,
      cacheHitRatio,
      ...(peakContextTokens > 0 ? { peakContextTokens } : {}),
    },
    sideCalls,
    toolsUsed,
    toolErrorCounts,
    toolSequences,
    shellCommands,
    touchedPaths: [...touchedPathSet].slice(0, 30),
    signals,
    score,
  }
}

/**
 * 功能：将一张新的 RunScorecard 增量合入跨会话模式统计状态（纯函数）。
 * @param current 现有聚合状态
 * @param card 新产出的评分卡
 * @returns 更新后的聚合状态
 */
export function foldUsagePatterns(current: TelemetryPatternsState, card: RunScorecard): TelemetryPatternsState {
  const signalCounts: Partial<Record<AuditSignalCode, number>> = { ...current.signalCounts }
  for (const signal of card.signals) {
    signalCounts[signal.code] = (signalCounts[signal.code] ?? 0) + 1
  }
  const tools: TelemetryPatternsState['tools'] = {}
  for (const [name, stat] of Object.entries(current.tools)) tools[name] = { ...stat }
  for (const [name, count] of Object.entries(card.toolsUsed)) {
    const existing = tools[name] ?? { count: 0, errorCount: 0 }
    existing.count += count
    tools[name] = existing
  }
  for (const [name, errorCount] of Object.entries(card.toolErrorCounts)) {
    const existing = tools[name] ?? { count: 0, errorCount: 0 }
    existing.errorCount += errorCount
    tools[name] = existing
  }
  const shellCommands: Record<string, number> = { ...current.shellCommands }
  for (const command of card.shellCommands) {
    shellCommands[command] = (shellCommands[command] ?? 0) + 1
  }
  const toolSequences: Record<string, number> = { ...current.toolSequences }
  for (const sequence of card.toolSequences) {
    toolSequences[sequence] = (toolSequences[sequence] ?? 0) + 1
  }
  const promptInput = card.usage.input + card.usage.cacheRead + card.usage.cacheWrite
  const measurable = promptInput > 0
  return {
    version: 1,
    totalRuns: current.totalRuns + 1,
    totalTokens: current.totalTokens + card.usage.totalTokens + card.sideCalls.totalTokens,
    totalCost: current.totalCost + card.usage.costTotal + card.sideCalls.costTotal,
    cacheHitRatioSum: current.cacheHitRatioSum + (measurable ? card.usage.cacheHitRatio : 0),
    cacheMeasurableRuns: current.cacheMeasurableRuns + (measurable ? 1 : 0),
    llmRoundsSum: current.llmRoundsSum + card.llmRounds,
    scoreSum: current.scoreSum + card.score,
    signalCounts,
    tools,
    shellCommands,
    toolSequences,
    recentRuns: [card, ...current.recentRuns].slice(0, RECENT_RUNS_STORED),
    updatedAt: card.recordedAt,
  }
}

/**
 * 功能：基于累计高频遥测模式纯确定性推导自我迭代优化建议（0 Token）。
 * 内部逻辑：覆盖思考档位过重、高频按需工具晋升、高频编辑验证自动化 Hook 推荐与缓存命中率偏低四类建议。
 */
export function deriveOptimizationHints(state: TelemetryPatternsState): OptimizationHint[] {
  const hints: OptimizationHint[] = []
  const overthinkingCount = state.signalCounts.overthinking_output ?? 0
  if (overthinkingCount >= 2 || (state.totalRuns >= 3 && overthinkingCount / state.totalRuns >= 0.3)) {
    hints.push({
      id: 'lower-default-thinking',
      category: 'reasoning',
      priority: 'high',
      title: '建议调低日常默认思考档位',
      detail: '简单修改与补测任务的推理输出占用了大量耗时与费用，建议将默认思考等级设为 medium 或 low，仅在复杂架构/疑难排查时手动切 high。',
      evidence: `近 ${state.totalRuns} 次运行中出现 ${overthinkingCount} 次过度推理输出信号`,
    })
  }

  // 检测高频经 tool_search 加载的工具，提示可考虑升级为工作区直连工具或编排脚本
  const promotedCandidates = Object.entries(state.toolSequences)
    .filter(([seq, count]) => seq.startsWith('tool_search→') && count >= 3)
    .sort((a, b) => b[1] - a[1])
  if (promotedCandidates.length > 0) {
    const [topSeq, count] = promotedCandidates[0]!
    const targetTool = topSeq.slice('tool_search→'.length)
    hints.push({
      id: `frequent-deferred:${targetTool}`,
      category: 'tools',
      priority: 'medium',
      title: `高频按需工具「${targetTool}」可优化调用路径`,
      detail: `该工具频繁通过 tool_search 按需加载；如属于日常核心研发流，可在 codemode 组合脚本或全量直连模式下减少一次工具发现往返。`,
      evidence: `${topSeq} 累计出现 ${count} 次`,
    })
  }

  // 检测高频 edit→bash + 测试命令模式，推荐配置 PostToolUse/Stop 自动验证 Hook
  const editToBash = state.toolSequences['edit→bash'] ?? 0
  const testCommands = Object.entries(state.shellCommands)
    .filter(([cmd]) => /^(?:npm run (?:test|check|typecheck)|npx vitest|vitest|pytest|node|cargo test|go test)/u.test(cmd))
    .sort((a, b) => b[1] - a[1])
  if (editToBash >= 4 && testCommands.length > 0) {
    const [cmd, count] = testCommands[0]!
    hints.push({
      id: `auto-verify-hook:${cmd}`,
      category: 'workflow',
      priority: 'medium',
      title: `可将高频校验命令「${cmd}」沉淀为项目 Hook`,
      detail: '修改代码后反复手动运行同一类检查命令，可经 manage_hooks 配置轻量定向检查钩子以自动早发现编译或单测错误。',
      evidence: `edit→bash 出现 ${editToBash} 次，命令 ${cmd} 运行 ${count} 次`,
    })
  }

  const avgCache = state.cacheMeasurableRuns > 0 ? state.cacheHitRatioSum / state.cacheMeasurableRuns : 1
  if (state.cacheMeasurableRuns >= 3 && avgCache < 0.6) {
    hints.push({
      id: 'improve-cache-hit',
      category: 'cache',
      priority: 'high',
      title: '前缀缓存命中率偏低，建议检查动态上下文变动',
      detail: '平均缓存命中低于 60%，建议开启精简工具模式（compact）并避免在多轮会话中途频繁切换模型、插件或反复改写工作区指令文件。',
      evidence: `近 ${state.cacheMeasurableRuns} 次可计量运行平均缓存命中 ${Math.round(avgCache * 100)}%`,
    })
  }

  return hints
}

/** 把持久化聚合状态投影为前端/API 的 TelemetryOverview。 */
export function projectTelemetryOverview(state: TelemetryPatternsState, limit = 20): TelemetryOverview {
  const safeLimit = Math.max(1, Math.min(RECENT_RUNS_STORED, Math.floor(limit)))
  return {
    totalRuns: state.totalRuns,
    totalTokens: state.totalTokens,
    totalCost: state.totalCost,
    avgCacheHitRatio: state.cacheMeasurableRuns > 0 ? state.cacheHitRatioSum / state.cacheMeasurableRuns : 0,
    avgLlmRounds: state.totalRuns > 0 ? state.llmRoundsSum / state.totalRuns : 0,
    avgScore: state.totalRuns > 0 ? Math.round(state.scoreSum / state.totalRuns) : 100,
    signalCounts: { ...state.signalCounts },
    topTools: Object.entries(state.tools)
      .map(([name, stat]) => ({ name, count: stat.count, errorCount: stat.errorCount }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, TOP_ITEMS_LIMIT),
    topShellCommands: Object.entries(state.shellCommands)
      .map(([command, count]) => ({ command, count }))
      .sort((a, b) => b.count - a.count || a.command.localeCompare(b.command))
      .slice(0, TOP_ITEMS_LIMIT),
    topToolSequences: Object.entries(state.toolSequences)
      .map(([sequence, count]) => ({ sequence, count }))
      .sort((a, b) => b.count - a.count || a.sequence.localeCompare(b.sequence))
      .slice(0, TOP_ITEMS_LIMIT),
    hints: deriveOptimizationHints(state),
    recentRuns: state.recentRuns.slice(0, safeLimit),
    updatedAt: state.updatedAt,
  }
}

/** 从轨迹捕获文件读取时间窗口内的 catalog 变更数与旁路调用用量。 */
async function readCaptureWindowMetrics(
  captureFile: string,
  startedAt: number,
  endedAt: number,
): Promise<{
  catalogChanges: number
  sideCalls: { count: number; totalTokens: number; costTotal: number; purposes: Record<string, number> }
}> {
  const sideCalls = { count: 0, totalTokens: 0, costTotal: 0, purposes: {} as Record<string, number> }
  const catalogHashes = new Set<string>()
  let raw: string
  try {
    raw = await readFile(captureFile, 'utf8')
  } catch {
    return { catalogChanges: 0, sideCalls }
  }
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const ts = typeof parsed.ts === 'number' ? parsed.ts : undefined
    if (ts === undefined || ts < startedAt - 1_000 || ts > endedAt + 5_000) continue
    if (parsed.type === 'catalog' && typeof parsed.hash === 'string') {
      catalogHashes.add(parsed.hash)
    } else if (parsed.type === 'sidecall') {
      sideCalls.count += 1
      const purpose = typeof parsed.purpose === 'string' ? parsed.purpose : 'unknown'
      sideCalls.purposes[purpose] = (sideCalls.purposes[purpose] ?? 0) + 1
      const answer = parsed.answer as { usage?: { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } } | undefined
      const usage = answer?.usage
      if (usage !== undefined) {
        sideCalls.totalTokens += usage.totalTokens ?? ((usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0))
        sideCalls.costTotal += usage.cost?.total ?? 0
      }
    }
  }
  return { catalogChanges: catalogHashes.size, sideCalls }
}

/** 原子写入 JSON 文件（tmp + rename）。 */
async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tempPath, filePath)
}

/** 运行时轨迹审计依赖契约。 */
export interface RunAuditDeps {
  dataDir: string
  harness: () => Harness
}

/** 运行时轨迹审计控制面。 */
export interface RunAuditService {
  scheduleAfterSubmission(conversation: Conversation, submission: Submission): void
  /** 重启恢复：重新挂接因崩溃未结算的在途 input 提交，确保跨重启的长任务仍自动落盘 RunScorecard。 */
  reconcilePendingSubmissions(): Promise<void>
  overview(limit?: number): Promise<TelemetryOverview>
  conversationScorecards(conversationId: string): Promise<RunScorecard[]>
  shutdown(): void
  drain(timeoutMs?: number): Promise<void>
}

/**
 * 功能：创建 0-Token 轨迹审计与高频模式聚合服务。
 * @param deps 数据目录与惰性 harness
 * @returns RunAuditService
 * 内部逻辑：提交后后台等待 submission 结算，按 entry 区间与轨迹捕获切片计算 RunScorecard，
 * 经串行落盘链写入 runs.jsonl 与 patterns.json；任何读写失败静默吞掉，永不干扰会话。
 */
export function createRunAudit(deps: RunAuditDeps): RunAuditService {
  const telemetryDir = join(deps.dataDir, TELEMETRY_DIR)
  const runsPath = join(telemetryDir, TELEMETRY_RUNS_FILE)
  const patternsPath = join(telemetryDir, TELEMETRY_PATTERNS_FILE)
  const captureDir = join(deps.dataDir, TRAJECTORY_CAPTURE_DIR)
  const inFlight = new Set<Promise<void>>()
  /** 正在等待结算的 submission ID 去重集合，防止恢复重挂接与正常提交重复计分。 */
  const trackedSubmissions = new Set<string>()
  let writeChain: Promise<void> = Promise.resolve()
  let shuttingDown = false

  const loadPatterns = async (): Promise<TelemetryPatternsState> => {
    try {
      const text = await readFile(patternsPath, 'utf8')
      const parsed = JSON.parse(text) as Partial<TelemetryPatternsState>
      if (parsed && parsed.version === 1 && typeof parsed.totalRuns === 'number') {
        return { ...emptyPatternsState(), ...parsed }
      }
    } catch {
      // 首次运行或文件损坏时从空基线重建，不阻塞。
    }
    return emptyPatternsState()
  }

  const persistCard = (card: RunScorecard): Promise<void> => {
    if (shuttingDown) return Promise.resolve()
    writeChain = writeChain.then(async () => {
      if (shuttingDown) return
      await mkdir(telemetryDir, { recursive: true })
      if (shuttingDown) return
      await appendFile(runsPath, `${JSON.stringify(card)}\n`, 'utf8')
      if (shuttingDown) return
      const current = await loadPatterns()
      if (shuttingDown) return
      const next = foldUsagePatterns(current, card)
      await writeJsonAtomic(patternsPath, next)
    }).catch(() => undefined)
    return writeChain
  }

  const collectEntries = async (
    conversation: Conversation,
    minEntryId: EntryRecord['id'] | undefined,
    maxEntryId: EntryRecord['id'] | undefined,
  ): Promise<Message[]> => {
    if (minEntryId === undefined) return []
    const messages: Message[] = []
    let cursor: import('@earendil-works/pi-durable').Cursor | undefined
    let scanned = 0
    const MAX_SCANNED_ENTRIES = 20_000
    do {
      const page = await conversation.entries(
        {
          order: 'ascending',
          minEntryId,
          ...(maxEntryId === undefined ? {} : { maxEntryId }),
        },
        500,
        cursor,
        BACKGROUND_CONTEXT,
      )
      for (const entry of page.items) {
        if (entry.model) messages.push(...entry.model)
      }
      scanned += page.items.length
      cursor = page.next
    } while (cursor !== undefined && scanned < MAX_SCANNED_ENTRIES)
    return messages
  }

  const auditSettled = async (
    conversation: Conversation,
    submission: Submission,
    settled: Awaited<ReturnType<Submission['wait']>>,
    startedAt: number,
  ): Promise<void> => {
    if (shuttingDown) return
    if (settled.type !== 'input') return
    const endedAt = Date.now()
    await drainTrajectoryCapture()
    if (shuttingDown) return
    const conversationId = String(conversation.id)
    const metadata = await deps.harness().snapshot(META, conversation.id as ConversationId, BACKGROUND_CONTEXT).catch(() => undefined)
    const minEntry = settled.entry
    const maxEntry = settled.status === 'done' ? settled.answer : undefined
    const messages = await collectEntries(conversation, minEntry, maxEntry)
    const captureMetrics = await readCaptureWindowMetrics(
      join(captureDir, `${conversationId}.jsonl`),
      startedAt,
      endedAt,
    )
    const card = evaluateRunScorecard({
      conversationId,
      submissionId: String(submission.id),
      workspaceId: metadata?.workspaceId ?? null,
      status: settled.status,
      ...(settled.status === 'unanswered' && 'reason' in settled && typeof settled.reason === 'string'
        ? { reason: settled.reason }
        : {}),
      startedAt,
      endedAt,
      messages,
      catalogChanges: captureMetrics.catalogChanges,
      compactionCount: captureMetrics.sideCalls.purposes['compaction-summary'] ?? 0,
      sideCalls: captureMetrics.sideCalls,
    })
    await persistCard(card)
  }

  const scheduleAfterSubmission = (conversation: Conversation, submission: Submission): void => {
    if (shuttingDown) return
    const subKey = String(submission.id)
    if (trackedSubmissions.has(subKey)) return
    trackedSubmissions.add(subKey)
    const startedAt = Date.now()
    // submission.wait 不放入 inFlight，避免 runtime.close() 在 harness.close() 之前死等未结算的排队提交；
    // 只有真正结算后进入审计与落盘的任务才由 drain() 等待。
    void submission.wait(BACKGROUND_CONTEXT).then((settled) => {
      trackedSubmissions.delete(subKey)
      if (shuttingDown) return
      const task = auditSettled(conversation, submission, settled, startedAt).catch(() => undefined)
      inFlight.add(task)
      void task.finally(() => { inFlight.delete(task) })
    }).catch(() => {
      trackedSubmissions.delete(subKey)
    })
  }

  /**
   * 功能：启动恢复——扫描 harness 中尚未终结的 input 提交并重新挂接审计监听，
   * 确保进程崩溃重启恢复后的超长任务结算时不会漏记 RunScorecard。
   */
  const reconcilePendingSubmissions = async (): Promise<void> => {
    if (shuttingDown) return
    try {
      const inspection = await deps.harness().inspect(BACKGROUND_CONTEXT)
      for (const record of inspection.submissions) {
        if (record.type !== 'input') continue
        if (record.status !== 'placed' && record.status !== 'queued') continue
        const [conversation, submission] = await Promise.all([
          deps.harness().conversation(record.conversationId, BACKGROUND_CONTEXT),
          deps.harness().submission(record.id, BACKGROUND_CONTEXT),
        ])
        if (conversation !== undefined && submission !== undefined) {
          scheduleAfterSubmission(conversation, submission)
        }
      }
    } catch {
      // 恢复挂接尽力而为，绝不阻断服务启动。
    }
  }

  const overview = async (limit = 20): Promise<TelemetryOverview> => {
    await writeChain
    return projectTelemetryOverview(await loadPatterns(), limit)
  }

  const conversationScorecards = async (conversationId: string): Promise<RunScorecard[]> => {
    await writeChain
    let raw: string
    try {
      raw = await readFile(runsPath, 'utf8')
    } catch {
      return []
    }
    const items: RunScorecard[] = []
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      try {
        const parsed = JSON.parse(line) as RunScorecard
        if (parsed.conversationId === conversationId) items.push(parsed)
      } catch {
        continue
      }
    }
    return items.reverse()
  }

  const shutdown = (): void => {
    shuttingDown = true
  }

  const drain = async (timeoutMs = RUN_AUDIT_DRAIN_MS): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const pending = [...inFlight]
      const tail = writeChain
      const remaining = Math.max(1, deadline - Date.now())
      await Promise.race([
        Promise.allSettled([...pending, tail]),
        new Promise<void>(resolveTimer => {
          const timer = setTimeout(resolveTimer, remaining)
          timer.unref?.()
        }),
      ])
      if (inFlight.size === 0 && writeChain === tail) break
    }
  }

  return { scheduleAfterSubmission, reconcilePendingSubmissions, overview, conversationScorecards, shutdown, drain }
}
