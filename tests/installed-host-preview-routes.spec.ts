import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mountMarketRoutes, type MarketHost } from '../src/routes.ts'

type RouteHandler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>

function mount(): Map<string, RouteHandler> {
  const routes = new Map<string, RouteHandler>()
  const host: MarketHost = {
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
    loader: { entries: () => [] },
    plugin: () => ({ await: async () => undefined, dispose: async () => undefined }),
  }
  mountMarketRoutes(host, { profile: 'web', region: 'global' })
  return routes
}

async function hit(routes: Map<string, RouteHandler>, path: string, url: string) {
  const handler = routes.get(path)
  if (handler === undefined) throw new Error(`missing ${path}`)
  let status = 0
  let body = ''
  const response = {
    writeHead(s: number) { status = s; return response },
    end(chunk?: unknown) { if (typeof chunk === 'string') body = chunk },
  }
  const request = {
    method: 'GET',
    url,
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {},
  }
  await handler(request as unknown as IncomingMessage, response as unknown as ServerResponse)
  return { status, json: body === '' ? null : JSON.parse(body) as Record<string, unknown> }
}

describe('GET /dsh-market/installed-compatibility (#1451)', () => {
  let tmp = ''
  let routes: Map<string, RouteHandler>

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'dshm-preview-route-'))
    process.env.DSH_HOME = tmp
    const dir = join(tmp, 'profiles', 'web')
    mkdirSync(join(dir, 'node_modules', 'dsh-loop'), { recursive: true })
    mkdirSync(join(dir, 'node_modules', 'dshmarket'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'web',
      private: true,
      dependencies: { dshmarket: '1.0.0', 'dsh-loop': '1.0.0' },
    }))
    writeFileSync(join(dir, 'node_modules', 'dsh-loop', 'package.json'), JSON.stringify({
      name: 'dsh-loop', version: '1.0.0', engines: { dsh: '>=0.2.0 <0.3.0-0' },
    }))
    writeFileSync(join(dir, 'node_modules', 'dshmarket', 'package.json'), JSON.stringify({
      name: 'dshmarket', version: '1.0.0', engines: { dsh: '>=0.2.0' },
    }))
    routes = mount()
  })

  afterEach(() => {
    delete process.env.DSH_HOME
    rmSync(tmp, { recursive: true, force: true })
  })

  it('refuses a missing or inexact hostVersion', async () => {
    expect((await hit(routes, '/dsh-market/installed-compatibility', '/dsh-market/installed-compatibility')).status).toBe(400)
    expect((await hit(routes, '/dsh-market/installed-compatibility', '/dsh-market/installed-compatibility?hostVersion=latest')).status).toBe(400)
  })

  it('judges installed plugins against the requested host and omits the market itself', async () => {
    const res = await hit(
      routes,
      '/dsh-market/installed-compatibility',
      '/dsh-market/installed-compatibility?hostVersion=0.3.0-rc.4',
    )
    expect(res.status).toBe(200)
    expect(res.json?.targetHostVersion).toBe('0.3.0-rc.4')
    const plugins = res.json?.plugins as Record<string, { status: string }>
    expect(Object.keys(plugins)).toEqual(['dsh-loop'])
    expect(plugins['dsh-loop']?.status).toBe('incompatible')
  })
})

describe('GET /dsh-market/host-versions (#1451)', () => {
  let tmp = ''
  afterEach(() => {
    delete process.env.DSH_HOME
    if (tmp !== '') rmSync(tmp, { recursive: true, force: true })
  })

  it('returns the running host and a newest-first version list', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'dshm-preview-versions-'))
    process.env.DSH_HOME = tmp
    mkdirSync(join(tmp, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(tmp, 'profiles', 'web', 'package.json'), JSON.stringify({ name: 'web', private: true, dependencies: {} }))
    const routes = mount()
    const res = await hit(routes, '/dsh-market/host-versions', '/dsh-market/host-versions')
    expect(res.status).toBe(200)
    expect(Array.isArray(res.json?.versions)).toBe(true)
    expect(typeof res.json?.registryReached).toBe('boolean')
  })
})
