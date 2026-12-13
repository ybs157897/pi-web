import { join } from 'node:path'
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type FauxResponseFactory,
} from '@earendil-works/pi-ai'
import type { ModelRef } from '@earendil-works/pi-durable'
import { getCurrentTools, normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import type { ModelCatalog, ProviderConfigSummary, ProviderInput, ProviderTestResult, ThinkingLevel } from '../../shared/types.ts'
import type { RuntimeModels } from './catalog.ts'
import { RuntimeError } from '../runtime-errors.ts'
import { SUBAGENT_TOOL } from '../tools/subagent.ts'
import { skillsDemoResponse } from '../skills/demo.ts'

/** 一次演示响应的门：started 在请求到达时 resolve，released 在放行时 resolve。 */
interface ResponseGate {
  started: Promise<void>
  resolveStarted(): void
  released: Promise<void>
  resolveReleased(): void
}

/** 下一响应要经过的门；同一时刻至多安装一个。 */
let nextGate: ResponseGate | undefined
const DEMO_MODEL: ModelRef = { provider: 'pi-web-demo', modelId: 'demo-model' }
const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
/** Windows 对齐 DSH：只用 `pwsh`；其他平台只用 `bash`。 */
const SHELL_TOOL = process.platform === 'win32' ? 'pwsh' : 'bash'
const SHELL_LABEL = process.platform === 'win32' ? 'PowerShell' : 'bash'
/** 按平台取命令变体：win32 取 PowerShell 版，否则取 POSIX 版。 */
function shellCommand(posix: string, powershell: string): string {
  return process.platform === 'win32' ? powershell : posix
}
/** 订阅到达演示 Provider 的请求的观察者集合。 */
const requestObservers = new Set<(request: Parameters<FauxResponseFactory>[0]) => void>()

/** 观察 demo Provider 收到的请求，供运行时接线验收。 */
export function observeDemoRequests(observer: (request: Parameters<FauxResponseFactory>[0]) => void): () => void {
  requestObservers.add(observer)
  return () => { requestObservers.delete(observer) }
}

/** 功能：暂停下一次 demo 模型响应，直到放行或 Pi 请求被中止。 */
export function holdNextDemoResponse(): { started: Promise<void>; release(): void } {
  if (nextGate) throw new Error('A demo response gate is already installed')
  let resolveStarted!: () => void
  let resolveReleased!: () => void
  const gate: ResponseGate = {
    started: new Promise<void>((resolve) => { resolveStarted = resolve }),
    resolveStarted: () => resolveStarted(),
    released: new Promise<void>((resolve) => { resolveReleased = resolve }),
    resolveReleased: () => resolveReleased(),
  }
  nextGate = gate
  return {
    started: gate.started,
    release() {
      if (nextGate === gate) nextGate = undefined
      gate.resolveReleased()
    },
  }
}

/** 在已安装的门前等待：请求到达即 resolve started，释放或中止后返回。 */
async function waitAtGate(signal: AbortSignal | undefined): Promise<void> {
  const gate = nextGate
  if (!gate) return
  nextGate = undefined
  gate.resolveStarted()
  if (signal?.aborted) return
  let onAbort: (() => void) | undefined
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([gate.released, aborted])
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

/** 取上下文中最后一条用户消息的文本（多模态取 text 分块拼接）。 */
function latestUserText(context: Parameters<FauxResponseFactory>[0]): string {
  const latest = [...context.messages].reverse().find((message) => message.role === 'user')
  if (!latest) return ''
  if (typeof latest.content === 'string') return latest.content
  return latest.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
}

/** HTTP 路由转入会话的结构化回答消息形状。 */
type DemoAnswerReply = { callId: string; answers: Array<{ id: string; selected: string[]; custom?: string }> }

/** 识别 HTTP 路由转入会话的结构化回答消息。 */
function parseAnswerReply(text: string): DemoAnswerReply | undefined {
  if (!text.includes('answer_to_pending_question')) return undefined
  const start = text.indexOf('{')
  if (start < 0) return undefined
  try {
    const parsed = JSON.parse(text.slice(start)) as Record<string, unknown>
    if (parsed.kind !== 'answer_to_pending_question' || typeof parsed.callId !== 'string' || !Array.isArray(parsed.answers)) return undefined
    const answers = parsed.answers.flatMap(value => {
      const answer = typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
      if (!answer || typeof answer.id !== 'string' || !Array.isArray(answer.selected)) return []
      return [{
        id: answer.id,
        selected: answer.selected.filter((item): item is string => typeof item === 'string'),
        ...(typeof answer.custom === 'string' && answer.custom.trim() ? { custom: answer.custom.trim() } : {}),
      }]
    })
    return answers.length ? { callId: parsed.callId, answers } : undefined
  } catch {
    return undefined
  }
}

/** 把回答整理成「- id: 选项（或已跳过）」的摘要行。 */
function answerSummary(reply: DemoAnswerReply): string {
  return reply.answers.map(answer => {
    const value = [...answer.selected, ...(answer.custom ? [answer.custom] : [])]
    return `- ${answer.id}: ${value.length ? value.join('、') : '已跳过'}`
  }).join('\n')
}

/** 回答路由转入的计划审阅决定；问题回答解析器会误读它，因此先行判断。 */
function parsePlanReviewReply(text: string): { approved: boolean; feedback?: string } | undefined {
  if (!text.includes('plan-review')) return undefined
  const start = text.indexOf('{')
  if (start < 0) return undefined
  try {
    const parsed = JSON.parse(text.slice(start)) as Record<string, unknown>
    if (parsed.interactionKind !== 'plan-review' || typeof parsed.approved !== 'boolean') return undefined
    const feedback = typeof parsed.feedback === 'string' ? parsed.feedback.trim() : ''
    return { approved: parsed.approved, ...(feedback === '' ? {} : { feedback }) }
  } catch {
    return undefined
  }
}

/** 识别取消路由转入的放弃消息；回答解析器看不到它（先行判断）。 */
function parseDismissedReply(text: string): { callId: string } | undefined {
  if (!text.includes('dismissed_pending_question')) return undefined
  const start = text.indexOf('{')
  if (start < 0) return undefined
  try {
    const parsed = JSON.parse(text.slice(start)) as Record<string, unknown>
    if (parsed.kind !== 'dismissed_pending_question' || typeof parsed.callId !== 'string') return undefined
    return { callId: parsed.callId }
  } catch {
    return undefined
  }
}

/** 演示模型首先提交的计划，以及收到修改要求后提交的修订版。 */const DEMO_PLAN = [
  '# 演示计划：分三步落地计划模式',
  '',
  '## 目标',
  '在演示会话里跑通「进入计划模式 → 提交计划 → 待审 → 批准方案」。',
  '',
  '## 步骤',
  '1. 只读调研现有问答交互协议与投影字段，不改动任何文件',
  '2. 用 exit_plan_mode 提交计划，等待用户在待审卡上确认',
  '3. 批准后关闭计划模式，按当前访问权限处理后续工作',
  '',
  '## 验证',
  '- 提交后待审卡出现，标题与正文完整',
  '- 批准后计划模式关闭；只读会话确认方案且不改文件，可写会话按获批方案实施',
].join('\n')

const DEMO_PLAN_REVISED = [
  '# 演示计划（修订）：补齐验证清单与回滚',
  '',
  '## 按反馈调整',
  '- 把验证步骤拆成可逐条核对的清单',
  '- 补上影响范围与回滚方式',
  '',
  '## 步骤',
  '1. 只读调研现有问答交互协议与投影字段，不改动任何文件',
  '2. 标注受影响的文件范围与回滚方式',
  '3. 用 exit_plan_mode 再次提交计划，等待用户确认',
  '',
  '## 验证',
  '- 待审卡显示修订后的标题与新增章节',
  '- 批准后计划模式自动关闭',
  '',
  '## 回滚',
  '- 只涉及会话文档字段，把 pi-web.plan 的 active 置回 false 即可',
].join('\n')

/** 队友提示词自带标记，使子会话的 faux 脚本直接回答而不是继续委派。 */
const TEAM_CHILD_MARKER = '[team-child]'
const TEAM_FOLLOWUP_MARKER = '[team-child-followup]'
const TEAM_SLOW_MARKER = '[team-child-slow]'
const DEMO_TEAM_ANSWER = '已完成：团队面板需要的字段与状态映射已核对，结论写在共享任务里。'
const DEMO_TEAM_FOLLOWUP_ANSWER = '进度：资料已整理完，正在等待实现任务解除依赖。'

/** 可中止的延时，保证关闭中的运行时不必等慢速演示成员等到结束。 */
async function demoDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

/** 一条工具结果的可见文本；用于回读已创建的任务 ID 等信息。 */
function toolResultText(message: { content: string | readonly { type: string; text?: string }[] }): string {
  if (typeof message.content === 'string') return message.content
  return message.content.flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n')
}

/** 压缩请求的确定性检查点，使压缩机制无需真实模型即可测试。 */
const DEMO_COMPACTION_SUMMARY = [
  '## Goal',
  'Complete the demo task in this conversation.',
  '',
  '## Constraints & Preferences',
  '- Preserve the demo workspace and its files.',
  '',
  '## Progress',
  '### Done',
  '- [x] Reviewed the conversation and its tool results.',
  '',
  '### In Progress',
  '- [ ] Continue from the retained tail.',
  '',
  '### Blocked',
  '- (none)',
  '',
  '## Key Decisions',
  '- **Keep the retained tail verbatim**: it carries the active work.',
  '',
  '## Next Steps',
  '1. Read the retained messages and continue the task.',
  '',
  '## Critical Context',
  '- Demo compaction checkpoint; exact paths and errors are in the retained tail.',
].join('\n')

/** 识别压缩请求并返回固定检查点；其余请求返回 undefined（落回主脚本）。 */
function demoCompactionResponse(context: Parameters<FauxResponseFactory>[0]) {
  const system = context.messages.filter(message => message.role === 'system').map(message => toolResultText(message)).join('\n')
  const lastUser = latestUserText(context)
  const isCompaction = system.includes('context compaction engine')
    || system.includes('上下文压缩引擎')
    || system.includes('context summarization assistant')
    || lastUser.includes('Write a checkpoint the next model will continue from')
    || lastUser.includes('编写供下一个模型继续工作的检查点')
  return isCompaction ? fauxAssistantMessage(fauxText(DEMO_COMPACTION_SUMMARY)) : undefined
}

/** `[subagent]` 脚本提交的固定委派，以及其子会话写回的答案。 */
const DEMO_SUBAGENT_CHILD_MARKER = '[subagent-child]'
const DEMO_SUBAGENT_TASK = `${DEMO_SUBAGENT_CHILD_MARKER} 归纳子智能体一期机制：子会话如何创建、答案如何取回、面板如何挂上去。`
/** `[subagent-bg]` 脚本提交的后台委派，以及结算轮次到达时携带的标记。 */
const DEMO_SUBAGENT_BG_MARKER = '[subagent-bg]'
const DEMO_SUBAGENT_BG_TASK = `${DEMO_SUBAGENT_CHILD_MARKER} 后台调研任务：总结 demo 会话继承语义。`
const DEMO_SUBAGENT_BG_LABEL = '后台机制归纳'
const DEMO_SUBAGENT_SETTLEMENT_MARKER = '[subagent-settlement]'
/** `[subagents]` 脚本提交的并行委派，用于检查一行色带的折叠。 */
const DEMO_PARALLEL_SUBAGENT_TASKS = [
  { task: `${DEMO_SUBAGENT_CHILD_MARKER} 写一篇关于春天的小作文，500 字左右。`, label: 'spring' },
  { task: `${DEMO_SUBAGENT_CHILD_MARKER} 写一篇关于城市清晨的小作文，500 字左右。`, label: 'city' },
  { task: `${DEMO_SUBAGENT_CHILD_MARKER} 写一篇关于一本书的小作文，500 字左右。`, label: 'book' },
]
const DEMO_SUBAGENT_ANSWER = [
  '子智能体一期机制小结：',
  '',
  '1. `subagent({ task, label })` 在 `api.commit` 里以 `ownership: { kind: \'task\', taskId: api.taskId }` 建子会话，子会话自动继承父会话的 agent 组合（工具、模型、工作目录）。',
  '2. 工具以稳定 `requestId` 提交任务并 `wait()`，再从子会话的 answer entry 取最后一条 assistant 文本作为本次调用的结果。',
  '3. UI 通过 `GET /api/conversations/:id/children` 读取子会话摘要，在会话头的计数触发器里展开、打开或停止。',
].join('\n')

/** 确定性的记忆提取脚本：写一个事实文件、更新一次索引，然后普通结束。 */
const DEMO_MEMORY_FACT_NAME = 'user-prefers-zh.md'
const DEMO_MEMORY_FACT = [
  '---',
  'name: user-prefers-zh',
  'description: 用户要求所有回答使用中文',
  'metadata:',
  '  type: feedback',
  '---',
  '',
  '用户要求所有回答使用中文。',
  '',
  '**Why:** 用户在演示对话中明确说明了偏好。',
  '**How to apply:** 直接用中文回答，不要先问语言。',
  '',
].join('\n')
const DEMO_MEMORY_DIRECT_FACT = [
  '---',
  'name: direct-write',
  'description: 主会话直接写入的记忆文件',
  'metadata:',
  '  type: project',
  '---',
  '',
  '主会话直接写入本条记忆，用来验证后台提取会被跳过。',
  '',
].join('\n')

/** 拼接全部系统消息正文与 sections，供脚本匹配提示词内容。 */
function systemTextOf(context: Parameters<FauxResponseFactory>[0]): string {
  return context.messages
    .filter(message => message.role === 'system')
    .flatMap((message) => {
      const sections = (message as { sections?: Record<string, string> }).sections
      return [
        typeof message.content === 'string' ? message.content : '',
        ...Object.values(sections ?? {}),
      ]
    })
    .join('\n')
}

/** 记忆根目录由记忆 section 声明；演示脚本从提示词里读取而不是猜测。 */
function demoMemoryRoot(context: Parameters<FauxResponseFactory>[0]): string | undefined {
  const match = /你在 `([^`]+)` 有一个基于文件的持久记忆/u.exec(systemTextOf(context))
  return match?.[1]
}

/** 记忆提取子代理的固定三步脚本：写事实文件 → 更新 MEMORY.md → 普通收尾。 */
function demoMemoryExtractionResponse(context: Parameters<FauxResponseFactory>[0]) {
  if (!latestUserText(context).includes('记忆提取子代理')) return undefined
  const root = demoMemoryRoot(context)
  if (root === undefined) return fauxAssistantMessage(fauxText('Nothing to save.'))
  const last = context.messages.at(-1)
  if (last?.role !== 'toolResult') {
    return fauxAssistantMessage(
      fauxToolCall('write', { path: join(root, DEMO_MEMORY_FACT_NAME), content: DEMO_MEMORY_FACT }, { id: `demo-memory-fact-${context.messages.length}` }),
      { stopReason: 'toolUse' },
    )
  }
  if (toolResultText(last).includes(DEMO_MEMORY_FACT_NAME)) {
    return fauxAssistantMessage(
      fauxToolCall('write', {
        path: join(root, 'MEMORY.md'),
        content: `- [用户偏好中文](${DEMO_MEMORY_FACT_NAME}) — 所有回答使用中文\n`,
      }, { id: `demo-memory-index-${context.messages.length}` }),
      { stopReason: 'toolUse' },
    )
  }
  return fauxAssistantMessage(fauxText('已保存。'))
}

/**
 * 功能：演示模型的完整脚本化响应工厂，按用户文本里的标记分发到固定剧本。
 * @param context faux 请求上下文（消息与当前工具集）
 * @param options 含中止信号，供门等待与延时中止
 * @returns 一条固定剧本的助手消息
 * 内部逻辑：先过观察者与响应门，再依次尝试技能/压缩/记忆提取子脚本；主脚本按
 * 标记（[plan]、[todo]、[team]、[subagent] 等）与「已收到的工具结果数」推进状态机。
 * 导出供 demo 脚本单元测试：用手工构造的记录断言各分支。
 */
export const scriptedResponse: FauxResponseFactory = async (context, options) => {
  for (const observer of requestObservers) observer(context)
  await waitAtGate(options?.signal)
  const skillResponse = skillsDemoResponse(context)
  if (skillResponse) return skillResponse
  const compactionResponse = demoCompactionResponse(context)
  if (compactionResponse) return compactionResponse
  const memoryExtractionResponse = demoMemoryExtractionResponse(context)
  if (memoryExtractionResponse) return memoryExtractionResponse
  const systemText = context.messages.filter(message => message.role === 'system').map(message => toolResultText(message)).join('\n')
  if (systemText.includes('生成简短标题')) {
    const raw = latestUserText(context)
    const match = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/u.exec(raw)
    let promptText = ''
    if (match?.[1] !== undefined) {
      try { promptText = JSON.parse(`"${match[1]}"`) as string } catch { promptText = match[1] }
    }
    const clean = promptText.replace(/\[[^\]]+\]\s*/gu, '').replace(/\s+/gu, ' ').trim()
    const title = clean.slice(0, 18) || '演示会话'
    return fauxAssistantMessage(fauxText(title))
  }
  let lastUserIndex = -1
  for (let index = context.messages.length - 1; index >= 0; index--) {
    if (context.messages[index].role === 'user') {
      lastUserIndex = index
      break
    }
  }
  const currentResults = context.messages.slice(lastUserIndex + 1).filter((message) => message.role === 'toolResult')
  const userText = latestUserText(context).trim()
  const toolNames = new Set(getCurrentTools(normalizeContext(context).messages).map(tool => tool.name))
  const routedCall = (name: string, args: NonNullable<Parameters<typeof fauxToolCall>[1]>, id: string) =>
    !toolNames.has(name) && toolNames.has('codemode')
      ? fauxToolCall('codemode', { code: `return await tools.${name}(${JSON.stringify(args)})` }, { id })
      : fauxToolCall(name, args, { id })
  const ensureDirectTools = (required: readonly string[], id: string) => {
    const missing = required.filter(name => !toolNames.has(name))
    if (missing.length === 0 || !toolNames.has('tool_search') || currentResults.some(message => message.toolName === 'tool_search')) return undefined
    return fauxAssistantMessage(
      fauxToolCall('tool_search', { query: missing.join(' '), limit: Math.max(8, missing.length + 2) }, { id }),
      { stopReason: 'toolUse' },
    )
  }
  if (userText.includes('[prompt-probe]')) return fauxAssistantMessage(fauxText('PROMPT_PROBE_OK'))
  if (userText.includes('[memory-write]')) {
    const root = currentResults.length === 0 ? demoMemoryRoot(context) : undefined
    if (root !== undefined) {
      return fauxAssistantMessage(
        fauxToolCall('write', { path: join(root, 'nested', 'direct-write.md'), content: DEMO_MEMORY_DIRECT_FACT }, { id: `demo-memory-direct-${context.messages.length}` }),
        { stopReason: 'toolUse' },
      )
    }
    return fauxAssistantMessage(fauxText('已直接写入记忆。'))
  }
  if (userText.includes('[memory-demo]')) {
    return fauxAssistantMessage(fauxText('好，后续都用中文回答。'))
  }
  // 无真实模型的工具实收验收：`[plugin-tool:<工具名>]` 调用一个已注册工具并回显其
  // 文本，从而端到端证明插件 MCP 工具可达。
  const pluginTool = /\[plugin-tool:([A-Za-z0-9_]+)\]/u.exec(userText)?.[1]
  if (pluginTool !== undefined) {
    if (currentResults.length === 0) {
      return fauxAssistantMessage(
        fauxToolCall(pluginTool, { text: 'hello' }, { id: `demo-plugin-tool-${context.messages.length}` }),
        { stopReason: 'toolUse' },
      )
    }
    return fauxAssistantMessage(fauxText(`插件工具返回：${toolResultText(currentResults.at(-1)!).trim()}`))
  }
  const planReply = parsePlanReviewReply(userText)
  const answerReply = planReply === undefined ? parseAnswerReply(userText) : undefined
  if (planReply?.approved) {
    if (userText.includes('This conversation remains read-only') || userText.includes('当前会话仍为只读')) {
      return fauxAssistantMessage(fauxText('计划已获批准，计划模式已关闭；当前会话仍为只读，未实施任何修改。实施需要具备写入权限的会话。'))
    }
    return fauxAssistantMessage([
      fauxThinking('用户已批准计划，计划模式已关闭，现在执行计划。'),
      fauxText([
        '计划已获批准，计划模式已关闭（顶部「计划」chip 会消失）。',
        '',
        '## 执行结果',
        '',
        '| 步骤 | 结果 |',
        '| --- | --- |',
        '| 只读调研 | 已核对交互协议与投影字段，未修改任何文件 |',
        '| 计划提交 | 两轮计划均已审阅，最终版本已批准 |',
        '| 验证 | 计划模式已关闭，可以开始实际改动 |',
        '',
        '演示执行完成。',
      ].join('\n')),
    ])
  }
  // 状态机审阅先于一般问答回答：收尾要点名被调整的行，这正是审阅门必须产生的形状。
  const statechartReply = answerReply !== undefined && answerReply.answers.some(answer => answer.id === 'sc-adjust' || answer.id === 'sc-missing')
    ? answerReply
    : undefined
  if (statechartReply) {
    return fauxAssistantMessage([
      fauxThinking('用户调整了转移表，按调整后的行收尾。'),
      fauxText(`已按你的选择更新状态机转移表：\n\n${answerSummary(statechartReply)}\n\n未勾选的行按原表执行；实现会逐行对照这张表，并为每一行落一条测试。`),
    ])
  }
  if (answerReply) {
    return fauxAssistantMessage([
      fauxThinking('用户通过问答卡片提交了回答，现在据此收尾。'),
      fauxText(`已收到你对问题 ${answerReply.callId} 的回答：\n\n${answerSummary(answerReply)}\n\n问答演示到此完成。`),
    ])
  }
  const dismissedReply = planReply === undefined && answerReply === undefined ? parseDismissedReply(userText) : undefined
  if (dismissedReply) {
    return fauxAssistantMessage([
      fauxThinking('用户放弃了这组问题，不再等待回答，本轮收尾。'),
      fauxText(`用户放弃了问题 ${dismissedReply.callId} 的整组问题（未提交回答）。我按放弃处理，不再等待，本轮到此结束。`),
    ])
  }
  if (userText.includes('[ask]')) {
    switch (currentResults.length) {
      case 0:
        // 引导语与提问调用共用一条消息，落定轮次因此把它折进工作组——
        // 这正是折叠头的文字预览需要点名的形状。
        return fauxAssistantMessage([
          fauxThinking('先把演示范围问清楚，再决定后续步骤。'),
          fauxText('先确认这次演示覆盖哪一层：选前端交互会重点看卡片与选项，选全链路会一直跑到收尾回复。\n\n补充要求可以留空，我会按默认顺序演示。'),
          fauxToolCall('ask_user_question', {
            questions: [
              {
                id: 'scope',
                header: '演示范围',
                question: '这次问答演示要覆盖哪一层？',
                options: [
                  { label: '前端交互 (Recommended)', description: '卡片、选项与只读摘要' },
                  { label: '后端接口', description: '校验与持久化' },
                  { label: '全链路', description: '从工具调用到收尾回复' },
                ],
              },
              {
                id: 'notes',
                question: '还有什么补充要求？（可跳过）',
              },
            ],
          }, { id: `demo-ask-${String(context.messages.length)}` }),
        ], { stopReason: 'toolUse' })
      default:
        return fauxAssistantMessage([
          fauxThinking('问题已经交给用户，回答会以消息形式到达。'),
          fauxText('问题已交给用户。回答后会以消息形式送达，我会据此继续或收尾。'),
        ])
    }
  }
  if (userText.includes('[statechart]')) {
    switch (currentResults.length) {
      case 0:
        return fauxAssistantMessage([
          fauxThinking('先加载内置 statechart skill，按它的方法穷举状态机。'),
          fauxToolCall('skill_load', { skill: 'builtin:statechart' }, { id: `demo-sc-load-${String(context.messages.length)}` }),
        ], { stopReason: 'toolUse' })
      case 1:
        // 审阅门的形状：回复里是矩阵 + 表格 + 图，待定行进表单。
        return fauxAssistantMessage([
          fauxThinking('按 skill 方法穷举「状态 × 事件」矩阵，把待定的转移行交给用户调整。'),
          fauxText([
            '## 播放卡状态机',
            '',
            '状态：`Idle` / `Playing` / `Paused`；事件：`play` / `pause` / `ended`。穷举如下：',
            '',
            '| 当前状态 | 事件 | 下一状态 | 动作 | 判定 |',
            '| --- | --- | --- | --- | --- |',
            '| Idle | play | Playing | 开始播放 | 合法 |',
            '| Idle | pause | Idle | — | 空操作（未在播放） |',
            '| Idle | ended | Idle | — | 禁止（结构性不可达） |',
            '| Playing | pause | Paused | 暂停并记录进度 | 合法 |',
            '| Playing | play | 待定 | 待定 | **待你调整** |',
            '| Playing | ended | Idle | 重置进度 | 合法 |',
            '| Paused | play | Playing | 从进度续播 | 合法 |',
            '| Paused | ended | Idle | 重置进度 | 合法 |',
            '',
            '不变式：`ended` 到达时状态必为 `Playing` 或 `Paused`；同一时刻只有一个状态。',
            '',
            '```mermaid',
            'stateDiagram-v2',
            '    [*] --> Idle',
            '    Idle --> Playing: play',
            '    Playing --> Paused: pause',
            '    Paused --> Playing: play',
            '    Playing --> Idle: ended',
            '    Paused --> Idle: ended',
            '```',
            '',
            '唯一待定的行是 `Playing × play`：忽略（保持播放）还是从头重播？请在下方表单勾选调整。',
          ].join('\n')),
          fauxToolCall('ask_user_question', {
            questions: [
              {
                id: 'sc-adjust',
                header: '转移行审阅',
                question: '勾选需要调整的转移行（可多选；其余按表执行）',
                multiSelect: true,
                options: [
                  { label: 'Playing × play 改为忽略', description: '重复点击不重置进度，保持播放' },
                  { label: 'Playing × play 改为从头重播', description: '重置进度并重新开始' },
                  { label: 'Idle × ended 改为合法', description: '允许 Idle 收到 ended，停留在 Idle' },
                ],
              },
              {
                id: 'sc-missing',
                question: '还有哪些场景要补进矩阵？（可跳过）',
              },
            ],
          }, { id: `demo-sc-ask-${String(context.messages.length)}` }),
        ], { stopReason: 'toolUse' })
      default:
        return fauxAssistantMessage([
          fauxThinking('问题已在用户手上，本轮不再推进。'),
          fauxText('转移表与审阅问题已交给用户，回答到达后按调整继续。'),
        ])
    }
  }
  if (userText.includes('[render-fixture]')) {
    const runToken = String(context.messages.length)
    switch (currentResults.length) {
      case 0:
        return fauxAssistantMessage(fauxToolCall('write', {
          path: 'render-fixture.md',
          content: '# Before\n\nA fixture paragraph with **bold** text.\n',
        }, { id: `fixture-write-${runToken}` }), { stopReason: 'toolUse' })
      case 1:
        return fauxAssistantMessage(fauxToolCall('edit', {
          path: 'render-fixture.md',
          edits: [{ oldText: 'Before', newText: 'After' }],
        }, { id: `fixture-edit-${runToken}` }), { stopReason: 'toolUse' })
      case 2:
        return fauxAssistantMessage(fauxToolCall('read', { path: 'render-fixture.md' }, { id: `fixture-read-${runToken}` }), { stopReason: 'toolUse' })
      case 3:
        return fauxAssistantMessage(fauxToolCall(SHELL_TOOL, {
          command: shellCommand(
            'printf "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/z0sAAAAASUVORK5CYII=" | base64 -d > render-fixture.png',
            "[IO.File]::WriteAllBytes('render-fixture.png', [Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/z0sAAAAASUVORK5CYII='))",
          ),
        }, { id: `fixture-image-${runToken}` }), { stopReason: 'toolUse' })
      case 4:
        return fauxAssistantMessage(fauxToolCall('read', { path: 'render-fixture.png' }, { id: `fixture-image-read-${runToken}` }), { stopReason: 'toolUse' })
      default:
        return fauxAssistantMessage([
          fauxThinking('演示按固定步骤写入、编辑、读取并检查了一张图片。'),
          fauxText('# Render fixture\n\nA paragraph with **bold**, *italic*, `inline code`, and a [citation](https://example.test/source).\n\n## List\n\n- First item\n- Second item\n\n| Surface | Result |\n| --- | --- |\n| Markdown | rendered |\n| Table | aligned |\n\n```ts\nconst rendered = true\n```\n\n$$\nx^2 + y^2 = z^2\n$$\n\nThe image output appears in the successful `read` tool result above.'),
        ])
    }
  }
  if (userText.includes('[doc-fixture]')) {
    return fauxAssistantMessage([
      fauxThinking('按文档排版输出一份结论。'),
      fauxText([
        '## 核心美学原则',
        '',
        '```doc',
        'type: cards',
        'items:',
        '  - icon: text',
        '    title: 字重对比',
        '    body: 标题更重，正文更轻，层级靠对比而不是装饰。',
        '    bullets:',
        '      - 标题 Semibold',
        '      - 正文 Regular',
        '  - icon: space',
        '    title: 极致留白',
        '    body: 间距大于 1.5 倍，让内容自己分组。',
        '  - icon: color',
        '    title: 克制色彩',
        '    body: 主色只用一种，点缀色不超过 10%。',
        '```',
        '',
        '## 黄金提示词模板',
        '',
        '1. **基础视觉调性**',
        '   - 字体使用 Inter 搭配 Noto Sans SC。',
        '   - 主色使用赤陶橙 #C8553D。',
        '2. **排版与呼吸感**',
        '   - 字号阶梯 700 / 600 / 400，间距取 4 的倍数。',
        '3. **组件形态**',
        '   - 圆角 16px，边框 #E8E2D9。',
        '',
        '## 实战案例',
        '',
        '```doc',
        'type: compare',
        'left:',
        '  badge: cross',
        '  title: 普通 Prompt',
        '  subtitle: 容易显平庸',
        '  bullets:',
        '    - 泛泛描述风格',
        '    - 缺少细节约束',
        '  footer: 结果：信息密集，缺乏呼吸。',
        'right:',
        '  badge: check',
        '  title: 高级感 Prompt',
        '  subtitle: 有质感',
        '  bullets:',
        '    - 明确色彩与字重',
        '    - 给出可执行数值',
        '  footer: 结果：留白充足，层级清晰。',
        '```',
        '',
        '```doc',
        'type: note',
        'icon: bulb',
        'title: 进阶小技巧',
        'body: 截图反推配色，再把色值写进提示词。',
        'label: 提示',
        '```',
      ].join('\n')),
    ])
  }
  if (userText.includes('[doc-json-fixture]')) {
    return fauxAssistantMessage([
      fauxThinking('按结构化输出返回 JSON 载荷。'),
      fauxText([
        '## 结构化输出',
        '',
        '```doc',
        '{"type":"cards","items":[{"icon":"shield","title":"JSON 载荷","body":"围栏里是 JSON 对象，渲染层先按 JSON 解析。","bullets":["字段与 YAML 契约一致","解析失败退回 YAML"]},{"icon":"check","title":"三层兜底","body":"JSON → YAML → 原文。","bullets":["JSON 解析","YAML 修复链","原文兜底"]}]}',
        '```',
        '',
        '```doc',
        '{"type":"checks","items":[{"status":"pass","label":"JSON 解析","detail":"`JSON.parse` 成功"},{"status":"pass","label":"渲染","detail":"卡片与清单都正常"}]}',
        '```',
      ].join('\n')),
    ])
  }
  if (userText.includes('[doc-broken-fixture]')) {
    return fauxAssistantMessage([
      fauxThinking('故意写坏两个块，验证第三层兜底。'),
      fauxText([
        '## 兜底验证',
        '',
        '下面两块都写坏了：第一块结构不合法，第二块 JSON 被截断。',
        '',
        '```doc',
        'type: cards',
        'items: 42',
        '```',
        '',
        '```doc',
        '{"type":"cards","items":[{"icon":"text","title":"半截"',
        '```',
      ].join('\n')),
    ])
  }
  if (userText.includes('[codemode]')) {
    const codemodeResults = currentResults.filter((message) => message.toolName === 'codemode')
    if (codemodeResults.length === 0) {
      return fauxAssistantMessage(fauxToolCall('codemode', {
        code: `const result = await tools.${SHELL_TOOL}({ command: ${JSON.stringify(shellCommand('printf codemode-ok', 'Write-Output codemode-ok'))} })\nreturn result.output`,
      }, { id: `demo-codemode-${String(context.messages.length)}` }), { stopReason: 'toolUse' })
    }
    const latest = codemodeResults[codemodeResults.length - 1]
    const output = Array.isArray(latest.content)
      ? latest.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n')
      : ''
    return fauxAssistantMessage([
      fauxThinking(`脚本已在 QuickJS 沙箱里调用 ${SHELL_TOOL} 并取回输出。`),
      fauxText(`codemode 演示完成。脚本输出：\n\n${output.includes('codemode-ok') ? 'codemode-ok' : output}`),
    ])
  }
  if (userText.includes('[direct-tool]')) {
    // `codemode.mode: only` 时 Pi 只给模型 `codemode`，直接 shell 调用会被拒绝；
    // `on` 时则是普通工具调用。运行时测试两种都覆盖。
    const shellResults = currentResults.filter((message) => message.toolName === SHELL_TOOL)
    if (shellResults.length === 0) {
      return fauxAssistantMessage(fauxToolCall(SHELL_TOOL, { command: shellCommand('printf direct-ok', 'Write-Output direct-ok') },
        { id: `demo-direct-${String(context.messages.length)}` }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage([
      fauxThinking('直接工具调用已被处理，本轮结束。'),
      fauxText('直接工具调用演示完成。'),
    ])
  }
  if (userText.includes('[wetrack-analysis:')) {
    const loadWetrack = ensureDirectTools(['wetrack_analysis_get', 'wetrack_analysis_save'], `demo-wetrack-search-${context.messages.length}`)
    if (loadWetrack) return loadWetrack
    const defectNumber = /\[wetrack-analysis:(DTS\d+)\]/u.exec(userText)?.[1] ?? 'DTS000000001'
    const saved = currentResults.some(message => message.toolName === 'wetrack_analysis_save' && !message.isError)
    if (!saved) {
      const previous = currentResults.findLast(message => message.toolName === 'wetrack_analysis_get' && !message.isError)
      if (!previous) {
        return fauxAssistantMessage(fauxToolCall('wetrack_analysis_get', { defectNumber }, { id: `demo-wetrack-get-${context.messages.length}` }), { stopReason: 'toolUse' })
      }
      const evidence = currentResults.some(message => message.toolName === 'read' && !message.isError)
      if (evidence) {
        return fauxAssistantMessage(fauxToolCall('wetrack_analysis_save', {
          defectNumber, status: 'analyzed', title: `${defectNumber} 代码分析`, summary: '已核对代码证据',
          expectedRevision: Number(/revision:\s*(\d+)/u.exec(toolResultText(previous))?.[1] ?? 0),
          markdown: `## 根因\n\n已结合代码定位 ${defectNumber}。\n\n## 证据\n\n[demo.ts:1](demo.ts#L1)`,
        }, { id: `demo-wetrack-save-${context.messages.length}` }), { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage(fauxToolCall('read', { path: 'demo.ts' }, { id: `demo-wetrack-read-${context.messages.length}` }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage(fauxText(`已保存 ${defectNumber} 的代码分析。`))
  }
  const completedTools = new Set(currentResults.map((message) => message.toolName))
  const runToken = String(context.messages.length)
  const planSubmissions = context.messages.filter((message) => message.role === 'toolResult' && message.toolName === 'exit_plan_mode' && !message.isError).length
  const beforeThisTurn = context.messages.slice(0, lastUserIndex)
  const lastResult = [...beforeThisTurn].reverse().find((message) => message.role === 'toolResult')
  // 被拒绝的调用什么都没提交，因此只有成功的那次会留下一个待审计划。
  const planAwaitingReview = lastResult?.toolName === 'exit_plan_mode' && !lastResult.isError
  const submittedThisTurn = currentResults.some((message) => message.toolName === 'exit_plan_mode')
  if (userText.includes('[plan]') || planReply !== undefined || planAwaitingReview) {
    if (submittedThisTurn) {
      const refused = [...currentResults].reverse().find((message) => message.toolName === 'exit_plan_mode')?.isError === true
      const entered = currentResults.some((message) => message.toolName === 'enter_plan_mode' && !message.isError)
      if (refused && !entered) {
        // 对齐 ZCode 的 EnterPlanMode：模型自己切进计划模式，而不是让用户拨输入框的开关。
        return fauxAssistantMessage(fauxToolCall('enter_plan_mode', {}, { id: `demo-plan-enter-${runToken}` }), { stopReason: 'toolUse' })
      }
      if (refused) {
        return fauxAssistantMessage(fauxToolCall('exit_plan_mode', { plan: DEMO_PLAN }, { id: `demo-plan-retry-${runToken}` }), { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([
        fauxThinking('计划已提交待审，等待用户在待审卡上确认。'),
        fauxText(planSubmissions >= 2
          ? '已按你的反馈把修订后的计划再次提交（第 2 轮）。请在待审卡上选择是否批准，或提供修改意见。'
          : '计划已提交待审。请在待审卡上选择是否批准，或提供修改意见；批准不改变当前访问权限。'),
      ])
    }
    if (planSubmissions >= 2) {
      return fauxAssistantMessage([
        fauxThinking('两轮计划都已提交待审，不再自动提交。'),
        fauxText('两轮计划都已提交待审，我不会再自动提交。请在待审卡上选择是否批准，或直接告诉我具体要调整哪一部分。'),
      ])
    }
    const revised = planSubmissions >= 1
    return fauxAssistantMessage([
      fauxThinking(revised
        ? `收到反馈（${planReply?.feedback ?? userText.slice(0, 60)}），修订计划后再次提交。`
        : '计划模式已开启：先只读调研，再把计划写成 Markdown 提交待审。'),
      fauxToolCall('exit_plan_mode', { plan: revised ? DEMO_PLAN_REVISED : DEMO_PLAN }, { id: `demo-plan-${revised ? 'b' : 'a'}-${runToken}` }),
    ], { stopReason: 'toolUse' })
  }
  if (userText.includes('[todo]')) {
    switch (currentResults.length) {
      case 0:
        return fauxAssistantMessage(fauxToolCall('todo_write', {
          todos: [
            { content: 'Draft the migration plan', status: 'in_progress' },
            { content: 'Update the copied fixtures', status: 'pending' },
            { content: 'Run the verification pass', status: 'pending' },
          ],
        }, { id: `demo-todo-a-${runToken}` }), { stopReason: 'toolUse' })
      case 1:
        return fauxAssistantMessage(fauxToolCall('todo_write', {
          todos: [
            { content: 'Draft the migration plan', status: 'completed' },
            { content: 'Update the copied fixtures', status: 'completed' },
            { content: 'Run the verification pass', status: 'in_progress' },
            { content: 'Hand the list back', status: 'pending' },
          ],
        }, { id: `demo-todo-b-${runToken}` }), { stopReason: 'toolUse' })
      default:
        return fauxAssistantMessage([
          fauxThinking('任务清单已经过两次写入，最后一条在进行中。'),
          fauxText('任务清单已更新：前两项完成，验证正在进行，最后一项待处理。'),
        ])
    }
  }
  if (userText.includes('[goal]')) {
    const loadGoal = ensureDirectTools(['create_goal', 'get_goal', 'update_goal'], `demo-goal-search-${runToken}`)
    if (loadGoal) return loadGoal
    const goalResults = currentResults.filter(message => message.toolName !== 'tool_search')
    switch (goalResults.length) {
      case 0:
        return fauxAssistantMessage(fauxToolCall('create_goal', {
          objective: '完成演示迁移：核对清单、跑通验证并汇报结果',
          max_goal_rounds: 3,
        }, { id: `demo-goal-a-${runToken}` }), { stopReason: 'toolUse' })
      case 1:
        return fauxAssistantMessage(fauxToolCall('get_goal', {}, { id: `demo-goal-b-${runToken}` }), { stopReason: 'toolUse' })
      default:
        return fauxAssistantMessage([
          fauxThinking('目标已建立，先汇报本轮进度。'),
          fauxText('目标已建立（轮次上限 3）。本轮完成了清单核对与验证；若仍有未完成项，自动续跑轮次会继续推进，直到目标完成或达到上限。'),
        ])
    }
  }
  if (userText.startsWith('[goal ')) {
    return fauxAssistantMessage([
      fauxThinking('收到目标续跑轮次，继续推进目标。'),
      fauxText('继续推进目标：本轮核对了剩余条目并汇总了结果。仍有未完成项就等下一条续跑轮次；达到轮次上限后自动续跑停止，由用户决定下一步。'),
    ])
  }
  // 队友自己的标记：被创建的成员用文本回答，而不是扮演 Lead。
  if (userText.includes(TEAM_SLOW_MARKER)) {
    await demoDelay(12_000, options?.signal)
    return fauxAssistantMessage([
      fauxThinking('缓慢的团队成员终于完成。'),
      fauxText('慢速成员完成：等待结束，结果已写入共享任务。'),
    ])
  }
  if (userText.includes(TEAM_FOLLOWUP_MARKER)) {
    return fauxAssistantMessage([
      fauxThinking('收到 Lead 的进度询问。'),
      fauxText(DEMO_TEAM_FOLLOWUP_ANSWER),
    ])
  }
  if (userText.includes(TEAM_CHILD_MARKER)) {
    return fauxAssistantMessage([
      fauxThinking('收到团队委派，给出简短结论。'),
      fauxText(DEMO_TEAM_ANSWER),
    ])
  }
  const teamResults = currentResults.filter((message) => message.role === 'toolResult')
  const teamCount = (name: string): number => teamResults.filter((message) => message.toolName === name).length
  if (userText.includes('[team-message]')) {
    const loadTeam = ensureDirectTools(['spawn_teammate', 'send_message', 'list_agents'], `demo-team-msg-search-${runToken}`)
    if (loadTeam) return loadTeam
    if (teamCount('spawn_teammate') === 0) {
      return fauxAssistantMessage(fauxToolCall('spawn_teammate', {
        name: 'helper',
        description: '进度助手',
        prompt: `${TEAM_CHILD_MARKER} 先整理资料，等待 Lead 的进度询问。`,
        context: 'fresh',
      }, { id: `demo-team-msg-spawn-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('send_message') === 0) {
      return fauxAssistantMessage(fauxToolCall('send_message', {
        target: 'helper',
        message: `${TEAM_FOLLOWUP_MARKER} 请汇报当前进度。`,
      }, { id: `demo-team-msg-send-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('list_agents') === 0) {
      return fauxAssistantMessage(fauxToolCall('list_agents', {}, { id: `demo-team-msg-list-${runToken}` }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage([
      fauxThinking('消息已投递，成员状态已列出。'),
      fauxText('已给 helper 投递进度询问，并重新列出成员状态；投递成功不代表对方已处理。'),
    ])
  }
  if (userText.includes('[team-task]')) {
    const loadTeam = ensureDirectTools(['team_task_create', 'team_task_update'], `demo-team-task-search-${runToken}`)
    if (loadTeam) return loadTeam
    const createResult = teamResults.find((message) => message.toolName === 'team_task_create' && !message.isError)
    const taskId = /"id": "(task-\d+)"/u.exec(createResult === undefined ? '' : toolResultText(createResult))?.[1] ?? 'task-1'
    if (teamCount('team_task_create') === 0) {
      return fauxAssistantMessage(fauxToolCall('team_task_create', {
        subject: '整理演示数据',
        description: '把演示数据整理成共享任务需要的形状。',
        write_scopes: ['src/server'],
      }, { id: `demo-team-task-create-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('team_task_update') === 0) {
      return fauxAssistantMessage(fauxToolCall('team_task_update', {
        task_id: taskId, expected_revision: 1, action: 'claim',
      }, { id: `demo-team-task-claim-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('team_task_update') === 1) {
      // 故意用过期的 revision：claim 已把版本提交到 2，所以这次 release 会被拒绝。
      return fauxAssistantMessage(fauxToolCall('team_task_update', {
        task_id: taskId, expected_revision: 1, action: 'release',
      }, { id: `demo-team-task-stale-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('team_task_update') === 2) {
      return fauxAssistantMessage(fauxToolCall('team_task_update', {
        task_id: taskId, expected_revision: 2, action: 'complete',
      }, { id: `demo-team-task-complete-${runToken}` }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage([
      fauxThinking('任务已经 claim、完成，并验证了陈旧 revision 会被拒绝。'),
      fauxText('共享任务已从 pending 经 claim 进入 in_progress，再用当前 revision 完成；陈旧 revision 的那次调用被拒绝。'),
    ])
  }
  if (userText.includes('[team-wait-timeout]')) {
    const loadTeam = ensureDirectTools(['spawn_teammate', 'wait_agent'], `demo-team-timeout-search-${runToken}`)
    if (loadTeam) return loadTeam
    if (teamCount('spawn_teammate') === 0) {
      return fauxAssistantMessage(fauxToolCall('spawn_teammate', {
        name: 'slow-worker',
        description: '慢速成员',
        prompt: `${TEAM_SLOW_MARKER} 故意等待 12 秒再完成。`,
        context: 'fresh',
      }, { id: `demo-team-timeout-spawn-${runToken}` }), { stopReason: 'toolUse' })
    }
    // 先做 1 秒真实工作，让新成员的轮次在等待开始前处于运行中。
    if (teamCount(SHELL_TOOL) === 0) {
      return fauxAssistantMessage(fauxToolCall(SHELL_TOOL, { command: shellCommand('sleep 1', 'Start-Sleep -Seconds 1') }, { id: `demo-team-timeout-sleep-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('wait_agent') === 0) {
      return fauxAssistantMessage(fauxToolCall('wait_agent', { timeout_ms: 10_000 }, { id: `demo-team-timeout-wait-${runToken}` }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage([
      fauxThinking('有界等待到期，slow-worker 仍未完成。'),
      fauxText('等待超时：slow-worker 仍在运行，wait_agent 到时返回 timedOut=true；需要时重新 list_agents 再等。'),
    ])
  }
  if (userText.includes('[team-wait]')) {
    const loadTeam = ensureDirectTools(['wait_agent'], `demo-team-wait-search-${runToken}`)
    if (loadTeam) return loadTeam
    if (teamCount('wait_agent') === 0) {
      return fauxAssistantMessage(fauxToolCall('wait_agent', { timeout_ms: 10_000 }, { id: `demo-team-wait-${runToken}` }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage([
      fauxThinking('没有活跃同伴，wait_agent 立即返回 noProgress。'),
      fauxText('当前没有运行中的成员，wait_agent 立即返回 no-active-peer；应先 list_agents，再用 send_message 唤醒需要的成员。'),
    ])
  }
  if (userText.includes('[team-replay]')) {
    const loadTeam = ensureDirectTools(['spawn_teammate'], `demo-team-replay-search-${runToken}`)
    if (loadTeam) return loadTeam
    // 一次运行里同名同提示调用两次：第二次走重放路径，必须复用第一次创建的
    // 成员，而不是再开一个子会话。
    if (teamCount('spawn_teammate') < 2) {
      return fauxAssistantMessage(fauxToolCall('spawn_teammate', {
        name: 'replayed',
        description: '重放成员',
        prompt: `${TEAM_CHILD_MARKER} 这是一次可重放的创建。`,
        context: 'fresh',
      }, { id: `demo-team-replay-spawn-${teamCount('spawn_teammate')}-${runToken}` }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage([
      fauxThinking('同名成员已存在，复用同一子会话。'),
      fauxText('已复用同名成员的子会话。'),
    ])
  }
  if (userText.includes('[team-fork]')) {
    const loadTeam = ensureDirectTools(['spawn_teammate'], `demo-team-fork-search-${runToken}`)
    if (loadTeam) return loadTeam
    // spawn 前先做一轮在途工具调用，测试由此证明 fork 种子停在上一个已完成轮次，
    // 而不是复制本轮的半成品。
    if (teamCount(SHELL_TOOL) === 0) {
      return fauxAssistantMessage(fauxToolCall(SHELL_TOOL, { command: shellCommand('echo inflight-turn', 'Write-Output inflight-turn') }, { id: `demo-team-fork-bash-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('spawn_teammate') === 0) {
      return fauxAssistantMessage(fauxToolCall('spawn_teammate', {
        name: 'forker',
        description: '继承成员',
        prompt: `${TEAM_CHILD_MARKER} 汇报你在上下文里看到的上一轮内容。`,
        context: 'fork',
      }, { id: `demo-team-fork-a-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('spawn_teammate') === 1) {
      return fauxAssistantMessage(fauxToolCall('spawn_teammate', {
        name: 'fresher',
        description: '全新成员',
        prompt: `${TEAM_CHILD_MARKER} 汇报你在上下文里看到的上一轮内容。`,
        context: 'fresh',
      }, { id: `demo-team-fork-b-${runToken}` }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage([
      fauxThinking('继承成员与全新成员都已创建，可以对比两者的上下文。'),
      fauxText('已创建两个成员：`forker`（继承上一轮）与 `fresher`（全新上下文）。'),
    ])
  }
  if (userText.includes('[team]')) {
    const loadTeam = ensureDirectTools(['spawn_teammate', 'team_task_create', 'list_agents'], `demo-team-search-${runToken}`)
    if (loadTeam) return loadTeam
    const spawns = teamCount('spawn_teammate')
    if (spawns === 0) {
      return fauxAssistantMessage(fauxToolCall('spawn_teammate', {
        name: 'researcher',
        description: '资料调研',
        prompt: `${TEAM_CHILD_MARKER} 调研团队面板的成员与任务字段，给出三条结论。`,
        context: 'fresh',
      }, { id: `demo-team-spawn-a-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (spawns === 1) {
      return fauxAssistantMessage(fauxToolCall('spawn_teammate', {
        name: 'writer',
        description: '面板实现',
        prompt: `${TEAM_CHILD_MARKER} 等资料调研完成后实现团队面板。`,
        context: 'fresh',
      }, { id: `demo-team-spawn-b-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('team_task_create') === 0) {
      return fauxAssistantMessage(fauxToolCall('team_task_create', {
        subject: '调研团队面板',
        description: '核对成员状态与共享任务字段，输出实现清单。',
        write_scopes: ['src/web'],
      }, { id: `demo-team-task-a-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('team_task_create') === 1) {
      return fauxAssistantMessage(fauxToolCall('team_task_create', {
        subject: '实现 TeamPanel',
        description: '按 DSH 面板实现成员区与共享任务区。',
        blocked_by: ['task-1'],
        write_scopes: ['src/web/TeamPanel.tsx'],
      }, { id: `demo-team-task-b-${runToken}` }), { stopReason: 'toolUse' })
    }
    if (teamCount('list_agents') === 0) {
      return fauxAssistantMessage(fauxToolCall('list_agents', {}, { id: `demo-team-list-${runToken}` }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage([
      fauxThinking('团队成员和共享任务都已就绪。'),
      fauxText([
        '智能体团队已组建完成：',
        '',
        '- `researcher` 与 `writer` 两名成员已创建（fresh，各自独立子会话）',
        '- 共享任务 `task-1` 可开始，`task-2` 被 `task-1` 阻塞',
        '- 会话头右上角的「智能体团队」可以展开成员与共享任务、打开成员会话',
      ].join('\n')),
    ])
  }
  // `[subagent-bg]` 脚本：提交后台委派，spawn 回执一落地就收尾——要点正是不等子会话。
  if (userText.includes(DEMO_SUBAGENT_BG_MARKER)) {
    if (currentResults.length === 0) {
      return fauxAssistantMessage(fauxToolCall(SUBAGENT_TOOL, {
        task: DEMO_SUBAGENT_BG_TASK,
        label: DEMO_SUBAGENT_BG_LABEL,
        run_in_background: true,
      }, { id: `demo-subagent-bg-${runToken}` }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage([
      fauxThinking('任务已转后台运行，本轮立即收尾，不空等结果。'),
      fauxText('已把调研任务交给后台子智能体：本轮到此结束，不等它跑完；它完成后会以一条结算消息开启下一轮。'),
    ])
  }
  // 结算通知作为父会话后来的用户消息到达。先于全部委派脚本检查：结算正文引用了
  // 子会话的回答，其中的「子智能体」措辞绝不能落进委派分支。
  if (userText.includes(DEMO_SUBAGENT_SETTLEMENT_MARKER)) {
    return fauxAssistantMessage([
      fauxThinking('后台子智能体的结算通知已到，据此收尾。'),
      fauxText([
        `后台子智能体「${DEMO_SUBAGENT_BG_LABEL}」已完成，结论随结算一起送达。`,
        '结算通知是完成后注入本轮的后续消息，不是上一轮的等待结果——上一轮提交任务后立即收尾，没有空等。',
      ].join('\n')),
    ])
  }
  // 子会话自己的标记：被委派的任务用文本回答，而不是再次委派。
  if (userText.includes(DEMO_SUBAGENT_CHILD_MARKER)) {
    if (userText.includes('[child-read]')) {
      if (currentResults.length === 0) {
        return fauxAssistantMessage(routedCall('read', { path: 'probe.txt' }, `demo-child-read-${runToken}`), { stopReason: 'toolUse' })
      }
      const result = currentResults.at(-1)!
      return fauxAssistantMessage(fauxText(result.isError ? 'CHILD_READ_FAILED' : `CHILD_READ_OK: ${toolResultText(result)}`))
    }
    return fauxAssistantMessage([
      fauxThinking('子会话收到委派任务，先给出结论。'),
      fauxText(DEMO_SUBAGENT_ANSWER),
    ])
  }
  if (userText.includes('[subagents]')) {
    if (currentResults.length < DEMO_PARALLEL_SUBAGENT_TASKS.length) {
      return fauxAssistantMessage([
        fauxThinking('开三个子智能体并行写作，用一行色块观察它们的运行状态。'),
        ...DEMO_PARALLEL_SUBAGENT_TASKS.map((entry, index) => fauxToolCall(SUBAGENT_TOOL, {
          task: entry.task,
          label: entry.label,
        }, { id: `demo-subagents-${runToken}-${index}` })),
      ], { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage([
      fauxThinking('三个子智能体都已交稿。'),
      fauxText([
        '三个子智能体已并行完成：',
        '',
        '- 本轮的三次 `subagent` 调用在输入流里收成一行，每个子智能体一个颜色',
        '- 运行中显示转圈与已用时，完成后显示 tokens，失败会标红',
        '- 点任意一个色块可以打开它的完整子会话，再用会话头的面包屑回到父会话',
      ].join('\n')),
    ])
  }
  if (userText.includes('[subagent]') || userText.includes('[subagent-explore]') || userText.includes('[subagent-model]') || userText.includes('[subagent-bad-model]')) {
    if (currentResults.length === 0) {
      return fauxAssistantMessage(routedCall(SUBAGENT_TOOL, {
        task: `${DEMO_SUBAGENT_TASK}${userText.includes('[child-read]') ? ' [child-read]' : ''}`,
        label: '机制归纳',
        ...(userText.includes('[subagent-explore]') ? { agent_type: 'Explore' as const } : {}),
        ...(userText.includes('[subagent-model]') ? { model: DEMO_MODEL } : {}),
        ...(userText.includes('[subagent-bad-model]') ? { model: { provider: 'missing-provider', modelId: 'missing-model' } } : {}),
      }, `demo-subagent-${runToken}`), { stopReason: 'toolUse' })
    }
    const failed = [...currentResults].reverse().find((message) => message.toolName === SUBAGENT_TOOL || message.toolName === 'codemode')?.isError === true
    return fauxAssistantMessage([
      fauxThinking(failed ? '子智能体调用被拒绝，本轮收尾。' : '子智能体已返回结论，据此收尾。'),
      fauxText(failed
        ? '子智能体调用被拒绝：所选模型没有通过校验，本轮到此结束。'
        : [
            '子智能体已完成委派任务并返回结论：',
            '',
            '- 子会话由 `subagent` 工具创建，继承父会话的工具、模型与工作目录',
            '- 工具在前台等待子会话的回答，并把答案作为本次调用的结果返回',
            '- 会话头右上角的「1 个子智能体」可以展开它、打开完整执行记录或停止运行',
          ].join('\n')),
    ])
  }
  if (!completedTools.has('write')) {
    return fauxAssistantMessage([
      fauxThinking(`先写入目标文件，再用 read 和 ${SHELL_LABEL} 交叉核对。`),
      fauxToolCall('write', { path: 'hello.txt', content: 'Hello from Pi Durable Web.\n' }, { id: `demo-write-${runToken}` }),
    ], { stopReason: 'toolUse' })
  }
  if (!completedTools.has('read')) {
    return fauxAssistantMessage(fauxToolCall('read', { path: 'hello.txt' }, { id: `demo-read-${runToken}` }), { stopReason: 'toolUse' })
  }
  if (!completedTools.has(SHELL_TOOL)) {
    return fauxAssistantMessage(fauxToolCall(SHELL_TOOL, { command: shellCommand('cat hello.txt', 'Get-Content hello.txt') }, { id: `demo-bash-${runToken}` }), { stopReason: 'toolUse' })
  }
  return fauxAssistantMessage([
    fauxThinking(`文件已经通过 write、read 和 ${SHELL_LABEL} 三种工具操作核对。`),
    fauxText(`已完成“${userText || '演示任务'}”。\n\n| 检查方式 | 结果 |\n| --- | --- |\n| write | 文件已创建 |\n| read | 内容可读取 |\n| ${SHELL_TOOL} | 内容已在 shell 中核对 |\n\n文件内容：\n\n\`\`\`text\nHello from Pi Durable Web.\n\`\`\``),
  ])
}

/**
 * 功能：构建显式的确定性演示模型运行时。
 * @param modelsOverride 可选的模型集合覆盖（把演示 Provider 装进指定集合）
 * @returns 全部方法走固定剧本的 RuntimeModels
 * 内部逻辑：faux Provider 预装 512 次同一脚本化响应；保存/删除/测试/发现按演示
 * 语义报错（不保存、不可删、不发真实请求）。生产永不回退到此实现。
 */
export function createDemoModelRuntime(modelsOverride?: RuntimeModels['models']): RuntimeModels {
  const faux = fauxProvider({
    provider: DEMO_MODEL.provider,
    models: [{ id: DEMO_MODEL.modelId, name: '演示模型（不调用真实模型）', reasoning: true, input: ['text', 'image'] }],
    tokenSize: { min: 4, max: 8 },
  })
  faux.setResponses(Array.from({ length: 512 }, () => scriptedResponse))
  const models = modelsOverride ?? createModels()
  models.setProvider(faux.provider)
  return {
    models,
    defaultModel: DEMO_MODEL,
    defaultThinkingLevel: 'medium',
    async saveProvider(_input: ProviderInput) {
      throw new Error('演示模式不保存 Provider 配置')
    },
    async provider(id): Promise<ProviderConfigSummary> {
      if (id !== DEMO_MODEL.provider) throw new RuntimeError('NOT_FOUND', 'Provider 不存在')
      return {
        id,
        name: '演示模型（不调用真实模型）',
        source: 'builtin',
        configured: true,
        credentialConfigured: true,
        custom: false,
        api: 'openai-completions',
        models: [{ id: DEMO_MODEL.modelId, name: '演示模型（不调用真实模型）', reasoning: true, contextWindow: 128_000, input: ['text', 'image'] }],
      }
    },
    async deleteProvider(id) {
      if (id !== DEMO_MODEL.provider) throw new RuntimeError('NOT_FOUND', 'Provider 不存在')
      throw new RuntimeError('UNSUPPORTED', '演示 Provider 不可删除')
    },
    async testProvider(id, modelId): Promise<ProviderTestResult> {
      if (id !== DEMO_MODEL.provider || (modelId !== undefined && modelId !== DEMO_MODEL.modelId)) throw new RuntimeError('NOT_FOUND', 'Provider 或模型不存在')
      return { providerId: id, modelId: DEMO_MODEL.modelId, status: 'failed', checkedAt: Date.now(), message: '演示模式不会发送真实 Provider 请求' }
    },
    async discover(id): Promise<{ models: Array<{ id: string; name: string }> }> {
      if (id !== DEMO_MODEL.provider) throw new RuntimeError('NOT_FOUND', 'Provider 不存在')
      throw new RuntimeError('UNSUPPORTED', '演示模式不会访问真实 Provider 接口')
    },
    async catalog(): Promise<ModelCatalog> {
      return {
        models: [{
          ...DEMO_MODEL,
          name: '演示模型（不调用真实模型）',
          reasoning: true,
          available: true,
          contextWindow: 128_000,
          thinkingLevels: [...THINKING_LEVELS],
        }],
        providers: [{ id: DEMO_MODEL.provider, name: '演示模型（不调用真实模型）', configured: true, custom: false, source: 'builtin' }],
        defaultModel: DEMO_MODEL,
        thinkingLevels: [...THINKING_LEVELS],
      }
    },
    supportedThinkingLevels(id, modelId) {
      return id === DEMO_MODEL.provider && modelId === DEMO_MODEL.modelId ? [...THINKING_LEVELS] : undefined
    },
    subscribe() { return () => undefined },
    close() { /* Nothing to release. */ },
  }
}
