import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import type { Api, AssistantMessage, Message, ToolCall, Usage } from '@earendil-works/pi-ai'
import {
  TELEMETRY_DIR,
  TELEMETRY_PATTERNS_FILE,
  TELEMETRY_RUNS_FILE,
  createRunAudit,
  deriveOptimizationHints,
  emptyPatternsState,
  evaluateRunScorecard,
  extractShellPrefix,
  foldUsagePatterns,
  projectTelemetryOverview,
} from '../src/server/conversation/run-audit.ts'
import { createRuntime } from '../src/server/runtime/index.ts'
import { createApp } from '../src/server/app.ts'
import type { Runtime } from '../src/server/contracts.ts'

const dirs: string[] = []
const runtimes: Runtime[] = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function makeUsage(input: number, output: number, cacheRead = 0, cacheWrite = 0, costTotal = 0.01): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: costTotal, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
  }
}

function makeAssistant(calls: ToolCall[], usage: Usage, ttftMs?: number): Message {
  const message: AssistantMessage & { ttftMs?: number } = {
    role: 'assistant',
    content: calls.length > 0 ? calls : [{ type: 'text', text: 'done' }],
    api: 'openai-completions' as unknown as Api,
    provider: 'test',
    model: 'test-model',
    usage,
    stopReason: calls.length > 0 ? 'toolUse' : 'stop',
    timestamp: Date.now(),
    ...(ttftMs === undefined ? {} : { ttftMs }),
  }
  return message
}

function makeResult(toolName: string, text: string, isError = false): Message {
  return {
    role: 'toolResult',
    toolCallId: `call-${randomUUID()}`,
    toolName,
    content: [{ type: 'text', text }],
    isError,
    timestamp: Date.now(),
  }
}

describe('extractShellPrefix', () => {
  it('normalizes common developer commands without leaking secrets or arguments', () => {
    expect(extractShellPrefix('NODE_ENV=test API_KEY=sk-secret npm run check && echo ok')).toBe('npm run check')
    expect(extractShellPrefix('/usr/bin/git log --oneline --grep "token=abc"')).toBe('git log')
    expect(extractShellPrefix('npx vitest run tests/run-audit.test.ts')).toBe('npx vitest')
    expect(extractShellPrefix('rg -n "secret" src/ | head -n 20')).toBe('rg')
    expect(extractShellPrefix('   ')).toBeUndefined()
  })
})

describe('evaluateRunScorecard', () => {
  it('scores a clean verified edit run at 100 with zero signals', () => {
    const messages: Message[] = [
      makeAssistant([
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'src/a.ts' } },
      ], makeUsage(1_000, 100, 4_000, 0, 0.005), 120),
      makeResult('read', 'const a = 1'),
      makeAssistant([
        { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'src/a.ts' } },
      ], makeUsage(500, 120, 4_600, 0, 0.004), 180),
      makeResult('edit', 'ok'),
      makeAssistant([
        { type: 'toolCall', id: 'c3', name: 'bash', arguments: { command: 'npm run typecheck' } },
      ], makeUsage(400, 80, 4_900, 0, 0.003), 150),
      makeResult('bash', '0 errors'),
      makeAssistant([], makeUsage(300, 90, 5_100, 0, 0.002), 140),
    ]

    const card = evaluateRunScorecard({
      conversationId: '1',
      submissionId: '10',
      workspaceId: 'ws-1',
      status: 'done',
      startedAt: 1_000,
      endedAt: 5_000,
      messages,
      catalogChanges: 1,
    })

    expect(card.score).toBe(100)
    expect(card.signals).toEqual([])
    expect(card.llmRounds).toBe(4)
    expect(card.toolCalls).toBe(3)
    expect(card.toolErrors).toBe(0)
    expect(card.ttftP50Ms).toBe(145)
    expect(card.ttftMaxMs).toBe(180)
    expect(card.usage.cacheHitRatio).toBeGreaterThan(0.8)
    expect(card.shellCommands).toEqual(['npm run typecheck'])
    expect(card.toolSequences).toEqual(['read→edit', 'edit→bash'])
    expect(card.touchedPaths).toEqual(['src/a.ts'])
  })

  it('detects waste and quality anomalies deterministically', () => {
    const messages: Message[] = [
      makeAssistant([
        { type: 'toolCall', id: 's1', name: 'grep', arguments: { pattern: 'foo' } },
        { type: 'toolCall', id: 's2', name: 'glob', arguments: { pattern: '*.ts' } },
        { type: 'toolCall', id: 's3', name: 'list_files', arguments: {} },
        { type: 'toolCall', id: 's4', name: 'search_files', arguments: { query: 'bar' } },
      ], makeUsage(4_000, 100, 0, 0, 0.02)),
      makeResult('grep', 'hit'),
      makeResult('glob', 'hit'),
      makeResult('list_files', 'hit'),
      makeResult('search_files', 'x'.repeat(10_000)),
      makeAssistant([
        { type: 'toolCall', id: 'r1', name: 'read', arguments: { path: 'src/dup.ts' } },
        { type: 'toolCall', id: 'r2', name: 'read', arguments: { path: 'src/dup.ts' } },
      ], makeUsage(4_000, 100, 0, 0, 0.02)),
      makeResult('read', 'err1', true),
      makeResult('read', 'err2', true),
      makeAssistant([
        { type: 'toolCall', id: 'e1', name: 'edit', arguments: { path: 'src/dup.ts' } },
      ], makeUsage(4_000, 100, 0, 0, 0.02)),
      makeResult('edit', 'ok'),
    ]

    const card = evaluateRunScorecard({
      conversationId: '2',
      submissionId: '11',
      workspaceId: 'ws-1',
      status: 'done',
      startedAt: 0,
      endedAt: 2_000,
      messages,
      catalogChanges: 2,
      sideCalls: { count: 2, totalTokens: 6_000, costTotal: 0.02, purposes: { 'session-title': 2 } },
    })

    const codes = new Set(card.signals.map(signal => signal.code))
    expect(codes.has('cache_break')).toBe(true)
    expect(codes.has('repeat_file_read')).toBe(true)
    expect(codes.has('tool_retry_loop')).toBe(true)
    expect(codes.has('oversized_tool_output')).toBe(true)
    expect(codes.has('blind_search_spread')).toBe(true)
    expect(codes.has('unverified_edit')).toBe(true)
    expect(codes.has('high_sidecall_ratio')).toBe(true)
    expect(card.score).toBeLessThan(40)
  })

  it('does not flag cache_break for expected catalog additions caused by tool_search', () => {
    const messages: Message[] = [
      makeAssistant([
        { type: 'toolCall', id: 'ts1', name: 'tool_search', arguments: { query: 'spawn_teammate' } },
      ], makeUsage(1_000, 50, 3_000, 0, 0.004)),
      {
        role: 'toolResult',
        toolCallId: 'ts1',
        toolName: 'tool_search',
        content: [{ type: 'text', text: 'Loaded 1 tool. They are available from your next call:\n- spawn_teammate' }],
        details: { loaded: ['spawn_teammate'] },
        isError: false,
        timestamp: Date.now(),
      },
      makeAssistant([
        { type: 'toolCall', id: 'sp1', name: 'spawn_teammate', arguments: { name: 'worker' } },
      ], makeUsage(500, 80, 4_000, 0, 0.004)),
      makeResult('spawn_teammate', 'ok'),
      makeAssistant([], makeUsage(300, 60, 4_500, 0, 0.003)),
    ]

    const card = evaluateRunScorecard({
      conversationId: '3',
      submissionId: '12',
      workspaceId: 'ws-1',
      status: 'done',
      startedAt: 0,
      endedAt: 1_000,
      messages,
      catalogChanges: 2,
    })

    expect(card.signals.some(signal => signal.code === 'cache_break')).toBe(false)
    expect(card.score).toBe(100)
  })

  it('flags overthinking_output and derives actionable 0-token optimization hints', () => {
    const heavyUsage: Usage = {
      input: 500,
      output: 2_200,
      cacheRead: 10_000,
      cacheWrite: 0,
      totalTokens: 12_700,
      cost: { input: 0.0001, output: 0.0014, cacheRead: 0.00003, cacheWrite: 0, total: 0.00153 },
    }
    const card = evaluateRunScorecard({
      conversationId: '4',
      submissionId: '20',
      workspaceId: 'ws-1',
      status: 'done',
      startedAt: 0,
      endedAt: 18_000,
      messages: [
        makeAssistant([
          { type: 'toolCall', id: 'e1', name: 'edit', arguments: { path: 'test/a.test.mjs' } },
        ], heavyUsage),
        makeResult('edit', 'ok'),
        makeAssistant([
          { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'node --test' } },
        ], makeUsage(200, 100, 12_000, 0, 0.0001)),
        makeResult('bash', 'pass 3'),
      ],
    })
    expect(card.signals.some(signal => signal.code === 'overthinking_output')).toBe(true)

    let state = emptyPatternsState(0)
    for (let i = 0; i < 4; i += 1) state = foldUsagePatterns(state, card)
    const hints = deriveOptimizationHints(state)
    expect(hints.some(hint => hint.id === 'lower-default-thinking')).toBe(true)
    expect(hints.some(hint => hint.id === 'auto-verify-hook:node')).toBe(true)
  })

  it('does not falsely flag excessive_rounds or post-compaction repeat_file_read on long Goal tasks', () => {
    const messages: Message[] = [
      makeAssistant([{ type: 'toolCall', id: 'g1', name: 'create_goal', arguments: { objective: 'build' } }], makeUsage(1_000, 50, 4_000)),
      makeResult('create_goal', 'ok'),
      makeAssistant([{ type: 'toolCall', id: 'r1', name: 'read', arguments: { path: 'SPEC.md' } }], makeUsage(500, 50, 5_000)),
      makeResult('read', 'spec'),
      // 模拟经历一次上下文压缩后重新核对 SPEC.md
      { role: 'user', content: [{ type: 'text', text: 'The conversation history before this point was compacted into the following summary:\n...' }], timestamp: Date.now() },
      makeAssistant([{ type: 'toolCall', id: 'r2', name: 'read', arguments: { path: 'SPEC.md' } }], makeUsage(500, 50, 6_000)),
      makeResult('read', 'spec'),
      ...Array.from({ length: 20 }, (_, i) => [
        makeAssistant([{ type: 'toolCall', id: `b${i}`, name: 'bash', arguments: { command: 'node --test' } }], makeUsage(300, 40, 8_000)),
        makeResult('bash', 'ok'),
      ]).flat(),
    ]

    const card = evaluateRunScorecard({
      conversationId: '5',
      submissionId: '30',
      workspaceId: 'ws-1',
      status: 'done',
      startedAt: 0,
      endedAt: 60_000,
      messages,
      compactionCount: 2,
    })

    expect(card.compactions).toBe(2)
    expect(card.signals.some(signal => signal.code === 'excessive_rounds')).toBe(false)
    expect(card.signals.some(signal => signal.code === 'repeat_file_read')).toBe(false)
    expect(card.score).toBe(100)
  })
})

describe('foldUsagePatterns and projectTelemetryOverview', () => {
  it('aggregates top tools, shell commands, sequences and averages across runs', () => {
    const first = evaluateRunScorecard({
      conversationId: '1',
      submissionId: '1',
      workspaceId: 'ws-1',
      status: 'done',
      startedAt: 0,
      endedAt: 1_000,
      messages: [
        makeAssistant([
          { type: 'toolCall', id: '1', name: 'read', arguments: { path: 'a.ts' } },
          { type: 'toolCall', id: '2', name: 'edit', arguments: { path: 'a.ts' } },
          { type: 'toolCall', id: '3', name: 'bash', arguments: { command: 'npm run check' } },
        ], makeUsage(200, 50, 800, 0, 0.01)),
        makeResult('read', 'a'),
        makeResult('edit', 'ok'),
        makeResult('bash', 'ok'),
      ],
    })
    const second = evaluateRunScorecard({
      conversationId: '1',
      submissionId: '2',
      workspaceId: 'ws-1',
      status: 'done',
      startedAt: 2_000,
      endedAt: 3_000,
      messages: [
        makeAssistant([
          { type: 'toolCall', id: '4', name: 'read', arguments: { path: 'b.ts' } },
          { type: 'toolCall', id: '5', name: 'edit', arguments: { path: 'b.ts' } },
          { type: 'toolCall', id: '6', name: 'bash', arguments: { command: 'npm run check' } },
        ], makeUsage(400, 50, 600, 0, 0.02)),
        makeResult('read', 'b'),
        makeResult('edit', 'ok'),
        makeResult('bash', 'fail', true),
      ],
    })

    let state = emptyPatternsState(0)
    state = foldUsagePatterns(state, first)
    state = foldUsagePatterns(state, second)
    const overview = projectTelemetryOverview(state, 10)

    expect(overview.totalRuns).toBe(2)
    expect(overview.avgCacheHitRatio).toBeCloseTo(0.7, 5)
    expect(overview.topShellCommands[0]).toEqual({ command: 'npm run check', count: 2 })
    expect(overview.topToolSequences).toEqual(expect.arrayContaining([
      { sequence: 'read→edit', count: 2 },
      { sequence: 'edit→bash', count: 2 },
    ]))
    expect(overview.topTools.find(item => item.name === 'bash')).toEqual({ name: 'bash', count: 2, errorCount: 1 })
    expect(overview.recentRuns).toHaveLength(2)
  })
})

describe.skipIf(process.platform === 'win32')('runtime run-audit integration', () => {
  it('persists a zero-token scorecard after a real run and exposes it over HTTP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-web-run-audit-'))
    dirs.push(root)
    const workspace = join(root, 'ws')
    const dataDir = join(root, 'data')
    const piDir = join(root, 'pi')
    await mkdir(workspace, { recursive: true })
    await mkdir(piDir, { recursive: true })
    await writeFile(join(piDir, 'settings.json'), '{}')
    await writeFile(join(workspace, 'hello.txt'), 'hello\n')

    const runtime = await createRuntime({ dataDir, workspace, piDir, demo: true })
    runtimes.push(runtime)
    const created = await runtime.create({})
    await runtime.submit(created.conversation.id, { text: '你好', requestId: randomUUID() })

    const deadline = Date.now() + 10_000
    let overview = await runtime.telemetryOverview()
    while (overview.totalRuns < 1 && Date.now() < deadline) {
      await delay(50)
      overview = await runtime.telemetryOverview()
    }

    expect(overview.totalRuns).toBeGreaterThanOrEqual(1)
    expect(overview.recentRuns[0]?.conversationId).toBe(created.conversation.id)
    expect(overview.recentRuns[0]?.status).toBe('done')

    const scorecards = await runtime.conversationScorecards(created.conversation.id)
    expect(scorecards).toHaveLength(1)

    const runsRaw = await readFile(join(dataDir, TELEMETRY_DIR, TELEMETRY_RUNS_FILE), 'utf8')
    expect(runsRaw.trim().split('\n').length).toBeGreaterThanOrEqual(1)
    const patternsRaw = JSON.parse(await readFile(join(dataDir, TELEMETRY_DIR, TELEMETRY_PATTERNS_FILE), 'utf8')) as { totalRuns: number }
    expect(patternsRaw.totalRuns).toBeGreaterThanOrEqual(1)

    const app = createApp(runtime, { demo: true })
    const overviewResponse = await app.request('http://127.0.0.1:4317/api/telemetry/overview')
    expect(overviewResponse.status).toBe(200)
    const overviewJson = await overviewResponse.json() as { totalRuns: number }
    expect(overviewJson.totalRuns).toBeGreaterThanOrEqual(1)

    const convResponse = await app.request(`http://127.0.0.1:4317/api/conversations/${created.conversation.id}/scorecards`)
    expect(convResponse.status).toBe(200)
    const convJson = await convResponse.json() as { scorecards: unknown[] }
    expect(convJson.scorecards).toHaveLength(1)
  })

  it('reconciles unsettled in-flight submissions after a crash restart and still records RunScorecard', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-web-run-audit-reconcile-'))
    dirs.push(root)
    let resolveWait!: (value: { type: 'input'; status: 'done'; entry: number; answer: number }) => void
    const waitPromise = new Promise<{ type: 'input'; status: 'done'; entry: number; answer: number }>(resolve => {
      resolveWait = resolve
    })
    const fakeConversation = {
      id: 7,
      entries: async () => ({
        items: [{
          id: 11,
          model: [makeAssistant([], makeUsage(200, 40, 800, 0, 0.002), 95)],
        }],
        next: undefined,
      }),
    }
    const fakeSubmission = {
      id: 99,
      wait: () => waitPromise,
    }
    const fakeHarness = {
      inspect: async () => ({
        scheduling: 'paused',
        tasks: [],
        submissions: [{ id: 99, conversationId: 7, type: 'input', status: 'placed' }],
      }),
      conversation: async () => fakeConversation,
      submission: async () => fakeSubmission,
      snapshot: async () => ({ workspaceId: 'ws-recovered' }),
    }
    const audit = createRunAudit({ dataDir: root, harness: () => fakeHarness as never })
    await audit.reconcilePendingSubmissions()
    // 幂等再调一次不应产生重复 scorecard
    await audit.reconcilePendingSubmissions()

    resolveWait({ type: 'input', status: 'done', entry: 10, answer: 11 })
    await delay(50)
    await audit.drain(2_000)

    const cards = await audit.conversationScorecards('7')
    expect(cards).toHaveLength(1)
    expect(cards[0]?.submissionId).toBe('99')
    expect(cards[0]?.workspaceId).toBe('ws-recovered')
    expect(cards[0]?.score).toBe(100)
  })
})
