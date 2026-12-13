import { describe, expect, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { Type } from '@earendil-works/pi-ai'
import { Harness, MemoryStorage, createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable'
import {
  LongTaskGuardDoc,
  createLongTaskGuardExtension,
  evaluateLongTaskMetrics,
} from '../src/server/conversation/long-task-guard.ts'
import type { RunScorecard } from '../src/shared/types.ts'

describe('long-task-guard circuit breakers', () => {
  it('blocks a tool after consecutive failures reach the loopBreakerLimit and resets on recovery', async () => {
    const models = createModels()
    let step = 0
    const faux = fauxProvider({
      provider: 'guard-test',
      models: [{ id: 'guard-model', name: 'Guard Model', contextWindow: 128_000, maxTokens: 4_096 }],
    })
    faux.setResponses(Array.from({ length: 16 }, () => () => {
      step += 1
      // 连续 3 次调用总是报错的 flaky_tool（阈值设为 2 → 第 3 次必须被熔断阻断）
      if (step <= 3) {
        return fauxAssistantMessage(fauxToolCall('flaky_tool', { attempt: step }, { id: `call-${step}` }), { stopReason: 'toolUse' })
      }
      // 第 4 轮改用 healthy_tool 成功推进，随后再调 flaky_tool 应解除熔断
      if (step === 4) {
        return fauxAssistantMessage(fauxToolCall('healthy_tool', {}, { id: `call-${step}` }), { stopReason: 'toolUse' })
      }
      if (step === 5) {
        return fauxAssistantMessage(fauxToolCall('flaky_tool', { attempt: 5 }, { id: `call-${step}` }), { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage(fauxText('RECOVERED_DONE'))
    }))
    models.setProvider(faux.provider)

    let flakyExecutions = 0
    const testTools = defineExtension({
      name: 'test-tools',
      tools: [
        defineTool({
          name: 'flaky_tool',
          description: 'Always fails for circuit-breaker test',
          parameters: Type.Object({ attempt: Type.Number() }),
          execute: async () => {
            flakyExecutions += 1
            return { output: [{ type: 'text', text: 'boom' }], isError: true }
          },
        }),
        defineTool({
          name: 'healthy_tool',
          description: 'Succeeds to advance progress',
          parameters: Type.Object({}),
          execute: async () => ({ output: [{ type: 'text', text: 'ok' }] }),
        }),
      ],
    })

    let harness: Harness | undefined
    const registry = createRegistry()
    registry.install(testTools)
    registry.install(createLongTaskGuardExtension({ harness: () => harness, loopBreakerLimit: 2, hardRoundLimit: 20 }))
    harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT)
    try {
      const conv = await harness.createConversation({
        ownership: { kind: 'ownerless' },
        agent: { model: { provider: 'guard-test', modelId: 'guard-model' } },
      }, BACKGROUND_CONTEXT)
      const sub = await conv.submit({ type: 'input', content: 'run loop breaker test' }, BACKGROUND_CONTEXT)
      const settled = await sub.wait(BACKGROUND_CONTEXT)
      expect(settled.status).toBe('done')
      // 第 1、2 次真实执行失败，第 3 次被熔断阻断（未执行），第 4 次 healthy_tool 复位后第 5 次恢复执行 → 共执行 3 次
      expect(flakyExecutions).toBe(3)
      const state = await harness.snapshot(LongTaskGuardDoc, conv.id, BACKGROUND_CONTEXT)
      expect(state?.breakerTrips).toBe(1)
    } finally {
      await harness.close(BACKGROUND_CONTEXT)
    }
  })

  it('blocks tool calls once roundsInCurrentRun hits hardRoundLimit', async () => {
    const models = createModels()
    let step = 0
    const faux = fauxProvider({
      provider: 'guard-round',
      models: [{ id: 'guard-model', name: 'Guard Model', contextWindow: 128_000, maxTokens: 4_096 }],
    })
    faux.setResponses(Array.from({ length: 16 }, () => () => {
      step += 1
      if (step <= 4) {
        return fauxAssistantMessage(fauxToolCall('ping', {}, { id: `ping-${step}` }), { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage(fauxText('STOPPED_AT_LIMIT'))
    }))
    models.setProvider(faux.provider)

    let executions = 0
    const pingExt = defineExtension({
      name: 'ping-ext',
      tools: [
        defineTool({
          name: 'ping',
          description: 'Ping',
          parameters: Type.Object({}),
          execute: async () => {
            executions += 1
            return { output: [{ type: 'text', text: 'pong' }] }
          },
        }),
      ],
    })

    let harness: Harness | undefined
    const registry = createRegistry()
    registry.install(pingExt)
    registry.install(createLongTaskGuardExtension({ harness: () => harness, hardRoundLimit: 2 }))
    harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT)
    try {
      const conv = await harness.createConversation({
        ownership: { kind: 'ownerless' },
        agent: { model: { provider: 'guard-round', modelId: 'guard-model' } },
      }, BACKGROUND_CONTEXT)
      const sub = await conv.submit({ type: 'input', content: 'ping forever' }, BACKGROUND_CONTEXT)
      await sub.wait(BACKGROUND_CONTEXT)
      // hardRoundLimit=2：允许第 1、2 轮工具执行，第 3、4 轮被熔断阻断
      expect(executions).toBe(2)
      const state = await harness.snapshot(LongTaskGuardDoc, conv.id, BACKGROUND_CONTEXT)
      expect(state?.breakerTrips).toBeGreaterThanOrEqual(2)
    } finally {
      await harness.close(BACKGROUND_CONTEXT)
    }
  })
})

describe('evaluateLongTaskMetrics (6-dimension long-horizon scorecard)', () => {
  it('scores a healthy multi-run compacted long task at 100 and flags real bottlenecks when degraded', () => {
    const goodCard: RunScorecard = {
      id: 'c1',
      conversationId: '1',
      submissionId: '1',
      workspaceId: 'ws',
      recordedAt: 1_000,
      durationMs: 25_000,
      status: 'done',
      llmRounds: 8,
      toolCalls: 12,
      toolErrors: 0,
      usage: { input: 10_000, output: 1_200, cacheRead: 90_000, cacheWrite: 0, totalTokens: 101_200, costTotal: 0.004, cacheHitRatio: 0.9 },
      sideCalls: { count: 1, totalTokens: 150, costTotal: 0.00003, purposes: { 'session-title': 1 } },
      toolsUsed: { read: 5, edit: 4, bash: 3 },
      toolErrorCounts: {},
      toolSequences: ['read→edit', 'edit→bash'],
      shellCommands: ['node'],
      touchedPaths: ['src/queue.mjs'],
      signals: [],
      score: 100,
    }

    const healthy = evaluateLongTaskMetrics({
      scorecards: [goodCard],
      compactionCount: 2,
      breakerTrips: 0,
      deliverablesPassed: true,
      milestoneCompletionRate: 1,
      ui: { consoleErrors: 0, sseDisconnects: 0, domNodeCount: 1_200, renderingChecksPassed: true },
    })
    expect(healthy.passed).toBe(true)
    expect(healthy.overallScore).toBe(100)
    expect(healthy.bottlenecks).toEqual([])

    const degraded = evaluateLongTaskMetrics({
      scorecards: [{
        ...goodCard,
        toolErrors: 4,
        usage: { ...goodCard.usage, cacheRead: 20_000, input: 80_000, cacheHitRatio: 0.2 },
        signals: [{ code: 'oversized_tool_output', severity: 'warn', summary: 'oversized' }],
      }],
      compactionCount: 1,
      breakerTrips: 1,
      deliverablesPassed: false,
      milestoneCompletionRate: 0.6,
      ui: { consoleErrors: 2, sseDisconnects: 1, domNodeCount: 5_500, renderingChecksPassed: false },
    })
    expect(degraded.passed).toBe(false)
    expect(degraded.overallScore).toBe(0)
    expect(degraded.bottlenecks.length).toBeGreaterThanOrEqual(5)
  })
})
