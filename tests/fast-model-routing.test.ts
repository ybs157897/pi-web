import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Api, AssistantMessage, Message, Usage } from '@earendil-works/pi-ai'
import type { ContextView, EntryId } from '@earendil-works/pi-durable'
import { buildSummaryRequest } from '../src/server/conversation/compaction.ts'
import { createRuntime } from '../src/server/runtime/index.ts'
import type { Runtime } from '../src/server/contracts.ts'

const dirs: string[] = []
const runtimes: Runtime[] = []
const servers: Server[] = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function startDualModelProvider() {
  const seenModels: Array<{ model: string; system: string; maxTokens?: number }> = []
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = JSON.parse(await readBody(req)) as {
      model: string
      max_tokens?: number
      max_completion_tokens?: number
      messages: Array<{ role: string; content: unknown }>
    }
    const system = body.messages
      .filter(msg => msg.role === 'system')
      .map(msg => typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content))
      .join('\n')
    seenModels.push({ model: body.model, system, maxTokens: body.max_tokens ?? body.max_completion_tokens })

    const isTitle = system.includes('生成简短标题')
    const text = isTitle ? '精简标题' : 'OK_DONE'
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, unknown>) =>
      `data: ${JSON.stringify({ id: 'cmpl', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`
    res.write(chunk({ role: 'assistant', content: text }))
    res.write(chunk({}, 'stop', { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }))
    res.write('data: [DONE]\n\n')
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const port = (server.address() as AddressInfo).port
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seenModels }
}

describe('compaction buildSummaryRequest preferSerialized', () => {
  it('forces serialized summary mode when routing summary to a separate fast model', () => {
    const usage: Usage = {
      input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1_100,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }
    const assistant: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'implemented feature' }],
      api: 'openai-completions' as unknown as Api,
      provider: 'p',
      model: 'main',
      usage,
      stopReason: 'stop',
      timestamp: 1,
    }
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'build feature' }], timestamp: 1 },
      assistant,
    ]
    const view: ContextView = { head: undefined, entries: [], contributions: [], messages }
    const cached = buildSummaryRequest({
      view,
      shadowed: messages,
      firstKept: 1 as EntryId,
      model: { contextWindow: 200_000, maxTokens: 8_192 },
    })
    expect(cached.mode).toBe('cached')

    const serialized = buildSummaryRequest({
      view,
      shadowed: messages,
      firstKept: 1 as EntryId,
      model: { contextWindow: 200_000, maxTokens: 8_192 },
      preferSerialized: true,
    })
    expect(serialized.mode).toBe('serialized')
  })
})

describe.skipIf(process.platform === 'win32')('fastModel routing and first-turn-only title revision', () => {
  it('revises auto titles once via fastModel and skips subsequent turns and user-named sessions', async () => {
    const provider = await startDualModelProvider()
    const root = await mkdtemp(join(tmpdir(), 'pi-web-fast-model-'))
    dirs.push(root)
    const workspace = join(root, 'ws')
    const dataDir = join(root, 'data')
    const piDir = join(root, 'pi')
    await mkdir(workspace, { recursive: true })
    await mkdir(piDir, { recursive: true })
    await writeFile(join(piDir, 'settings.json'), '{}')
    await writeFile(join(piDir, 'models.json'), JSON.stringify({
      providers: {
        dual: {
          baseUrl: provider.baseUrl,
          apiKey: 'test-key',
          api: 'openai-completions',
          models: [
            { id: 'main-model', name: 'Main Model', contextWindow: 128_000, maxTokens: 4_096 },
            { id: 'fast-model', name: 'Fast Model', contextWindow: 128_000, maxTokens: 4_096 },
          ],
        },
      },
    }))

    const runtime = await createRuntime({ dataDir, workspace, piDir })
    runtimes.push(runtime)

    // 设置 fastModel，并验证可读与可清除
    const updated = await runtime.updateSettings({
      defaultModel: { provider: 'dual', modelId: 'main-model' },
      fastModel: { provider: 'dual', modelId: 'fast-model' },
    })
    expect(updated.fastModel).toEqual({ provider: 'dual', modelId: 'fast-model' })

    // 1) 未命名会话：首轮走 fast-model 生成标题一次；第二轮不再触发标题调用
    const autoConv = await runtime.create({ model: { provider: 'dual', modelId: 'main-model' } })
    await runtime.submit(autoConv.conversation.id, { text: '排查登录接口超时问题', requestId: 'req-1' })

    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const detail = await runtime.detail(autoConv.conversation.id)
      if (!detail.conversation.busy && detail.conversation.title === '精简标题') break
      await delay(50)
    }
    expect((await runtime.detail(autoConv.conversation.id)).conversation.title).toBe('精简标题')
    const titleCallsAfterTurn1 = provider.seenModels.filter(item => item.system.includes('生成简短标题'))
    expect(titleCallsAfterTurn1).toHaveLength(1)
    expect(titleCallsAfterTurn1[0]?.model).toBe('fast-model')

    // 第二轮消息不再发标题请求
    await runtime.submit(autoConv.conversation.id, { text: '顺便看下日志轮转', requestId: 'req-2' })
    const deadline2 = Date.now() + 10_000
    while (Date.now() < deadline2) {
      const detail = await runtime.detail(autoConv.conversation.id)
      if (!detail.conversation.busy && detail.messages.filter(m => m.role === 'assistant').length >= 2) break
      await delay(50)
    }
    await delay(150)
    const titleCallsAfterTurn2 = provider.seenModels.filter(item => item.system.includes('生成简短标题'))
    expect(titleCallsAfterTurn2).toHaveLength(1)

    // 2) 用户手工命名会话：不触发任何标题旁路请求
    const namedConv = await runtime.create({ title: '我的定制标题', model: { provider: 'dual', modelId: 'main-model' } })
    await runtime.submit(namedConv.conversation.id, { text: '帮我查一下依赖', requestId: 'req-3' })
    const deadline3 = Date.now() + 10_000
    while (Date.now() < deadline3) {
      const detail = await runtime.detail(namedConv.conversation.id)
      if (!detail.conversation.busy && detail.messages.some(m => m.role === 'assistant')) break
      await delay(50)
    }
    await delay(150)
    expect(provider.seenModels.filter(item => item.system.includes('生成简短标题'))).toHaveLength(1)

    // 清除 fastModel
    const cleared = await runtime.updateSettings({ fastModel: null })
    expect(cleared.fastModel).toBeUndefined()
  })
})
