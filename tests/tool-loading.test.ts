import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { getCurrentSystemMessage, getCurrentTools, normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { createRuntime } from '../src/server/runtime/index.ts'
import { observeDemoRequests } from '../src/server/model/demo.ts'
import { resolveMemoryRoot } from '../src/server/memory/store.ts'
import type { Runtime } from '../src/server/contracts.ts'

const dirs: string[] = []
const runtimes: Runtime[] = []
const unobserves: Array<() => void> = []

afterEach(async () => {
  for (const stop of unobserves.splice(0)) stop()
  await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function textOfUser(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap(part => part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n')
}

describe.skipIf(process.platform === 'win32')('compact tool loading and cache-first section order', () => {
  it('cuts upfront tool schema size by >50% in compact mode, supports full mode, preloads defectAnalysis tools, and places memory sections at tail', async () => {
    const rawRoot = await mkdtemp(join(tmpdir(), 'pi-web-tool-loading-'))
    dirs.push(rawRoot)
    const root = await realpath(rawRoot)
    const workspace = join(root, 'workspace')
    const dataDir = join(root, 'data')
    const piDir = join(root, 'pi')
    await mkdir(workspace, { recursive: true })
    await mkdir(piDir, { recursive: true })
    await writeFile(join(piDir, 'settings.json'), '{}')
    const memoryRoot = resolveMemoryRoot({ dataDir, workspacePath: workspace })
    await mkdir(memoryRoot, { recursive: true })
    await writeFile(join(memoryRoot, 'MEMORY.md'), '- [Build](build.md) — use npm run check\n', 'utf8')

    const captured: Array<{ user: string; sectionKeys: string[]; toolNames: string[]; toolSchemaChars: number }> = []
    unobserves.push(observeDemoRequests(request => {
      const messages = normalizeContext(request).messages
      const user = [...messages].reverse().find(message => message.role === 'user')
      const text = user?.role === 'user' ? textOfUser(user.content) : ''
      if (!text.includes('[prompt-probe]')) return
      const system = getCurrentSystemMessage(messages)
      const tools = getCurrentTools(messages)
      const toolSchemaChars = tools.reduce(
        (sum, tool) => sum + (tool.description?.length ?? 0) + JSON.stringify(tool.parameters ?? {}).length,
        0,
      )
      captured.push({
        user: text,
        sectionKeys: Object.keys(system?.sections ?? {}),
        toolNames: tools.map(tool => tool.name),
        toolSchemaChars,
      })
    }))

    const runtime = await createRuntime({ dataDir, workspace, piDir, demo: true })
    runtimes.push(runtime)

    const probe = async (id: string, tag: string) => {
      const count = (await runtime.detail(id)).messages.length
      await runtime.submit(id, { text: `[prompt-probe] ${tag}`, requestId: randomUUID() })
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const detail = await runtime.detail(id)
        if (!detail.conversation.busy && detail.messages.slice(count).some(m => m.role === 'assistant' && !m.streaming)) break
        await delay(20)
      }
      const hit = captured.findLast(item => item.user.includes(tag))
      if (!hit) throw new Error(`Missing request for ${tag}`)
      return hit
    }

    // 1) 默认 compact 模式：工具精简且包含 tool_search，且 memory section 置于静态 section 末尾
    await runtime.updateSettings({ memoryEnabled: true })
    expect(runtime.settings().toolLoading).toBe('compact')
    const compactConv = await runtime.create({ title: 'Compact check' })
    const compactReq = await probe(compactConv.conversation.id, 'compact-mode')
    expect(compactReq.toolNames).toContain('read')
    expect(compactReq.toolNames).toContain('tool_search')
    expect(compactReq.toolNames).not.toContain('spawn_teammate')
    expect(compactReq.toolNames).not.toContain('schedule_create')
    expect(compactReq.toolNames).not.toContain('wetrack_analysis_save')

    // Cache-First：memory 与 memory-index 必须位于静态策略段（goal-policy / skills-policy / codemode）之后
    const memIdx = compactReq.sectionKeys.indexOf('memory')
    const memIndexIdx = compactReq.sectionKeys.indexOf('memory-index')
    const codemodeIdx = compactReq.sectionKeys.indexOf('codemode')
    expect(memIdx).toBeGreaterThan(codemodeIdx)
    expect(memIndexIdx).toBeGreaterThan(memIdx)

    // 2) defectAnalysis 专用会话即使在 compact 模式下也会预加载 4 个 wetrack_analysis_* 工具
    const defectConv = await runtime.create({ title: '问题分析 · DTS123', kind: 'defectAnalysis' })
    const defectReq = await probe(defectConv.conversation.id, 'defect-preload')
    expect(defectReq.toolNames).toContain('wetrack_analysis_save')
    expect(defectReq.toolNames).toContain('wetrack_analysis_get')

    // 3) 切到 full 模式：所有内置工具直连，且 compact 模式相比 full 减少超过 50% 工具 Schema 字符数
    await runtime.updateSettings({ toolLoading: 'full' })
    const fullReq = await probe(compactConv.conversation.id, 'full-mode-synced')
    expect(fullReq.toolNames).toContain('spawn_teammate')
    expect(fullReq.toolNames).toContain('schedule_create')
    expect(fullReq.toolNames).toContain('manage_hooks')
    expect(fullReq.toolNames).not.toContain('tool_search')
    expect(compactReq.toolSchemaChars).toBeLessThan(fullReq.toolSchemaChars * 0.5)
  })
})
