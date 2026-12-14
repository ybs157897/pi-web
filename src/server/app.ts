import { Hono } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import { basename, relative } from 'node:path'
import { userInfo } from 'node:os'
import { z } from 'zod'
import packageJson from '../../package.json' with { type: 'json' }
import type { ConversationDetail, CreateConversationInput, ProviderInput, SubmitInput, UpdateConversationInput } from '../shared/types.ts'
import { COLLAPSE_TIMINGS, CODEMODE_MODES, PERFORMANCE_USAGE_MODES, SHORTCUT_COMMANDS, TOOL_LOADING_MODES, TRANSCRIPT_VIEW_MODES } from '../shared/types.ts'
import type { Runtime } from './contracts.ts'
import { isDefectNumber } from './automation/wetrack.ts'
import { PLUGIN_UI_PAGE_CONTENT_TYPE } from './plugins/ui.ts'
import { RuntimeError } from './runtime-errors.ts'
import { hooksEntrySchema, hooksSaveSchema, hooksTrustSchema } from './runtime/hooks.ts'

/** SSE 长连接心跳间隔（毫秒），防止长推理/长编译静默期间代理或浏览器断连。 */
const SSE_HEARTBEAT_MS = (() => {
  const raw = process.env.PI_WEB_SSE_HEARTBEAT_MS
  const parsed = raw === undefined ? 15_000 : Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 1_000 ? parsed : 15_000
})()
const SSE_HEARTBEAT_BYTES = new TextEncoder().encode(': keepalive\n\n')

/** 根据会话体量计算流式快照合并节流间隔：长会话降低高频全量序列化开销，终态立即刷新。 */
function streamingThrottleMs(messageCount: number): number {
  if (messageCount >= 150) return 400
  if (messageCount >= 60) return 200
  return 0
}

/** 构造应用版本号 */
const packageVersion: string = packageJson.version

/** JSON 请求体字节上限（16 MB）。 */
const JSON_BODY_LIMIT = 16 * 1024 * 1024
/** 单张图片的 base64 解码后字节上限（4 MB）。 */
const IMAGE_LIMIT = 4 * 1024 * 1024
/** 一次提交中全部附件（图片+文件）合计字节上限（8 MB）。 */
const TOTAL_IMAGE_LIMIT = 8 * 1024 * 1024
/** 允许上传的图片 MIME 类型。 */
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
/** 合法思考级别枚举值。 */
const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
/** 合法访问模式枚举值。 */
const accessModes = ['readOnly', 'workspaceWrite', 'fullAccess'] as const

/** 通用资源 id 校验：1–160 字符，仅字母数字与 `._~-`。 */
const identifier = z.string().min(1).max(160).regex(/^[a-zA-Z0-9._~-]+$/)
const pluginNameSchema = z.string().min(1).max(128)
const pluginIdParam = z.string().min(3).max(200)
const modelRef = z.object({
  provider: z.string().min(1).max(100),
  modelId: z.string().min(1).max(256),
}).strict()

const createSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  model: modelRef.optional(),
  thinkingLevel: z.enum(thinkingLevels).optional(),
  workspaceId: identifier.optional(),
  accessMode: z.enum(accessModes).optional(),
  kind: z.literal('defectAnalysis').optional(),
}).strict()

const updateSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  archived: z.boolean().optional(),
  pinned: z.boolean().optional(),
  model: modelRef.optional(),
  thinkingLevel: z.enum(thinkingLevels).optional(),
  workspaceId: identifier.optional(),
  accessMode: z.enum(accessModes).optional(),
}).strict().refine(value => Object.keys(value).length > 0)

/**
 * 构建一个 base64 二进制字段 schema：长度上限按 base64 膨胀率换算，校验字符集与 padding，
 * 且要求 round-trip 一致（拒绝非规范编码）。
 * @param limit 解码后允许的最大字节数。
 */
function binarySchema(limit: number) {
  return z.string().min(4).max(Math.ceil(limit / 3) * 4 + 4).refine(value => {
    if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false
    const bytes = Buffer.from(value, 'base64')
    return bytes.length <= limit && bytes.toString('base64') === value
  })
}
/** 消息提交中的单张图片：base64 数据 + 允许的 MIME 类型。 */
const imageSchema = z.object({ data: binarySchema(IMAGE_LIMIT), mimeType: z.enum(IMAGE_TYPES) }).strict()
const fileSchema = z.object({
  name: z.string().min(1).max(255).refine(value => value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\\') && !value.includes('\0')),
  data: binarySchema(TOTAL_IMAGE_LIMIT),
  mimeType: z.string().max(160).regex(/^[A-Za-z0-9.+_-]+\/[A-Za-z0-9.+_-]+$/),
}).strict()
const submitObject = z.object({
  text: z.string().max(200_000), requestId: z.string().min(1).max(160),
  whenBusy: z.enum(['steer', 'followUp', 'reject']).optional(),
  images: z.array(imageSchema).max(4).optional(), files: z.array(fileSchema).max(8).optional(),
}).strict()
/** 校验一次提交的全部附件（图片+文件）base64 解码后总字节不超过 TOTAL_IMAGE_LIMIT。 */
function withinAttachmentBudget(input: { images?: Array<{ data: string }>; files?: Array<{ data: string }> }): boolean {
  return [...input.images ?? [], ...input.files ?? []].reduce((sum, item) => sum + Buffer.byteLength(item.data, 'base64'), 0) <= TOTAL_IMAGE_LIMIT
}
const goalSchema = z.object({
  action: z.enum(['create', 'edit', 'pause', 'resume', 'complete', 'clear']),
  objective: z.string().trim().min(1).max(2000).optional(),
  maxGoalRounds: z.number().int().min(1).max(50).optional(),
  blockedReason: z.string().trim().min(1).max(500).optional(),
}).strict().refine(value => value.action !== 'create' || value.objective !== undefined, { message: 'create needs an objective' })
const planSchema = z.object({ active: z.boolean() }).strict()
const branchNameSchema = z.object({ branchName: z.string().trim().min(1).max(255) }).strict()
const gitCommitSchema = z.object({ message: z.string().trim().min(1).max(10_000), includeUnstaged: z.boolean() }).strict()
const gitCommitMessageSchema = z.object({ conversationId: z.string().min(1).max(200).optional(), includeUnstaged: z.boolean() }).strict()
const childMessageSchema = z.object({
  text: z.string().min(1).max(20_000), requestId: z.string().min(1).max(160),
}).strict()

const submitSchema = submitObject.refine(withinAttachmentBudget).refine(input => input.text.trim().length > 0 || !!input.images?.length || !!input.files?.length)
const editQueueSchema = submitObject.extend({ whenBusy: z.enum(['steer', 'followUp']) }).refine(withinAttachmentBudget).refine(input => input.text.trim().length > 0 || !!input.images?.length || !!input.files?.length)
const jsonObject = z.record(z.string(), z.unknown())
const headersSchema = z.record(z.string().min(1).max(160).regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/), z.string().max(8192).refine(value => !/[\r\n]/.test(value)))
const providerSchema = z.object({
  id: z.string().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  name: z.string().trim().min(1).max(120),
  baseUrl: z.string().max(2048).refine(value => {
    if (value === '') return true
    try {
      const url = new URL(value)
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
    } catch {
      return false
    }
  }).optional(),
  apiKey: z.string().max(4096).optional(), api: z.string().min(1).max(100).optional(),
  headers: headersSchema.optional(), compat: jsonObject.optional(),
  models: z.array(z.object({
    id: z.string().min(1).max(256), name: z.string().trim().min(1).max(160),
    reasoning: z.boolean().optional(), contextWindow: z.number().int().positive().max(10_000_000).optional(),
    api: z.string().max(100).optional(), baseUrl: z.string().url().optional(),
    input: z.array(z.enum(['text', 'image'])).optional(), maxTokens: z.number().int().positive().optional(),
    headers: headersSchema.optional(), compat: jsonObject.optional(), cost: jsonObject.optional(),
    inputLimits: jsonObject.optional(), thinkingLevelMap: jsonObject.optional(), promptCache: jsonObject.optional(),
    samplingParams: jsonObject.optional(), samplingParamsByThinkingLevel: jsonObject.optional(),
  }).passthrough()).min(1).max(2000),
}).strict()
const shortcutsSchema = z.object(Object.fromEntries(SHORTCUT_COMMANDS.map(name => [name, z.string().min(1).max(80).optional()]))).strict()
const settingsSchema = z.object({
  theme: z.enum(['system', 'light', 'dark']).optional(), locale: z.enum(['zh', 'en']).optional(),
  fontSize: z.number().int().min(12).max(20).optional(), codeFontSize: z.number().int().min(10).max(16).optional(), terminalFontSize: z.number().int().min(10).max(20).optional(),
  textFontFamily: z.string().max(500).optional(), codeFontFamily: z.string().max(500).optional(), terminalFontFamily: z.string().max(500).optional(),
  transcriptView: z.enum(TRANSCRIPT_VIEW_MODES).optional(), collapseTiming: z.enum(COLLAPSE_TIMINGS).optional(),
  performanceUsage: z.enum(PERFORMANCE_USAGE_MODES).optional(),
  codingViews: z.boolean().optional(), busySendMode: z.enum(['followUp', 'steer']).optional(), defaultModel: modelRef.nullable().optional(),
  fastModel: modelRef.nullable().optional(),
  modelAllowlist: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  defaultThinkingLevel: z.enum(thinkingLevels).optional(), defaultAccessMode: z.enum(accessModes).optional(),
  codemodeMode: z.enum(CODEMODE_MODES).optional(),
  toolLoading: z.enum(TOOL_LOADING_MODES).optional(),
  memoryEnabled: z.boolean().optional(),
  chineseReasoning: z.boolean().optional(),
  showAnalysisConversations: z.boolean().optional(),
  defaultWorkspaceId: identifier.nullable().optional(), shortcuts: shortcutsSchema.nullable().optional(),
}).strict().refine(value => Object.keys(value).length > 0)
const workspaceSchema = z.object({ path: z.string().min(1).max(4096).refine(value => !value.includes('\0')), name: z.string().trim().min(1).max(120).optional() }).strict()
const automationRuleSchema = z.string().trim().min(1).max(2_000)
const automationSchema = z.object({
  name: z.string().trim().min(1).max(120), prompt: z.string().trim().min(1).max(100_000),
  status: z.enum(['active', 'paused', 'ended']).optional(),
  rrule: automationRuleSchema.optional(),
  // An IANA zone carries a slash (`Asia/Shanghai`), so the identifier pattern does not apply.
  // IANA 时区带斜杠（如 `Asia/Shanghai`），因此 identifier 的字符模式不适用。
  timeZone: z.string().min(1).max(80).regex(/^[A-Za-z0-9_+\-/]+$/u).optional(),
  target: z.enum(['session', 'new_once', 'new']).optional(), sessionId: identifier.optional(),
  accessMode: z.enum(['readOnly', 'workspaceWrite', 'fullAccess']).optional(),
  model: modelRef.optional(), workspaceId: identifier.optional(),
}).strict()
const automationPatchSchema = automationSchema.partial().extend({
  rrule: automationRuleSchema.nullable().optional(),
  sessionId: identifier.nullable().optional(),
}).refine(value => Object.keys(value).length > 0)
const wetrackWorkspaceSchema = z.object({ workspaceId: identifier.nullable().optional(), thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional() }).strict()
const pluginMarketplaceSchema = z.object({ source: z.string().trim().min(1).max(4_096) }).strict()
const pluginInstallSchema = z.object({ marketplace: identifier, name: pluginNameSchema, requestId: z.string().min(1).max(256).optional() }).strict()
const pluginEnabledSchema = z.object({ enabled: z.boolean() }).strict()
const pluginUpdateSchema = z.object({ pluginId: pluginIdParam }).strict()
const pluginIdSchema = pluginIdParam.regex(/^[a-z0-9][a-z0-9._-]{0,127}@[a-z0-9][a-z0-9._-]{0,63}$/u)
/** 带命名空间的插件 MCP 服务器名（`plugin_<name>_<server>`，可带 hash 后缀）。 */
const pluginUiServerName = z.string().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/u)
/** 资源 URI 必须带 scheme，且不含裸空白或控制字符。 */
const pluginUiResourceUri = z.string().min(1).max(2_048)
  .regex(/^[A-Za-z][A-Za-z0-9+.-]*:[^\s\u0000-\u001f]*$/u)
const pluginUiPageQuery = z.object({
  pluginId: pluginIdSchema,
  serverName: pluginUiServerName,
  uri: pluginUiResourceUri,
}).strict()
const pluginUiCallSchema = z.object({
  conversationId: identifier.optional(),
  pluginId: pluginIdSchema,
  serverName: pluginUiServerName,
  tool: z.string().min(1).max(200).regex(/^[^\s\u0000-\u001f]+$/u),
  arguments: z.unknown().optional(),
}).strict()
const pluginUiReadResourceSchema = z.object({
  pluginId: pluginIdSchema,
  serverName: pluginUiServerName,
  uri: pluginUiResourceUri,
}).strict()

const interactionAnswerSchema = z.object({  answers: z.array(z.object({
    id: z.string().min(1).max(160),
    selected: z.array(z.string().min(1).max(200)).max(64),
    custom: z.string().max(4_000).optional(),
  }).strict()).min(1).max(8),
}).strict()

/** API 层校验失败错误：直接携带 HTTP 状态码与错误码，publicFailure 原样转成响应。 */
class ApiFault extends Error {
  constructor(readonly status: 400 | 403 | 413 | 415, readonly code: string, message: string) {
    super(message)
    this.name = 'ApiFault'
  }
}

/** 未知来源错误的宽松形态（code/message 均可能是任意类型）。 */
type RuntimeFailure = { code?: unknown; message?: unknown }
/** 可直接返回给客户端的失败形态：状态码 + 稳定错误码 + 已脱敏消息。 */
type PublicFailure = { status: 400 | 403 | 404 | 409 | 413 | 415 | 422 | 500 | 502; code: string; message: string }

/**
 * 校验并归一化 HTTP authority（Host 头或 URL host 部分）。
 * @param authority Host 头或 URL host 原文。
 * @returns 归一化 host 与去括号后的 hostname；含空白、凭据、路径、查询、逗号列表或非法主机名时返回 undefined。
 */
function parseAuthority(authority: string): { normalized: string; hostname: string } | undefined {
  const value = authority.trim().toLowerCase()
  if (value.length === 0 || value.includes(',') || /[\s\\]/.test(value)) return undefined
  try {
    const url = new URL(`http://${value}`)
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || hostname.length === 0) return undefined
    return { normalized: url.host, hostname }
  } catch {
    return undefined
  }
}

/**
 * 校验请求的 Host 是否为本机权威（localhost / 127.0.0.1 / ::1）。
 * @param authority Host 头或 URL host 原文。
 * @returns 归一化 host 与 hostname；含凭据、路径、查询、逗号列表或非本机名时返回 undefined。
 */
function isLocalAuthority(authority: string): { normalized: string; hostname: string } | undefined {
  const parsed = parseAuthority(authority)
  if (!parsed) return undefined
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== '::1') return undefined
  return parsed
}

/**
 * 把任意抛出的错误翻译为可公开返回的失败形态。
 * @param error 捕获到的错误。
 * @returns ApiFault 原样映射；RuntimeError 按判别码映射状态码并脱敏消息（压平空白、
 * 抹掉 Bearer/密钥、限 240 字符）；带 code 的未知错误按有限映射返回固定文案；其余一律 500。
 */
function publicFailure(error: unknown): PublicFailure {
  if (error instanceof ApiFault) {
    return { status: error.status, code: error.code, message: error.message }
  }

  if (error instanceof RuntimeError) {
    const statuses = {
      NOT_FOUND: 404, CONFLICT: 409, MODEL_UNAVAILABLE: 422, INVALID_INPUT: 400, FORBIDDEN: 403, UNSUPPORTED: 422, PROVIDER_ERROR: 502,
      MARKETPLACE_NOT_FOUND: 404, PLUGIN_NOT_FOUND: 404, PLUGIN_ALREADY_INSTALLED: 409, PLUGIN_SOURCE_INVALID: 400,
      PLUGIN_CHECKSUM_MISMATCH: 422, PLUGIN_UNSUPPORTED_SOURCE: 422, PLUGIN_DEPENDENCY_MISSING: 422, PLUGIN_UI_UNAVAILABLE: 422,
      ACCESS_DENIED: 403, PLAN_BLOCKED: 409,
    } as const
    const message = error.message.replace(/[\r\n\t]+/g, ' ').replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]').replace(/\b(?:sk|key|token|secret)[-_][A-Za-z0-9._~+/-]{8,}/gi, '[redacted]').trim().slice(0, 240)
    return { status: statuses[error.code], code: error.code, message: message || 'The operation could not be completed' }
  }

  const code = typeof error === 'object' && error !== null ? (error as RuntimeFailure).code : undefined
  switch (code) {
    case 'NOT_FOUND':
      return { status: 404, code, message: 'Conversation not found' }
    case 'CONFLICT':
      return { status: 409, code, message: 'The operation conflicts with the current state' }
    case 'MODEL_UNAVAILABLE': {
      const source = typeof (error as RuntimeFailure).message === 'string' ? (error as RuntimeFailure).message as string : 'The selected model is unavailable'
      const message = source.replace(/[\r\n\t]+/g, ' ').replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]').replace(/\b(?:sk|key|token|secret)[-_][A-Za-z0-9._~+/-]{8,}/gi, '[redacted]').trim().slice(0, 240)
      return { status: 422, code, message: message || 'The selected model is unavailable' }
    }
    case 'INVALID_INPUT':
      return { status: 400, code, message: 'The request is invalid' }
    case 'FORBIDDEN':
      return { status: 403, code, message: 'This operation is not allowed by the current access mode' }
    default:
      return { status: 500, code: 'internal_error', message: 'Internal server error' }
  }
}

/**
 * 读取并校验 JSON 请求体。
 * @param request 原始请求。
 * @param schema zod 校验 schema。
 * @returns 校验通过的数据。
 * 内部逻辑：Content-Type 必须 application/json（否则 415）；Content-Length 超 16MB 或流式读取
 * 累计超限时 413（超限即取消 reader）；非 UTF-8 JSON 或 schema 不过时 400。
 */
async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') throw new ApiFault(415, 'unsupported_media_type', 'Content-Type must be application/json')

  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) throw new ApiFault(400, 'invalid_content_length', 'Invalid Content-Length')
    if (Number(contentLength) > JSON_BODY_LIMIT) throw new ApiFault(413, 'body_too_large', 'Request body is too large')
  }

  if (!request.body) throw new ApiFault(400, 'invalid_json', 'A JSON request body is required')
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > JSON_BODY_LIMIT) {
        await reader.cancel()
        throw new ApiFault(413, 'body_too_large', 'Request body is too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  let parsed: unknown
  try {
    const bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), length)
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new ApiFault(400, 'invalid_json', 'Request body must be valid UTF-8 JSON')
  }
  const result = schema.safeParse(parsed)
  if (!result.success) throw new ApiFault(400, 'invalid_body', 'Request body is invalid')
  return result.data
}

/** 校验并返回路径参数中的资源 id；非法抛 400 invalid_id。 */
function pathId(value: string): string {
  const result = identifier.safeParse(value)
  if (!result.success) throw new ApiFault(400, 'invalid_id', 'Resource id is invalid')
  return result.data
}
/** 校验并返回路径参数中的插件 id（形如 name@version）；非法抛 400 PLUGIN_NOT_FOUND。 */
function pluginId(value: string): string {
  const result = pluginIdSchema.safeParse(value)
  if (!result.success) throw new ApiFault(400, 'PLUGIN_NOT_FOUND', 'Plugin id is invalid')
  return result.data
}
/** 校验查询参数中的文件路径：长度限 4096 且不得含空字符；undefined 视为空串。 */
function filePath(value: string | undefined): string {
  const path = value ?? ''
  if (path.length > 4096 || path.includes('\0')) throw new ApiFault(400, 'invalid_path', 'File path is invalid')
  return path
}

/** 把会话详情编码为一帧 SSE `snapshot` 事件。 */
function sseFrame(data: ConversationDetail): Uint8Array {
  return new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify(data)}\n\n`)
}

/** 编码一帧无载荷的 SSE 事件（ready/changed 等）。 */
function sseEvent(event: string): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: {}\n\n`)
}

/**
 * 功能：创建本地 JSON API（Hono 应用），并持有活跃 SSE 订阅的生命周期。
 * 贡献：全部 /api 路由（会话、交互、模型、provider、设置、个性化、工作区、文件、Git、
 * 技能、插件、反馈、自动化、WeTrack），以及三条 SSE 流（会话快照、模型目录、插件概览）。
 * @param runtime 运行时实现（contracts.ts 的 Runtime）。
 * @param options.demo 演示模式标记（health 返回）；options.staticRoot 生产静态资源根目录；
 *               options.allowRemoteHosts 局域网/非回环监听时放行合法远端 Host（仍严格要求同源）。
 * @returns Hono 应用对象，附加 shutdown()：中止 SSE（AbortController）并等待全部活跃流结束。
 * 内部逻辑：全局中间件做权威与同源校验（默认仅限本机，局域网模式放行合法 Host 但继续拒绝跨站）、关闭期返回 503，并设置安全响应头；
 * SSE 流监听 shutdown 信号与请求 abort 信号，脏标记 + 背压等待推快照；插件流按 watchPlugins
 * 推送最新概览。静态模式挂根级资源、/assets 与 SPA 回退（API 404 除外）。
 */
export function createApp(runtime: Runtime, options: { demo?: boolean; staticRoot?: string; allowRemoteHosts?: boolean } = {}) {
  const app = new Hono()
  const shutdown = new AbortController()
  const activeStreams = new Set<Promise<void>>()
  let shuttingDown = false
  const allowRemoteHosts = options.allowRemoteHosts === true
  const parseAllowedAuthority = allowRemoteHosts ? parseAuthority : isLocalAuthority

  app.use('*', async (c, next) => {
    const authority = c.req.header('host') ?? new URL(c.req.url).host
    const requestHost = authority ? parseAllowedAuthority(authority) : undefined
    if (!requestHost) {
      return allowRemoteHosts
        ? c.json({ error: 'Invalid host header', code: 'invalid_host' }, 403)
        : c.json({ error: 'Local requests only', code: 'local_host_required' }, 403)
    }

    const origin = c.req.header('origin')
    if (origin !== undefined) {
      try {
        const parsed = new URL(origin)
        const originHost = parseAllowedAuthority(parsed.host)
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || !originHost || originHost.normalized !== requestHost.normalized) {
          return c.json({ error: 'Cross-origin requests are not allowed', code: 'cross_origin' }, 403)
        }
      } catch {
        return c.json({ error: 'Cross-origin requests are not allowed', code: 'cross_origin' }, 403)
      }
    }
    const isApiRequest = c.req.path === '/api' || c.req.path.startsWith('/api/')
    const isTopLevelDocumentNav = !isApiRequest && (c.req.method === 'GET' || c.req.method === 'HEAD') && c.req.header('sec-fetch-mode') === 'navigate'
    if (c.req.header('sec-fetch-site') === 'cross-site' && !isTopLevelDocumentNav) {
      return c.json({ error: 'Cross-origin requests are not allowed', code: 'cross_origin' }, 403)
    }
    if (shuttingDown) return c.json({ error: 'Server is shutting down', code: 'server_shutdown' }, 503)

    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    await next()
  })

  app.get('/api/health', c => c.json({ ok: true, demo: options.demo === true, version: packageVersion, user: userInfo().username }))
  app.get('/api/conversations', async c => c.json({ conversations: await runtime.list() }))
  app.post('/api/conversations', async c => {
    const input = await readJson(c.req.raw, createSchema) as CreateConversationInput
    return c.json(await runtime.create(input), 201)
  })
  app.get('/api/conversations/:id/events', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)

    let dirty = false
    let wakeChange: (() => void) | undefined
    let wakeDemand: (() => void) | undefined
    let unwatch: (() => Promise<void>) | undefined
    try {
      unwatch = await runtime.watch(id.data, () => {
        dirty = true
        wakeChange?.()
      })
      const initial = await runtime.detail(id.data)
      let signalShutdown: (() => void) | undefined
      let signalRequestAbort: (() => void) | undefined
      const wakeAll = () => {
        wakeChange?.()
        wakeDemand?.()
      }
      const streamTask = (async (controller: ReadableStreamDefaultController<Uint8Array>, isCancelled: () => boolean): Promise<void> => {
        let heartbeatTimer: ReturnType<typeof setInterval> | undefined
        let throttleTimer: ReturnType<typeof setTimeout> | undefined
        try {
          let lastPushAt = Date.now()
          let lastMessageCount = initial.messages.length
          let lastBusy = initial.conversation.busy
          if (!isCancelled() && !shutdown.signal.aborted) controller.enqueue(sseFrame(initial))
          heartbeatTimer = setInterval(() => {
            if (isCancelled() || shutdown.signal.aborted) return
            if (controller.desiredSize !== null && controller.desiredSize <= 0) return
            try { controller.enqueue(SSE_HEARTBEAT_BYTES) } catch { /* stream closed */ }
          }, SSE_HEARTBEAT_MS)
          heartbeatTimer.unref?.()

          while (!isCancelled() && !shutdown.signal.aborted) {
            if (dirty) {
              while (controller.desiredSize !== null && controller.desiredSize <= 0 && !isCancelled() && !shutdown.signal.aborted) {
                await new Promise<void>(resolve => {
                  wakeDemand = resolve
                  if (controller.desiredSize === null || controller.desiredSize > 0 || shutdown.signal.aborted || isCancelled()) {
                    wakeDemand = undefined
                    resolve()
                  }
                })
                wakeDemand = undefined
              }
              if (isCancelled() || shutdown.signal.aborted) break
              const interval = lastBusy ? streamingThrottleMs(lastMessageCount) : 0
              const waitMs = interval > 0 ? interval - (Date.now() - lastPushAt) : 0
              if (waitMs > 0) {
                await new Promise<void>(resolve => {
                  throttleTimer = setTimeout(() => { throttleTimer = undefined; resolve() }, waitMs)
                  throttleTimer.unref?.()
                })
                if (isCancelled() || shutdown.signal.aborted) break
              }
              dirty = false
              const detail = await runtime.detail(id.data)
              lastPushAt = Date.now()
              lastMessageCount = detail.messages.length
              lastBusy = detail.conversation.busy
              if (!isCancelled() && !shutdown.signal.aborted) controller.enqueue(sseFrame(detail))
              continue
            }
            await new Promise<void>(resolve => {
              wakeChange = resolve
              if (dirty || shutdown.signal.aborted || isCancelled()) {
                wakeChange = undefined
                resolve()
              }
            })
            wakeChange = undefined
          }
        } catch (streamError) {
          if (!isCancelled()) {
            const failure = publicFailure(streamError)
            try {
              controller.enqueue(new TextEncoder().encode(`event: error\ndata: ${JSON.stringify({ error: failure.message, code: failure.code })}\n\n`))
            } catch {
              // 客户端已关闭流。
            }
          }
        } finally {
          if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
          if (throttleTimer !== undefined) clearTimeout(throttleTimer)
          if (signalShutdown) shutdown.signal.removeEventListener('abort', signalShutdown)
          if (signalRequestAbort) c.req.raw.signal.removeEventListener('abort', signalRequestAbort)
          try {
            await unwatch?.()
          } catch (cleanupError) {
            // 订阅正在结束，没有活跃请求可报告这次清理失败。
            void cleanupError
          }
          if (!isCancelled()) {
            try {
              controller.close()
            } catch {
              // 客户端已关闭流。
            }
          }
        }
      })

      let cancelStream: (() => void) | undefined
      let task: Promise<void> | undefined
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let cancelled = false
          cancelStream = () => {
            cancelled = true
            wakeAll()
          }
          signalShutdown = wakeAll
          signalRequestAbort = () => cancelStream?.()
          shutdown.signal.addEventListener('abort', signalShutdown, { once: true })
          c.req.raw.signal.addEventListener('abort', signalRequestAbort, { once: true })
          if (c.req.raw.signal.aborted) signalRequestAbort()
          task = streamTask(controller, () => cancelled)
          activeStreams.add(task)
          void task.finally(() => activeStreams.delete(task as Promise<void>))
        },
        async cancel() {
          cancelStream?.()
          await task
        },
        pull() {
          wakeDemand?.()
        },
      })
      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      })
    } catch (error) {
      try {
        await unwatch?.()
      } catch (cleanupError) {
        // 失败的订阅本来就要被丢弃。
        void cleanupError
      }
      throw error
    }
  })
  app.get('/api/conversations/:id', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    return c.json(await runtime.detail(id.data))
  })
  app.patch('/api/conversations/:id', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    const input = await readJson(c.req.raw, updateSchema) as UpdateConversationInput
    return c.json(await runtime.update(id.data, input))
  })
  app.post('/api/conversations/:id/messages', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    const input = await readJson(c.req.raw, submitSchema) as SubmitInput
    return c.json(await runtime.submit(id.data, input), 202)
  })
  app.post('/api/conversations/:id/stop', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    await runtime.stop(id.data)
    return c.json({ ok: true })
  })
  app.post('/api/conversations/:id/interactions/:callId/answer', async c => {
    const id = pathId(c.req.param('id'))
    const callId = pathId(c.req.param('callId'))
    const input = await readJson(c.req.raw, interactionAnswerSchema)
    return c.json(await runtime.answerInteraction(id, callId, input.answers))
  })
  app.post('/api/conversations/:id/interactions/:callId/cancel', async c => {
    const id = pathId(c.req.param('id'))
    const callId = pathId(c.req.param('callId'))
    return c.json(await runtime.cancelInteraction(id, callId))
  })
  app.post('/api/conversations/:id/goal', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    const input = await readJson(c.req.raw, goalSchema)
    return c.json(await runtime.goal(id.data, input))
  })
  app.post('/api/conversations/:id/plan', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    const input = await readJson(c.req.raw, planSchema)
    return c.json(await runtime.setPlan(id.data, input.active))
  })
  app.get('/api/conversations/:id/team', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    return c.json({ team: await runtime.team(id.data) })
  })
  app.get('/api/conversations/:id/children', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    return c.json({ subagents: await runtime.children(id.data) })
  })
  app.post('/api/conversations/:id/children/:childId/messages', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    const childId = identifier.safeParse(c.req.param('childId'))
    if (!id.success || !childId.success) return c.json({ error: 'Conversation or subagent id is invalid', code: 'invalid_id' }, 400)
    const input = await readJson(c.req.raw, childMessageSchema)
    return c.json({ subagents: await runtime.childMessage(id.data, childId.data, input) }, 202)
  })
  app.post('/api/conversations/:id/children/:childId/stop', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    const childId = identifier.safeParse(c.req.param('childId'))
    if (!id.success || !childId.success) return c.json({ error: 'Conversation or subagent id is invalid', code: 'invalid_id' }, 400)
    return c.json({ subagents: await runtime.childStop(id.data, childId.data) })
  })
  app.post('/api/conversations/:id/compact', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    await runtime.compact(id.data)
    return c.json({ ok: true }, 202)
  })
  app.get('/api/conversations/:id/trajectory', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    const text = await runtime.trajectory(id.data)
    return new Response(text, { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } })
  })
  app.get('/api/conversations/:id/scorecards', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    return c.json({ scorecards: await runtime.conversationScorecards(id.data) })
  })
  app.get('/api/telemetry/overview', async c => {
    const rawLimit = c.req.query('limit')
    const parsedLimit = rawLimit === undefined ? undefined : Number(rawLimit)
    const limit = parsedLimit !== undefined && Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 50
      ? parsedLimit
      : undefined
    return c.json(await runtime.telemetryOverview(limit))
  })
  app.delete('/api/conversations/:id/queue/:submissionId', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    const submissionId = identifier.safeParse(c.req.param('submissionId'))
    if (!id.success || !submissionId.success) return c.json({ error: 'Conversation or submission id is invalid', code: 'invalid_id' }, 400)
    await runtime.removeQueued(id.data, submissionId.data)
    return c.json({ ok: true })
  })
  app.post('/api/conversations/:id/fork', async c => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Conversation id is invalid', code: 'invalid_id' }, 400)
    const input = await readJson(c.req.raw, z.object({ entryId: identifier }).strict())
    return c.json(await runtime.fork(id.data, input.entryId), 201)
  })
  app.get('/api/models', async c => c.json(await runtime.catalog()))
  /**
   * 模型目录 SSE：宿主报告设置或适配器变化时 DSH 会刷新模型选择器；Pi Web 用 SSE 做同一件事——
   * 本窗口、另一个 pi-web 实例或手工编辑的全局 models.json 的变更都在此广播，
   * 打开中的输入框永远不会持有过期的模型目录。
   */
  app.get('/api/models/events', c => {
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    let onAbort: (() => void) | undefined
    const cleanup = (): void => {
      if (cancelled) return
      cancelled = true
      unsubscribe?.()
      unsubscribe = undefined
      if (onAbort) {
        shutdown.signal.removeEventListener('abort', onAbort)
        c.req.raw.signal.removeEventListener('abort', onAbort)
      }
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (): void => {
          if (cancelled) return
          try { controller.enqueue(sseEvent('changed')) }
          catch { cleanup() }
        }
        unsubscribe = runtime.watchModels(send)
        onAbort = () => {
          cleanup()
          try { controller.close() }
          catch { /* 客户端已关闭流 */ }
        }
        shutdown.signal.addEventListener('abort', onAbort, { once: true })
        c.req.raw.signal.addEventListener('abort', onAbort, { once: true })
        if (shutdown.signal.aborted || c.req.raw.signal.aborted) {
          onAbort()
          return
        }
        controller.enqueue(sseEvent('ready'))
      },
      cancel() { cleanup() },
    })
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    })
  })
  app.post('/api/providers', async c => {
    const input = await readJson(c.req.raw, providerSchema) as ProviderInput
    await runtime.saveProvider(input)
    return c.json({ ok: true })
  })

  app.get('/api/capabilities', c => c.json(runtime.capabilities()))
  app.get('/api/settings', c => c.json(runtime.settings()))
  app.patch('/api/settings', async c => c.json(await runtime.updateSettings(await readJson(c.req.raw, settingsSchema))))
  // 个性化编辑器读写用户级 AGENTS.md；字节上限在服务端强制，因为同一文件也进入提示词。
  app.get('/api/personalization', async c => c.json(await runtime.personalization()))
  app.put('/api/personalization', async c => {
    const input = await readJson(c.req.raw, z.object({ content: z.string() }).strict())
    return c.json(await runtime.savePersonalization(input.content))
  })
  app.get('/api/mcp', c => c.json(runtime.mcp()))
  // 钩子设置页：双来源清单、配置写回、项目级信任批准/撤销、条目删除与启停。
  app.get('/api/hooks', async c => c.json(await runtime.hooks(c.req.query('workspaceId'))))
  app.put('/api/hooks', async c => c.json(await runtime.saveHooks(await readJson(c.req.raw, hooksSaveSchema))))
  app.post('/api/hooks/trust', async c => {
    await runtime.trustHook(await readJson(c.req.raw, hooksTrustSchema))
    return c.json({ ok: true })
  })
  app.delete('/api/hooks/trust', async c => {
    await runtime.revokeHook(await readJson(c.req.raw, hooksTrustSchema))
    return c.json({ ok: true })
  })
  app.post('/api/hooks/remove', async c => c.json(await runtime.removeHookEntry(await readJson(c.req.raw, hooksEntrySchema))))
  app.post('/api/hooks/enabled', async c => c.json(await runtime.setHookEnabled(await readJson(c.req.raw, hooksEntrySchema.extend({ enabled: z.boolean() })))))
  app.post('/api/settings/open-config', async c => {
    await runtime.openConfigFile()
    return c.json({ ok: true })
  })
  app.get('/api/workspaces', c => c.json({ workspaces: runtime.workspaces() }))
  app.post('/api/workspaces', async c => c.json({ workspace: await runtime.addWorkspace(await readJson(c.req.raw, workspaceSchema)) }, 201))
  app.patch('/api/workspaces/:id', async c => c.json({ workspace: await runtime.renameWorkspace(pathId(c.req.param('id')), await readJson(c.req.raw, z.object({ name: z.string().trim().min(1).max(120) }).strict())) }))
  app.delete('/api/workspaces/:id', async c => { await runtime.deleteWorkspace(pathId(c.req.param('id'))); return c.json({ ok: true }) })
  app.post('/api/workspaces/pick', async c => c.json({ path: await runtime.pickDirectory(c.req.raw.signal) }))
  app.get('/api/directories', async c => c.json(await runtime.listDirectories(c.req.query('path'))))
  app.post('/api/directories', async c => {
    const input = await readJson(c.req.raw, z.object({ path: z.string().min(1).max(4096), name: z.string().trim().min(1).max(255) }).strict())
    await runtime.createDirectory(input.path, input.name)
    return c.json({ ok: true }, 201)
  })
  app.get('/api/workspaces/:id/files', async c => {
    const path = filePath(c.req.query('path'))
    return c.json({ path, entries: await runtime.workspaceFiles(pathId(c.req.param('id')), path) })
  })
  app.get('/api/workspaces/:id/skills', async c => c.json(await runtime.skills(pathId(c.req.param('id')))))
  app.get('/api/workspaces/:id/skills/read', async c => {
    const skillId = z.string().min(1).max(160).safeParse(c.req.query('skillId'))
    if (!skillId.success) throw new ApiFault(400, 'invalid_skill', 'Skill id is required')
    const resource = c.req.query('resource')
    return c.json(await runtime.skill(pathId(c.req.param('id')), skillId.data, resource === undefined ? undefined : filePath(resource)))
  })
  app.post('/api/workspaces/:id/skills/validate', async c => {
    const input = await readJson(c.req.raw, z.object({ skillId: z.string().min(1).max(160) }).strict())
    return c.json(await runtime.validateSkill(pathId(c.req.param('id')), input.skillId))
  })
  app.get('/api/plugins/overview', async c => c.json(await runtime.plugins()))
  /**
   * 插件概览 SSE：安装/更新在后台运行；存储每次变更都推送一份新概览，
   * 设置面板无需轮询。面板在重连时仍会主动重新拉取。
   */
  app.get('/api/plugins/events', c => {
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    let onAbort: (() => void) | undefined
    let tail: Promise<void> = Promise.resolve()
    const cleanup = (): void => {
      if (cancelled) return
      cancelled = true
      unsubscribe?.()
      unsubscribe = undefined
      if (onAbort) {
        shutdown.signal.removeEventListener('abort', onAbort)
        c.req.raw.signal.removeEventListener('abort', onAbort)
      }
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const push = (): void => {
          tail = tail.then(async () => {
            if (cancelled) return
            try {
              const overview = await runtime.plugins()
              if (!cancelled) controller.enqueue(new TextEncoder().encode(`event: overview\ndata: ${JSON.stringify(overview)}\n\n`))
            } catch {
              cleanup()
            }
          }, () => undefined)
        }
        unsubscribe = runtime.watchPlugins(push)
        onAbort = () => {
          cleanup()
          try { controller.close() }
          catch { /* 客户端已关闭流 */ }
        }
        shutdown.signal.addEventListener('abort', onAbort, { once: true })
        c.req.raw.signal.addEventListener('abort', onAbort, { once: true })
        if (shutdown.signal.aborted || c.req.raw.signal.aborted) {
          onAbort()
          return
        }
        controller.enqueue(sseEvent('ready'))
        push()
      },
      cancel() { cleanup() },
    })
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    })
  })
  app.get('/api/plugins/ui/surfaces', c => {
    for (const value of [c.req.query('workspaceId'), c.req.query('conversationId')]) {
      if (value !== undefined && !identifier.safeParse(value).success) {
        throw new ApiFault(400, 'invalid_query', 'Plugin UI surfaces query is invalid')
      }
    }
    return c.json({ surfaces: runtime.pluginUiSurfaces() })
  })
  app.get('/api/plugins/ui/page', async c => {
    const query = pluginUiPageQuery.safeParse({
      pluginId: c.req.query('pluginId'),
      serverName: c.req.query('serverName'),
      uri: c.req.query('uri'),
    })
    if (!query.success) throw new ApiFault(400, 'invalid_query', 'Plugin UI page query is invalid')
    const html = await runtime.pluginUiPage(query.data)
    c.header('Content-Type', PLUGIN_UI_PAGE_CONTENT_TYPE)
    c.header('Cache-Control', 'no-store')
    return c.body(html)
  })
  app.post('/api/plugins/ui/call', async c => {
    const input = await readJson(c.req.raw, pluginUiCallSchema)
    return c.json({ result: await runtime.pluginUiCall(input) })
  })
  app.post('/api/plugins/ui/read-resource', async c => {
    const input = await readJson(c.req.raw, pluginUiReadResourceSchema)
    return c.json({ resource: await runtime.pluginUiReadResource(input) })
  })
  app.post('/api/plugins/marketplaces', async c => {
    const input = await readJson(c.req.raw, pluginMarketplaceSchema)
    return c.json(await runtime.addPluginMarketplace(input.source), 201)
  })
  app.delete('/api/plugins/marketplaces/:id', async c => c.json(await runtime.removePluginMarketplace(pathId(c.req.param('id')))))
  app.post('/api/plugins/marketplaces/:id/refresh', async c => c.json(await runtime.refreshPluginMarketplace(pathId(c.req.param('id')))))
  app.post('/api/plugins/install', async c => c.json(await runtime.installPlugin(await readJson(c.req.raw, pluginInstallSchema)), 202))
  app.post('/api/plugins/update', async c => {
    const input = await readJson(c.req.raw, pluginUpdateSchema)
    return c.json(await runtime.updatePlugin(pluginId(input.pluginId)), 202)
  })
  app.get('/api/plugins/:pluginId/describe', async c => c.json(await runtime.describePlugin(pluginId(c.req.param('pluginId')))))
  app.patch('/api/plugins/:pluginId', async c => {
    const input = await readJson(c.req.raw, pluginEnabledSchema)
    return c.json(await runtime.setPluginEnabled(pluginId(c.req.param('pluginId')), input.enabled))
  })
  app.delete('/api/plugins/:pluginId', async c => c.json(await runtime.uninstallPlugin(pluginId(c.req.param('pluginId')), c.req.query('keepData') === '1')))
  app.get('/api/workspaces/:id/search', async c => {
    const query = c.req.query('q') ?? ''
    if (query.length > 256) throw new ApiFault(400, 'invalid_query', 'Search query is too long')
    return c.json({ entries: await runtime.searchWorkspace(pathId(c.req.param('id')), query) })
  })
  app.get('/api/workspaces/:id/file', async c => {
    const rawLine = c.req.query('line')
    const line = rawLine === undefined ? undefined : Number(rawLine)
    if (rawLine !== undefined && (!/^[1-9]\d{0,15}$/u.test(rawLine) || !Number.isSafeInteger(line))) {
      throw new ApiFault(400, 'invalid_line', 'File line must be a positive integer')
    }
    return c.json(await runtime.workspaceFile(pathId(c.req.param('id')), filePath(c.req.query('path')), line))
  })
  app.get('/api/workspaces/:id/asset', async c => {
    const path = filePath(c.req.query('path'))
    const asset = await runtime.workspaceAsset(pathId(c.req.param('id')), path)
    c.header('Content-Type', asset.mimeType)
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    if (asset.mimeType === 'text/html' || asset.mimeType === 'image/svg+xml') {
      c.header('Content-Security-Policy', "sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none'; base-uri 'none'")
    }
    if (c.req.query('download') === '1' || !['text/html', 'text/plain', 'application/pdf'].includes(asset.mimeType) && !asset.mimeType.startsWith('image/')) {
      c.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(basename(path)).replace(/[!'()*]/g, character => '%' + character.charCodeAt(0).toString(16).toUpperCase())}`)
    }
    return c.body(new Uint8Array(asset.data).buffer)
  })
  app.get('/api/workspaces/:id/git/branches', async c => c.json(await runtime.gitBranches(pathId(c.req.param('id')))))
  app.get('/api/workspaces/:id/git/status', async c => c.json(await runtime.gitWorktreeStatus(pathId(c.req.param('id')))))
  app.get('/api/workspaces/:id/git/diff', async c => {
    const path = c.req.query('path') ?? ''
    if (path === '') throw new RuntimeError('INVALID_INPUT', '缺少文件路径')
    // 未知的审阅来源回落到默认的合并 diff，而不是失败。
    const rawSource = c.req.query('sourceId')
    const sourceId = rawSource === 'staged' || rawSource === 'branch' || rawSource === 'unstaged' ? rawSource : undefined
    return c.json(await runtime.gitWorktreeDiff(pathId(c.req.param('id')), path, sourceId))
  })
  app.post('/api/workspaces/:id/git/commit', async c => {
    const input = await readJson(c.req.raw, gitCommitSchema)
    return c.json(await runtime.gitCommit(pathId(c.req.param('id')), input))
  })
  app.post('/api/workspaces/:id/git/commit-message', async c => {
    const input = await readJson(c.req.raw, gitCommitMessageSchema)
    return c.json(await runtime.gitCommitMessage(pathId(c.req.param('id')), input))
  })
  app.post('/api/workspaces/:id/git/push', async c => c.json(await runtime.gitPush(pathId(c.req.param('id')))))
  app.post('/api/workspaces/:id/git/switch', async c => {
    const input = await readJson(c.req.raw, branchNameSchema)
    return c.json(await runtime.switchGitBranch(pathId(c.req.param('id')), { branchName: input.branchName }))
  })
  app.post('/api/workspaces/:id/git/branches', async c => {
    const input = await readJson(c.req.raw, branchNameSchema)
    return c.json(await runtime.createGitBranch(pathId(c.req.param('id')), { branchName: input.branchName }))
  })
  app.get('/api/providers/:id', async c => c.json({ provider: await runtime.provider(pathId(c.req.param('id'))) }))
  app.delete('/api/providers/:id', async c => { await runtime.deleteProvider(pathId(c.req.param('id'))); return c.json({ ok: true }) })
  app.post('/api/providers/:id/test', async c => {
    const modelId = c.req.query('modelId')
    if (modelId && modelId.length > 256) throw new ApiFault(400, 'invalid_model', 'Model id is invalid')
    return c.json(await runtime.testProvider(pathId(c.req.param('id')), modelId))
  })
  app.post('/api/providers/:id/discover', async c => c.json(await runtime.discoverProvider(pathId(c.req.param('id')))))
  app.patch('/api/conversations/:id/queue/:submissionId', async c => c.json(await runtime.editQueued(pathId(c.req.param('id')), pathId(c.req.param('submissionId')), await readJson(c.req.raw, editQueueSchema)), 202))
  app.post('/api/conversations/:id/feedback', async c => {
    const input = await readJson(c.req.raw, z.object({ entryId: identifier, rating: z.enum(['up', 'down']).nullable() }).strict())
    await runtime.feedback(pathId(c.req.param('id')), input.entryId, input.rating)
    return c.json({ ok: true })
  })
  app.post('/api/feedback', async c => {
    const input = await readJson(c.req.raw, z.object({ text: z.string().trim().min(1).max(2_000) }).strict())
    const userAgent = c.req.header('user-agent')
    await runtime.sendFeedback({ text: input.text, ...(userAgent ? { userAgent } : {}) })
    return c.json({ ok: true })
  })
  app.post('/api/conversations/:id/retry', async c => {
    const input = await readJson(c.req.raw, z.object({ entryId: identifier, requestId: z.string().min(1).max(160) }).strict())
    return c.json(await runtime.retry(pathId(c.req.param('id')), input.entryId, input.requestId), 202)
  })
  app.get('/api/automations', c => c.json({ automations: runtime.automations() }))
  app.post('/api/automations', async c => c.json({ automation: await runtime.createAutomation(await readJson(c.req.raw, automationSchema)) }, 201))
  app.patch('/api/automations/:id', async c => c.json({ automation: await runtime.updateAutomation(pathId(c.req.param('id')), await readJson(c.req.raw, automationPatchSchema)) }))
  app.delete('/api/automations/:id', async c => { await runtime.deleteAutomation(pathId(c.req.param('id'))); return c.json({ ok: true }) })
  app.post('/api/automations/:id/run-now', async c => c.json(await runtime.runAutomation(pathId(c.req.param('id'))), 202))
  app.get('/api/automations/:id/runs', c => {
    const query = c.req.query()
    const limit = query.limit === undefined ? 20 : Math.min(100, Math.max(1, Number(query.limit)))
    const offset = query.offset === undefined ? 0 : Math.max(0, Number(query.offset))
    const runs = runtime.automationRuns(pathId(c.req.param('id')))
    const page = Number.isFinite(limit) && Number.isFinite(offset) ? runs.slice(offset, offset + limit) : runs.slice(0, 20)
    return c.json({ runs: page, total: runs.length })
  })
  app.post('/api/automations/purge-ended', async c => c.json({ removed: await runtime.purgeEndedAutomations() }))
  app.get('/api/wetrack/defects', async c => c.json(await runtime.wetrackDefects()))
  app.get('/api/wetrack/defects/:defectNumber', async c => {
    const defectNumber = c.req.param('defectNumber')
    if (!isDefectNumber(defectNumber)) throw new ApiFault(400, 'invalid_id', 'Defect number is invalid')
    return c.json(await runtime.wetrackDefect(defectNumber))
  })
  app.get('/api/wetrack/defects/:defectNumber/report', async c => {
    const defectNumber = c.req.param('defectNumber')
    if (!isDefectNumber(defectNumber)) throw new ApiFault(400, 'invalid_id', 'Defect number is invalid')
    return c.json(await runtime.wetrackReport(defectNumber))
  })
  app.get('/api/wetrack/analyses', async c => c.json(await runtime.wetrackAnalyses()))
  app.get('/api/wetrack/analysis/:defectNumber', async c => {
    const defectNumber = c.req.param('defectNumber')
    if (!isDefectNumber(defectNumber)) throw new ApiFault(400, 'invalid_id', 'Defect number is invalid')
    return c.json({ analysis: await runtime.wetrackAnalysis(defectNumber) })
  })
  app.get('/api/wetrack/analysis-runs', async c => c.json({ runs: await runtime.wetrackAnalysisRuns() }))
  app.post('/api/wetrack/analysis-runs/:defectNumber', async c => {
    const defectNumber = c.req.param('defectNumber')
    if (!isDefectNumber(defectNumber)) throw new ApiFault(400, 'invalid_id', 'Defect number is invalid')
    await readJson(c.req.raw, z.object({}).strict())
    return c.json(await runtime.startWetrackAnalysis({ defectNumber }), 202)
  })
  app.get('/api/wetrack/workspace', async c => c.json(await runtime.wetrackAnalysisSettings()))
  app.put('/api/wetrack/workspace', async c => {
    const input = await readJson(c.req.raw, wetrackWorkspaceSchema)
    return c.json(await runtime.updateWetrackAnalysisSettings(input))
  })

  app.onError((error, c) => {
    const failure = publicFailure(error)
    return c.json({ error: failure.message, code: failure.code }, failure.status)
  })

  if (options.staticRoot) {
    const staticRoot = relative(process.cwd(), options.staticRoot) || '.'
    // 根级浏览器资源不参与 /assets 的哈希命名；直接提供它们，保证生产环境保留 favicon 与触屏图标。
    for (const file of ['favicon.ico', 'favicon.svg', 'favicon-32x32.png', 'apple-touch-icon.png']) {
      app.get(`/${file}`, serveStatic({ root: staticRoot, path: file }))
    }
    app.get('/assets/*', serveStatic({ root: staticRoot }))
    app.get('*', async (c, next) => {
      if (c.req.path === '/api' || c.req.path.startsWith('/api/')) return c.json({ error: 'Not found', code: 'not_found' }, 404)
      return serveStatic({ root: staticRoot, path: 'index.html' })(c, next)
    })
  }

  app.notFound(c => c.json({ error: 'Not found', code: 'not_found' }, 404))

  return Object.assign(app, {
    async shutdown(): Promise<void> {
      shuttingDown = true
      shutdown.abort()
      await Promise.allSettled([...activeStreams])
    },
  })
}
