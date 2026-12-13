/**
 * 生产级按需工具发现扩展（tool_search）：替换上游纯英文 BM25 实现，
 * 增加精确工具名优先、中文领域意图别名扩展、严格相关性噪声截断与更紧凑的默认召回上限（4），
 * 避免一次拉入无关低分工具污染后续全部轮次的上下文 Schema。
 */
import { Type } from '@earendil-works/pi-ai'
import { defineExtension, defineTool, type Extension, type ToolRegistration } from '@earendil-works/pi-durable'
import { TOOL_SEARCH_TOOL_NAME, type ToolSearchToolDetails } from '@earendil-works/pi-durable/tool-search'

/** 默认返回的最相关工具数量（较上游 8 更紧凑，减少无关 Schema 膨胀）。 */
export const DEFAULT_RUNTIME_TOOL_SEARCH_LIMIT = 4
/** 单次检索允许返回的最大工具数量上限。 */
export const MAX_RUNTIME_TOOL_SEARCH_LIMIT = 8

/** 中文/领域意图到内置工具关键词的轻量别名映射，提高中文查询首次召回命中率。 */
const INTENT_ALIASES: ReadonlyArray<{ pattern: RegExp; tokens: readonly string[] }> = [
  { pattern: /定时|日程|计划任务|周期|cron|rrule/iu, tokens: ['schedule', 'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view'] },
  { pattern: /团队|队友|协作|成员|看板|任务板|teammate/iu, tokens: ['team', 'spawn_teammate', 'send_message', 'list_agents', 'wait_agent', 'team_task'] },
  { pattern: /目标|自动续跑|长期任务/iu, tokens: ['goal', 'get_goal', 'create_goal', 'update_goal'] },
  { pattern: /浏览器|网页|截图|无头|cdp|页面检查/iu, tokens: ['browser'] },
  { pattern: /钩子|hook|拦截|自动化脚本/iu, tokens: ['manage_hooks', 'hooks'] },
  { pattern: /技能|skill/iu, tokens: ['skill', 'skill_list', 'skill_save', 'skill_validate'] },
  { pattern: /缺陷|bug单|问题单|wetrack|dts/iu, tokens: ['wetrack', 'wetrack_analysis'] },
]

/** 递归收集 JSON schema 中的属性名与 description 文本。 */
function collectSchemaText(value: unknown, parts: string[]): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const record = value as Record<string, unknown>
  if (typeof record.description === 'string') parts.push(record.description)
  if (typeof record.properties === 'object' && record.properties !== null && !Array.isArray(record.properties)) {
    for (const [key, child] of Object.entries(record.properties as Record<string, unknown>)) {
      parts.push(key)
      collectSchemaText(child, parts)
    }
  }
  collectSchemaText(record.items, parts)
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(record[key])) {
      for (const variant of record[key] as unknown[]) collectSchemaText(variant, parts)
    }
  }
}

/** 把查询串拆解为去重小写词元（保留下划线完整标识符 + 拆词 + 中文意图标注）。 */
function queryTokens(query: string): { exactIdentifiers: Set<string>; tokens: string[]; cjkPhrases: string[] } {
  const lower = query.toLowerCase()
  const exactIdentifiers = new Set<string>()
  const tokenSet = new Set<string>()
  const cjkPhrases: string[] = []

  // 提取英文/下划线标识符（如 spawn_teammate、mcp__server__tool）
  for (const match of lower.matchAll(/[a-z][a-z0-9_-]{1,}/gu)) {
    const raw = match[0]!
    exactIdentifiers.add(raw)
    tokenSet.add(raw)
    for (const part of raw.split(/[_-]+/u)) {
      if (part.length >= 2) tokenSet.add(part)
    }
  }
  // 提取中文词组（≥2 字）并触发领域意图扩展
  for (const match of query.matchAll(/\p{Script=Han}{2,}/gu)) {
    cjkPhrases.push(match[0]!)
  }
  for (const alias of INTENT_ALIASES) {
    if (alias.pattern.test(query)) {
      for (const token of alias.tokens) tokenSet.add(token)
    }
  }
  return { exactIdentifiers, tokens: [...tokenSet], cjkPhrases }
}

/** 候选项最小形状（兼容 pi-durable `Tool` 与 `ToolRegistration`）。 */
export interface DeferredToolCandidate {
  readonly name: string
  readonly description?: string
  readonly parameters?: unknown
}

/**
 * 功能：从延迟工具候选集中按相关性精准筛选出最匹配的前 N 个工具名。
 * @param query 检索关键词、精确工具名或中文意图描述
 * @param candidates 当前 agent 的 deferred 候选工具列表
 * @param limit 返回上限（已夹取到 1..MAX_RUNTIME_TOOL_SEARCH_LIMIT）
 * @returns 排序且过滤掉低分噪声后的工具名数组
 * 内部逻辑：精确工具名命中得 100；工具名下划线子词/前缀命中得 25；描述/参数文本命中得 5。
 * 若存在精确名命中且所有查询标识符均已精确命中，仅保留精确命中（绝不拉入无关噪声工具）；
 * 否则过滤掉得分低于最高分 25% 的低相关性条目。
 */
export function selectDeferredTools(
  query: string,
  candidates: readonly DeferredToolCandidate[],
  limit = DEFAULT_RUNTIME_TOOL_SEARCH_LIMIT,
): string[] {
  const max = Math.max(1, Math.min(MAX_RUNTIME_TOOL_SEARCH_LIMIT, Math.floor(limit)))
  const { exactIdentifiers, tokens, cjkPhrases } = queryTokens(query)
  if (tokens.length === 0 && cjkPhrases.length === 0) return []

  const scored: Array<{ name: string; score: number; exact: boolean; order: number }> = []
  const candidateNames = new Set(candidates.map(item => item.name.toLowerCase()))
  const allIdentifiersExact = exactIdentifiers.size > 0
    && cjkPhrases.length === 0
    && [...exactIdentifiers].every(id => candidateNames.has(id))

  const exactOrder = new Map<string, number>()
  let exactIdx = 0
  for (const id of exactIdentifiers) exactOrder.set(id, exactIdx++)

  candidates.forEach((candidate, order) => {
    const nameLower = candidate.name.toLowerCase()
    const nameParts = new Set(nameLower.split(/[_-]+/u).filter(Boolean))
    const exact = exactIdentifiers.has(nameLower)
    let score = exact ? 100 : 0

    if (!allIdentifiersExact) {
      const schemaParts: string[] = [candidate.description ?? '']
      collectSchemaText(candidate.parameters, schemaParts)
      const bodyLower = schemaParts.join(' ').toLowerCase()

      for (const token of tokens) {
        if (nameLower === token) {
          if (!exact) score += 50
          continue
        }
        if (nameParts.has(token) || nameLower.startsWith(`${token}_`) || nameLower.includes(token)) {
          score += 25
        } else if (bodyLower.includes(token)) {
          score += 5
        }
      }
      for (const phrase of cjkPhrases) {
        if (bodyLower.includes(phrase.toLowerCase())) score += 15
      }
    }

    if (score > 0) scored.push({ name: candidate.name, score, exact, order: exact ? (exactOrder.get(nameLower) ?? order) : order })
  })

  if (scored.length === 0) return []
  scored.sort((a, b) => b.score - a.score || (a.exact === b.exact ? a.order - b.order : a.exact ? -1 : 1))

  const topScore = scored[0]!.score
  const minScore = allIdentifiersExact ? 100 : Math.max(5, Math.floor(topScore * 0.25))
  return scored
    .filter(item => item.score >= minScore)
    .slice(0, max)
    .map(item => item.name)
}

const TOOL_SEARCH_DESCRIPTION = [
  '按需检索并加载未在首轮直连的内置专项工具（团队协作、定时任务、持久目标、浏览器、钩子管理、技能管理、WeTrack 分析）与 MCP 工具。',
  '支持精确工具名（如 "spawn_teammate team_task_create"）或中文意图关键词（如 "定时任务"、"浏览器截图"、"钩子"）；同类需求可在一次查询中列出所需工具名，减少重复加载往返。',
  '匹配的工具会从下一次模型调用起直接可用；只加载当前任务真正需要的工具，默认返回最相关的 4 个（最多 8 个）。',
].join(' ')

const toolSearchSchema = Type.Object({
  query: Type.String({ description: '要检索的精确工具名、功能关键词或中文意图描述。' }),
  limit: Type.Optional(Type.Integer({
    minimum: 1,
    maximum: MAX_RUNTIME_TOOL_SEARCH_LIMIT,
    description: `最多加载的工具数量（默认 ${DEFAULT_RUNTIME_TOOL_SEARCH_LIMIT}，上限 ${MAX_RUNTIME_TOOL_SEARCH_LIMIT}）。`,
  })),
})

/** 创建生产级 `tool_search` 工具注册对象。 */
export function createRuntimeToolSearchTool(): ToolRegistration {
  return defineTool({
    name: TOOL_SEARCH_TOOL_NAME,
    description: TOOL_SEARCH_DESCRIPTION,
    parameters: toolSearchSchema,
    callers: ['model'],
    replay: 'safe',
    async execute({ query, limit }, api, context) {
      if (query.trim() === '') throw new Error('query must not be empty')
      const max = limit ?? DEFAULT_RUNTIME_TOOL_SEARCH_LIMIT
      if (!Number.isInteger(max) || max <= 0) throw new Error('limit must be a positive integer')
      const candidates = (await api.agent(context)).deferred
      const loaded = selectDeferredTools(query, candidates, max)
      const text = loaded.length === 0
        ? '未匹配到可加载的按需工具；请更换工具名或关键词重试。'
        : `已加载 ${loaded.length} 个工具，下一次调用起可直接使用：\n${loaded
          .map(name => {
            const description = candidates.find(tool => tool.name === name)?.description ?? ''
            return `- ${name}: ${description.trim().split(/\r?\n/u)[0]}`
          })
          .join('\n')}`
      const details: ToolSearchToolDetails = { loaded }
      return {
        output: [{ type: 'text', text }],
        details,
        ...(loaded.length === 0 ? {} : { control: { addTools: loaded } }),
      }
    },
  })
}

/** 装配生产级 `tool-search` 扩展（与 pi-durable 内置同名，直接替换上游默认实现）。 */
export function createRuntimeToolSearchExtension(): Extension {
  return defineExtension({ name: 'tool-search', tools: [createRuntimeToolSearchTool()] })
}
