import { CODEMODE_TOOL_NAME } from '@earendil-works/pi-durable/codemode'
import { TOOL_SEARCH_TOOL_NAME } from '@earendil-works/pi-durable/tool-search'

/** 提示词渲染时模型侧可见的 agent 工具目录：`tools` 为直接工具集，`callable` 为 codemode 脚本内可调用集，`deferred` 为可经 tool_search 按需加载集。 */
export type ToolCatalog = {
  tools: readonly { name: string }[]
  callable: readonly { name: string }[]
  deferred?: readonly { name: string }[]
}

/** 一个工具在本请求中的调用路由：直接调用 / 经 codemode 脚本调用 / 经 tool_search 按需加载 / 本请求不可用。 */
export type ToolRoute = 'direct' | 'codemode' | 'deferred' | 'unavailable'

/**
 * 功能：按 Pi 将随请求发给模型的 agent 目录，解析某工具在本请求中的真实调用路由。
 * @param agent 本请求可见的工具目录（直接工具集、codemode 可调用集与延迟工具集）。
 * @param name 工具名。
 * @returns 'direct' 出现在直接工具集；'codemode' codemode 开启且工具在其可调用集合中；'deferred' tool_search 可用且工具在延迟集中；'unavailable' 均不可达。
 */
export function resolveToolRoute(agent: ToolCatalog, name: string): ToolRoute {
  if (agent.tools.some(tool => tool.name === name)) return 'direct'
  if (agent.tools.some(tool => tool.name === CODEMODE_TOOL_NAME)
    && agent.callable.some(tool => tool.name === name)) return 'codemode'
  if (agent.tools.some(tool => tool.name === TOOL_SEARCH_TOOL_NAME)
    && (agent.deferred?.some(tool => tool.name === name) ?? false)) return 'deferred'
  return 'unavailable'
}

/**
 * 功能：为一条当前请求确实可用的路由生成一行调用指引文案。
 * @param name 工具名。
 * @param route resolveToolRoute 的结果。
 * @param args 可选的参数示意（如 `path, offset`），插入调用示例中。
 * @param lang 文案语言，默认中文。
 * @returns 对应语言的调用写法；route 为 'unavailable' 时返回 undefined，由调用方过滤。
 */
export function toolRouteInstruction(name: string, route: ToolRoute, args?: string, lang: 'en' | 'zh' = 'zh'): string | undefined {
  if (route === 'direct') return lang === 'zh'
    ? `直接调用 \`${name}${args === undefined ? '' : `(${args})`}\``
    : `Call \`${name}${args === undefined ? '' : `(${args})`}\` directly.`
  if (route === 'codemode') {
    if (lang === 'zh') return `在 \`${CODEMODE_TOOL_NAME}\` 脚本里调用 \`await tools.${name}(${args ?? '{ ... }'})\``
    return `Through \`${CODEMODE_TOOL_NAME}\`, call \`await tools.${name}(${args ?? '{ ... }'})\` inside the script.`
  }
  if (route === 'deferred') {
    return lang === 'zh'
      ? `先调用 \`${TOOL_SEARCH_TOOL_NAME}\` 加载 \`${name}\`，再调用 \`${name}${args === undefined ? '' : `(${args})`}\``
      : `Load \`${name}\` with \`${TOOL_SEARCH_TOOL_NAME}\`, then call \`${name}${args === undefined ? '' : `(${args})`}\`.`
  }
  return undefined
}
