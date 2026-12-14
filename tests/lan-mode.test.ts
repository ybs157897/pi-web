/**
 * 局域网启动模式测试：
 * - 监听主机解析（默认 127.0.0.1、PI_WEB_HOST、--lan / --host / --host=<addr> 优先级与非法值拒绝）
 * - 回环判定与 URL 主机段格式化（含 IPv6 方括号）
 * - HTTP 中间件在 allowRemoteHosts=false/true 下的 Host、Origin 与 Sec-Fetch-Site 策略
 * - 前端非安全上下文兼容工具（randomId 在无 crypto.randomUUID 时的降级、copyText 在无 navigator.clipboard 时的降级）
 * - startServer 端到端在 0.0.0.0 上启动并接受局域网 Host 请求、拒绝跨站请求
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Runtime } from '../src/server/contracts.ts'
import { createApp } from '../src/server/app.ts'
import { formatHostForUrl, isLoopbackHost, parseHost, resolveListenHost, startServer } from '../src/server/index.ts'
import { copyText, randomId } from '../src/web/browser-compat.ts'

/** 仅够驱动 /api/health 与 /api/conversations 的最小假运行时。 */
function createMinimalRuntime(): Runtime & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async list() {
      calls.push('list')
      return []
    },
  } as unknown as Runtime & { calls: string[] }
}

/** 通过真实 TCP 连接发一次自定义 Host / Origin 头的 HTTP 请求（Node fetch 不允许改写 Host 头）。 */
function rawHttpGet(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolveReq({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', rejectReq)
    req.end()
  })
}

describe('LAN host resolution', () => {
  it('defaults to 127.0.0.1 and honors PI_WEB_HOST and CLI flags with CLI precedence', () => {
    expect(resolveListenHost([], {})).toBe('127.0.0.1')
    expect(resolveListenHost([], { PI_WEB_HOST: '0.0.0.0' })).toBe('0.0.0.0')
    expect(resolveListenHost(['--lan'], {})).toBe('0.0.0.0')
    expect(resolveListenHost(['--host'], {})).toBe('0.0.0.0')
    expect(resolveListenHost(['--host', '--production'], {})).toBe('0.0.0.0')
    expect(resolveListenHost(['--host', '192.168.1.25'], {})).toBe('192.168.1.25')
    expect(resolveListenHost(['--host=0.0.0.0'], { PI_WEB_HOST: '127.0.0.1' })).toBe('0.0.0.0')
    expect(resolveListenHost(['--lan'], { PI_WEB_HOST: '127.0.0.1' })).toBe('0.0.0.0')
    expect(resolveListenHost(['--host', '[::]'], {})).toBe('::')
  })

  it('rejects malformed hosts including ports, schemes, spaces, and empty values', () => {
    for (const invalid of ['', '   ', '0.0.0.0:4317', 'http://0.0.0.0', '192.168.1.1/api', 'a,b', 'bad host', 'user@192.168.1.1']) {
      expect(() => parseHost(invalid), `expected "${invalid}" to throw`).toThrow('PI_WEB_HOST must be a valid host or IP address')
    }
    expect(() => resolveListenHost(['--host='], {})).toThrow('PI_WEB_HOST must be a valid host or IP address')
  })

  it('classifies loopback vs remote hosts and formats URL authority cleanly', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('127.0.0.2')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)

    expect(isLoopbackHost('0.0.0.0')).toBe(false)
    expect(isLoopbackHost('::')).toBe(false)
    expect(isLoopbackHost('192.168.1.50')).toBe(false)
    expect(isLoopbackHost('devbox.local')).toBe(false)

    expect(formatHostForUrl('0.0.0.0')).toBe('0.0.0.0')
    expect(formatHostForUrl('::')).toBe('[::]')
    expect(formatHostForUrl('::1')).toBe('[::1]')
  })
})

describe('createApp LAN authority & same-origin policy', () => {
  it('keeps local-only enforcement by default', async () => {
    const runtime = createMinimalRuntime()
    const app = createApp(runtime)

    const lanReq = await app.request('/api/conversations', { headers: { host: '192.168.1.50:4317' } })
    expect(lanReq.status).toBe(403)
    expect(await lanReq.json()).toMatchObject({ code: 'local_host_required' })
    expect(runtime.calls).toEqual([])
  })

  it('allows valid LAN/0.0.0.0/hostname hosts and matching same-origin requests when allowRemoteHosts is true', async () => {
    const runtime = createMinimalRuntime()
    const app = createApp(runtime, { allowRemoteHosts: true })

    for (const [host, origin] of [
      ['192.168.1.50:4317', 'http://192.168.1.50:4317'],
      ['0.0.0.0:4317', 'http://0.0.0.0:4317'],
      ['devbox.local:4317', 'http://devbox.local:4317'],
      ['[fe80::1]:4317', 'http://[fe80::1]:4317'],
      ['127.0.0.1:4317', 'http://127.0.0.1:4317'],
    ]) {
      const response = await app.request('/api/conversations', { headers: { host, origin, 'sec-fetch-site': 'same-origin' } })
      expect(response.status, `host=${host}`).toBe(200)
    }
    expect(runtime.calls).toHaveLength(5)
  })

  it('still blocks cross-origin, cross-site API requests, and malformed hosts in LAN mode', async () => {
    const runtime = createMinimalRuntime()
    const app = createApp(runtime, { allowRemoteHosts: true })

    const mismatchOrigin = await app.request('/api/conversations', {
      headers: { host: '192.168.1.50:4317', origin: 'http://evil.example' },
    })
    expect(mismatchOrigin.status).toBe(403)
    expect(await mismatchOrigin.json()).toMatchObject({ code: 'cross_origin' })

    const mismatchPort = await app.request('/api/conversations', {
      headers: { host: '192.168.1.50:4317', origin: 'http://192.168.1.50:9999' },
    })
    expect(mismatchPort.status).toBe(403)

    const crossSiteApi = await app.request('/api/conversations', {
      headers: { host: '192.168.1.50:4317', 'sec-fetch-site': 'cross-site' },
    })
    expect(crossSiteApi.status).toBe(403)

    const malformedHost = await app.request('/api/conversations', {
      headers: { host: 'user@192.168.1.50:4317' },
    })
    expect(malformedHost.status).toBe(403)
    expect(await malformedHost.json()).toMatchObject({ code: 'invalid_host' })

    expect(runtime.calls).toEqual([])
  })

  it('allows top-level GET document navigation with sec-fetch-site=cross-site while blocking cross-site API', async () => {
    const runtime = createMinimalRuntime()
    const app = createApp(runtime, { allowRemoteHosts: true })

    const apiNav = await app.request('/api/health', {
      headers: { host: '192.168.1.50:4317', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
    })
    expect(apiNav.status).toBe(403)

    const pageNav = await app.request('/', {
      headers: { host: '192.168.1.50:4317', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
    })
    // 无 staticRoot 时回落到 404，而非被中间件 403 拦截。
    expect(pageNav.status).toBe(404)
  })
})

describe('browser-compat fallbacks for non-secure HTTP LAN contexts', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('generates valid v4 UUIDs even when crypto.randomUUID is unavailable', () => {
    const origCrypto = globalThis.crypto
    vi.stubGlobal('crypto', {
      getRandomValues: (arr: Uint8Array) => origCrypto.getRandomValues(arr),
    })
    const first = randomId()
    const second = randomId()
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    expect(first).toMatch(uuidV4)
    expect(second).toMatch(uuidV4)
    expect(first).not.toBe(second)
  })

  it('falls back to execCommand when navigator.clipboard is absent', async () => {
    const execCommand = vi.fn(() => true)
    const fakeTextarea = {
      value: '',
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
      remove: vi.fn(),
    }
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('document', {
      activeElement: null,
      body: { appendChild: vi.fn() },
      createElement: vi.fn(() => fakeTextarea),
      execCommand,
    })

    await copyText('lan-copy-test')
    expect(fakeTextarea.value).toBe('lan-copy-test')
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(fakeTextarea.remove).toHaveBeenCalledTimes(1)
  })
})

describe('startServer LAN integration', () => {
  let tempDir: string | undefined
  let previousEnv: Record<string, string | undefined> = {}

  afterEach(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    previousEnv = {}
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true })
      tempDir = undefined
    }
  })

  it('binds 0.0.0.0 and serves LAN Host requests while rejecting cross-origin requests', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pi-web-lan-'))
    previousEnv = {
      PI_WEB_DEMO: process.env.PI_WEB_DEMO,
      PI_WEB_DATA_DIR: process.env.PI_WEB_DATA_DIR,
      PI_WEB_WORKSPACE: process.env.PI_WEB_WORKSPACE,
    }
    process.env.PI_WEB_DEMO = '1'
    process.env.PI_WEB_DATA_DIR = join(tempDir, 'data')
    process.env.PI_WEB_WORKSPACE = join(tempDir, 'workspace')

    // 生产模式避免在单测中拉起 Vite watcher；仅在静态产物存在时用生产模式，否则用开发模式。
    const started = await startServer({ host: '0.0.0.0', port: 0, production: false })
    try {
      expect(started.host).toBe('0.0.0.0')
      expect(started.allowRemoteHosts).toBe(true)
      expect(started.port).toBeGreaterThan(0)

      const lanHealth = await rawHttpGet(started.port, '/api/health', {
        Host: `192.168.1.50:${started.port}`,
        Origin: `http://192.168.1.50:${started.port}`,
      })
      expect(lanHealth.status).toBe(200)
      expect(JSON.parse(lanHealth.body)).toMatchObject({ ok: true, demo: true })

      const wildcardHealth = await rawHttpGet(started.port, '/api/health', {
        Host: `0.0.0.0:${started.port}`,
        Origin: `http://0.0.0.0:${started.port}`,
      })
      expect(wildcardHealth.status).toBe(200)

      const lanPage = await rawHttpGet(started.port, '/', {
        Host: `devbox.local:${started.port}`,
      })
      expect(lanPage.status).toBe(200)
      expect(lanPage.body).toContain('<!doctype html>')

      const foreignOrigin = await rawHttpGet(started.port, '/api/health', {
        Host: `192.168.1.50:${started.port}`,
        Origin: 'https://evil.example',
      })
      expect(foreignOrigin.status).toBe(403)
    } finally {
      await started.close()
    }
  }, 20_000)
})
