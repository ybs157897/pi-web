import { describe, expect, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider, fauxText, type Message } from '@earendil-works/pi-ai'
import { Harness, MemoryStorage, createRegistry } from '@earendil-works/pi-durable'
import {
  DriftAnchorsDoc,
  appendTailAnchor,
  createDriftAnchorExtension,
  extractUserConstraints,
  formatPinnedInvariants,
  mergePinnedRules,
} from '../src/server/conversation/drift-anchor.ts'

describe('drift-anchor constraint extraction and prefix-preserving injection', () => {
  it('extracts human redlines and mid-run overrides while filtering secrets and synthetic messages', () => {
    const text = [
      '1. 严禁修改 src/frozen-contract.mjs。',
      '2. 所有导出必须包含 schemaVersion: "v2.7" 与 owner: "core-team"。',
      '3. api_key=sk-secret1234567890abcdef 不要泄露。',
      '随便聊聊今天的天气真好。',
    ].join('\n')
    const rules = extractUserConstraints(text)
    expect(rules).toHaveLength(2)
    expect(rules[0]).toContain('frozen-contract.mjs')
    expect(rules[1]).toContain('v2.7')
    expect(rules.join('\n')).not.toContain('sk-secret')

    // 宿主合成的 goal 续跑与压缩检查点不得被误当作人类红线
    expect(extractUserConstraints('[goal 2/10] 必须继续推进目标')).toEqual([])
    expect(extractUserConstraints('The conversation history before this point was compacted: 必须保留')).toEqual([])
  })

  it('keeps earliest origin redlines alongside newest overrides under cap', () => {
    let rules = mergePinnedRules([], ['严禁修改 frozen.mjs', 'schemaVersion 固定为 v2.7'], 1)
    for (let i = 2; i <= 16; i += 1) {
      rules = mergePinnedRules(rules, [`第 ${i} 轮必须满足规则 ${i}`], i)
    }
    expect(rules.length).toBeLessThanOrEqual(12)
    expect(rules[0]?.text).toBe('严禁修改 frozen.mjs')
    expect(rules.at(-1)?.text).toContain('第 16 轮')
  })

  it('appends <drift-anchors> ONLY to the tail message, preserving earlier prefix references', () => {
    const m0: Message = { role: 'system', content: 'sys', timestamp: 1 }
    const m1: Message = { role: 'user', content: [{ type: 'text', text: 'first' }], timestamp: 2 }
    const m2: Message = { role: 'user', content: [{ type: 'text', text: 'latest' }], timestamp: 3 }
    const original = [m0, m1, m2]
    const anchored = appendTailAnchor(original, '<drift-anchors>\n- rule\n</drift-anchors>')
    expect(anchored[0]).toBe(m0)
    expect(anchored[1]).toBe(m1)
    expect(anchored[2]).not.toBe(m2)
    expect(JSON.stringify(anchored[2])).toContain('<drift-anchors>')
    // 幂等：不重复追加
    expect(appendTailAnchor(anchored, '<drift-anchors>\n- rule\n</drift-anchors>')).toBe(anchored)
  })

  it('stays silent below minTokens and activates automatically once context crosses minTokens', async () => {
    const observed: Array<readonly Message[]> = []
    const models = createModels()
    const faux = fauxProvider({
      provider: 'drift-test',
      models: [{ id: 'drift-model', name: 'Drift Model', contextWindow: 1_000_000, maxTokens: 8_192 }],
    })
    faux.setResponses(Array.from({ length: 8 }, () => (ctx) => {
      observed.push(ctx.messages)
      return fauxAssistantMessage(fauxText('ACK'))
    }))
    models.setProvider(faux.provider)

    let harness: Harness | undefined
    const registry = createRegistry()
    registry.install(createDriftAnchorExtension({ harness: () => harness, minTokens: 200 }))
    harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT)
    try {
      const conv = await harness.createConversation({
        ownership: { kind: 'ownerless' },
        agent: { model: { provider: 'drift-test', modelId: 'drift-model' } },
      }, BACKGROUND_CONTEXT)

      // 第 1 轮短消息（<200 tokens）：不注入尾部锚点，零开销
      await (await conv.submit({ type: 'input', content: '严禁修改 frozen.mjs，schemaVersion 固定为 v2.7。' }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT)
      expect(JSON.stringify(observed[0])).not.toContain('<drift-anchors>')

      // 第 2 轮长消息（>200 tokens）+ 中途纠偏：自动激活尾部锚点，同时保留第 1 轮红线与第 2 轮纠偏！
      const bigBody = `从现在起 schemaVersion 升级为 v2.8。\n${'x'.repeat(1_200)}`
      await (await conv.submit({ type: 'input', content: bigBody }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT)
      const secondPayload = JSON.stringify(observed[1])
      expect(secondPayload).toContain('<drift-anchors>')
      expect(secondPayload).toContain('frozen.mjs')
      expect(secondPayload).toContain('v2.8')

      const doc = await harness.snapshot(DriftAnchorsDoc, conv.id, BACKGROUND_CONTEXT)
      expect(formatPinnedInvariants(doc)).toContain('<pinned-invariants>')
      expect(formatPinnedInvariants(doc)).toContain('frozen.mjs')
      expect(formatPinnedInvariants(doc)).toContain('v2.8')
    } finally {
      await harness.close(BACKGROUND_CONTEXT)
    }
  })
})
