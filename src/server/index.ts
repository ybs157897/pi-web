import { createServer } from 'node:http'
import { mkdir, access } from 'node:fs/promises'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { createAdaptorServer, getRequestListener, type ServerType } from '@hono/node-server'
import { createApp } from './app.ts'
import { migrateGlobalHome, piWebHome } from './state/home.ts'
import { createRuntime } from './runtime/index.ts'

const DEFAULT_HOST = '127.0.0.1'
const LAN_HOST = '0.0.0.0'
const INVALID_HOST_MESSAGE = 'PI_WEB_HOST must be a valid host or IP address'
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * 功能：校验并归一化监听主机（支持 IPv4、IPv6 与普通主机名，自动剥离 IPv6 方括号）。
 * @param value 环境变量或 CLI 传入的原始主机字符串；undefined 时回落默认 `127.0.0.1`。
 * @returns 可直接传给 `server.listen(port, host)` 的主机地址。
 * 内部逻辑：拒绝空白、端口后缀、协议前缀、路径/凭据字符等非法形态。
 */
export function parseHost(value: string | undefined): string {
  if (value === undefined) return DEFAULT_HOST
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new Error(INVALID_HOST_MESSAGE)
  const unbracketed = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  if (unbracketed.length === 0 || /[\s/?#@\\,]/.test(unbracketed)) throw new Error(INVALID_HOST_MESSAGE)
  if (isIP(unbracketed) !== 0) return unbracketed
  if (unbracketed.includes(':')) throw new Error(INVALID_HOST_MESSAGE)
  try {
    const parsed = new URL(`http://${unbracketed}`)
    if (parsed.username || parsed.password || parsed.port || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.hostname.length === 0) {
      throw new Error(INVALID_HOST_MESSAGE)
    }
    return unbracketed
  } catch {
    throw new Error(INVALID_HOST_MESSAGE)
  }
}

/**
 * 功能：按 CLI 参数优先于环境变量的顺序解析监听主机。
 * @param argv 命令行参数数组（支持 `--lan`、`--host`、`--host <addr>`、`--host=<addr>`）。
 * @param env 环境变量对象（读取 `PI_WEB_HOST`）。
 * @returns 校验后的监听主机；未指定任何项时返回 `127.0.0.1`。
 * 内部逻辑：多个参数同时出现时后者覆盖前者；裸 `--host` 与 `--lan` 均映射到 `0.0.0.0`。
 */
export function resolveListenHost(argv: readonly string[], env: NodeJS.ProcessEnv): string {
  let cliHost: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--lan') {
      cliHost = LAN_HOST
      continue
    }
    if (arg === '--host') {
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('-')) {
        cliHost = next
        index += 1
      } else {
        cliHost = LAN_HOST
      }
      continue
    }
    if (arg.startsWith('--host=')) {
      cliHost = arg.slice('--host='.length)
    }
  }
  return parseHost(cliHost ?? env.PI_WEB_HOST)
}

/** 判断监听主机是否为仅本机回环地址（127.0.0.0/8、localhost、::1）。 */
export function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase()
  return lower === 'localhost' || lower === '::1' || lower === '::ffff:127.0.0.1' || /^127(?:\.\d{1,3}){3}$/.test(lower)
}

/** 把主机名格式化为 URL authority 主机段（裸 IPv6 补方括号）。 */
export function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * 功能：枚举通配监听（0.0.0.0 / ::）时的本机与局域网可访问 URL 列表，供启动日志展示。
 * @param host 监听主机。
 * @param port 实际监听端口。
 * @returns localUrl（本机回环地址）与去重后的 networkUrls（非回环网卡地址）。
 */
export function listLanUrls(host: string, port: number): { localUrl?: string; networkUrls: string[] } {
  if (host !== LAN_HOST && host !== '::') return { networkUrls: [] }
  const localUrl = host === '::' ? `http://localhost:${port}` : `http://127.0.0.1:${port}`
  const seen = new Set<string>()
  const networkUrls: string[] = []
  try {
    const interfaces = networkInterfaces()
    for (const entries of Object.values(interfaces)) {
      if (!entries) continue
      for (const entry of entries) {
        if (entry.internal) continue
        if (entry.family === 'IPv4') {
          const url = `http://${entry.address}:${port}`
          if (!seen.has(url)) {
            seen.add(url)
            networkUrls.push(url)
          }
        } else if (host === '::' && entry.family === 'IPv6' && !entry.address.toLowerCase().startsWith('fe80:')) {
          const url = `http://[${entry.address}]:${port}`
          if (!seen.has(url)) {
            seen.add(url)
            networkUrls.push(url)
          }
        }
      }
    }
  } catch {
    // 某些受限环境无法枚举网卡时静默跳过，只保留主监听行与 Local 行。
  }
  return { localUrl, networkUrls }
}

/**
 * 功能：解析 PI_WEB_PORT 环境变量为监听端口。
 * @param value 环境变量原始值；undefined 时用默认端口 4317。
 * @returns 0–65535 的端口数字。
 * 内部逻辑：非纯数字、越界或非安全整数都会抛出格式提示错误。
 */
function parsePort(value: string | undefined): number {
  if (value === undefined) return 4317
  if (!/^\d+$/.test(value)) throw new Error('PI_WEB_PORT must be an integer between 0 and 65535')
  const port = Number(value)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('PI_WEB_PORT must be an integer between 0 and 65535')
  return port
}

/**
 * 功能：容错版端口解析：任何非法值一律回落默认 4317（仅在启动失败消息路径使用）。
 * @param value 环境变量原始值。
 */
function parsePortSafely(value: string | undefined): number {
  try {
    return parsePort(value)
  } catch {
    return 4317
  }
}

/**
 * 功能：容错版主机解析：任何非法值一律回落默认 127.0.0.1（仅在启动失败消息路径使用）。
 */
function resolveListenHostSafely(argv: readonly string[], env: NodeJS.ProcessEnv): string {
  try {
    return resolveListenHost(argv, env)
  } catch {
    return DEFAULT_HOST
  }
}

/**
 * 功能：在指定主机与端口监听并等待成功或失败。
 * @param server 待监听的服务器。
 * @param port 端口。
 * @param host 监听主机（如 127.0.0.1 或 0.0.0.0）。
 * @returns 监听成功兑现；error 事件（如端口占用）拒绝。
 * 内部逻辑：临时挂一次性 error 监听，成功后摘除，避免把监听错误与后续错误混淆。
 */
function listen(server: ServerType, port: number, host: string): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error: Error) => rejectListen(error)
    server.once('error', onError)
    server.listen(port, host, () => {
      server.off('error', onError)
      resolveListen()
    })
  })
}

/** 从未知错误对象中提取 `code` 字段（Node fs/net 错误约定），非对象返回 undefined。 */
function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}

/**
 * 功能：把启动失败翻译成用户可读的一条消息。
 * @param error 启动过程中抛出的错误。
 * @param port 解析出的端口。
 * @param production 是否生产模式（影响缺资源提示）。
 * @param host 解析出的监听主机。
 * @returns 一行可操作的失败说明。
 * 内部逻辑：按错误码逐类映射——端口/主机格式错误原样返回、EADDRINUSE、EADDRNOTAVAIL/ENOTFOUND、EACCES、
 * 生产模式缺前端资源（ENOENT）、EROFS（只读文件系统），其余回落通用提示。
 */
function startFailureMessage(error: unknown, port: number, production: boolean, host = DEFAULT_HOST): string {
  if (error instanceof Error && (error.message === 'PI_WEB_PORT must be an integer between 0 and 65535' || error.message === INVALID_HOST_MESSAGE)) {
    return error.message
  }
  if (errorCode(error) === 'EADDRINUSE') return `Port ${port} is already in use on ${host}. Set PI_WEB_PORT to choose another port.`
  if (errorCode(error) === 'EADDRNOTAVAIL' || errorCode(error) === 'ENOTFOUND') {
    return `Host ${host} is not available on this machine. Set PI_WEB_HOST or --host to a valid local address (or 0.0.0.0 for LAN access).`
  }
  if (errorCode(error) === 'EACCES') return `Permission was denied while starting on ${host}:${port} or creating local folders. Check permissions or choose another PI_WEB_PORT.`
  if (production && errorCode(error) === 'ENOENT') return 'Production client assets are missing. Run npm run build before starting the server.'
  if (errorCode(error) === 'EROFS') return 'Pi Web cannot write its local data or workspace directory. Check the selected directory permissions.'
  return 'Pi Web could not start. Check the local runtime and configuration.'
}

export interface StartServerOptions {
  host?: string
  port?: number
  production?: boolean
}

/**
 * 功能：启动 Web 服务（API + 开发前端或生产静态资源），支持本机默认模式与局域网（0.0.0.0）模式，返回幂等的优雅关闭操作。
 * @param options 可选显式覆盖（host / port / production），省略时从 CLI 参数与环境变量解析。
 * @returns 携带 host、port（实际端口）、allowRemoteHosts、server、runtime 与 close 的对象；close 幂等且会摘除信号监听。
 * 内部逻辑：顺序为——解析端口与主机 → 首次全局主目录迁移（显式数据目录与 demo 跳过）→ 建目录/
 * 生产资源探测 → createRuntime + createApp（非回环主机自动开启 allowRemoteHosts）→ 按模式装配服务器
 * （生产用 adaptor；开发把 /api 之外的请求交给 Vite 中间件并做 HMR，局域网模式同步放行 Vite allowedHosts）→ 监听；
 * 任一步失败清理已创建的 runtime/vite/server 后抛出。
 * 启动成功后注册 SIGINT/SIGTERM 处理：关闭依次执行 app.shutdown、vite.close、server.close、
 * runtime.close，全部失败聚合为 AggregateError。
 */
export async function startServer(options: StartServerOptions = {}) {
  const host = options.host === undefined ? resolveListenHost(process.argv.slice(2), process.env) : parseHost(options.host)
  const port = options.port === undefined ? parsePort(process.env.PI_WEB_PORT) : parsePort(String(options.port))
  const allowRemoteHosts = !isLoopbackHost(host)
  const urlHost = formatHostForUrl(host)
  const home = piWebHome()
  const dataDir = resolve(process.env.PI_WEB_DATA_DIR ?? home)
  // 无隐式默认：没有 PI_WEB_WORKSPACE 时应用以空工作区列表启动，目录由用户在 UI 里添加。
  const workspace = process.env.PI_WEB_WORKSPACE === undefined ? undefined : resolve(process.env.PI_WEB_WORKSPACE)
  const demo = process.env.PI_WEB_DEMO === '1'
  // 把旧版项目内 `.data` 与 `~/.pi/agent` 一次性导入全局主目录。显式数据目录（测试/demo）不做迁移。
  if (!demo && process.env.PI_WEB_DATA_DIR === undefined) {
    try {
      const migrated = await migrateGlobalHome(home, resolve('.data'))
      if (migrated.length > 0) console.info(`Pi Web migrated ${migrated.length} file(s) into ${home}`)
    } catch (error) {
      console.warn(`Pi Web skipped the legacy import into ${home}: ${error instanceof Error ? error.message : 'unknown error'}`)
    }
  }
  // 被导入的 Pi MCP 文件的可选覆盖；未设置时 runtime 读取用户级 `mcp.json`
  // （demo 模式在数据目录下保留自己的副本）。
  const mcpConfigPath = process.env.PI_WEB_MCP_CONFIG === undefined ? undefined : resolve(process.env.PI_WEB_MCP_CONFIG)
  const production = options.production ?? (process.argv.includes('--production') || process.env.NODE_ENV === 'production')
  const distRoot = resolve(projectRoot, 'dist/web')

  await mkdir(dataDir, { recursive: true })
  if (workspace !== undefined) await mkdir(workspace, { recursive: true })
  if (production) await access(resolve(distRoot, 'index.html'))

  const runtime = await createRuntime({ dataDir, ...(workspace === undefined ? {} : { workspace }), demo, ...(mcpConfigPath === undefined ? {} : { mcpConfigPath }) })
  const app = createApp(runtime, { demo, allowRemoteHosts, ...(production ? { staticRoot: distRoot } : {}) })
  let vite: ViteDevServer | undefined
  let server: ServerType | undefined

  try {
    if (production) {
      server = createAdaptorServer({ fetch: app.fetch, hostname: urlHost })
    } else {
      const honoListener = getRequestListener(app.fetch, { hostname: urlHost })
      const nodeServer = createServer((request, response) => {
        const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
        if (pathname === '/api' || pathname.startsWith('/api/')) {
          void honoListener(request, response)
          return
        }
        vite?.middlewares(request, response, (error?: Error) => {
          if (error) {
            if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
            if (!response.writableEnded) response.end('Internal server error')
            return
          }
          if (!response.headersSent && !response.writableEnded) void honoListener(request, response)
        })
      })
      vite = await createViteServer({
        configFile: resolve(projectRoot, 'vite.config.ts'),
        appType: 'spa',
        server: {
          middlewareMode: true,
          host,
          ...(allowRemoteHosts ? { allowedHosts: true } : {}),
          hmr: { server: nodeServer },
        },
      })
      server = nodeServer
    }

    await listen(server, port, host)
  } catch (error) {
    const cleanup = [runtime.close()]
    if (vite) cleanup.push(vite.close())
    if (server?.listening) {
      cleanup.push(new Promise<void>(resolveClose => server?.close(() => resolveClose())))
    }
    await Promise.allSettled(cleanup)
    throw error
  }

  const address = server.address()
  const actualPort = address && typeof address !== 'string' ? address.port : port
  let closePromise: Promise<void> | undefined
  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      const failures: unknown[] = []
      try {
        await app.shutdown()
      } catch (error) {
        failures.push(error)
      }
      try {
        await vite?.close()
      } catch (error) {
        failures.push(error)
      }
      try {
        await new Promise<void>((resolveClose, rejectClose) => {
          if (!server?.listening) {
            resolveClose()
            return
          }
          server.close(error => error ? rejectClose(error) : resolveClose())
        })
      } catch (error) {
        failures.push(error)
      }
      try {
        await runtime.close()
      } catch (error) {
        failures.push(error)
      }
      if (failures.length > 0) throw new AggregateError(failures, 'Pi Web shutdown failed')
    })()
    return closePromise
  }

  console.info(`Pi Web listening at http://${urlHost}:${actualPort}`)
  if (host === LAN_HOST || host === '::') {
    const { localUrl, networkUrls } = listLanUrls(host, actualPort)
    if (localUrl) console.info(`  Local:   ${localUrl}`)
    for (const networkUrl of networkUrls) console.info(`  Network: ${networkUrl}`)
  }
  if (allowRemoteHosts) {
    console.warn(`Pi Web LAN mode enabled on ${host} without built-in authentication. Use only on trusted networks.`)
  }
  const onSignal = () => {
    void close().catch(() => {
      process.exitCode = 1
      console.error('Pi Web failed to close cleanly')
    })
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  return {
    host,
    port: actualPort,
    allowRemoteHosts,
    server,
    runtime,
    close: async () => {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      await close()
    },
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void startServer().catch(error => {
    const production = process.argv.includes('--production') || process.env.NODE_ENV === 'production'
    console.error(startFailureMessage(error, parsePortSafely(process.env.PI_WEB_PORT), production, resolveListenHostSafely(process.argv.slice(2), process.env)))
    process.exitCode = 1
  })
}
