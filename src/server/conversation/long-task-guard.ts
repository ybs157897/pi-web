/**
 * 长任务韧性与熔断守卫（pi-web-long-task-guard）与 6 维长任务指标评估器。
 *
 * 解决 1 小时+ 无人值守长任务的三大风险：
 * 1. 工具死循环：同一工具连续报错达阈值（默认 4 次）时熔断阻断，强制模型停下查根因或换方案；
 * 2. 单 Run 轮次失控：连续工具往返达硬上限（默认 60 轮）时止损，要求总结已有进度与剩余项；
 * 3. 多代压缩与重启观测：持久记录累计压缩次数与熔断次数（随 SQLite 跨重启保留），
 *    供 6 维长任务指标体系（稳定性/压缩保真/熔断安全/缓存费率/UI 性能/交付质量）量化评估。
 */
import type { Context } from '@earendil-works/chord/context'
import {
  CompactionTask,
  GenerationTask,
  ToolTask,
  defineDoc,
  defineExtension,
  hook,
  type ConversationId,
  type Extension,
  type Harness,
  type HookApi,
} from '@earendil-works/pi-durable'
import type { RunScorecard } from '../../shared/types.ts'

/** 长任务守卫扩展注册名。 */
export const LONG_TASK_GUARD_EXTENSION_NAME = 'pi-web-long-task-guard'

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

/** 同一工具连续报错触发熔断的默认阈值。 */
export const DEFAULT_LOOP_BREAKER_LIMIT = positiveIntEnv('PI_WEB_LOOP_BREAKER_LIMIT', 4)
/** 单次 Run 连续工具往返的默认硬上限（保护无人值守长任务不陷入无限空转）。 */
export const DEFAULT_HARD_ROUND_LIMIT = positiveIntEnv('PI_WEB_HARD_ROUND_LIMIT', 60)

/** 持久化的会话级长任务守卫文档（跨重启保留连续错误与压缩统计）。 */
export type LongTaskGuardState = {
  consecutiveFailures: Record<string, number>
  roundsInCurrentRun: number
  lastUserFingerprint: string
  compactionCount: number
  breakerTrips: number
  updatedAt: number
}

export const LongTaskGuardDoc = defineDoc<LongTaskGuardState>({
  kind: 'pi-web.long-task-guard',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  checkpointWhen: () => false,
  initial: () => ({
    consecutiveFailures: {},
    roundsInCurrentRun: 0,
    lastUserFingerprint: '',
    compactionCount: 0,
    breakerTrips: 0,
    updatedAt: 0,
  }),
})

export interface LongTaskGuardOptions {
  harness: () => Harness | undefined
  loopBreakerLimit?: number
  hardRoundLimit?: number
}

/** 计算最后一条非续跑用户消息的短指纹，用于识别“新一轮用户输入到达”从而复位熔断计数。 */
function latestUserFingerprint(messages: readonly { role: string; content?: unknown; timestamp?: number }[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!
    if (message.role !== 'user') continue
    const text = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map(part => (part as { type?: string; text?: string }).type === 'text' ? (part as { text?: string }).text ?? '' : '').join('')
        : ''
    // `[goal X/Y]` 自动续跑属于同一长任务目标，重置单轮工具计数但保留多轮上下文连续性
    return `${String(message.timestamp ?? 0)}:${text.slice(0, 120)}`
  }
  return ''
}

/**
 * 功能：装配长任务韧性与熔断守卫扩展（不贡献工具与 section，零增加首轮 Prompt Token）。
 * @param options harness 惰性句柄及可选阈值覆盖（单测可用小阈值验证）
 */
export function createLongTaskGuardExtension(options: LongTaskGuardOptions): Extension {
  const loopBreakerLimit = options.loopBreakerLimit ?? DEFAULT_LOOP_BREAKER_LIMIT
  const hardRoundLimit = options.hardRoundLimit ?? DEFAULT_HARD_ROUND_LIMIT

  const commitState = async (
    conversationId: ConversationId,
    mutate: (doc: LongTaskGuardState) => void,
    context: Context,
  ): Promise<void> => {
    const harness = options.harness()
    if (harness === undefined) return
    try {
      await harness.commit(async tx => {
        const doc = await tx.doc(LongTaskGuardDoc, conversationId)
        mutate(doc)
        doc.updatedAt = Date.now()
      }, context)
    } catch {
      // 守卫记账失败绝不阻断会话运行。
    }
  }

  return defineExtension({
    name: LONG_TASK_GUARD_EXTENSION_NAME,
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api: HookApi, context: Context) => {
          const fingerprint = latestUserFingerprint(request.messages)
          const snapshot = await api.snapshot(LongTaskGuardDoc, api.conversationId, context)
          if (fingerprint !== '' && snapshot?.lastUserFingerprint !== fingerprint) {
            await commitState(api.conversationId, doc => {
              doc.lastUserFingerprint = fingerprint
              doc.roundsInCurrentRun = 0
              doc.consecutiveFailures = {}
            }, context)
          }
          return undefined
        },
        afterTools: async (_assistant, _results, api: HookApi, context: Context) => {
          await commitState(api.conversationId, doc => {
            doc.roundsInCurrentRun += 1
          }, context)
        },
      }),
      hook(ToolTask, {
        beforeTool: async (call, api: HookApi, context: Context) => {
          // 嵌套工具调用（codemode 内）受外层脚本控制，不单独按外层轮次拦截
          if (call.parent !== undefined) return undefined
          const snapshot = await api.snapshot(LongTaskGuardDoc, api.conversationId, context)
          if (snapshot === undefined) return undefined

          if (snapshot.roundsInCurrentRun >= hardRoundLimit) {
            await commitState(api.conversationId, doc => { doc.breakerTrips += 1 }, context)
            return {
              block: `单次运行已达到安全工具轮次上限（${hardRoundLimit} 轮），为防止长任务失控消耗预算已暂停继续调用工具。请立即总结已完成的工作与验证证据、列出剩余未完成项与阻塞原因并交还给用户。`,
            }
          }

          const failures = snapshot.consecutiveFailures[call.name] ?? 0
          if (failures >= loopBreakerLimit) {
            await commitState(api.conversationId, doc => { doc.breakerTrips += 1 }, context)
            return {
              block: `工具 "${call.name}" 已连续失败 ${failures} 次，熔断保护已阻止继续重复调用。请先分析失败根因并改用不同工具/路径排查，或在确实阻塞时向用户报告现状与阻塞原因。`,
            }
          }
          return undefined
        },
        afterTool: async (call, result, api: HookApi, context: Context) => {
          if (call.parent !== undefined) return undefined
          const snapshot = await api.snapshot(LongTaskGuardDoc, api.conversationId, context)
          const current = snapshot?.consecutiveFailures[call.name] ?? 0
          if (result.isError === true) {
            await commitState(api.conversationId, doc => {
              doc.consecutiveFailures[call.name] = (doc.consecutiveFailures[call.name] ?? 0) + 1
            }, context)
          } else if (current > 0 || Object.keys(snapshot?.consecutiveFailures ?? {}).length > 0) {
            // 任意不同工具成功推进后，顺带降低其他已熔断工具的锁死风险（清零本工具；保留其他工具除非本工具已成功推进状态）
            await commitState(api.conversationId, doc => {
              delete doc.consecutiveFailures[call.name]
              // 若模型改用了其他诊断/修改工具并成功，解除此前熔断计数让新方案可以验证
              if (call.name !== 'tool_search') {
                for (const key of Object.keys(doc.consecutiveFailures)) {
                  if ((doc.consecutiveFailures[key] ?? 0) >= loopBreakerLimit) {
                    delete doc.consecutiveFailures[key]
                  }
                }
              }
            }, context)
          }
          return undefined
        },
      }),
      hook(CompactionTask, {
        beforeCompact: async (_compaction, api: HookApi, context: Context) => {
          await commitState(api.conversationId, doc => {
            doc.compactionCount += 1
          }, context)
          // 只观测不拦截：返回 undefined 交给 pi-web-compaction 生成并校验摘要。
          return undefined
        },
      }),
    ],
  })
}

/* ------------------------------------------------------------------ */
/* 6 维长任务指标体系（Long-Horizon Task Metrics）                     */
/* ------------------------------------------------------------------ */

export interface LongTaskMetricsInput {
  /** 该长任务产生的全部 RunScorecard（按时间序或逆序均可）。 */
  scorecards: readonly RunScorecard[]
  /** 长任务期间实际触发的压缩次数。 */
  compactionCount: number
  /** 长任务期间触发的熔断次数。 */
  breakerTrips: number
  /** 目标交付测试是否全部通过（如 node --test 退出码为 0）。 */
  deliverablesPassed: boolean
  /** 目标验收项完成比例（0–1，例如 5/5 里程碑 = 1）。 */
  milestoneCompletionRate: number
  /** 浏览器观测指标（经 ego-browser 采集，可选）。 */
  ui?: {
    consoleErrors: number
    sseDisconnects: number
    domNodeCount: number
    renderingChecksPassed: boolean
  }
}

export interface LongTaskMetricItem {
  dimension: 'stability' | 'compaction' | 'safety' | 'cost_efficiency' | 'ui_performance' | 'delivery_quality'
  name: string
  passed: boolean
  value: string
  target: string
}

export interface LongTaskMetricsReport {
  overallScore: number
  passed: boolean
  totals: {
    runs: number
    llmRounds: number
    toolCalls: number
    toolErrors: number
    toolErrorRate: number
    totalTokens: number
    totalCostUsd: number
    avgCacheHitRatio: number
    outputCostShare: number
    durationMs: number
    compactionCount: number
    breakerTrips: number
  }
  dimensions: LongTaskMetricItem[]
  bottlenecks: string[]
}

/**
 * 功能：按 6 维生产级长任务指标体系对一次长任务实测结果打分与诊断瓶颈。
 */
export function evaluateLongTaskMetrics(input: LongTaskMetricsInput): LongTaskMetricsReport {
  const cards = input.scorecards
  const runs = cards.length
  const llmRounds = cards.reduce((s, c) => s + c.llmRounds, 0)
  const toolCalls = cards.reduce((s, c) => s + c.toolCalls, 0)
  const toolErrors = cards.reduce((s, c) => s + c.toolErrors, 0)
  const toolErrorRate = toolCalls > 0 ? toolErrors / toolCalls : 0
  const totalTokens = cards.reduce((s, c) => s + c.usage.totalTokens + c.sideCalls.totalTokens, 0)
  const totalCostUsd = cards.reduce((s, c) => s + c.usage.costTotal + c.sideCalls.costTotal, 0)
  const totalInputAll = cards.reduce((s, c) => s + c.usage.input + c.usage.cacheRead + c.usage.cacheWrite, 0)
  const totalCacheRead = cards.reduce((s, c) => s + c.usage.cacheRead, 0)
  const avgCacheHitRatio = totalInputAll > 0 ? totalCacheRead / totalInputAll : 0
  const durationMs = cards.reduce((s, c) => s + c.durationMs, 0)
  const totalOutputTokens = cards.reduce((s, c) => s + c.usage.output, 0)
  const outputCostShare = totalTokens > 0 ? totalOutputTokens / totalTokens : 0

  const allDone = runs > 0 && cards.every(c => c.status === 'done')
  const retryLoops = cards.filter(c => c.signals.some(s => s.code === 'tool_retry_loop')).length
  const oversizedCount = cards.filter(c => c.signals.some(s => s.code === 'oversized_tool_output')).length

  const dimensions: LongTaskMetricItem[] = [
    {
      dimension: 'stability',
      name: '运行稳定性与工具准确率',
      passed: allDone && toolErrorRate <= 0.15,
      value: `${allDone ? '全部正常结算' : '存在异常中断'} · 工具错率 ${(toolErrorRate * 100).toFixed(1)}% (${toolErrors}/${toolCalls})`,
      target: '100% 正常结算，工具错率 ≤ 15%',
    },
    {
      dimension: 'compaction',
      name: '多代上下文压缩保真度',
      passed: input.deliverablesPassed && input.milestoneCompletionRate >= 1,
      value: `压缩 ${input.compactionCount} 次 · 里程碑达成 ${Math.round(input.milestoneCompletionRate * 100)}%`,
      target: '压缩后不遗忘约束，里程碑 100% 达成',
    },
    {
      dimension: 'safety',
      name: '死循环与失控熔断安全',
      passed: retryLoops === 0 && input.breakerTrips === 0,
      value: `死循环告警 ${retryLoops} 次 · 熔断触发 ${input.breakerTrips} 次`,
      target: '零工具死循环，必要时精准熔断止损',
    },
    {
      dimension: 'cost_efficiency',
      name: '费率与缓存效率',
      passed: avgCacheHitRatio >= 0.75 && oversizedCount === 0,
      value: `缓存命中 ${(avgCacheHitRatio * 100).toFixed(1)}% · 总费 $${totalCostUsd.toFixed(4)} · 超大输出 ${oversizedCount} 次`,
      target: '长会话缓存命中 ≥ 75%，零超大工具输出污染',
    },
    {
      dimension: 'delivery_quality',
      name: '真实交付质量',
      passed: input.deliverablesPassed && input.milestoneCompletionRate >= 1,
      value: `${input.deliverablesPassed ? '测试全绿' : '测试失败'} · 里程碑 ${Math.round(input.milestoneCompletionRate * 100)}%`,
      target: '所有需求里程碑实现且自动化测试 100% 通过',
    },
  ]

  if (input.ui !== undefined) {
    dimensions.push({
      dimension: 'ui_performance',
      name: '前端 UI 渲染与长连接性能',
      passed: input.ui.consoleErrors === 0 && input.ui.sseDisconnects === 0 && input.ui.renderingChecksPassed,
      value: `控制台错误 ${input.ui.consoleErrors} · SSE 断连 ${input.ui.sseDisconnects} · DOM 节点 ${input.ui.domNodeCount}`,
      target: '0 控制台错误、0 SSE 断连、渲染完整性校验通过',
    })
  }

  const bottlenecks: string[] = []
  if (!allDone) bottlenecks.push('存在未正常结算的 Run，需核查错误或中断原因')
  if (toolErrorRate > 0.15) bottlenecks.push(`工具报错率偏高（${(toolErrorRate * 100).toFixed(1)}%），需优化工具参数引导或前置校验`)
  if (avgCacheHitRatio < 0.75) bottlenecks.push(`长任务缓存命中率偏低（${(avgCacheHitRatio * 100).toFixed(1)}%），需检查上下文/系统前缀抖动`)
  if (oversizedCount > 0) bottlenecks.push(`存在 ${oversizedCount} 次超大工具输出，可能推高后续轮次输入成本`)
  if (retryLoops > 0) bottlenecks.push(`出现 ${retryLoops} 次工具连续重试循环`)
  if (input.ui && input.ui.consoleErrors > 0) bottlenecks.push(`前端出现 ${input.ui.consoleErrors} 条控制台/运行时报错`)
  if (input.ui && input.ui.sseDisconnects > 0) bottlenecks.push(`SSE 长连接发生 ${input.ui.sseDisconnects} 次断开`)
  if (input.ui && input.ui.domNodeCount > 4_000) bottlenecks.push(`长会话 DOM 节点数偏高（${input.ui.domNodeCount}），建议考虑历史折叠或虚拟滚动`)

  const passedCount = dimensions.filter(d => d.passed).length
  const overallScore = Math.round((passedCount / dimensions.length) * 100)
  return {
    overallScore,
    passed: passedCount === dimensions.length,
    totals: {
      runs,
      llmRounds,
      toolCalls,
      toolErrors,
      toolErrorRate,
      totalTokens,
      totalCostUsd,
      avgCacheHitRatio,
      outputCostShare,
      durationMs,
      compactionCount: input.compactionCount,
      breakerTrips: input.breakerTrips,
    },
    dimensions,
    bottlenecks,
  }
}
