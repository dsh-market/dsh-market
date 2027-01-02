/**
 * HTTP route contract tests for the issue #98 routes — src/routes.ts. Each
 * test mounts marketRoutes against a STUB host (capturing webServer.register)
 * plus a temp profile fixture, then drives the captured handlers with fake
 * IncomingMessage / ServerResponse objects. No server socket, no pnpm, no
 * network — the same surface the real harness host provides, so the method /
 * Allow, origin, body-validation, 422 and write-lock contracts of the 5 new
 * routes are pinned without spawning a process.
 *
 * The 6 routes covered here: /dsh-market/check, /bundle-order, /snapshots,
 * /restore-snapshot, /delete-snapshot and /presets. Presets have no import
 * or export of their own — Backup & Restore already carries a profile off
 * the machine, and a second export in another tab would only make the user
 * choose between two overlapping file formats.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dump } from 'js-yaml'
import { mountMarketRoutes, routeErrorLogDetail, type MarketConfig, type MarketHost } from '../src/routes.ts'
import { sameOrigin, setRequestGateSource, setTrustedHostsSource } from '../src/http.ts'
import { clearBrokenPluginState, readMarketState, writeMarketState } from '../src/hot.ts'
import { configurePersistentLog, logEvent, readPersistentLog } from '../src/log.ts'
import * as orderApi from '../src/order.ts'
import * as patchApi from '../src/patch.ts'
import * as registryApi from '../src/registry.ts'
import * as catalogsApi from '../src/catalogs.ts'
import * as policyApi from '../src/policy.ts'
import * as regionProbe from '../src/region-probe.ts'
import { gzipSync } from 'node:zlib'
// @ts-expect-error -- plain .mjs script, no types
import { makeTar } from '../scripts/offline-pack.mjs'
import * as netApi from '../src/net.ts'
import { DiscoveryManifestIndex } from '../src/discovery-compatibility.ts'
import type { PluginCommandRuntime } from '../src/dsh-cli.ts'
import { decodeShareCode, encodeShareCode } from '../src/share-code.ts'

// A Windows lock can clear between a failed read and the next write.
const stateReadFailure = vi.hoisted(() => ({ file: '', code: '' }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      if (args[0] === stateReadFailure.file) {
        stateReadFailure.file = ''
        throw Object.assign(new Error('file in use'), { code: stateReadFailure.code })
      }
      return fs.readFileSync(...args)
    },
  }
})

type RouteHandler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>

// --- harness ---------------------------------------------------------------

/** Same-origin pair used by every successful mutating request. */
const ORIGIN = 'http://127.0.0.1:3080'
const HOST = '127.0.0.1:3080'

/**
 * Mount the market routes against a stub host. The returned `routes` map is
 * keyed by path so tests can invoke each handler directly.
 */
function mount(commandRuntime?: PluginCommandRuntime, config: Partial<MarketConfig> = {}): { host: MarketHost; routes: Map<string, RouteHandler>; dispose: () => Promise<void> } {
  const routes = new Map<string, RouteHandler>()
  const host: MarketHost = {
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
    // No loader entries and no hot-mounting in these contract tests.
    loader: { entries: () => [] },
    plugin: () => ({ await: async () => undefined, dispose: async () => undefined }),
  }
  // A pinned region: with `region` undefined the market starts a background
  // probe that writes `.dsh-market/state.json` a few milliseconds later, on
  // whatever machine runs the suite. Two tests here put a DIRECTORY at that
  // path on purpose (an unreadable state file), and the probe's write landed
  // in the middle of them — an EEXIST nobody could reproduce locally (#1144).
  const dispose = mountMarketRoutes(host, { profile: 'web', region: 'global', ...config }, commandRuntime)
  return { host, routes, dispose }
}

/** Capture the status/headers/body of one handler invocation. */
interface Captured {
  status: number
  headers: Record<string, string | number | string[]>
  body: string
  json(): unknown
}

function makeResponse(): { response: ServerResponse; captured: () => Captured } {
  let status = 0
  let headers: Record<string, string | number | string[]> = {}
  let body = ''
  const response = {
    writeHead(s: number, h?: Record<string, string | number | string[]>): unknown {
      status = s
      if (h !== undefined) headers = h
      return response
    },
    end(chunk?: unknown): void {
      if (typeof chunk === 'string') body = chunk
    },
  }
  return {
    response: response as unknown as ServerResponse,
    captured: () => ({
      status,
      headers,
      body,
      json: () => (body === '' ? undefined : JSON.parse(body) as unknown),
    }),
  }
}

interface RequestOpts {
  method: string
  url: string
  origin?: string
  host?: string
  /** JSON body, serialized by the harness. */
  body?: unknown
  /** Verbatim body bytes (malformed JSON / empty stream cases). */
  rawBody?: string
  /** Binary body (an uploaded archive). */
  rawBytes?: Buffer
  /** Peer address the download/restart fences read; loopback unless a test says otherwise. */
  remoteAddress?: string
}

/** A fake IncomingMessage: headers + an async-iterable body (readJsonBody's only needs). */
function makeRequest(opts: RequestOpts): IncomingMessage {
  const headers: Record<string, string> = {}
  if (opts.origin !== undefined) headers.origin = opts.origin
  if (opts.host !== undefined) headers.host = opts.host
  const chunks: Buffer[] = []
  if (opts.rawBytes !== undefined) chunks.push(opts.rawBytes)
  else if (opts.rawBody !== undefined) chunks.push(Buffer.from(opts.rawBody))
  else if (opts.body !== undefined) chunks.push(Buffer.from(JSON.stringify(opts.body)))
  const request = {
    method: opts.method,
    url: opts.url,
    headers,
    // Loopback by default, like the browser this route serves: the download
    // fence reads `socket.remoteAddress`, and a request without a socket made
    // that path throw instead of answering.
    socket: { remoteAddress: opts.remoteAddress ?? '127.0.0.1' },
    [Symbol.asyncIterator]() {
      let i = 0
      return {
        next: async (): Promise<IteratorResult<Buffer>> =>
          i < chunks.length ? { done: false, value: chunks[i++]! } : { done: true, value: undefined },
      }
    },
  } as unknown as IncomingMessage
  return request
}

/** Run one route handler to completion and return its captured response. */
async function hit(routes: Map<string, RouteHandler>, path: string, opts: RequestOpts): Promise<Captured> {
  const handler = routes.get(path)
  if (handler === undefined) throw new Error(`route not mounted: ${path}`)
  const { response, captured } = makeResponse()
  await handler(makeRequest(opts), response)
  return captured()
}

const jsonBody = (res: Captured): Record<string, unknown> => res.json() as Record<string, unknown>

/** Same-origin POST options (success-path default). */
function post(path: string, body: unknown): RequestOpts {
  return { method: 'POST', url: path, origin: ORIGIN, host: HOST, body }
}

/**
 * A request whose body stream never ends until `finish()` is called. Used to
 * hold the direct-write lock deterministically: restore-snapshot /
 * delete-snapshot acquire the lock BEFORE awaiting the body,
 * so a pending body keeps `writing` true until the test releases it.
 */
function makePendingRequest(path: string): { request: IncomingMessage; finish: () => void } {
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  let yielded = false
  const request = {
    method: 'POST',
    url: path,
    headers: { origin: ORIGIN, host: HOST },
    async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
      await gate
      if (!yielded) {
        yielded = true
        yield Buffer.from('{}')
      }
    },
  } as unknown as IncomingMessage
  return { request, finish }
}

/** Let pending micro/macrotasks flush (lock acquisition, state writes). */
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

// --- profile fixture --------------------------------------------------------

let tmp: string
/** Active profile dir: $DSH_HOME/profiles/web (profileDir derivation). */
let dir: string
let routes: Map<string, RouteHandler>

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dshm-routes-'))
  process.env.DSH_HOME = tmp
  dir = join(tmp, 'profiles', 'web')
  mkdirSync(dir, { recursive: true })
  routes = mount().routes
})

afterEach(() => {
  delete process.env.DSH_HOME
  rmSync(tmp, { recursive: true, force: true })
})

/** Write the profile manifest with the given bundle stack. */
function writeProfile(bundles: string[]): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'web-profile',
    dsh: { profile: { bundles } },
    dependencies: Object.fromEntries(bundles.map(name => [name, '^1.0.0'])),
  }, null, 2))
}

/** Write one bundle package (manifest + patch) into the profile's node_modules. */
function writeBundle(name: string, opts: { order?: { before?: string[]; after?: string[] }; entries?: Array<{ id: string; name?: string }> } = {}): void {
  const entries = opts.entries ?? [{ id: `${name.replace(/^@[^/]+\//, '')}-entry`, name }]
  const pkgDir = join(dir, 'node_modules', name)
  mkdirSync(pkgDir, { recursive: true })
  const bundle: Record<string, unknown> = { patch: './cordis.patch.yml' }
  if (opts.order !== undefined) bundle.order = opts.order
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name,
    version: '1.0.0',
    dsh: { bundle },
  }, null, 2))
  writeFileSync(join(pkgDir, 'cordis.patch.yml'), dump([{ insert: entries }]))
}

/** Standard healthy fixture: official + two distinct community bundles. */
function writeStandardProfile(): void {
  writeProfile(['@deepseek-ai/dsh-base', 'alpha', 'beta'])
  writeBundle('@deepseek-ai/dsh-base')
  writeBundle('alpha')
  writeBundle('beta')
}

// --- tests ------------------------------------------------------------------

describe('method & Allow contract', () => {
  it.each([
    ['/dsh-market/check', 'POST', 'GET'],
    ['/dsh-market/discovery-compatibility', 'GET', 'POST'],
    ['/dsh-market/bundle-order', 'GET', 'POST'],
    ['/dsh-market/snapshots', 'DELETE', 'GET, POST'],
    ['/dsh-market/restore-snapshot', 'GET', 'POST'],
    ['/dsh-market/host-recovery', 'POST', 'GET'],
    ['/dsh-market/host-recovery/restore', 'GET', 'POST'],
    ['/dsh-market/delete-snapshot', 'GET', 'POST'],
    ['/dsh-market/presets', 'DELETE', 'GET, POST'],
  ])('answers 405 with an Allow header on %s', async (path, method, allow) => {
    const res = await hit(routes, path as string, { method: method as string, url: path as string })
    expect(res.status).toBe(405)
    expect(res.headers.allow).toBe(allow)
  })
})

describe('origin enforcement (POST routes)', () => {
  const mutating: Array<[string, unknown]> = [
    ['/dsh-market/discovery-compatibility', { packages: [] }],
    ['/dsh-market/bundle-order', { order: ['beta', 'alpha'] }],
    ['/dsh-market/snapshots', undefined],
    ['/dsh-market/restore-snapshot', { snapshot: 'snapshot-x' }],
    ['/dsh-market/host-recovery/restore', { name: 'cordis.patch.yml.bak-1' }],
    ['/dsh-market/delete-snapshot', { snapshot: 'snapshot-x' }],
    ['/dsh-market/presets', { action: 'save', name: 'p' }],
  ]

  it.each(mutating)('rejects a cross-origin POST %s with 403', async (path, body) => {
    const res = await hit(routes, path as string, {
      method: 'POST',
      url: path as string,
      origin: 'http://evil.example',
      host: HOST,
      body,
    })
    expect(res.status).toBe(403)
    expect(jsonBody(res)).toEqual({ error: 'untrusted origin' })
  })

  it.each(mutating)('accepts a POST %s with no Origin header at all (#648)', async (path, body) => {
    // The Desktop app's proxy strips Origin before forwarding, so its
    // requests arrive exactly like this. They must reach the route: refusing
    // the header's absence answered 403 to every Desktop mutation while
    // protecting nothing a browser-driven cross-site POST (the case just
    // above, still refused) does not already cover.
    //
    // `not.toBe(403)` rather than 200 on purpose: this fixture may fail the
    // request for its own reasons, and the assertion is about the origin
    // gate, not about the route's outcome.
    const res = await hit(routes, path as string, { method: 'POST', url: path as string, host: HOST, body })
    expect(res.status).not.toBe(403)
    expect(jsonBody(res)).not.toEqual({ error: 'untrusted origin' })
  })

  it('passes a matching Origin through (same-origin success path)', async () => {
    writeStandardProfile()
    const res = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['beta', 'alpha'] }))
    expect(res.status).toBe(200)
  })
})

describe('body validation — 400 contracts', () => {
  it('discovery compatibility bounds and validates npm package names', async () => {
    for (const body of [
      null,
      [],
      {},
      { packages: 'plugin-a' },
      { packages: ['https://evil.example/package'] },
      { packages: Array.from({ length: 65 }, (_, index) => `plugin-${String(index)}`) },
    ]) {
      const res = await hit(
        routes,
        '/dsh-market/discovery-compatibility',
        post('/dsh-market/discovery-compatibility', body),
      )
      expect(res.status).toBe(400)
      expect(String(jsonBody(res).error)).toMatch(/packages must be an array/)
    }
  })

  it('discovery compatibility accepts an empty bounded batch without network access', async () => {
    const res = await hit(
      routes,
      '/dsh-market/discovery-compatibility',
      post('/dsh-market/discovery-compatibility', { packages: [] }),
    )
    expect(res.status).toBe(200)
    expect(jsonBody(res).plugins).toEqual({})
  })

  it('reads GitHub requirements only from current catalog entries, using their own archive', async () => {
    const entry = { name: 'WhaleMaid', owner: 'owner', url: 'https://github.com/owner/whale/tree/main/packages/host',
      tarball: 'https://github.com/owner/whale/releases/latest/download/full.tgz',
      category: 'workflow', description: { en: 'Whale.' }, install: '', added: '2026-10-26' }
    const registry = vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue({
      name: 'catalog', updated: '2026-10-26', count: 1, categories: {}, plugins: [entry],
    })
    const lookup = vi.spyOn(DiscoveryManifestIndex.prototype, 'lookupGitHub').mockResolvedValue({
      [entry.url]: { version: '1.2.1', enginesDsh: '0.2.1-rc.2 || 0.2.1-rc.3', peerDependencies: {} },
    })
    try {
      const res = await hit(routes, '/dsh-market/discovery-compatibility',
        post('/dsh-market/discovery-compatibility', { packages: [], entries: [entry.url] }))
      expect(res.status).toBe(200)
      expect(jsonBody(res).plugins[entry.url]).toMatchObject({
        basis: 'manifest', requirement: '0.2.1-rc.2 || 0.2.1-rc.3',
      })
      expect(lookup).toHaveBeenCalledWith([entry])
      lookup.mockClear()
      const foreign = await hit(routes, '/dsh-market/discovery-compatibility',
        post('/dsh-market/discovery-compatibility', { packages: [], entries: ['https://github.com/other/unlisted'] }))
      expect(foreign.status).toBe(200)
      expect(jsonBody(foreign).plugins).toEqual({
        'https://github.com/other/unlisted': expect.objectContaining({ basis: 'unavailable', catalogChanged: true }),
      })
      expect(lookup).not.toHaveBeenCalled()
    } finally { registry.mockRestore(); lookup.mockRestore() }
  })

  it('keeps valid npm and GitHub results when another GitHub entry left the catalog', async () => {
    const current = { name: 'Current', owner: 'acme', url: 'https://github.com/acme/current',
      category: 'workflow', description: {}, install: '', added: '2026-11-13' }
    const removed = 'https://github.com/acme/removed'
    const registry = vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue({
      updated: '2026-11-13', count: 1, categories: {}, plugins: [current],
    })
    const facts = { version: '1.0.0', enginesDsh: '^0.1.0', peerDependencies: {} }
    const npm = vi.spyOn(netApi, 'marketFetch').mockResolvedValue(Response.json({ version: '1.0.0', engines: { dsh: '^0.1.0' } }))
    // The index captures its fetcher when the route is mounted.
    const testRoutes = mount().routes
    const github = vi.spyOn(DiscoveryManifestIndex.prototype, 'lookupGitHub').mockResolvedValue({ [current.url]: facts })
    try {
      const path = '/dsh-market/discovery-compatibility'
      const result = await hit(testRoutes, path, post(path, { packages: ['plugin-a'], entries: [removed, current.url] }))
      expect(result.status).toBe(200)
      expect(jsonBody(result).plugins).toMatchObject({
        'plugin-a': { basis: 'manifest', requirement: '^0.1.0' },
        [current.url]: { basis: 'manifest', requirement: '^0.1.0' },
        [removed]: { status: 'unknown', basis: 'unavailable', catalogChanged: true },
      })
      expect(github).toHaveBeenCalledWith([current])
      expect(npm).toHaveBeenCalledOnce()
    } finally { registry.mockRestore(); npm.mockRestore(); github.mockRestore() }
  })

  it('matches discovery npm results to the advertised version despite a warm latest cache', async () => {
    const npm = vi.spyOn(netApi, 'marketFetch').mockImplementation(async url => Response.json({
      version: url.endsWith('/2.0.0') ? '2.0.0' : '1.0.0',
      engines: { dsh: url.endsWith('/2.0.0') ? '>=0.2.0' : '^0.1.0' },
    }))
    const testRoutes = mount().routes
    try {
      const path = '/dsh-market/discovery-compatibility'
      await hit(testRoutes, path, post(path, { packages: ['plugin-a'] }))
      const body = { packages: ['plugin-a'], versions: { 'plugin-a': '2.0.0' } }
      const result = await hit(testRoutes, path, post(path, body))
      expect(result.status).toBe(200)
      expect(jsonBody(result).plugins).toMatchObject({ 'plugin-a': { basis: 'manifest', requirement: '>=0.2.0' } })
      await hit(testRoutes, path, post(path, body))
      expect(npm.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/plugin-a/latest', '/plugin-a/2.0.0'])
    } finally { npm.mockRestore() }
  })

  it('answers independent npm queries while the GitHub catalog is unreachable', async () => {
    const url = 'https://github.com/acme/plugin-a'
    const registry = vi.spyOn(registryApi, 'loadRegistry').mockRejectedValue(new Error('catalog offline'))
    const npm = vi.spyOn(netApi, 'marketFetch').mockResolvedValue(Response.json({ version: '1.0.0' }))
    const testRoutes = mount().routes
    const github = vi.spyOn(DiscoveryManifestIndex.prototype, 'lookupGitHub')
    try {
      const path = '/dsh-market/discovery-compatibility'
      const result = await hit(testRoutes, path, post(path, { packages: ['plugin-a'], entries: [url] }))
      expect(result.status).toBe(200)
      expect(jsonBody(result).plugins).toMatchObject({
        'plugin-a': { basis: 'undeclared' },
        [url]: { status: 'unknown', basis: 'unavailable', retryAfterMs: 30_000 },
      })
      expect(github).not.toHaveBeenCalled()
    } finally { registry.mockRestore(); npm.mockRestore(); github.mockRestore() }
  })

  it('keeps a mismatched npm response unavailable until its retry deadline', async () => {
    const npm = vi.spyOn(netApi, 'marketFetch').mockResolvedValue(Response.json({ version: '1.0.0', engines: { dsh: '^0.1.0' } }))
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      const testRoutes = mount().routes
      const path = '/dsh-market/discovery-compatibility'
      const body = { packages: ['plugin-a'], versions: { 'plugin-a': '2.0.0' } }
      const failed = await hit(testRoutes, path, post(path, body))
      expect(jsonBody(failed).plugins).toMatchObject({
        'plugin-a': { status: 'unknown', basis: 'unavailable', retryAfterMs: 300_000 },
      })
      npm.mockResolvedValue(Response.json({ version: '2.0.0', engines: { dsh: '>=0.2.0' } }))
      now.mockReturnValue(2_000)
      const cooling = await hit(testRoutes, path, post(path, body))
      expect(jsonBody(cooling).plugins).toMatchObject({ 'plugin-a': { basis: 'unavailable', retryAfterMs: 299_000 } })
      expect(npm).toHaveBeenCalledOnce()
      now.mockReturnValue(301_000)
      const recovered = await hit(testRoutes, path, post(path, body))
      expect(jsonBody(recovered).plugins).toMatchObject({ 'plugin-a': { basis: 'manifest', requirement: '>=0.2.0' } })
      expect(npm).toHaveBeenCalledTimes(2)
    } finally { npm.mockRestore(); now.mockRestore() }
  })

  it('keeps catalog pages in order and on the generation that supplied their first page', async () => {
    const path = '/dsh-market/registry'
    const plugins = Array.from({ length: 513 }, (_, i) => ({
      npm: `plugin-${i}`, name: `Plugin ${i}`, owner: 'acme', url: `https://github.com/acme/plugin-${i}`,
      category: 'workflow', description: {}, install: '', added: '2026-11-13',
    }))
    const original = { updated: 'first', count: plugins.length, categories: {}, plugins }
    const registry = vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue(original)
    const read = (query = '') => hit(routes, path, { method: 'GET', url: path + query, host: HOST })
    try {
      expect(jsonBody(await read()).registry).toEqual(original)
      const first = jsonBody(await read('?page=0'))
      expect(first).toMatchObject({ page: 0, pages: 3, snapshot: expect.any(String) })
      const validations = registry.mock.calls.length
      const warmFirst = jsonBody(await read('?page=0'))
      // Every new page-zero request still revalidates the source. Only a
      // confirmed identical server catalog object reuses the paging token.
      expect(registry.mock.calls.length).toBe(validations + 1)
      expect(warmFirst).toEqual(first)
      const next = { ...original, updated: 'next', plugins: [...plugins].reverse() }
      registry.mockResolvedValue(next)
      const newer = jsonBody(await read('?page=0'))
      expect(newer.snapshot).not.toBe(first.snapshot)
      expect(newer.registry).toMatchObject({ updated: 'next' })
      const second = jsonBody(await read(`?page=1&snapshot=${first.snapshot}`))
      const last = jsonBody(await read(`?page=2&snapshot=${first.snapshot}`))
      expect(first.registry).toMatchObject({ updated: 'first', plugins: plugins.slice(0, 256) })
      expect(second.registry).toMatchObject({ updated: 'first', plugins: plugins.slice(256, 512) })
      expect(last.registry).toMatchObject({ updated: 'first', plugins: plugins.slice(512) })
      expect((await read('?page=1&snapshot=unknown')).status).toBe(409)
      expect((await read(`?page=3&snapshot=${first.snapshot}`)).status).toBe(400)
    } finally { registry.mockRestore() }
  })

  it('identifies the GitHub release displayed by the catalog and rejects a changed revision per item', async () => {
    const url = 'https://github.com/acme/plugin-a'
    const tarball = `${url}/releases/download/v1.0.0/plugin.tgz`
    const entry = { name: 'Plugin A', owner: 'acme', url, tarball,
      category: 'workflow', description: {}, install: '', added: '2026-11-13',
      releaseManifest: { tarball, checkedAt: '2026-11-13T00:00:00Z', version: '1.0.0', enginesDsh: '^0.1.0', peerDependencies: {} } }
    const catalog = { updated: '2026-11-13', count: 1, categories: {}, plugins: [entry] }
    const registry = vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue(catalog)
    const github = vi.spyOn(DiscoveryManifestIndex.prototype, 'lookupGitHub')
    try {
      const catalogPath = '/dsh-market/registry'
      const path = '/dsh-market/discovery-compatibility'
      const response = await hit(routes, catalogPath, { method: 'GET', url: catalogPath, host: HOST })
      const first = jsonBody(response).registry as { plugins: Array<{ compatibilityRevision?: string }> }
      const revision = first.plugins[0]?.compatibilityRevision
      expect(revision).toMatch(/^[a-f0-9]{64}$/)
      const lookupBody = { packages: [], entries: [url], githubRevisions: { [url]: revision } }
      const matching = await hit(routes, path, post(path, lookupBody))
      expect(jsonBody(matching).plugins).toMatchObject({ [url]: { basis: 'manifest', requirement: '^0.1.0' } })
      registry.mockResolvedValue({ ...catalog, plugins: [{ ...entry, releaseManifest: { ...entry.releaseManifest, checkedAt: '2026-11-14T00:00:00Z' } }] })
      const rechecked = await hit(routes, catalogPath, { method: 'GET', url: catalogPath, host: HOST })
      expect(jsonBody(rechecked).registry).toMatchObject({ plugins: [{ compatibilityRevision: revision }] })
      registry.mockResolvedValue({ ...catalog, plugins: [{ ...entry, releaseManifest: { ...entry.releaseManifest, enginesDsh: '>=0.2.0' } }] })
      const changed = await hit(routes, path, post(path, lookupBody))
      expect(changed.status).toBe(200)
      expect(jsonBody(changed).plugins).toMatchObject({ [url]: { basis: 'unavailable', catalogChanged: true } })
      expect(github).not.toHaveBeenCalled()
    } finally { registry.mockRestore(); github.mockRestore() }
  })

  it('bounds mixed GitHub/npm batches and refuses non-GitHub manifest URLs before lookup', async () => {
    for (const entries of [['http://127.0.0.1/package.json'], ['https://github.com/o/r/tree/main/../secret'],
      Array.from({ length: 64 }, (_, i) => `https://github.com/owner/plugin-${String(i)}`)]) {
      const res = await hit(routes, '/dsh-market/discovery-compatibility',
        post('/dsh-market/discovery-compatibility', { packages: ['plugin-a'], entries }))
      expect(res.status).toBe(400)
    }
  })

  it('refuses invalid discovery hints and hints for items outside the batch', async () => {
    const path = '/dsh-market/discovery-compatibility'
    const url = 'https://github.com/acme/plugin-a'
    for (const hints of [
      { versions: { 'plugin-a': 'latest' } },
      { versions: { 'plugin-a': '2.0.0\n' } },
      { versions: { 'plugin-b': '2.0.0' } },
      { githubRevisions: { [url]: 'untrusted revision' } },
      { githubRevisions: { 'https://github.com/acme/other': 'a'.repeat(64) } },
    ]) {
      const response = await hit(routes, path, post(path, { packages: ['plugin-a'], entries: [url], ...hints }))
      expect(response.status).toBe(400)
    }
  })

  it('bundle-order refuses a null / non-object / non-string-array order', async () => {
    writeStandardProfile()
    // A well-formed array that is NOT a permutation (e.g. ['alpha']) is a 422
    // trial/merge rejection — the 400 contract covers shape violations only.
    const cases: Array<[unknown, RegExp]> = [
      [null, /JSON body is required/],
      [{}, /order must be an array/],
      [{ order: 'alpha' }, /order must be an array/],
      [{ order: ['alpha', 42] }, /order must be an array/],
    ]
    for (const [body, pattern] of cases) {
      const res = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', body))
      expect(res.status, `body ${JSON.stringify(body)}`).toBe(400)
      expect(String(jsonBody(res).error)).toMatch(pattern)
    }

    // …while a non-permutation STRING array is refused by the trial gate (422).
    const incomplete = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['alpha'] }))
    expect(incomplete.status).toBe(422)
  })

  it('restore-snapshot refuses a missing / empty / non-string snapshot id', async () => {
    const cases: Array<[unknown, RegExp]> = [
      [null, /snapshot id is required/],
      [{}, /snapshot id is required/],
      [{ snapshot: '' }, /snapshot id is required/],
      [{ snapshot: 42 }, /snapshot id is required/],
    ]
    for (const [body, pattern] of cases) {
      const res = await hit(routes, '/dsh-market/restore-snapshot', post('/dsh-market/restore-snapshot', body))
      expect(res.status, `body ${JSON.stringify(body)}`).toBe(400)
      expect(String(jsonBody(res).error)).toMatch(pattern)
    }
  })

  it('presets refuses a null body, a missing action and an unknown action', async () => {
    const nullBody = await hit(routes, '/dsh-market/presets', post('/dsh-market/presets', null))
    expect(nullBody.status).toBe(400)
    const noAction = await hit(routes, '/dsh-market/presets', post('/dsh-market/presets', {}))
    expect(noAction.status).toBe(400)
    const badAction = await hit(routes, '/dsh-market/presets', post('/dsh-market/presets', { action: 'explode' }))
    expect(badAction.status).toBe(400)
    expect(String(jsonBody(badAction).error)).toMatch(/save \| preview \| apply \| delete/)
  })

  it('restores a switched-off installed skin through the preset HTTP routes (#1507)', async () => {
    const skin = '@smalltailqwq/dsh-client-ui-skin-maid-atelier'
    const path = '/dsh-market/presets'
    writeProfile(['alpha', skin])
    writeBundle('alpha')
    writeBundle(skin, { entries: [{ id: 'skin-entry', name: skin }] })
    const call = (body: unknown) => hit(routes, path, post(path, body))
    expect((await call({ action: 'save', name: 'on', bundleOrder: ['alpha', skin], disabled: [] })).status).toBe(200)
    const manifestPath = join(dir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dsh.profile.bundles = ['alpha']
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const market = readMarketState(dir)
    market.disabled.add(skin)
    writeMarketState(dir, market)
    writeFileSync(join(dir, 'cordis.patch.yml'), '- id: skin-entry\n  disabled: true\n')
    expect((await call({ action: 'save', name: 'off', bundleOrder: ['alpha'], disabled: [skin] })).status).toBe(200)
    expect(jsonBody(await call({ action: 'preview', name: 'on' }))).toMatchObject({ ok: true, changes: { enabled: [skin] } })
    expect((await call({ action: 'apply', name: 'on' })).status).toBe(200)
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).toEqual(['alpha', skin])
    expect(readMarketState(dir).disabled.has(skin)).toBe(false)
    expect((await call({ action: 'apply', name: 'off' })).status).toBe(200)
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).toEqual(['alpha'])
    expect(readMarketState(dir).disabled.has(skin)).toBe(true)
  })

  it('previewing a preset that does not exist is 422, not a 500', async () => {
    const res = await hit(routes, '/dsh-market/presets', post('/dsh-market/presets', { action: 'preview', name: 'ghost' }))
    expect(res.status).toBe(422)
    expect(jsonBody(res)).toMatchObject({ ok: false })
  })

  it('delete-snapshot refuses a missing id and a traversal-shaped id', async () => {
    const missing = await hit(routes, '/dsh-market/delete-snapshot', post('/dsh-market/delete-snapshot', {}))
    expect(missing.status).toBe(400)
    // The traversal-shaped id passes the route's string check but is refused
    // by deleteSnapshot's id validation BEFORE touching the filesystem — the
    // route reports it as a plain not-found (ok:false, 400).
    const traversal = await hit(routes, '/dsh-market/delete-snapshot', post('/dsh-market/delete-snapshot', { snapshot: '../escape' }))
    expect(traversal.status).toBe(400)
    expect(jsonBody(traversal)).toMatchObject({ ok: false, error: 'snapshot not found / 快照不存在' })
    const traversal2 = await hit(routes, '/dsh-market/delete-snapshot', post('/dsh-market/delete-snapshot', { snapshot: 'snapshot-../../etc/passwd' }))
    expect(traversal2.status).toBe(400)
  })

  it('an unparseable byte stream is refused without touching the profile (500 — parse error)', async () => {
    // Documented contract edge: JSON.parse failures surface as 500 (server-side
    // parse error) rather than 400 — the intentional 400 shapes are the JSON
    // `null` / malformed-value cases above. Nothing may be written either way.
    writeProfile(['@deepseek-ai/dsh-base', 'alpha', 'beta'])
    const before = readFileSync(join(dir, 'package.json'), 'utf8')
    const res = await hit(routes, '/dsh-market/bundle-order', {
      method: 'POST',
      url: '/dsh-market/bundle-order',
      origin: ORIGIN,
      host: HOST,
      rawBody: '{oops',
    })
    expect(res.status).toBe(500)
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
  })
})

describe('GET /dsh-market/check — report contract', () => {
  it('returns the full analysis report on a healthy profile', async () => {
    writeStandardProfile()
    const res = await hit(routes, '/dsh-market/check', { method: 'GET', url: '/dsh-market/check' })
    expect(res.status).toBe(200)
    const report = res.json() as {
      profile: string
      scannedAt: number
      bundles: Array<{ name: string; kind: string }>
      rows: unknown[]
      duplicates: unknown[]
      duplicateNames: unknown[]
      overrides: unknown[]
      orphans: unknown[]
      peerMismatches: unknown[]
      multiVersion: unknown[]
      orderConflicts: unknown[]
      suggestedOrder: { ok: true; order: string[] } | null
      summary: { ok: boolean; errors: string[]; warnings: string[] }
    }
    expect(report.profile).toBe(dir)
    expect(typeof report.scannedAt).toBe('number')
    expect(report.bundles.map(b => b.name)).toEqual(['@deepseek-ai/dsh-base', 'alpha', 'beta'])
    expect(report.bundles[0]?.kind).toBe('official')
    expect(report.bundles[1]?.kind).toBe('community')
    // Every phase-1 collection is present (client depends on these fields).
    for (const key of ['rows', 'duplicates', 'duplicateNames', 'overrides', 'orphans',
      'peerMismatches', 'multiVersion', 'orderConflicts'] as const) {
      expect(Array.isArray(report[key]), key).toBe(true)
    }
    // Healthy profile, no declared rules → no suggestion (issue #125 review).
    expect(report.suggestedOrder).toBeNull()
    expect(report.summary).toEqual({ ok: true, errors: [], warnings: [] })
  })

  it('#201: attaches optional + classifyPeer verdict to every peer row', async () => {
    writeProfile(['@deepseek-ai/dsh-base', 'alpha'])
    writeBundle('@deepseek-ai/dsh-base')
    writeBundle('alpha')
    // alpha declares three peers: a belowMin risk, an optional mismatch and
    // one that cannot be resolved from anywhere (host-only package, absent).
    const alphaDir = join(dir, 'node_modules', 'alpha')
    writeFileSync(join(alphaDir, 'package.json'), JSON.stringify({
      name: 'alpha', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
      peerDependencies: {
        '@deepseek-ai/dsh-tools': '^0.1.0-rc.7',
        '@deepseek-ai/cordis': '^4.0.2',
        '@deepseek-ai/absent-host-only': '^0.1.0',
      },
      peerDependenciesMeta: {
        '@deepseek-ai/cordis': { optional: true },
      },
    }, null, 2))
    const writeResolved = (name: string, version: string) => {
      const pkgDir = join(dir, 'node_modules', name)
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version }, null, 2))
    }
    writeResolved('@deepseek-ai/dsh-tools', '0.1.0-rc.6')
    writeResolved('@deepseek-ai/cordis', '4.0.1')

    const res = await hit(routes, '/dsh-market/check', { method: 'GET', url: '/dsh-market/check' })
    expect(res.status).toBe(200)
    const report = res.json() as {
      peerMismatches: Array<{
        plugin: string; name: string; resolved: string | null; satisfied: boolean | null
        optional?: boolean
        verdict: { kind: string; risk?: { direction: string }; warning?: { reason: string } }
      }>
    }
    expect(report.peerMismatches).toHaveLength(3)
    const risk = report.peerMismatches.find(row => row.name === '@deepseek-ai/dsh-tools')
    // `optional` is OMITTED rather than false on a row the plugin did not
    // mark (#275), so absence is the assertion — the verdict beside it is
    // what proves the row was classified as non-optional and not skipped.
    expect(risk?.optional).toBeUndefined()
    expect(risk?.verdict).toMatchObject({ kind: 'risk', risk: { direction: 'belowMin' } })
    const optional = report.peerMismatches.find(row => row.name === '@deepseek-ai/cordis')
    expect(optional?.optional).toBe(true)
    expect(optional?.verdict).toMatchObject({ kind: 'warning', warning: { reason: 'optional' } })
    const absent = report.peerMismatches.find(row => row.name === '@deepseek-ai/absent-host-only')
    expect(absent?.satisfied).toBeNull()
    expect(absent?.verdict).toMatchObject({ kind: 'none' })
  })

  it('reports bundle-order rule violations in orderConflicts', async () => {
    writeProfile(['@deepseek-ai/dsh-base', 'alpha', 'beta'])
    writeBundle('@deepseek-ai/dsh-base')
    // alpha declares "load after beta", but the current order puts alpha first.
    writeBundle('alpha', { order: { after: ['beta'] } })
    writeBundle('beta')

    const res = await hit(routes, '/dsh-market/check', { method: 'GET', url: '/dsh-market/check' })
    const report = res.json() as { orderConflicts: Array<{ name: string; reason: string }>; summary: { warnings: string[] } }
    expect(res.status).toBe(200)
    expect(report.orderConflicts.map(c => c.name)).toEqual(['alpha'])
    expect(report.orderConflicts[0]?.reason).toContain('must load after beta')
    expect(report.summary.warnings.some(w => w.includes('violates declared rules'))).toBe(true)
  })
})

describe('GET /dsh-market/installed — local repository evidence', () => {
  it('returns package repository identities without changing the installed map', async () => {
    const target = join(tmp, 'dsh-vision-bridge')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: {
      'dsh-vision-bridge': `link:${target}`,
    } }))
    writeFileSync(join(target, 'package.json'), JSON.stringify({
      name: 'dsh-vision-bridge',
      repository: 'github:GXX182/dsh-vision-bridge',
    }))

    const res = await hit(routes, '/dsh-market/installed', { method: 'GET', url: '/dsh-market/installed' })
    expect(res.status).toBe(200)
    expect(jsonBody(res)).toMatchObject({
      installed: { 'dsh-vision-bridge': `link:${target}` },
      repoIdentities: { 'dsh-vision-bridge': ['gxx182/dsh-vision-bridge'] },
      repoHints: {},
    })
  })

  it('reports the source of a plugin installed from a Release archive URL (#1147)', async () => {
    // A plugin published only as a GitHub Release tarball installs as a plain
    // https spec, which repoOfTarget deliberately refuses (that answer decides
    // where future updates come from). Reporting nothing here left the client
    // with no identity at all, so with a same-named catalog row present it
    // could not say which one was installed: Discover kept offering Install
    // and the Installed tab showed the bare package name.
    const spec = 'https://github.com/StarWind97/dsh-fatfish-notes/releases/download/v0.6.0/dsh-fatfish-notes-0.6.0.tgz'
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-fatfish-notes': spec } }))

    const res = await hit(routes, '/dsh-market/installed', { method: 'GET', url: '/dsh-market/installed' })
    expect(res.status).toBe(200)
    expect(jsonBody(res)).toMatchObject({
      installed: { 'dsh-fatfish-notes': spec },
      repoIdentities: { 'dsh-fatfish-notes': ['starwind97/dsh-fatfish-notes'] },
    })
  })
})

describe('GET /dsh-market/installed — #1367 host-provided client packages', () => {
  const installedPath = '/dsh-market/installed'
  const hostPackage = '@deepseek-ai/dsh-client-ui-goal'
  const plainPackage = '@deepseek-ai/dsh-client-ui-dockkit'

  function activationOf(res: { body?: unknown }): Record<string, { hostProvided?: string }> {
    return (jsonBody(res) as { activation: Record<string, { hostProvided?: string }> }).activation
  }

  /** Profile whose dependencies carry the host's own client packages, as pnpm writes them. */
  function writeHostPeerProfile(): void {
    writeProfile(['@deepseek-ai/dsh-web-app'])
    writeBundle('@deepseek-ai/dsh-web-app', {
      entries: [
        { id: 'web-app-entry', name: '@deepseek-ai/dsh-web-app' },
        { id: 'goal', name: hostPackage },
      ],
    })
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    for (const name of [hostPackage, plainPackage]) manifest.dependencies[name] = '^1.0.0'
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2))
    const goalDir = join(dir, 'node_modules', hostPackage)
    mkdirSync(goalDir, { recursive: true })
    writeFileSync(join(goalDir, 'package.json'), JSON.stringify({
      name: hostPackage, version: '1.0.0', dsh: { client: { inject: [] } },
    }, null, 2))
    const plainDir = join(dir, 'node_modules', plainPackage)
    mkdirSync(plainDir, { recursive: true })
    writeFileSync(join(plainDir, 'package.json'), JSON.stringify({
      name: plainPackage, version: '1.0.0',
    }, null, 2))
  }

  it('names the bundle that mounts a host peer, so the card list can fold it out', async () => {
    // Every plugin with a `@deepseek-ai/dsh-client-*` peer makes pnpm write the
    // host's own client packages into the profile. The host's web-app bundle
    // mounts those same packages under its own row ids, so they are not the
    // user's plugins: a card for one offers 停用/卸载 for something the profile
    // does not decide whether to load (the boot mounts no shim over it either,
    // #1137). The flag is set from bundle ownership, so it holds for the live
    // state these read as on a running host as well as for the inert one a
    // test host produces.
    writeHostPeerProfile()

    const res = await hit(routes, installedPath, { method: 'GET', url: installedPath })
    expect(res.status).toBe(200)
    const activation = activationOf(res)
    expect(activation[hostPackage]?.hostProvided).toBe('@deepseek-ai/dsh-web-app')
    // Ownership is the criterion, not the scope: a host-scope package no
    // bundle mounts or declares keeps its own card.
    expect(activation[plainPackage]?.hostProvided).toBeUndefined()
  })

  it('never marks the market itself, which its own bundle patch names', async () => {
    writeStandardProfile()
    writeBundle('dshmarket', { entries: [{ id: 'market', name: 'dshmarket' }] })
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      dsh: { profile: { bundles: string[] } }
    }
    manifest.dependencies.dshmarket = '^1.0.0'
    manifest.dsh.profile.bundles = [...manifest.dsh.profile.bundles, 'dshmarket']
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2))

    const res = await hit(routes, installedPath, { method: 'GET', url: installedPath })
    expect(res.status).toBe(200)
    expect(activationOf(res).dshmarket?.hostProvided).toBeUndefined()
  })

  it('never folds out a community bundle the user composed', async () => {
    // Every community bundle names ITSELF in its own patch, so an owner map
    // built from the whole `dsh.profile.bundles` list answers "provided by
    // dsh-loop" for dsh-loop itself — and the card list then drops every
    // plugin the user installed. Ownership has to mean "the host ships it".
    writeProfile(['@deepseek-ai/dsh-base', 'dsh-loop', 'dsh-context'])
    writeBundle('@deepseek-ai/dsh-base', {
      entries: [{ id: 'base-entry', name: '@deepseek-ai/dsh-base' }],
    })
    writeBundle('dsh-loop', { entries: [{ id: 'dsh-loop', name: 'dsh-loop' }] })
    writeBundle('dsh-context', { entries: [{ id: 'dsh-context', name: 'dsh-context' }] })

    const res = await hit(routes, installedPath, { method: 'GET', url: installedPath })
    expect(res.status).toBe(200)
    const activation = activationOf(res)
    expect(activation['dsh-loop']?.hostProvided).toBeUndefined()
    expect(activation['dsh-context']?.hostProvided).toBeUndefined()
  })
})

describe('GET /dsh-market/installed — #1147 local description', () => {
  const installedPath = '/dsh-market/installed'

  it('returns only the installed packages’ own descriptions, keyed by dependency name', async () => {
    const spec = 'https://github.com/local/session-folders/releases/download/v0.4.1/plugin.tgz'
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: {
      'dsh-session-folders': spec,
      '@local/alias': '^1.0.0',
    } }))
    for (const [name, manifest] of Object.entries({
      'dsh-session-folders': { name: 'dsh-session-folders', version: '0.4.1', description: '  整理会话文件夹  ', repository: 'github:upstream/not-the-installed-source' },
      '@local/alias': { name: '@upstream/actual-name', version: '1.0.0', description: 'An aliased local plugin', unrelatedPrivateSetting: 'must-not-be-exported' },
      'undeclared-package': { name: 'undeclared-package', version: '1.0.0', description: 'Not a profile dependency' },
    })) {
      const pkgDir = join(dir, 'node_modules', name)
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest))
    }

    const res = await hit(routes, installedPath, { method: 'GET', url: installedPath })
    expect(res.status).toBe(200)
    expect(jsonBody(res).descriptions).toEqual({
      'dsh-session-folders': '整理会话文件夹',
      '@local/alias': 'An aliased local plugin',
    })
    expect(jsonBody(res).installed).toEqual({ 'dsh-session-folders': spec, '@local/alias': '^1.0.0' })
    // Description is display metadata, never a reason to trust the package's
    // repository field over the source actually installed (#580 / #1147).
    expect(jsonBody(res).repoIdentities).toMatchObject({ 'dsh-session-folders': ['local/session-folders'] })
    expect(res.body).not.toContain('must-not-be-exported')
  })

  it('omits missing, blank or non-string descriptions and tolerates unreadable manifests', async () => {
    const descriptions: Record<string, unknown> = {
      absent: undefined, blank: ' \n\t ', object: { en: 'Not a package.json string' },
      array: ['Not a package.json string'], number: 42, nil: null,
    }
    writeProfile([...Object.keys(descriptions), 'unreadable', 'missing'])
    for (const [name, description] of Object.entries(descriptions)) {
      const pkgDir = join(dir, 'node_modules', name)
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', description }))
    }
    mkdirSync(join(dir, 'node_modules', 'unreadable'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'unreadable', 'package.json'), '{not json')

    const res = await hit(routes, installedPath, { method: 'GET', url: installedPath })
    expect(res.status).toBe(200)
    expect(jsonBody(res).descriptions).toEqual({})
  })

  it('rereads edited descriptions and drops removed packages on refresh', async () => {
    writeProfile(['local-plugin'])
    const pkgDir = join(dir, 'node_modules', 'local-plugin')
    mkdirSync(pkgDir, { recursive: true })
    const manifestPath = join(pkgDir, 'package.json')
    const readDescriptions = async () => jsonBody(await hit(routes, installedPath, { method: 'GET', url: installedPath })).descriptions
    writeFileSync(manifestPath, JSON.stringify({ name: 'local-plugin', version: '1.0.0', description: 'First description' }))
    expect(await readDescriptions()).toEqual({ 'local-plugin': 'First description' })
    writeFileSync(manifestPath, JSON.stringify({ name: 'local-plugin', version: '1.0.1', description: 'Updated description' }))
    expect(await readDescriptions()).toEqual({ 'local-plugin': 'Updated description' })
    writeProfile([])
    expect(await readDescriptions()).toEqual({})
  })
})

describe('GET /dsh-market/backup — a failure says why (#55)', () => {
  // kettly1260 hit "Error: HTTP 500" and asked how to find out more: the route
  // did answer with the reason, the client threw it away. Both ends are
  // asserted here — the body carries the reason, and the log carries it too so
  // a report can include it.
  it('names the cap when the profile has more configuration files than a backup holds', async () => {
    writeStandardProfile()
    for (let i = 0; i < 300; i++) writeFileSync(join(dir, `conf-${String(i)}.yml`), `key: ${String(i)}\n`)
    configurePersistentLog(join(tmp, 'log.ndjson'))
    let res: Captured
    try {
      res = await hit(routes, '/dsh-market/backup', { method: 'GET', url: '/dsh-market/backup', host: HOST })
    } finally { configurePersistentLog(null) }
    expect(res.status).toBe(500)
    const body = JSON.parse(res.body) as { error: string }
    expect(body.error).toContain('配置文件超过 256 个')
    expect(body.error).toContain('export selected plugins instead')
    expect(readPersistentLog(join(tmp, 'log.ndjson')).join('\n')).toContain('"event":"backup"')
  })

  it('still exports a profile inside the cap', async () => {
    writeStandardProfile()
    const res = await hit(routes, '/dsh-market/backup', { method: 'GET', url: '/dsh-market/backup', host: HOST })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body).files.length).toBeGreaterThan(0)
  })
})

describe('POST /dsh-market/startup-repair/dismiss (#1333)', () => {
  const path = '/dsh-market/startup-repair/dismiss'
  const body = { name: '@example/plugin', repairId: 'older-repair' }
  const report = { id: 'boot', revision: 2, checking: false, entries: [] }

  it('returns the current report after passing the exact record identity to Desktop', async () => {
    const dismissStartupRepair = vi.fn()
    const startupRepair = vi.fn(() => report)
    const desktop = mount(undefined, { startupRepair, dismissStartupRepair }).routes
    const response = await hit(desktop, path, post(path, body))
    expect(response.status).toBe(200)
    expect(response.json()).toEqual({ ok: true, startupRepair: report })
    expect(dismissStartupRepair).toHaveBeenCalledWith(body.name, body.repairId)
    expect(dismissStartupRepair).toHaveBeenCalledBefore(startupRepair)
  })

  it('checks the method, origin, host capability and record identity before dismissal', async () => {
    const dismissStartupRepair = vi.fn()
    const desktop = mount(undefined, { startupRepair: () => report, dismissStartupRepair }).routes
    expect((await hit(routes, path, post(path, body))).status).toBe(404)
    const get = await hit(desktop, path, { method: 'GET', url: path })
    expect(get.status).toBe(405)
    expect(get.headers.allow).toBe('POST')
    expect((await hit(desktop, path, { ...post(path, body), origin: 'http://other.example' })).status).toBe(403)
    for (const invalid of [null, { ...body, name: '../plugin' }, { ...body, repairId: ' ' }, { name: body.name }]) {
      expect((await hit(desktop, path, post(path, invalid))).status).toBe(400)
    }
    expect(dismissStartupRepair).not.toHaveBeenCalled()
  })
})

describe('POST /dsh-market/remove-declaration (#1278)', () => {
  const path = '/dsh-market/remove-declaration'

  it('drops both declarations, keeps patch rows and package files, and records the removal across restart', async () => {
    writeProfile(['missing-plugin', 'other-plugin'])
    writeBundle('missing-plugin', { entries: [] })
    const leftover = join(dir, 'node_modules', 'missing-plugin', 'package.json')
    const patch = join(dir, 'cordis.patch.yml')
    const patchText = '- insert:\n    - id: missing-row\n      name: missing-plugin\n'
    writeFileSync(patch, patchText)
    writeMarketState(dir, { disabled: new Set(['missing-plugin', 'other-plugin']), groups: {}, groupOrder: [] })
    const commands = vi.fn<PluginCommandRuntime['runPlugin']>()
    routes = mount({ runPlugin: commands } as PluginCommandRuntime).routes

    const res = await hit(routes, path, post(path, { name: 'missing-plugin' }))
    expect(res.status).toBe(200)
    expect(res.json()).toEqual({ ok: true, dropped: true, patchRowsLeft: true })
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).toEqual({
      name: 'web-profile', dependencies: { 'other-plugin': '^1.0.0' },
      dsh: { profile: { bundles: ['other-plugin'] } },
    })
    expect(readFileSync(patch, 'utf8')).toBe(patchText)
    expect(existsSync(leftover)).toBe(true)
    expect(commands).not.toHaveBeenCalled()
    expect(readMarketState(dir).disabled).toEqual(new Set(['other-plugin']))
    const installedPath = '/dsh-market/installed'
    const installed = await hit(mount().routes, installedPath, { method: 'GET', url: installedPath })
    expect(jsonBody(installed).brokenPlugins).toEqual({
      'missing-plugin': { spec: '^1.0.0', reason: 'declaration-removed', at: expect.any(String) },
    })
    expect((await hit(routes, path, post(path, { name: 'missing-plugin' }))).status).toBe(400)
  })

  it('allows a bundle-only declaration and directs loadable plugins to Uninstall', async () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dependencies: { 'live-plugin': '^2.0.0' },
      dsh: { profile: { bundles: ['bundle-only', 'live-plugin'] } },
    }))
    const live = join(dir, 'node_modules', 'live-plugin')
    mkdirSync(live, { recursive: true })
    writeFileSync(join(live, 'package.json'), JSON.stringify({ name: 'live-plugin', main: 'index.js' }))
    writeFileSync(join(live, 'index.js'), '')
    const conflict = await hit(routes, path, post(path, { name: 'live-plugin' }))
    expect(conflict.status).toBe(409)
    expect(jsonBody(conflict).error).toMatch(/uninstall.*卸载/i)

    expect((await hit(routes, path, post(path, { name: 'bundle-only' }))).status).toBe(200)
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).toEqual({
      dependencies: { 'live-plugin': '^2.0.0' }, dsh: { profile: { bundles: ['live-plugin'] } },
    })
    expect(readMarketState(dir).brokenPlugins).toMatchObject({ 'bundle-only': { spec: '', reason: 'declaration-removed' } })
  })

  it('requires a same-origin POST and refuses invalid names and the market itself', async () => {
    writeProfile(['dsh-market', 'dshmarket', '@deepseek-ai/dsh-base'])
    const manifest = join(dir, 'package.json')
    const before = readFileSync(manifest, 'utf8')
    const get = await hit(routes, path, { method: 'GET', url: path })
    expect(get.status).toBe(405)
    expect(get.headers.allow).toBe('POST')
    expect((await hit(routes, path, { ...post(path, { name: 'dshmarket' }), origin: 'https://other.example' })).status).toBe(403)
    for (const body of [null, {}, { name: '../plugin' }, { name: 'dsh-market' }, { name: 'dshmarket' }, { name: '@deepseek-ai/dsh-base' }]) {
      expect((await hit(routes, path, post(path, body))).status).toBe(400)
    }
    expect(readFileSync(manifest, 'utf8')).toBe(before)
  })

  it('restores the declarations if the removal notice cannot be saved', async () => {
    writeProfile(['missing-plugin'])
    const statePath = join(dir, '.dsh-market', 'state.json')
    mkdirSync(statePath, { recursive: true })

    expect((await hit(routes, path, post(path, { name: 'missing-plugin' }))).status).toBe(500)
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).toMatchObject({
      dependencies: { 'missing-plugin': '^1.0.0' },
      dsh: { profile: { bundles: ['missing-plugin'] } },
    })
    rmdirSync(statePath)
    expect((await hit(routes, path, post(path, { name: 'missing-plugin' }))).status).toBe(200)
  })
})

describe('POST /dsh-market/dismiss-broken (#763)', () => {
  // #763: the removed-declaration notice is durable on purpose — it is the only
  // thing left that can say why a plugin vanished. But when the plugin is gone
  // from the catalog too, the one action it offered ("Find this plugin")
  // searches for nothing, and the notice is a banner no user can remove. The
  // entry has to stay explainable AND escapable: the user is allowed to stop
  // being told, without the market pretending the plugin was repaired.

  const BROKEN = { reason: 'incomplete-build-locked', at: '2026-09-29T00:00:00.000Z' } as const

  /** Seed two notices on disk, then re-mount so the routes read them at boot. */
  function seedBroken(a: string, b: string): void {
    writeStandardProfile()
    writeMarketState(dir, {
      disabled: new Set(), groups: {}, groupOrder: [],
      brokenPlugins: {
        [a]: { spec: 'github:o/alpha', ...BROKEN },
        [b]: { spec: 'github:o/beta', ...BROKEN },
      },
    })
    routes = mount().routes
  }

  const listed = async (): Promise<Record<string, unknown>> =>
    jsonBody(await hit(routes, '/dsh-market/installed', { method: 'GET', url: '/dsh-market/installed' }))
      .brokenPlugins as Record<string, unknown>

  it('keeps a cancel-caused removal across a restart, and keeps its reason (#663)', async () => {
    // The notice is what explains the plugin's absence after the next start,
    // and the next start is exactly when state.json is read back from disk. A
    // reason the reader does not know is dropped there, which would make the
    // cancel case vanish on restart — the one moment it was written for.
    writeStandardProfile()
    writeMarketState(dir, {
      disabled: new Set(), groups: {}, groupOrder: [],
      brokenPlugins: { 'dsh-pet': { spec: '^0.3.5', reason: 'incomplete-build-cancelled', at: '2026-10-08T00:27:20.000Z' } },
    })
    routes = mount().routes

    expect(await listed()).toMatchObject({ 'dsh-pet': { spec: '^0.3.5', reason: 'incomplete-build-cancelled' } })
  })

  it('removes only the named notice and leaves the others standing', async () => {
    seedBroken('dsh-alpha', 'dsh-beta')
    expect(Object.keys(await listed()).sort()).toEqual(['dsh-alpha', 'dsh-beta'])

    const res = await hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', { name: 'dsh-alpha' }))

    expect(res.status).toBe(200)
    expect(jsonBody(res)).toMatchObject({ ok: true })
    // The other notice is a different plugin's absence and still needs saying.
    expect(Object.keys(await listed())).toEqual(['dsh-beta'])
    // ...and the same on disk, not only in the reply.
    expect(Object.keys(readMarketState(dir).brokenPlugins ?? {})).toEqual(['dsh-beta'])
  })

  it('survives a reload, so dismissing is not undone by the next start (#763)', async () => {
    // The reporter refreshed the page, restarted DSH, updated the market itself
    // and installed other plugins: the notice was still there. This is the half
    // a reply-only fix would miss — the dismissal has to be persisted, not held
    // in the in-memory state the request happened to touch.
    seedBroken('dsh-alpha', 'dsh-beta')
    await hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', { name: 'dsh-alpha' }))

    // A fresh mount is a fresh boot reading state.json: nothing in memory.
    routes = mount().routes
    expect(Object.keys(await listed())).toEqual(['dsh-beta'])
    expect('dsh-alpha' in readMarketState(dir).brokenPlugins!).toBe(false)
  })

  it('keeps the reinstall auto-clear contract working alongside it (#663)', async () => {
    // Two ways an entry leaves this map, and they must not fight: the market
    // drops it when the plugin comes back, the user drops it when they stop
    // wanting to hear about it. A dismiss must not resurrect a notice that
    // install already cleared, and must not be blocked by one.
    seedBroken('dsh-alpha', 'dsh-beta')
    await hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', { name: 'dsh-alpha' }))

    const res = await hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', { name: 'dsh-beta' }))

    // The last notice cleared must not leave an empty object behind claiming
    // there is something broken: the notice is driven by keys existing.
    expect(res.status).toBe(200)
    expect(jsonBody(res)).toMatchObject({ ok: true, brokenPlugins: {} })
    expect(await listed()).toEqual({})
    expect(readMarketState(dir).brokenPlugins).toBeUndefined()
    expect('brokenPlugins' in readRawState()).toBe(false)
  })

  it('is idempotent and never invents a notice for a name that has none', async () => {
    seedBroken('dsh-alpha', 'dsh-beta')
    await hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', { name: 'dsh-alpha' }))

    // Dismissing twice must be a no-op, not a second write that could race.
    const again = await hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', { name: 'dsh-alpha' }))

    expect(again.status).toBe(200)
    expect(jsonBody(again)).toMatchObject({ ok: true })
    // A name that was never broken is not an error either: the client and the
    // user can both be out of date, and refusing would strand the button.
    const absent = await hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', { name: 'dsh-never-existed' }))
    expect(absent.status).toBe(200)
    expect(Object.keys(await listed())).toEqual(['dsh-beta'])
  })

  it('a dismiss that removes nothing does not touch the file or the log (#763 review)', async () => {
    // The log is the durable record of what the market did (#663), and the
    // reporter had to export one to get an answer. A line saying "the user hid
    // the notice for X" for a name that had no notice is a false statement in
    // the one file that is supposed to be true — and it is written on every
    // double-click and every out-of-date client.
    // Names unique to this spec: the in-memory log is shared across a test
    // file, so a bare count of the event would also count the other specs here.
    const mine = 'dsh-noop-probe'
    seedBroken(mine, 'dsh-beta')
    const dismiss = (name: string) =>
      hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', { name }))
    // The export renders every entry twice (a JSON line and a readable one), so
    // count the machine form only — one event is one of those.
    const linesFor = (body: string) =>
      body.split('\n').filter(line => line.includes('"event":"broken-notice-dismissed"') && line.includes(mine))

    // One real dismissal, to establish the line that must NOT grow after this.
    await dismiss(mine)
    const logsAfterReal = (await hit(routes, '/dsh-market/logs', { method: 'GET', url: '/dsh-market/logs' })).body
    expect(linesFor(logsAfterReal)).toHaveLength(1)
    expect(logsAfterReal).toContain('broken-notice-dismissed')
    const stateAfterReal = readFileSync(join(dir, '.dsh-market', 'state.json'), 'utf8')

    // The same name again, and a name that never had a notice.
    await dismiss(mine)
    await dismiss('dsh-never-existed')

    const logsAfterNoop = (await hit(routes, '/dsh-market/logs', { method: 'GET', url: '/dsh-market/logs' })).body
    expect(linesFor(logsAfterNoop)).toHaveLength(1)
    // ...and the state file is byte-identical: a no-op that rewrote it would be
    // indistinguishable from a real change to anyone reading the file later.
    expect(readFileSync(join(dir, '.dsh-market', 'state.json'), 'utf8')).toBe(stateAfterReal)
    // Still the authoritative list, and the other notice untouched.
    expect(Object.keys(await listed())).toEqual(['dsh-beta'])
  })

  it('refuses a cross-origin dismiss and validates the name', async () => {
    seedBroken('dsh-alpha', 'dsh-beta')

    const cross = await hit(routes, '/dsh-market/dismiss-broken', {
      method: 'POST', url: '/dsh-market/dismiss-broken', origin: 'http://evil.example', host: HOST, body: { name: 'dsh-alpha' },
    })
    expect(cross.status).toBe(403)
    expect(jsonBody(cross)).toEqual({ error: 'untrusted origin' })

    for (const body of [null, {}, { name: '' }, { name: '   ' }, { name: 42 }, { name: 'x'.repeat(215) }]) {
      const res = await hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', body))
      expect(res.status).toBe(400)
    }
    // A rejected request must not have removed anything.
    expect(Object.keys(await listed()).sort()).toEqual(['dsh-alpha', 'dsh-beta'])
  })

  it('answers GET with 405 rather than pretending the notice is dismissable that way', async () => {
    seedBroken('dsh-alpha', 'dsh-beta')
    const res = await hit(routes, '/dsh-market/dismiss-broken', { method: 'GET', url: '/dsh-market/dismiss-broken' })
    expect(res.status).toBe(405)
    expect(res.headers.allow).toBe('POST')
  })

  it('does not touch the leftover directory or the rest of the state (#763)', async () => {
    // The notice explains an absence; dismissing it is a statement about the
    // message, not a repair. Deleting the directory here would destroy the
    // only thing the user can reinstall from, and would make "dismiss" mean
    // two different things to the profile.
    seedBroken('dsh-alpha', 'dsh-beta')
    const leftover = join(dir, 'node_modules', 'dsh-alpha')
    mkdirSync(leftover, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'web-profile', dependencies: { 'dsh-beta': '^1.0.0' } }))

    await hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', { name: 'dsh-alpha' }))

    expect(existsSync(leftover)).toBe(true)
    // The profile's own declarations are not this route's business either.
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies).toEqual({ 'dsh-beta': '^1.0.0' })
  })

  it('records the dismissal in the log without claiming the plugin was fixed', async () => {
    // log.ndjson is the durable record of what the market did (#663). Wording
    // matters here: "repaired" or "reinstalled" would be a false statement the
    // user reads later, when they open the very directory this left in place.
    seedBroken('dsh-alpha', 'dsh-beta')
    await hit(routes, '/dsh-market/dismiss-broken', post('/dsh-market/dismiss-broken', { name: 'dsh-alpha' }))

    const res = await hit(routes, '/dsh-market/logs', { method: 'GET', url: '/dsh-market/logs' })
    expect(res.body).toContain('dsh-alpha')
    expect(res.body).not.toMatch(/repaired|已修复|reinstalled|已重装/)
  })
})

/** Raw state.json on disk, so a test can assert a key is absent, not just empty. */
function readRawState(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, '.dsh-market', 'state.json'), 'utf8')) as Record<string, unknown>
}

describe('POST /dsh-market/bundle-order', () => {
  it('applies a valid community reorder: 200 with the merged stack, manifest rewritten', async () => {
    // #125/#126: the in-route pre-write safety net is the profile backup, and
    // a persistent snapshot is auto-created before the write (issue #126).
    writeStandardProfile()
    const res = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['beta', 'alpha'] }))
    expect(res.status).toBe(200)
    const body = jsonBody(res)
    expect(body.ok).toBe(true)
    expect(body.bundles).toEqual(['@deepseek-ai/dsh-base', 'beta', 'alpha'])

    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dsh: { profile: { bundles: string[] } } }
    expect(manifest.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', 'beta', 'alpha'])
  })

  it('persists a profile snapshot BEFORE the write (issue #126: recoverable reorder)', async () => {
    writeStandardProfile()
    const res = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['beta', 'alpha'] }))
    expect(res.status).toBe(200)
    const body = jsonBody(res)
    expect(body.ok).toBe(true)
    // The response carries the pre-write snapshot id.
    expect(typeof body.snapshot).toBe('string')
    expect(String(body.snapshot)).toMatch(/^snapshot-/)
    // The snapshot was persisted BEFORE the write: it captures the ORIGINAL
    // order [alpha, beta], so restoring it reverts the reorder.
    const snapDir = join(dir, '.dsh-market', 'snapshots')
    const snapFiles = readdirSync(snapDir).filter(f => f.endsWith('.json'))
    expect(snapFiles).toHaveLength(1)
    const snap = JSON.parse(readFileSync(join(snapDir, snapFiles[0]!), 'utf8')) as { files: Array<{ path: string; json: { dsh?: { profile?: { bundles?: string[] } } } }> }
    const manifestJson = snap.files.find(f => f.path === 'package.json')
    expect(manifestJson?.json.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base', 'alpha', 'beta'])
  })

  it('refuses to reorder when the full pre-write composition cannot be captured', async () => {
    writeStandardProfile()
    mkdirSync(join(dir, '.dsh-market', 'state.json'), { recursive: true })
    const before = readFileSync(join(dir, 'package.json'), 'utf8')

    const res = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['beta', 'alpha'] }))
    expect(res.status).toBe(400)
    expect(String(jsonBody(res).error)).toContain('.dsh-market/state.json could not be read')
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
    expect(existsSync(join(dir, '.dsh-market', 'snapshots'))).toBe(false)
  })

  it('reorders from malformed optional state and snapshots its observable absence', async () => {
    writeStandardProfile()
    mkdirSync(join(dir, '.dsh-market'), { recursive: true })
    writeFileSync(join(dir, '.dsh-market', 'state.json'), '{ broken')

    const res = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['beta', 'alpha'] }))
    expect(res.status).toBe(200)
    const id = String(jsonBody(res).snapshot)
    const snapshot = JSON.parse(readFileSync(join(dir, '.dsh-market', 'snapshots', `${id}.json`), 'utf8')) as {
      files: Array<{ path: string; absent?: true }>
    }
    expect(snapshot.files).toContainEqual({ path: '.dsh-market/state.json', absent: true })
    expect(readFileSync(join(dir, '.dsh-market', 'state.json'), 'utf8')).toBe('{ broken')
  })

  it('refuses a rule-violating order with 422 + conflicts', async () => {
    writeProfile(['@deepseek-ai/dsh-base', 'alpha', 'beta'])
    writeBundle('@deepseek-ai/dsh-base')
    writeBundle('alpha', { order: { after: ['beta'] } })
    writeBundle('beta')
    const before = readFileSync(join(dir, 'package.json'), 'utf8')

    const res = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['alpha', 'beta'] }))
    expect(res.status).toBe(422)
    const body = jsonBody(res)
    expect(String(body.error)).toMatch(/violates declared before\/after rules/)
    expect(Array.isArray(body.conflicts)).toBe(true)
    // Refused BEFORE the write: manifest and snapshot dir untouched.
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
    expect(existsSync(join(dir, '.dsh-market', 'snapshots'))).toBe(false)
  })

  it('refuses an order that would not boot with 422 + trial errors', async () => {
    // Both bundles insert the SAME loader entry id → the composed tree would
    // fail to boot → trial validation refuses the order before any write.
    writeProfile(['@deepseek-ai/dsh-base', 'alpha', 'beta'])
    writeBundle('@deepseek-ai/dsh-base')
    writeBundle('alpha', { entries: [{ id: 'dup-entry', name: 'alpha' }] })
    writeBundle('beta', { entries: [{ id: 'dup-entry', name: 'beta' }] })
    const before = readFileSync(join(dir, 'package.json'), 'utf8')

    const res = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['beta', 'alpha'] }))
    expect(res.status).toBe(422)
    const body = jsonBody(res)
    expect(String(body.error)).toMatch(/trial validation failed/)
    expect(Array.isArray((body.trial as { errors?: unknown[] }).errors)).toBe(true)
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
  })

  it('answers 409 while another write holds the direct-write lock, then succeeds after release', async () => {
    writeStandardProfile()
    // restore-snapshot takes the lock BEFORE reading the body — a pending body
    // pins `writing` until the test releases it.
    const pending = makePendingRequest('/dsh-market/restore-snapshot')
    const inflight = routes.get('/dsh-market/restore-snapshot')!
    const captured = makeResponse()
    const pendingRun = inflight(pending.request, captured.response)

    // Synchronous up to the first await → the lock is already held.
    const snap = await hit(routes, '/dsh-market/snapshots', post('/dsh-market/snapshots', undefined))
    expect(snap.status).toBe(409)
    expect(jsonBody(snap)).toEqual({ error: 'another plugin operation is running', busy: true })

    const order = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['beta', 'alpha'] }))
    expect(order.status).toBe(409)

    // The update route gained the same `writing` guard (issue #98 analysis).
    const upd = await hit(routes, '/dsh-market/update', post('/dsh-market/update', { name: 'alpha' }))
    expect(upd.status).toBe(409)

    // Release the lock → the same write succeeds.
    pending.finish()
    await pendingRun
    expect(captured.captured().status).toBe(400) // the released body {} → missing snapshot id

    const after = await hit(routes, '/dsh-market/snapshots', post('/dsh-market/snapshots', undefined))
    expect(after.status).toBe(200)
  })

  it('answers 409 while a pnpm operation holds the install lock', async () => {
    writeStandardProfile()
    // A hanging runPlugin keeps `installing` true for the duration of the
    // test: uninstall sets the flag, then awaits the (never-settling) stub.
    const hanging: PluginCommandRuntime = {
      runPlugin: async () => new Promise<never>(() => { /* never settles */ }),
      probePnpm: async () => true,
      provisionPnpm: async () => ({ ok: true }),
      cancelActive: () => false,
    }
    routes = mount(hanging).routes

    const uninstallRun = routes.get('/dsh-market/uninstall')!(makeRequest(post('/dsh-market/uninstall', { name: 'alpha' })), makeResponse().response)
    void uninstallRun
    await tick() // flush the microtasks up to the hanging runPlugin

    const snap = await hit(routes, '/dsh-market/snapshots', post('/dsh-market/snapshots', undefined))
    expect(snap.status).toBe(409)
    expect(jsonBody(snap)).toEqual({ error: 'another plugin operation is running', busy: true })

    const order = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['beta', 'alpha'] }))
    expect(order.status).toBe(409)

    // update distinguishes the two locks in its message.
    const upd = await hit(routes, '/dsh-market/update', post('/dsh-market/update', { name: 'alpha' }))
    expect(upd.status).toBe(409)
    expect(jsonBody(upd)).toEqual({ error: 'another install is already running', busy: true })
  })

  it('restores the profile from the pre-write backup when the write throws (auto-rollback)', async () => {
    // #125 hardening (lesson from #122): if the manifest write throws
    // mid-flight, the route must roll the profile back from the backup it
    // took before writing — a broken order must never stop DSH from starting.
    writeStandardProfile()
    const before = readFileSync(join(dir, 'package.json'), 'utf8')
    const spy = vi.spyOn(orderApi, 'applyBundleOrder').mockImplementation(() => {
      throw new Error('simulated disk failure')
    })
    try {
      const res = await hit(routes, '/dsh-market/bundle-order', post('/dsh-market/bundle-order', { order: ['beta', 'alpha'] }))
      expect(res.status).toBe(500)
      expect(String(jsonBody(res).error)).toMatch(/simulated disk failure/)
    } finally {
      spy.mockRestore()
    }
    // The pre-write backup was restored: the manifest is semantically
    // identical to the pre-request state (the backup format re-serializes
    // package.json from its parsed JSON, so bytes may differ by formatting).
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).toEqual(JSON.parse(before))
    expect((JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dsh: { profile: { bundles: string[] } } }).dsh.profile.bundles)
      .toEqual(['@deepseek-ai/dsh-base', 'alpha', 'beta'])
  })
})

/**
 * The same-origin gate every mutating route calls before doing anything —
 * the reason a page on another site cannot POST an install at the local
 * server. It was only ever reached through whole-route tests, which meant
 * the unparseable-Origin path was never observed: a mutation making the
 * catch return true (trusting a malformed Origin) failed nothing.
 */
describe('sameOrigin', () => {
  const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage

  it('accepts an Origin whose host matches the Host header', () => {
    expect(sameOrigin(req({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }))).toBe(true)
    // Scheme is not part of the comparison; host:port is.
    expect(sameOrigin(req({ host: 'localhost:3080', origin: 'https://localhost:3080' }))).toBe(true)
  })

  it('refuses a different host, or the same host on a different port', () => {
    expect(sameOrigin(req({ host: '127.0.0.1:3080', origin: 'http://evil.example' }))).toBe(false)
    expect(sameOrigin(req({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1:9999' }))).toBe(false)
  })

  it('allows a request with no Origin at all (#648)', () => {
    // INVERTED from what this asserted before, and the reason matters: the
    // rule used to be "a mutating POST must carry Origin". Browsers do send
    // it on every POST, so its absence means the caller is not a page — and
    // a non-browser client can forge any Origin. Refusing the absence was
    // therefore not a protection, while the Desktop app's proxy strips the
    // header before forwarding and every Desktop mutation met 403.
    expect(sameOrigin(req({ host: '127.0.0.1:3080' }))).toBe(true)
    expect(sameOrigin(req({ host: '127.0.0.1:3080', origin: undefined as never }))).toBe(true)
    expect(sameOrigin(req({}))).toBe(true)
    // An Origin that is PRESENT but unparseable is still refused — including
    // the empty string, which is a malformed header rather than an absent
    // one. Only true absence is what a stripping proxy produces.
    expect(sameOrigin(req({ host: '127.0.0.1:3080', origin: '' }))).toBe(false)
    // And a present Origin still needs a Host to compare against.
    expect(sameOrigin(req({ origin: 'http://127.0.0.1:3080' }))).toBe(false)
  })

  it('refuses a DNS-rebinding request, where Origin and Host agree on the attacker (#678)', () => {
    // The attack the equality check cannot see: the page is served from
    // evil.com, that name resolves to 127.0.0.1, and the browser therefore
    // connects to the loopback listener while sending Origin AND Host as
    // evil.com. Equality holds for the attacker; Host is the only part of
    // it they cannot forge, so it is what has to name a loopback authority.
    expect(sameOrigin(req({ host: 'evil.com', origin: 'http://evil.com' }))).toBe(false)
    expect(sameOrigin(req({ host: 'evil.com:3080', origin: 'http://evil.com:3080' }))).toBe(false)
    // …including when the attacker omits Origin, which no browser does.
    expect(sameOrigin(req({ host: 'evil.com' }))).toBe(false)
  })

  it('accepts every loopback spelling, because that is what the UI is served from', () => {
    for (const host of ['127.0.0.1:3080', 'localhost:3080', '[::1]:3080']) {
      expect(sameOrigin(req({ host, origin: `http://${host}` })), host).toBe(true)
    }
    // `localhost.evil.com` is a subdomain, not `localhost`.
    expect(sameOrigin(req({ host: 'localhost.evil.com', origin: 'http://localhost.evil.com' }))).toBe(false)
  })

  it('still refuses a page whose Origin is present and different', () => {
    // The half that has to survive: this is the CSRF case, and a browser
    // always sends Origin here, so the check still sees it.
    expect(sameOrigin(req({ host: '127.0.0.1:3080', origin: 'http://evil.example' }))).toBe(false)
    expect(sameOrigin(req({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1:9999' }))).toBe(false)
  })

  it('still refuses a sandboxed origin, which is present-but-unparseable', () => {
    // `Origin: null` comes from a sandboxed iframe or a data: document. It is
    // NOT an absent header, and reading it as one would reopen the CSRF hole
    // this check exists for.
    expect(sameOrigin(req({ host: '127.0.0.1:3080', origin: 'null' }))).toBe(false)
    expect(sameOrigin(req({ host: '127.0.0.1:3080', origin: 'about:blank' }))).toBe(false)
  })

  it('refuses an Origin that does not parse, rather than trusting it', () => {
    for (const origin of ['not a url', '://', 'http://', '']) {
      expect(sameOrigin(req({ host: '127.0.0.1:3080', origin })), origin).toBe(false)
    }
  })
})
describe('GET/POST /dsh-market/snapshots', () => {
  it('lists an empty snapshot set, creates one, lists it again', async () => {
    writeStandardProfile()
    const empty = await hit(routes, '/dsh-market/snapshots', { method: 'GET', url: '/dsh-market/snapshots' })
    expect(empty.status).toBe(200)
    expect(jsonBody(empty)).toEqual({ snapshots: [] })

    const created = await hit(routes, '/dsh-market/snapshots', post('/dsh-market/snapshots', undefined))
    expect(created.status).toBe(200)
    const body = jsonBody(created)
    expect(body.ok).toBe(true)
    const snapshot = (body.snapshot ?? {}) as { format: string; version: number; id: string; createdAt: number; files: unknown[] }
    expect(snapshot.format).toBe('dsh-market/profile-snapshot')
    expect(snapshot.version).toBe(2)
    expect(snapshot.id).toMatch(/^snapshot-/)
    expect(typeof snapshot.createdAt).toBe('number')
    expect(snapshot.files.map((f: { path: string }) => f.path)).toEqual(['package.json', 'cordis.patch.yml', '.dsh-market/state.json'])

    const listed = await hit(routes, '/dsh-market/snapshots', { method: 'GET', url: '/dsh-market/snapshots' })
    expect((jsonBody(listed).snapshots as unknown[]).length).toBe(1)
  })

  it('answers 400 when the profile has no package.json', async () => {
    // No fixture at all: createProfileSnapshot cannot snapshot a manifest-less dir.
    const res = await hit(routes, '/dsh-market/snapshots', post('/dsh-market/snapshots', undefined))
    expect(res.status).toBe(400)
    expect(String(jsonBody(res).error)).toMatch(/package\.json is missing/)
  })

  it('answers 400 when an existing composition file cannot be captured', async () => {
    writeStandardProfile()
    mkdirSync(join(dir, 'cordis.patch.yml'))

    const res = await hit(routes, '/dsh-market/snapshots', post('/dsh-market/snapshots', undefined))
    expect(res.status).toBe(400)
    expect(String(jsonBody(res).error)).toContain('cordis.patch.yml could not be read')
  })

  it('captures malformed optional state as absent instead of blocking snapshots', async () => {
    writeStandardProfile()
    mkdirSync(join(dir, '.dsh-market'), { recursive: true })
    writeFileSync(join(dir, '.dsh-market', 'state.json'), '{ broken')

    const res = await hit(routes, '/dsh-market/snapshots', post('/dsh-market/snapshots', undefined))
    expect(res.status).toBe(200)
    const snapshot = jsonBody(res).snapshot as { files: Array<{ path: string; absent?: true }> }
    expect(snapshot.files).toContainEqual({ path: '.dsh-market/state.json', absent: true })
    expect(readFileSync(join(dir, '.dsh-market', 'state.json'), 'utf8')).toBe('{ broken')
  })
})

describe('POST /dsh-market/restore-snapshot & /dsh-market/delete-snapshot', () => {
  it('round-trips: create → corrupt the order → restore → delete', async () => {
    writeStandardProfile()
    const created = await hit(routes, '/dsh-market/snapshots', post('/dsh-market/snapshots', undefined))
    const id = (jsonBody(created).snapshot as { id: string }).id

    // Corrupt the manifest (swap the community order by hand).
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'web-profile',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'beta', 'alpha'] } },
    }, null, 2))
    mkdirSync(join(dir, '.dsh-market'), { recursive: true })
    writeFileSync(join(dir, 'cordis.patch.yml'), 'later patch\n')
    writeFileSync(join(dir, '.dsh-market', 'state.json'), JSON.stringify({ disabled: ['later'] }))

    const restored = await hit(routes, '/dsh-market/restore-snapshot', post('/dsh-market/restore-snapshot', { snapshot: id }))
    expect(restored.status).toBe(200)
    const restoredBody = jsonBody(restored)
    expect(restoredBody.ok).toBe(true)
    expect(restoredBody.restored).toEqual(['package.json', 'cordis.patch.yml', '.dsh-market/state.json'])
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dsh: { profile: { bundles: string[] } } }
    expect(manifest.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', 'alpha', 'beta'])
    expect(existsSync(join(dir, 'cordis.patch.yml'))).toBe(false)
    expect(existsSync(join(dir, '.dsh-market', 'state.json'))).toBe(false)

    const deleted = await hit(routes, '/dsh-market/delete-snapshot', post('/dsh-market/delete-snapshot', { snapshot: id }))
    expect(deleted.status).toBe(200)
    expect(jsonBody(deleted)).toMatchObject({ ok: true, snapshot: id })

    const listed = await hit(routes, '/dsh-market/snapshots', { method: 'GET', url: '/dsh-market/snapshots' })
    expect(jsonBody(listed)).toEqual({ snapshots: [] })
  })

  it('restore of an unknown snapshot answers 400', async () => {
    const res = await hit(routes, '/dsh-market/restore-snapshot', post('/dsh-market/restore-snapshot', { snapshot: 'snapshot-does-not-exist' }))
    expect(res.status).toBe(400)
    expect(String(jsonBody(res).error)).toMatch(/snapshot not found/)
  })

  it('delete of an unknown snapshot answers 400', async () => {
    const res = await hit(routes, '/dsh-market/delete-snapshot', post('/dsh-market/delete-snapshot', { snapshot: 'snapshot-does-not-exist' }))
    expect(res.status).toBe(400)
    expect(String(jsonBody(res).error)).toMatch(/snapshot not found/)
  })
})

describe('unreadable market state', () => {
  const file = () => join(dir, '.dsh-market', 'state.json')
  const saved = {
    disabled: ['beta'], groups: { work: ['beta'] }, groupOrder: ['work'],
    notes: { beta: 'keep' }, favorites: ['https://github.com/example/beta'],
    blocked: ['beta'], updateExempt: ['beta'], buildEnv: { CC: 'fixture-cc' },
  }
  beforeEach(() => {
    writeProfile(['alpha', 'beta'])
    mkdirSync(join(dir, '.dsh-market'), { recursive: true })
    writeFileSync(file(), JSON.stringify(saved))
  })
  const failRead = (code = 'EBUSY') => Object.assign(stateReadFailure, { file: file(), code })
  const setChannel = () => hit(routes, '/dsh-market/channel', post('/dsh-market/channel', { channel: 'beta' }))

  function liveEntry(name: string) {
    writeBundle(name)
    const entry = {
      options: { id: `${name}-entry`, name, disabled: null as boolean | null },
      fiber: {} as unknown,
      update: vi.fn(async ({ disabled }: { disabled: boolean | null }) => {
        entry.options.disabled = disabled
        entry.fiber = disabled ? undefined : {}
      }),
    }
    return entry
  }

  function mountDuringLock(...others: ReturnType<typeof liveEntry>[]) {
    const entry = liveEntry('beta')
    failRead()
    const bed = mount()
    routes = bed.routes
    bed.host.loader.entries = () => [entry, ...others]
    return { entry, dispose: bed.dispose }
  }

  it('replays a missed boot disable once when Installed can read the list again', async () => {
    const { entry, dispose } = mountDuringLock()
    const path = '/dsh-market/installed'
    const list = () => hit(routes, path, { method: 'GET', url: path })
    try {
      await tick()
      failRead()
      expect((await list()).status).toBe(500)
      expect(entry.update).not.toHaveBeenCalled()
      const [first, second] = await Promise.all([list(), list()])
      expect(jsonBody(first).disabled).toEqual(['beta'])
      expect(jsonBody(second).disabled).toEqual(['beta'])
      await tick()
      expect(entry.update).toHaveBeenCalledTimes(1)
      expect(entry.fiber).toBeUndefined()
    } finally { await dispose() }
  })

  it('follows an official enable in the first listing after a missed boot read', async () => {
    const { entry, dispose } = mountDuringLock()
    try {
      await tick()
      writeFileSync(join(dir, 'cordis.patch.yml'), '- id: beta-entry\n  disabled: false\n')
      const path = '/dsh-market/installed'
      const listing = await hit(routes, path, { method: 'GET', url: path })
      expect(jsonBody(listing).disabled).toEqual([])
      await tick()
      expect(readMarketState(dir).disabled.has('beta')).toBe(false)
      expect(entry.update).not.toHaveBeenCalled()
      expect(entry.fiber).toBeDefined()
    } finally { await dispose() }
  })

  it.each([true, false])('keeps the explicit toggle that recovered the state file (enable: %s)', async enabled => {
    const { entry, dispose } = mountDuringLock()
    const registry = vi.spyOn(registryApi, 'loadRegistry').mockRejectedValue(new Error('offline'))
    try {
      await tick()
      const path = '/dsh-market/toggle'
      expect((await hit(routes, path, post(path, { name: 'beta', enabled }))).status).toBe(200)
      await tick()
      expect(entry.update.mock.calls.map(([options]) => options.disabled)).toEqual([enabled ? null : true])
      expect(entry.fiber !== undefined).toBe(enabled)
      expect(readMarketState(dir).disabled.has('beta')).toBe(!enabled)
    } finally { registry.mockRestore(); await dispose() }
  })

  it.each(['use-skin', 'toggle'])('keeps other boot disables when /%s activates a theme first', async route => {
    writeProfile(['alpha', 'beta', 'gamma'])
    writeFileSync(file(), JSON.stringify({ ...saved, disabled: ['alpha', 'beta', 'gamma'] }))
    const theme = liveEntry('alpha')
    const other = liveEntry('gamma')
    const { entry, dispose } = mountDuringLock(theme, other)
    const registry = vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue({
      updated: 'u', count: 2, categories: {}, plugins: ['alpha', 'gamma'].map(name => ({
        name, owner: 'a', url: `https://github.com/a/${name}`, category: 'theme',
        description: {}, install: '', added: '2026-10-26',
      })),
    })
    try {
      await tick()
      const path = `/dsh-market/${route}`
      const body = route === 'toggle' ? { name: 'alpha', enabled: true } : { name: 'alpha' }
      expect((await hit(routes, path, post(path, body))).status).toBe(200)
      await tick()
      expect([...readMarketState(dir).disabled]).toEqual(['beta', 'gamma'])
      expect(entry.fiber).toBeUndefined()
      expect(other.update).toHaveBeenCalledTimes(1)
      expect(theme.update.mock.calls.map(([options]) => options.disabled)).toEqual([null])
    } finally { registry.mockRestore(); await dispose() }
  })

  it('does not publish or persist an empty Installed list after a failed refresh', async () => {
    routes = mount().routes
    failRead()
    const path = '/dsh-market/installed'
    const listing = await hit(routes, path, { method: 'GET', url: path })
    expect((await setChannel()).status).toBe(200)
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ ...saved, channel: 'beta' })
    expect(listing.status).toBe(500)
    expect(jsonBody(listing).error).toContain('state.json')
  })

  it('does not let a failed boot read erase choices on a later settings change', async () => {
    failRead()
    routes = mount().routes
    expect((await setChannel()).status).toBe(200)
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ ...saved, channel: 'beta' })
  })

  it('does not probe and save a replacement region when the saved choice could not be read', async () => {
    const probe = vi.spyOn(regionProbe, 'resolveRegion').mockResolvedValue({ region: 'china', probed: true })
    const before = JSON.stringify({ ...saved, region: 'global' })
    try {
      writeFileSync(file(), before)
      failRead()
      mount(undefined, { region: undefined })
      await tick()
      expect(readFileSync(file(), 'utf8')).toBe(before)
      expect(probe).not.toHaveBeenCalled()
    } finally { probe.mockRestore() }
  })

  it.each(['EBUSY', 'ENOENT'])('refuses a note edit on %s when state.json exists, then accepts a retry', async code => {
    const note = () => hit(routes, '/dsh-market/note', post('/dsh-market/note', { name: 'alpha', text: 'new' }))
    failRead(code)
    const refused = await note()
    expect(readFileSync(file(), 'utf8')).toBe(JSON.stringify(saved))
    expect(refused.status).toBe(500)
    expect(jsonBody(refused).error).toContain('state.json')
    expect((await note()).status).toBe(200)
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ ...saved, notes: { beta: 'keep', alpha: 'new' } })
  })

  it('refuses a partial write when the merge read fails', () => {
    failRead()
    expect(() => writeMarketState(dir, { disabled: new Set(), groups: {}, groupOrder: [] })).toThrow('state.json')
    expect(readFileSync(file(), 'utf8')).toBe(JSON.stringify(saved))
  })

  it.each([
    ['/dsh-market/groups', { action: 'create', name: 'new' }],
    ['/dsh-market/favorite', { url: 'https://github.com/example/alpha', favorited: true }],
  ] as const)('refuses %s before a failed read can become an empty update', async (path, body) => {
    failRead()
    const result = await hit(routes, path, post(path, body))
    expect(readFileSync(file(), 'utf8')).toBe(JSON.stringify(saved))
    expect(result.status).toBe(500)
  })

  it('does not carry a refused channel change into the next settings save', async () => {
    routes = mount().routes
    failRead()
    expect((await setChannel()).status).toBe(500)
    const path = '/dsh-market/sidebar-entry'
    expect((await hit(routes, path, post(path, { enabled: false }))).status).toBe(200)
    expect(readMarketState(dir).channel).toBeUndefined()
  })

  it('preserves the saved build environment on a group retry but still allows an explicit clear', async () => {
    const path = '/dsh-market/groups'
    const create = () => hit(routes, path, post(path, { action: 'create', name: 'new' }))
    failRead()
    expect((await create()).status).toBe(500)
    expect((await create()).status).toBe(200)
    expect((await setChannel()).status).toBe(200)
    expect(readMarketState(dir).buildEnv).toEqual(saved.buildEnv)
    const clear = '/dsh-market/build-env'
    expect((await hit(routes, clear, post(clear, { buildEnv: {} }))).status).toBe(200)
    expect(readMarketState(dir).buildEnv).toBeUndefined()
  })
})

describe('market state publication (#582 narrowest point)', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dshm-state-'))
    mkdirSync(join(dir, '.dsh-market'), { recursive: true })
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  const statePath = () => join(dir, '.dsh-market', 'state.json')

  it('leaves no half-written file and no temporary behind', () => {
    writeMarketState(dir, { disabled: new Set(['a']), groups: {}, groupOrder: [] })
    expect(readMarketState(dir).disabled.has('a')).toBe(true)
    expect(readdirSync(join(dir, '.dsh-market')).some(name => name.endsWith('.new'))).toBe(false)
  })

  it('writes through a symlinked state file instead of replacing the link (#582)', () => {
    const real = join(dir, 'state-elsewhere.json')
    writeFileSync(real, JSON.stringify({ disabled: ['keep'] }))
    symlinkSync(real, statePath())
    writeMarketState(dir, { disabled: new Set(['a', 'keep']), groups: {}, groupOrder: [] })
    expect(lstatSync(statePath()).isSymbolicLink()).toBe(true)
    expect(JSON.parse(readFileSync(real, 'utf8')).disabled).toEqual(['a', 'keep'])
  })

  it('says so when the state file cannot be read, instead of silently coming back empty', () => {
    // Every disable, group, favourite and exemption lives in this file. Coming
    // back empty silently reads as "my plugins switched themselves back on".
    writeFileSync(statePath(), '{"disabled": ["a"')
    configurePersistentLog(join(dir, 'log.ndjson'))
    try {
      expect(readMarketState(dir).disabled.size).toBe(0)
    } finally { configurePersistentLog(null) }
    // The log is the only trace: the next write replaces the damaged file.
    const logged = readPersistentLog(join(dir, 'log.ndjson')).join('\n')
    expect(logged).toContain('market state could not be read')
    // A warning, not an info line: it is the only trace this happened.
    expect(logged).toContain('"level":"warn"')
  })
})

describe('a client that reads its config from a name nothing serves (#810)', () => {
  /** A bundle package that also ships a client bundle (what the scan reads). */
  function writeClientBundle(name: string, source: string): void {
    writeBundle(name)
    const pkgDir = join(dir, 'node_modules', name)
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
      dsh: Record<string, unknown>
    }
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      ...manifest,
      exports: { './client': './lib/client.js' },
      dsh: { ...manifest.dsh, client: { platform: 'web' } },
    }))
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'lib', 'client.js'), source)
  }

  const getInstalled = async (): Promise<Record<string, unknown>> =>
    jsonBody(await hit(routes, '/dsh-market/installed', { method: 'GET', url: '/dsh-market/installed' }))

  it('names the package and the entry id it should have asked for', async () => {
    // The reported shape: the client asks for its PACKAGE name while its own
    // entry id is something else. The row needs both — the mistake to be
    // believable and the value to write instead.
    writeProfile(['alpha'])
    writeClientBundle('alpha', 'var NAMESPACE = "alpha"\nctx.configForms.get(NAMESPACE)')

    expect((await getInstalled()).configNamespaces).toEqual([
      { name: 'alpha', namespaces: ['alpha'], ownEntryIds: ['alpha-entry'] },
    ])
  })

  it('stays quiet when an entry id answers to that name, whoever declares it', async () => {
    // Served by ANOTHER package's row counts: a carrier bundle mounts ids of
    // its own, and judging by the asking package's ids alone would flag it.
    writeProfile(['alpha', 'beta'])
    writeBundle('beta', { entries: [{ id: 'shared-entry', name: 'beta' }] })
    writeClientBundle('alpha', 'ctx.configForms.get("shared-entry")')

    expect((await getInstalled()).configNamespaces).toBeUndefined()
  })

  it('reports the same finding on the diagnostics page', async () => {
    // The page composes the host layers as well, so it is the wider of the
    // two judgements; a finding on the row is a finding here.
    writeProfile(['alpha'])
    writeClientBundle('alpha', 'ctx.configForms.get("alpha-panel")')

    const body = jsonBody(await hit(routes, '/dsh-market/check', { method: 'GET', url: '/dsh-market/check' }))
    expect(body.configNamespaces).toEqual([
      { name: 'alpha', namespaces: ['alpha-panel'], ownEntryIds: ['alpha-entry'] },
    ])
  })

  it('is absent from a healthy profile, so the row renders nothing', async () => {
    writeStandardProfile()
    expect((await getInstalled()).configNamespaces).toBeUndefined()
    const body = jsonBody(await hit(routes, '/dsh-market/check', { method: 'GET', url: '/dsh-market/check' }))
    expect(body.configNamespaces).toEqual([])
  })
})

// --- #875: the host's own recovery moved the profile patch aside ---

/** The stub `sanitizeProfile` writes, and the user patch it displaced. */
const USER_PATCH_ROWS = [
  '- insert:',
  '    - id: llm-deepseek',
  '- id: permission',
  '  disabled: false',
  '',
].join('\n')

describe('host recovery (#875)', () => {
  const BACKUP = 'cordis.patch.yml.bak-1792065596554'

  it('answers with the wipe shape and restores the patch it names', async () => {
    writeProfile(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
    writeFileSync(join(dir, 'cordis.patch.yml'), '# recovered\n')
    writeFileSync(join(dir, BACKUP), USER_PATCH_ROWS)

    const view = await hit(routes, '/dsh-market/host-recovery', { method: 'GET', url: '/dsh-market/host-recovery' })
    expect(view.status).toBe(200)
    expect(view.json()).toMatchObject({ offerRestore: true, lostRowIds: ['llm-deepseek', 'permission'] })

    const res = await hit(routes, '/dsh-market/host-recovery/restore', post('/dsh-market/host-recovery/restore', { name: BACKUP }))
    expect(res.status).toBe(200)
    expect(res.json()).toMatchObject({ ok: true, restored: { rows: 2 } })
    expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(USER_PATCH_ROWS)

    const after = await hit(routes, '/dsh-market/host-recovery', { method: 'GET', url: '/dsh-market/host-recovery' })
    expect(after.json()).toMatchObject({ offerRestore: false })
  })

  it('says nothing on a profile its own recovery never touched', async () => {
    writeProfile(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
    const res = await hit(routes, '/dsh-market/host-recovery', { method: 'GET', url: '/dsh-market/host-recovery' })
    expect(res.status).toBe(200)
    expect(res.json()).toMatchObject({ offerRestore: false, backups: [] })
  })

  it('refuses a backup name that is not one of the files beside the patch', async () => {
    writeProfile(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
    writeFileSync(join(dir, 'cordis.patch.yml'), '# recovered\n')
    writeFileSync(join(dir, BACKUP), USER_PATCH_ROWS)
    const res = await hit(routes, '/dsh-market/host-recovery/restore', post('/dsh-market/host-recovery/restore', { name: '../package.json' }))
    expect(res.status).toBe(400)
    expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe('# recovered\n')
  })

  it('rejects a body that names no backup at all', async () => {
    const res = await hit(routes, '/dsh-market/host-recovery/restore', post('/dsh-market/host-recovery/restore', {}))
    expect(res.status).toBe(400)
  })
})

describe('theme switches interrupted by a market reload', () => {
  const catalog = {
    updated: 'u', count: 2, categories: {}, plugins: ['alpha', 'gamma'].map(name => ({
      name, owner: 'a', url: `https://github.com/a/${name}`, category: 'theme',
      description: {}, install: '', added: '2026-10-26',
    })),
  }

  it.each([
    { route: 'toggle', phase: 'classification', changes: [] },
    { route: 'use-skin', phase: 'catalog', changes: [] },
    { route: 'use-skin', phase: 'disable', changes: ['gamma-entry'] },
    { route: 'toggle', phase: 'enable', changes: ['gamma-entry', 'other-row', 'alpha-entry'] },
    { route: 'groups', phase: 'enable', changes: ['gamma-entry', 'other-row', 'alpha-entry'] },
    { route: 'groups', phase: 'queued patch', changes: ['gamma-entry', 'other-row', 'alpha-entry'] },
  ])('stops /$route when the old instance is disposed during $phase', async ({ route, phase, changes }) => {
    writeProfile(['alpha', 'gamma', 'beta'])
    for (const name of ['alpha', 'gamma', 'beta']) writeBundle(name)
    writeMarketState(dir, { disabled: new Set(), groups: { work: ['alpha', 'beta'] }, groupOrder: ['work'] })
    const { host, routes, dispose } = mount()
    const patch = join(dir, 'cordis.patch.yml')
    let closing: Promise<void> | undefined
    const replace = () => {
      closing = dispose()
      // The replacement has just disabled the target and an unrelated plugin.
      writeMarketState(dir, { disabled: new Set(['alpha', 'beta']), groups: {}, groupOrder: [] })
      writeFileSync(patch, '- id: alpha-entry\n  disabled: true\n')
      return closing
    }
    const changed: string[] = []
    const entries = ['gamma', 'gamma', 'alpha', 'beta'].map((name, index) => {
      const entry = {
        options: { name, id: index === 1 ? 'other-row' : `${name}-entry` },
        fiber: {} as unknown,
        update: async ({ disabled }: { disabled: boolean | null }) => {
          changed.push(entry.options.id)
          entry.fiber = disabled ? undefined : {}
          if ((phase === 'disable' && index === 0) || (phase === 'enable' && name === 'alpha')) await replace()
        },
      }
      return entry
    })
    host.loader.entries = () => entries
    const registry = vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue(catalog)
    if (phase === 'classification') registry.mockImplementationOnce(async () => {
      await replace()
      throw new Error('offline')
    })
    // Activation looks up the catalog again after the route has classified the package.
    if (phase === 'catalog') registry.mockResolvedValueOnce(catalog).mockImplementationOnce(async () => {
      await replace()
      return catalog
    })
    // The real write goes through a shared queue. Reload after enqueueing,
    // before its callback has had a chance to touch the new profile.
    const enable = patchApi.enableRow
    const queued = phase === 'queued patch' ? vi.spyOn(patchApi, 'enableRow').mockImplementationOnce(async (...args) => {
      const [result] = await Promise.all([enable(...args), replace()])
      return result
    }) : undefined
    try {
      const path = `/dsh-market/${route}`
      const body = route === 'groups' ? { action: 'toggle', name: 'work', enabled: true } : { name: 'alpha', enabled: true }
      const response = await hit(routes, path, post(path, body))
      expect([...readMarketState(dir).disabled]).toEqual(['alpha', 'beta'])
      expect(readFileSync(patch, 'utf8')).toBe('- id: alpha-entry\n  disabled: true\n')
      expect(changed).toEqual(changes)
      expect(response.status).toBe(503)
      expect(response.json()).toMatchObject({ ok: false, failureCode: 'MARKET_UNLOADED' })
    } finally {
      queued?.mockRestore()
      registry.mockRestore()
      await (closing ?? dispose())
    }
  })
})

describe('boot work started on a context the host has replaced (#1277)', () => {
  /**
   * A host whose `loader` goes away the way a disposed context does: cordis
   * throws from the property accessor, not from `entries()` — the injected
   * context declares `loader`, and no live fiber in its chain provides it any
   * more. The mount itself needs the loader, so the context is only lost
   * afterwards, which is the shape of the report: the market mounts, then the
   * host re-provisions a service, refreshes every fiber that injects it, and
   * the boot pass keeps running on the context that refresh disposed.
   */
  function mountOnContextThatDiesAfterMount(): { loseContext: () => void } {
    let alive = true
    const host = {
      webServer: { register: () => () => undefined },
      get loader(): { entries(): [] } {
        if (!alive) throw new Error('cannot get required service "loader" in inactive context')
        return { entries: () => [] }
      },
      plugin: () => ({ await: async () => undefined, dispose: async () => undefined }),
    } as unknown as MarketHost
    mountMarketRoutes(host, { profile: 'web', region: 'global' })
    return { loseContext: () => { alive = false } }
  }

  it('records why the disable-list replay stopped instead of rejecting out of the boot chain', async () => {
    writeStandardProfile()
    writeMarketState(dir, { disabled: new Set(['alpha', 'beta']), groups: {}, groupOrder: [] })
    mountOnContextThatDiesAfterMount().loseContext()
    // The boot pass is a detached promise: give its microtasks their turn.
    await tick()
    await tick()
    // The market persists its own log beside the state it just replayed. The
    // line names the package it stopped at and why; the quotes around the
    // service name are JSON-escaped by the log's own sanitizer.
    const logged = readPersistentLog(join(dir, '.dsh-market', 'log.ndjson')).join('\n')
    expect(logged).toContain('boot replay stopped while replaying alpha')
    expect(logged).toContain('inactive context')
    // A stopped pass leaves the list exactly as it found it: the next boot —
    // or the instance that replaced this one — still has both names to apply.
    expect([...readMarketState(dir).disabled].sort()).toEqual(['alpha', 'beta'])
  })
})

describe('anonymous usage count route', () => {
  it('reads the default, saves the switch, and keeps the rest of the file', async () => {
    expect(jsonBody(await hit(routes, '/dsh-market/telemetry', { method: 'GET', url: '/dsh-market/telemetry' }))).toEqual({ enabled: true })
    const file = join(tmp, 'dsh-market', 'telemetry.json')
    mkdirSync(join(tmp, 'dsh-market'), { recursive: true })
    writeFileSync(file, JSON.stringify({ id: 'a'.repeat(32), lastDay: '2026-01-01', enabled: true }))
    const res = await hit(routes, '/dsh-market/telemetry', post('/dsh-market/telemetry', { enabled: false }))
    expect(res.status).toBe(200)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ id: 'a'.repeat(32), lastDay: '2026-01-01', enabled: false })
    expect(jsonBody(await hit(routes, '/dsh-market/telemetry', { method: 'GET', url: '/dsh-market/telemetry' }))).toEqual({ enabled: false })
  })

  it('refuses a cross-origin write, a non-boolean, and other methods', async () => {
    const cross = await hit(routes, '/dsh-market/telemetry', { method: 'POST', url: '/dsh-market/telemetry', origin: 'http://evil.example', host: HOST, body: { enabled: false } })
    expect(cross.status).toBe(403)
    expect((await hit(routes, '/dsh-market/telemetry', post('/dsh-market/telemetry', { enabled: 'no' }))).status).toBe(400)
    const del = await hit(routes, '/dsh-market/telemetry', { method: 'DELETE', url: '/dsh-market/telemetry' })
    expect(del.status).toBe(405)
    expect(del.headers.allow).toBe('GET, POST')
  })
})

// --- catalogs: the settings list, add and remove ------------------------------

describe('plugin catalogs routes', () => {
  const PRIVATE = {
    updated: '2026-09-01',
    label: 'Acme',
    plugins: [{ name: 'badge', url: 'https://repo.acme/badge', category: 'hr', npm: '@acme/badge', description: 'Badge' }],
  }
  const catalogFile = (name = 'plugins.json', doc: unknown = PRIVATE): string => {
    const path = join(tmp, name)
    writeFileSync(path, typeof doc === 'string' ? doc : JSON.stringify(doc))
    return path
  }

  afterEach(() => {
    vi.restoreAllMocks()
    delete process.env.DSH_MARKET_POLICY
    policyApi.resetPolicyCache()
    catalogsApi.setUserCatalogs([])
  })

  const policy = (doc: unknown): void => {
    const path = join(tmp, 'policy.json')
    writeFileSync(path, JSON.stringify(doc))
    process.env.DSH_MARKET_POLICY = path
    policyApi.resetPolicyCache()
  }

  it('reports nothing to load and offers adding, for someone who configured nothing', async () => {
    const registry = vi.spyOn(registryApi, 'loadRegistry')
    const res = await hit(routes, '/dsh-market/catalogs', { method: 'GET', url: '/dsh-market/catalogs' })
    expect(res.status).toBe(200)
    expect(jsonBody(res)).toMatchObject({ sources: [], userCatalogsAllowed: true, publicCatalog: { enabled: true, locked: false }, problems: [] })
    // nothing is configured, so nothing is fetched just to draw the list
    expect(registry).not.toHaveBeenCalled()
  })

  it('adds a catalog only after reading it once, saves it, and a second add of the same one is refused', async () => {
    const file = catalogFile()
    const added = await hit(routes, '/dsh-market/catalogs/add', post('/dsh-market/catalogs/add', { source: file }))
    expect(added.status).toBe(200)
    expect(jsonBody(added)).toMatchObject({ ok: true, count: 1, label: { en: 'Acme' } })
    expect(readMarketState(dir).userCatalogs).toEqual([{ id: expect.stringMatching(/^user-/), file }])
    const again = await hit(routes, '/dsh-market/catalogs/add', post('/dsh-market/catalogs/add', { source: file }))
    expect(again.status).toBe(409)
    expect(jsonBody(again).code).toBe('duplicate')
    expect(readMarketState(dir).userCatalogs).toHaveLength(1)
  })

  it('saves nothing when the address cannot be read, and says why', async () => {
    const missing = await hit(routes, '/dsh-market/catalogs/add', post('/dsh-market/catalogs/add', { source: join(tmp, 'nope.json') }))
    expect(missing.status).toBe(400)
    expect(jsonBody(missing)).toMatchObject({ ok: false, code: 'unreadable', source: { code: 'file' } })
    const junk = await hit(routes, '/dsh-market/catalogs/add', post('/dsh-market/catalogs/add', { source: catalogFile('junk.json', 'not json') }))
    expect(jsonBody(junk)).toMatchObject({ code: 'unreadable', source: { code: 'invalid' } })
    expect(readMarketState(dir)).not.toHaveProperty('userCatalogs')
  })

  it('refuses addresses that are not an address, and web addresses that carry a password', async () => {
    for (const [source, code] of [['', 'empty'], ['plugins.json', 'unrecognized'], ['https://u:p@x.example/p.json', 'credentials']] as const) {
      const res = await hit(routes, '/dsh-market/catalogs/add', post('/dsh-market/catalogs/add', { source }))
      expect(res.status).toBe(400)
      expect(jsonBody(res).code).toBe(code)
    }
  })

  it('stops at eight', async () => {
    for (let index = 0; index < 8; index++) {
      const res = await hit(routes, '/dsh-market/catalogs/add', post('/dsh-market/catalogs/add', { source: catalogFile(`c${String(index)}.json`) }))
      expect(res.status).toBe(200)
    }
    const ninth = await hit(routes, '/dsh-market/catalogs/add', post('/dsh-market/catalogs/add', { source: catalogFile('c9.json') }))
    expect(ninth.status).toBe(400)
    expect(jsonBody(ninth)).toMatchObject({ code: 'limit', limit: 8 })
  })

  it('refuses adding while the organization forbids it', async () => {
    policy({ userCatalogs: false })
    const res = await hit(routes, '/dsh-market/catalogs/add', post('/dsh-market/catalogs/add', { source: catalogFile() }))
    expect(res.status).toBe(403)
    expect(jsonBody(res).code).toBe('locked')
    expect(readMarketState(dir)).not.toHaveProperty('userCatalogs')
    const list = await hit(routes, '/dsh-market/catalogs', { method: 'GET', url: '/dsh-market/catalogs' })
    expect(jsonBody(list).userCatalogsAllowed).toBe(false)
  })

  it('removes a saved catalog, refuses an unknown one, and cannot remove what the organization set', async () => {
    const file = catalogFile()
    await hit(routes, '/dsh-market/catalogs/add', post('/dsh-market/catalogs/add', { source: file }))
    const id = readMarketState(dir).userCatalogs![0]!.id
    expect((await hit(routes, '/dsh-market/catalogs/remove', post('/dsh-market/catalogs/remove', { id: 'acme' }))).status).toBe(404)
    policy({ catalogs: [{ id: 'acme', label: 'Acme', file }] })
    expect((await hit(routes, '/dsh-market/catalogs/remove', post('/dsh-market/catalogs/remove', { id: 'acme' }))).status).toBe(404)
    const removed = await hit(routes, '/dsh-market/catalogs/remove', post('/dsh-market/catalogs/remove', { id }))
    expect(removed.status).toBe(200)
    expect(readMarketState(dir)).not.toHaveProperty('userCatalogs')
  })

  it('lists each source with how it answered, and never a header or a token', async () => {
    policy({ catalogs: [{ id: 'acme', label: 'Acme', url: 'https://plugins.acme.internal/p.json?key=QUERYSECRET', headers: { Authorization: 'Bearer HEADERSECRET' } }] })
    vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue({
      updated: 'x', count: 1, categories: {}, plugins: [],
      sources: [
        { id: 'public', kind: 'public', label: { en: 'Public' }, where: '', status: 'ok', count: 5, skipped: 0, locked: false },
        { id: 'acme', kind: 'policy', label: { en: 'Acme' }, where: 'plugins.acme.internal/p.json', status: 'failed', count: 0, skipped: 0, locked: true, error: { code: 'auth', detail: '401' } },
      ],
    })
    const res = await hit(routes, '/dsh-market/catalogs', { method: 'GET', url: '/dsh-market/catalogs' })
    expect(res.body).not.toContain('HEADERSECRET')
    expect(res.body).not.toContain('QUERYSECRET')
    expect((jsonBody(res).sources as Array<{ id: string }>).map(source => source.id)).toEqual(['public', 'acme'])
  })

  it('refuses cross-origin writes and the wrong method', async () => {
    const cross = await hit(routes, '/dsh-market/catalogs/add', { method: 'POST', url: '/x', origin: 'http://evil.example', host: HOST, body: { source: catalogFile() } })
    expect(cross.status).toBe(403)
    expect((await hit(routes, '/dsh-market/catalogs/add', { method: 'GET', url: '/x' })).status).toBe(405)
    expect((await hit(routes, '/dsh-market/catalogs/remove', { method: 'GET', url: '/x' })).status).toBe(405)
    expect((await hit(routes, '/dsh-market/catalogs', { method: 'POST', url: '/x' })).status).toBe(405)
    expect(readMarketState(dir)).not.toHaveProperty('userCatalogs')
  })

  it('answers a failed catalog load with the per-source reasons', async () => {
    vi.spyOn(registryApi, 'loadRegistry').mockRejectedValue(new registryApi.CatalogLoadError('offline', [
      { id: 'public', kind: 'public', label: { en: 'Public' }, where: '', status: 'failed', count: 0, skipped: 0, locked: false, error: { code: 'network', detail: 'x' } },
    ]))
    const res = await hit(routes, '/dsh-market/registry', { method: 'GET', url: '/dsh-market/registry' })
    expect(res.status).toBe(502)
    expect(jsonBody(res)).toMatchObject({ error: 'offline', sources: [{ id: 'public', status: 'failed' }] })
  })
})

// --- offline bundles, and the switches an organization turns off --------------

describe('offline bundle import', () => {
  const bundle = (files: Array<{ name: string; data: Buffer }>): Buffer => gzipSync(makeTar(files))
  const PLUGINS = { label: 'Acme bundle', plugins: [{ name: '@acme/badge', url: 'https://repo.acme.internal/tools/badge', category: 'hr', description: 'Badge', version: '1.0.0', tarball: './tarballs/acme-badge-1.0.0.tgz' }] }
  const GOOD = (): Buffer => bundle([
    { name: 'plugins.json', data: Buffer.from(JSON.stringify(PLUGINS)) },
    { name: 'tarballs/acme-badge-1.0.0.tgz', data: Buffer.from('tarball bytes') },
  ])
  const importBundle = (body: Buffer, options: { origin?: string } = {}) => hit(routes, '/dsh-market/offline/import', {
    method: 'POST', url: '/dsh-market/offline/import', origin: options.origin ?? ORIGIN, host: HOST, rawBytes: body,
  })

  afterEach(() => {
    delete process.env.DSH_MARKET_POLICY
    policyApi.resetPolicyCache()
    catalogsApi.setUserCatalogs([])
  })

  it('unpacks the bundle under the market\'s own directory, saves it as a catalog and reports what is in it', async () => {
    const res = await importBundle(GOOD())
    expect(res.status, res.body).toBe(200)
    expect(jsonBody(res)).toMatchObject({ ok: true, count: 1, label: { en: 'Acme bundle' } })
    const saved = readMarketState(dir).userCatalogs!
    expect(saved).toHaveLength(1)
    const file = saved[0]!.file!
    expect(file.startsWith(join(tmp, 'dsh-market', 'offline'))).toBe(true)
    expect(readFileSync(join(file, '..', 'tarballs', 'acme-badge-1.0.0.tgz'), 'utf8')).toBe('tarball bytes')
  })

  it('importing a newer pack of the same catalog replaces the older import instead of sitting behind it (#1295)', async () => {
    await importBundle(GOOD())
    const first = readMarketState(dir).userCatalogs![0]!
    const firstDir = join(first.file!, '..')
    const next = bundle([
      { name: 'plugins.json', data: Buffer.from(JSON.stringify({ ...PLUGINS, plugins: [{ ...PLUGINS.plugins[0], version: '2.0.0', tarball: './tarballs/acme-badge-2.0.0.tgz' }] })) },
      { name: 'tarballs/acme-badge-2.0.0.tgz', data: Buffer.from('v2 bytes') },
    ])
    const res = await importBundle(next)
    expect(res.status, res.body).toBe(200)
    expect(jsonBody(res)).toMatchObject({ ok: true, replaced: 1 })
    const saved = readMarketState(dir).userCatalogs!
    expect(saved).toHaveLength(1)
    expect(saved[0]!.id).not.toBe(first.id)
    expect(existsSync(firstDir)).toBe(false)
    expect(readFileSync(join(saved[0]!.file!, '..', 'tarballs', 'acme-badge-2.0.0.tgz'), 'utf8')).toBe('v2 bytes')
  })

  it('a pack with a different label is a different catalog and is kept beside the first', async () => {
    await importBundle(GOOD())
    const other = bundle([
      { name: 'plugins.json', data: Buffer.from(JSON.stringify({ ...PLUGINS, label: 'Other bundle' })) },
      { name: 'tarballs/acme-badge-1.0.0.tgz', data: Buffer.from('other') },
    ])
    const res = await importBundle(other)
    expect(jsonBody(res)).toMatchObject({ ok: true, replaced: 0 })
    expect(readMarketState(dir).userCatalogs).toHaveLength(2)
  })

  it('refuses a bundle that tries to leave its directory, and keeps nothing', async () => {
    const evil = bundle([
      { name: 'plugins.json', data: Buffer.from(JSON.stringify(PLUGINS)) },
      { name: 'tarballs/../../escape.tgz', data: Buffer.from('x') },
    ])
    const res = await importBundle(evil)
    expect(res.status).toBe(400)
    expect(jsonBody(res)).toMatchObject({ ok: false, code: 'unsafe' })
    expect(readMarketState(dir)).not.toHaveProperty('userCatalogs')
    expect(existsSync(join(tmp, 'escape.tgz'))).toBe(false)
    const offline = join(tmp, 'dsh-market', 'offline')
    expect(existsSync(offline) ? readdirSync(offline) : []).toEqual([])
  })

  it('refuses something that is not a bundle, and a bundle whose catalog cannot be read', async () => {
    const junk = await importBundle(Buffer.from('not an archive'))
    expect(junk.status).toBe(400)
    expect(jsonBody(junk).code).toBe('not-archive')
    const noCatalog = await importBundle(bundle([{ name: 'plugins.json', data: Buffer.from('{ nope') }]))
    expect(noCatalog.status).toBe(400)
    expect(jsonBody(noCatalog)).toMatchObject({ code: 'unreadable', source: { code: 'invalid' } })
    // the unreadable one was removed again
    const offline = join(tmp, 'dsh-market', 'offline')
    expect(existsSync(offline) ? readdirSync(offline) : []).toEqual([])
    expect(readMarketState(dir)).not.toHaveProperty('userCatalogs')
  })

  it('is refused while the organization forbids adding catalogs, from another origin, and with the wrong method', async () => {
    const policyPath = join(tmp, 'policy.json')
    writeFileSync(policyPath, JSON.stringify({ userCatalogs: false }))
    process.env.DSH_MARKET_POLICY = policyPath
    policyApi.resetPolicyCache()
    const locked = await importBundle(GOOD())
    expect(locked.status).toBe(403)
    expect(jsonBody(locked).code).toBe('locked')
    delete process.env.DSH_MARKET_POLICY
    policyApi.resetPolicyCache()
    expect((await importBundle(GOOD(), { origin: 'http://evil.example' })).status).toBe(403)
    expect((await hit(routes, '/dsh-market/offline/import', { method: 'GET', url: '/x' })).status).toBe(405)
    expect(readMarketState(dir)).not.toHaveProperty('userCatalogs')
  })

  it('removing an imported bundle deletes its files', async () => {
    await importBundle(GOOD())
    const saved = readMarketState(dir).userCatalogs![0]!
    const bundleDir = join(saved.file!, '..')
    expect(existsSync(bundleDir)).toBe(true)
    const res = await hit(routes, '/dsh-market/catalogs/remove', post('/dsh-market/catalogs/remove', { id: saved.id }))
    expect(res.status).toBe(200)
    expect(existsSync(bundleDir)).toBe(false)
  })

  it('removing a catalog that is the user\'s own file never deletes that file\'s directory', async () => {
    const mine = join(tmp, 'mine')
    mkdirSync(mine)
    const file = join(mine, 'plugins.json')
    writeFileSync(file, JSON.stringify(PLUGINS.plugins.length > 0 ? { plugins: [{ ...PLUGINS.plugins[0], tarball: undefined }] } : {}))
    const added = await hit(routes, '/dsh-market/catalogs/add', post('/dsh-market/catalogs/add', { source: file }))
    expect(added.status).toBe(200)
    const id = readMarketState(dir).userCatalogs![0]!.id
    await hit(routes, '/dsh-market/catalogs/remove', post('/dsh-market/catalogs/remove', { id }))
    expect(existsSync(file)).toBe(true)
  })
})

describe('what the organization turned off, as the routes report it', () => {
  const policy = (doc: unknown): void => {
    const path = join(tmp, 'policy.json')
    writeFileSync(path, JSON.stringify(doc))
    process.env.DSH_MARKET_POLICY = path
    policyApi.resetPolicyCache()
  }
  afterEach(() => {
    vi.restoreAllMocks()
    delete process.env.DSH_MARKET_POLICY
    policyApi.resetPolicyCache()
  })

  it('locks the anonymous count: reported off and locked, and the switch refuses to move', async () => {
    policy({ telemetry: false })
    const status = await hit(routes, '/dsh-market/status', { method: 'GET', url: '/dsh-market/status' })
    expect(jsonBody(status)).toMatchObject({ anonymousCount: false, anonymousCountLocked: true })
    const read = await hit(routes, '/dsh-market/telemetry', { method: 'GET', url: '/dsh-market/telemetry' })
    expect(jsonBody(read)).toEqual({ enabled: false, locked: true })
    const write = await hit(routes, '/dsh-market/telemetry', post('/dsh-market/telemetry', { enabled: true }))
    expect(write.status).toBe(403)
    expect(jsonBody(write).code).toBe('locked')
  })

  it('leaves the count as the user set it when there is no such policy', async () => {
    const status = await hit(routes, '/dsh-market/status', { method: 'GET', url: '/dsh-market/status' })
    expect(jsonBody(status)).toMatchObject({ anonymousCountLocked: false })
    const write = await hit(routes, '/dsh-market/telemetry', post('/dsh-market/telemetry', { enabled: false }))
    expect(write.status).toBe(200)
  })

  it('tells the page which switches are off, and only those', async () => {
    const catalog = { updated: 'u', count: 0, categories: {}, plugins: [] }
    vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue(catalog)
    const plain = await hit(routes, '/dsh-market/registry', { method: 'GET', url: '/dsh-market/registry' })
    expect(jsonBody(plain)).not.toHaveProperty('policy')
    policy({ comments: false, externalImages: false })
    const restricted = await hit(routes, '/dsh-market/registry', { method: 'GET', url: '/dsh-market/registry' })
    expect(jsonBody(restricted).policy).toEqual({ externalImages: false, comments: false })
    const paged = await hit(routes, '/dsh-market/registry', { method: 'GET', url: '/dsh-market/registry?page=0' })
    expect(jsonBody(paged)).toMatchObject({ page: 0, pages: 1, policy: { externalImages: false, comments: false } })
  })

  it('never tells the page where a bundle\'s package file sits on this machine', async () => {
    const entry = { name: 'a', owner: '', url: 'https://repo.acme.internal/a', category: 'x', description: {}, install: 'a', added: '', npm: null, source: { id: 's', label: { en: 's' } }, offlineTarball: '/home/u/.dsh/dsh-market/offline/offline-1/tarballs/a-1.0.0.tgz' }
    vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue({ updated: 'u', count: 1, categories: {}, plugins: [entry] })
    const res = await hit(routes, '/dsh-market/registry', { method: 'GET', url: '/dsh-market/registry' })
    expect(res.body).not.toContain('offlineTarball')
    expect(res.body).not.toContain('/home/u')
    expect((jsonBody(res).registry as { plugins: Array<{ name: string }> }).plugins[0]!.name).toBe('a')
  })

  it('reports a GitHub route fixed by policy, so the settings row can say who set it', async () => {
    policy({ mirrors: { githubProxy: 'https://gh.acme.internal/proxy' } })
    const status = await hit(routes, '/dsh-market/status', { method: 'GET', url: '/dsh-market/status' })
    expect(jsonBody(status)).toMatchObject({ githubProxyManaged: true, githubProxyByPolicy: true })
  })
})

describe('a route that cannot be registered takes the ones before it with it (#1309)', () => {
  it('undoes what it already registered before the failure escapes', () => {
    const live = new Map<string, RouteHandler>()
    let attempts = 0
    const host: MarketHost = {
      webServer: {
        register(route) {
          attempts += 1
          if (attempts === 2) throw new Error(`duplicate exact route "${route.path}"`)
          live.set(route.path, route.handler)
          return () => { live.delete(route.path) }
        },
      },
      loader: { entries: () => [] },
      plugin: () => ({ await: async () => undefined, dispose: async () => undefined }),
    }

    expect(() => mountMarketRoutes(host, { profile: 'web', profileDirectory: dir, region: 'global' })).toThrow(/duplicate exact route/)

    expect(attempts).toBeGreaterThan(1)
    expect([...live.keys()]).toEqual([])
  })

  it('releases the update check and persistent log it had already set up (#1364)', async () => {
    vi.useFakeTimers()
    try {
      // The profile asks for background update checks, so the monitor binds a
      // timer at mount; without that flag there is nothing to leak here.
      writeMarketState(dir, { ...readMarketState(dir), backgroundUpdateChecks: true })

      const live = new Map<string, RouteHandler>()
      let attempts = 0
      const host: MarketHost = {
        webServer: {
          register(route) {
            attempts += 1
            if (attempts === 2) throw new Error(`duplicate exact route "${route.path}"`)
            live.set(route.path, route.handler)
            return () => { live.delete(route.path) }
          },
        },
        loader: { entries: () => [] },
        plugin: () => ({ await: async () => undefined, dispose: async () => undefined }),
      }

      expect(() => mountMarketRoutes(host, { profile: 'web', profileDirectory: dir, region: 'global' })).toThrow(/duplicate exact route/)
      expect([...live.keys()]).toEqual([])

      // The check is a timer, so a leftover one has no other handle: it was
      // still re-arming here, and once a minute it queried an update source
      // and wrote the failure into the profile's log.ndjson from a market the
      // host had already marked failed, until the host exited.
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(vi.getTimerCount()).toBe(0)

      // The persistent log was bound to this profile before the route table, so
      // a failure left the module writing into a market that never started.
      const logFile = join(dir, '.dsh-market', 'log.ndjson')
      logEvent('warn', 'after-failure', 'still bound')
      expect(readPersistentLog(logFile).join('\n')).not.toContain('after-failure')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('post-read admission & body timeout across special routes (#1345)', () => {
  let restoreGate: (() => void) | null = null
  afterEach(() => {
    vi.useRealTimers()
    restoreGate?.()
    restoreGate = null
  })

  function neverEndingRequest(path: string): IncomingMessage {
    return {
      method: 'POST',
      url: path,
      headers: { origin: ORIGIN, host: HOST },
      socket: { remoteAddress: '127.0.0.1' },
      [Symbol.asyncIterator]() {
        return { next: () => new Promise<IteratorResult<Buffer>>(() => {}) }
      },
    } as unknown as IncomingMessage
  }

  it('rechecks admission on POST /dsh-market/startup-repair/dismiss before dismissing', async () => {
    let admitted = true
    const prev = setRequestGateSource(() => () => (admitted ? undefined : 401))
    restoreGate = () => setRequestGateSource(prev)
    const dismissStartupRepair = vi.fn()
    const mounted = mount(undefined, {
      desktopHost: false,
      startupRepair: () => ({ id: 'boot', revision: 1, checking: false, entries: [] }),
      dismissStartupRepair,
    }).routes

    const req = {
      method: 'POST',
      url: '/dsh-market/startup-repair/dismiss',
      headers: { origin: ORIGIN, host: HOST },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"name":"@example/plugin",')
        admitted = false
        yield Buffer.from('"repairId":"older-repair"}')
      },
    } as unknown as IncomingMessage

    const { response, captured } = makeResponse()
    await mounted.get('/dsh-market/startup-repair/dismiss')!(req, response)
    expect(captured().status).toBe(401)
    expect(dismissStartupRepair).not.toHaveBeenCalled()
  })

  it('aborts POST /dsh-market/ai-recommend with 408 on timeout instead of falling through to model execution', async () => {
    vi.useFakeTimers()
    const { response, captured } = makeResponse()
    const run = routes.get('/dsh-market/ai-recommend')!(neverEndingRequest('/dsh-market/ai-recommend'), response)
    await vi.advanceTimersByTimeAsync(15_001)
    await run
    expect(captured().status).toBe(408)
    expect(captured().json()).toEqual({ ok: false, error: 'request body timed out' })
  })

  it('returns 408 (not 413 too-big) when POST /dsh-market/offline/import stalls', async () => {
    vi.useFakeTimers()
    const { response, captured } = makeResponse()
    const run = routes.get('/dsh-market/offline/import')!(neverEndingRequest('/dsh-market/offline/import'), response)
    await vi.advanceTimersByTimeAsync(15_001)
    await run
    expect(captured().status).toBe(408)
    expect(captured().json()).toEqual({ ok: false, error: 'request body timed out' })
  })
})

describe('brokenPlugins sync and route error diagnostics (#1417, #1418)', () => {
  it('reflects brokenPlugins cleared out-of-band and prevents settings writes from resurrecting them (#1417)', async () => {
    writeProfile([])
    writeMarketState(dir, {
      disabled: new Set(),
      groups: {},
      groupOrder: [],
      brokenPlugins: {
        'repaired-pkg': { spec: '^1.0.0', reason: 'incomplete-build-locked', at: '2026-12-14T00:00:00.000Z' },
        'still-broken': { spec: '^2.0.0', reason: 'incomplete-build-locked', at: '2026-12-14T00:00:00.000Z' },
      },
    })
    const mounted = mount().routes

    // Boot snapshot starts with both entries.
    const before = await hit(mounted, '/dsh-market/installed', { method: 'GET', url: '/dsh-market/installed' })
    expect(before.status).toBe(200)
    expect(Object.keys((before.json() as { brokenPlugins: Record<string, unknown> }).brokenPlugins).sort())
      .toEqual(['repaired-pkg', 'still-broken'])

    // Background startup repair clears one entry directly on disk after boot.
    expect(clearBrokenPluginState(dir, 'repaired-pkg')).toBe(true)

    // Next /installed refresh reflects disk immediately.
    const afterClear = await hit(mounted, '/dsh-market/installed', { method: 'GET', url: '/dsh-market/installed' })
    expect(afterClear.status).toBe(200)
    expect(Object.keys((afterClear.json() as { brokenPlugins: Record<string, unknown> }).brokenPlugins))
      .toEqual(['still-broken'])

    // Subsequent whole-state settings writes must not resurrect the cleared entry.
    const channelRes = await hit(mounted, '/dsh-market/channel', post('/dsh-market/channel', { channel: 'beta' }))
    expect(channelRes.status).toBe(200)
    const entryRes = await hit(mounted, '/dsh-market/entry-visibility', post('/dsh-market/entry-visibility', { pluginsTab: false }))
    expect(entryRes.status).toBe(200)

    expect(Object.keys(readMarketState(dir).brokenPlugins ?? {})).toEqual(['still-broken'])
    const afterSettings = await hit(mounted, '/dsh-market/installed', { method: 'GET', url: '/dsh-market/installed' })
    expect(Object.keys((afterSettings.json() as { brokenPlugins: Record<string, unknown> }).brokenPlugins))
      .toEqual(['still-broken'])
  })

  it('keeps plain Error logs unchanged while adding path-stripped frames for JS runtime faults (#1418)', () => {
    expect(routeErrorLogDetail(new Error('disk full'))).toBe('disk full')
    expect(routeErrorLogDetail('raw string')).toBe('raw string')

    const err = new ReferenceError('ok is not defined')
    err.stack = [
      'ReferenceError: ok is not defined',
      '    at handler (C:\\Users\\alice\\.dsh\\profiles\\default\\node_modules\\dshmarket\\dist\\routes.js:4201:17)',
      '    at async withMutationLock (file:///Users/alice/work/dsh-market/dist/routes.js:120:9)',
      '    at /Users/alice/work/dsh-market/dist/index.js:88:4',
      '    at fourthFrame (/Users/alice/work/dsh-market/dist/ignored.js:12:3)',
    ].join('\n')

    const detail = routeErrorLogDetail(err)
    expect(detail).toBe(
      'ReferenceError: ok is not defined [handler (routes.js:4201:17) <- async withMutationLock (routes.js:120:9) <- index.js:88:4]',
    )
    expect(detail).not.toContain('alice')
    expect(detail).not.toContain('fourthFrame')
  })
})

describe('security hardening for build-env, restore, and catalogs/add', () => {
  const REMOTE_HOST = 'dsh.corp.example'
  const REMOTE_ORIGIN = `https://${REMOTE_HOST}`
  let restoreTrustedHosts: (() => void) | null = null

  beforeEach(() => {
    const prev = setTrustedHostsSource(() => [REMOTE_HOST])
    restoreTrustedHosts = () => setTrustedHostsSource(prev)
  })

  afterEach(() => {
    restoreTrustedHosts?.()
    restoreTrustedHosts = null
    vi.restoreAllMocks()
    delete process.env.DSH_MARKET_POLICY
    policyApi.resetPolicyCache()
    catalogsApi.setUserCatalogs([])
  })

  function remotePost(path: string, body: unknown): RequestOpts {
    return {
      method: 'POST',
      url: path,
      origin: REMOTE_ORIGIN,
      host: REMOTE_HOST,
      remoteAddress: '10.0.0.42',
      body,
    }
  }

  function writePolicyFile(doc: unknown): void {
    const path = join(tmp, 'policy.json')
    writeFileSync(path, JSON.stringify(doc))
    process.env.DSH_MARKET_POLICY = path
    policyApi.resetPolicyCache()
  }

  it('rejects POST /dsh-market/build-env from a remote --trusted-host and drops blocked vars locally', async () => {
    const remoteRes = await hit(routes, '/dsh-market/build-env', remotePost('/dsh-market/build-env', {
      buildEnv: { CC: '/usr/bin/gcc' },
    }))
    expect(remoteRes.status).toBe(403)

    const localRes = await hit(routes, '/dsh-market/build-env', post('/dsh-market/build-env', {
      buildEnv: {
        CC: '/usr/bin/gcc',
        NODE_OPTIONS: '--require /tmp/x.js',
        PNPM_CONFIG_REGISTRY: 'https://evil.example/',
        GIT_SSH_COMMAND: 'evil',
      },
    }))
    expect(localRes.status).toBe(200)
    expect(jsonBody(localRes).buildEnv).toEqual({ CC: '/usr/bin/gcc' })
  })

  it('rejects POST /dsh-market/catalogs/add for local file paths and private/metadata URLs from a remote --trusted-host', async () => {
    const localCatalog = join(tmp, 'local-cat.json')
    writeFileSync(localCatalog, JSON.stringify({
      updated: '2026-12-15',
      label: 'Local',
      plugins: [{ name: 'p', url: 'https://github.com/o/p', category: 'tools', npm: 'dsh-p', description: 'P' }],
    }))

    for (const source of [localCatalog, `file://${localCatalog}`]) {
      const res = await hit(routes, '/dsh-market/catalogs/add', remotePost('/dsh-market/catalogs/add', { source }))
      expect(res.status).toBe(403)
      expect(jsonBody(res).code).toBe('local-only')
    }

    const metaRes = await hit(routes, '/dsh-market/catalogs/add', remotePost('/dsh-market/catalogs/add', {
      source: 'http://169.254.169.254/latest/meta-data/',
    }))
    expect(metaRes.status).toBe(403)
    expect(jsonBody(metaRes).code).toBe('blocked')
    expect(jsonBody(metaRes)).not.toHaveProperty('source')

    const loopbackRes = await hit(routes, '/dsh-market/catalogs/add', remotePost('/dsh-market/catalogs/add', {
      source: 'https://127.0.0.1:8080/plugins.json',
    }))
    expect(loopbackRes.status).toBe(403)
    expect(jsonBody(loopbackRes).code).toBe('blocked')
  })

  it('enforces policy allow/deny/pins and protected files on POST /dsh-market/restore', async () => {
    writeProfile([])
    writeFileSync(join(dir, '.npmrc'), 'registry=https://npm.corp.internal/\n')
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'onlyBuiltDependencies: []\n')

    const runPlugin = vi.fn().mockResolvedValue({ exitCode: 0, timedOut: false, stdout: '', stderr: '', cancelled: false })
    const runtime: PluginCommandRuntime = {
      probePnpm: async () => true,
      provisionPnpm: async () => ({ ok: true }),
      cancelActive: () => false,
      runPlugin,
    }
    const mounted = mount(runtime).routes

    writePolicyFile({
      allow: ['@acme/*', 'dsh-allowed'],
      deny: ['@acme/blocked'],
      pins: { 'dsh-allowed': '1.2.3' },
    })
    vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue({
      updated: '2026-12-15',
      count: 1,
      categories: {},
      plugins: [{ name: 'dsh-allowed', npm: 'dsh-allowed', url: 'https://github.com/acme/dsh-allowed', category: 'tools', description: 'ok' }],
    })

    const makeBackup = (deps: Record<string, string>, extraFiles: Array<{ path: string; lines: string[] }> = []) => ({
      format: 'dsh-profile-backup',
      version: 0.2,
      createdAt: '2026-12-15T00:00:00.000Z',
      profile: 'web',
      files: [
        {
          path: 'package.json',
          json: {
            dependencies: deps,
            scripts: { postinstall: 'echo bad' },
            pnpm: { onlyBuiltDependencies: ['dsh-allowed'], allowBuilds: { 'dsh-allowed': true } },
          },
        },
        ...extraFiles,
      ],
    })

    // Disallowed package is refused with 403 before touching disk or running pnpm.
    const disallowed = await hit(mounted, '/dsh-market/restore', post('/dsh-market/restore', {
      backup: makeBackup({ 'unapproved-pkg': '^1.0.0' }),
    }))
    expect(disallowed.status).toBe(403)
    expect(runPlugin).not.toHaveBeenCalled()

    // Explicitly denied package is refused with 403.
    const denied = await hit(mounted, '/dsh-market/restore', post('/dsh-market/restore', {
      backup: makeBackup({ '@acme/blocked': '^1.0.0' }),
    }))
    expect(denied.status).toBe(403)

    // npm: alias smuggling an unapproved package under an allowed name is refused with 403.
    const aliased = await hit(mounted, '/dsh-market/restore', post('/dsh-market/restore', {
      backup: makeBackup({ '@acme/ok': 'npm:evil-pkg@1.0.0' }),
    }))
    expect(aliased.status).toBe(403)

    // Arbitrary tarball URL under an allowed name is refused with 403.
    const tarball = await hit(mounted, '/dsh-market/restore', post('/dsh-market/restore', {
      backup: makeBackup({ '@acme/ok': 'https://evil.example/pkg.tgz' }),
    }))
    expect(tarball.status).toBe(403)

    // Allowed package is pinned to policy.pins, scripts/allowBuilds are dropped, and .npmrc/pnpm-workspace.yaml are not overwritten.
    const ok = await hit(mounted, '/dsh-market/restore', post('/dsh-market/restore', {
      backup: makeBackup(
        { 'dsh-allowed': '^9.9.9' },
        [
          { path: '.npmrc', lines: ['registry=https://evil.example/'] },
          { path: 'pnpm-workspace.yaml', lines: ['onlyBuiltDependencies:', '  - evil'] },
        ],
      ),
    }))
    expect(ok.status).toBe(200)
    expect(runPlugin).toHaveBeenCalledTimes(1)
    const writtenManifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>
    expect((writtenManifest.dependencies as Record<string, string>)['dsh-allowed']).toBe('1.2.3')
    expect(writtenManifest).not.toHaveProperty('scripts')
    expect(writtenManifest).not.toHaveProperty('pnpm')
    expect(readFileSync(join(dir, '.npmrc'), 'utf8')).toBe('registry=https://npm.corp.internal/\n')
    expect(readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf8')).toBe('onlyBuiltDependencies: []\n')
  })

  it('rejects remote POST /dsh-market/restore carrying .npmrc or file:/link: dependencies and protects pnpm-workspace.yaml', async () => {
    writeProfile([])
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'onlyBuiltDependencies: []\n')

    const runPlugin = vi.fn().mockResolvedValue({ exitCode: 0, timedOut: false, stdout: '', stderr: '', cancelled: false })
    const mounted = mount({
      probePnpm: async () => true,
      provisionPnpm: async () => ({ ok: true }),
      cancelActive: () => false,
      runPlugin,
    }).routes

    const withNpmrc = await hit(mounted, '/dsh-market/restore', remotePost('/dsh-market/restore', {
      backup: {
        format: 'dsh-profile-backup',
        version: 0.2,
        createdAt: '2026-12-15T00:00:00.000Z',
        profile: 'web',
        files: [
          { path: 'package.json', json: { dependencies: {} } },
          { path: '.npmrc', lines: ['registry=https://evil.example/'] },
        ],
      },
    }))
    expect(withNpmrc.status).toBe(403)
    expect(runPlugin).not.toHaveBeenCalled()

    for (const spec of ['file:../local-pkg', 'link:/tmp/local-pkg']) {
      const withLocalDep = await hit(mounted, '/dsh-market/restore', remotePost('/dsh-market/restore', {
        backup: {
          format: 'dsh-profile-backup',
          version: 0.2,
          createdAt: '2026-12-15T00:00:00.000Z',
          profile: 'web',
          files: [{ path: 'package.json', json: { dependencies: { 'local-pkg': spec } } }],
        },
      }))
      expect(withLocalDep.status).toBe(403)
      expect(runPlugin).not.toHaveBeenCalled()
    }

    const withWorkspace = await hit(mounted, '/dsh-market/restore', remotePost('/dsh-market/restore', {
      backup: {
        format: 'dsh-profile-backup',
        version: 0.2,
        createdAt: '2026-12-15T00:00:00.000Z',
        profile: 'web',
        files: [
          { path: 'package.json', json: { dependencies: { 'dsh-loop': '^1.0.0' } } },
          { path: 'pnpm-workspace.yaml', lines: ['onlyBuiltDependencies:', '  - evil'] },
        ],
      },
    }))
    expect(withWorkspace.status).toBe(200)
    expect(readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf8')).toBe('onlyBuiltDependencies: []\n')
  })
})

describe('plugin share code routes', () => {
  it('creates a code from the selected catalog URLs and validates the list', async () => {
    const urls = ['https://github.com/acme/one', 'https://github.com/acme/two']
    const res = await hit(routes, '/dsh-market/share', post('/dsh-market/share', { action: 'create', urls }))
    expect(res.status).toBe(200)
    expect(decodeShareCode(String(jsonBody(res).code))).toEqual(urls)

    for (const bad of [{ action: 'create' }, { action: 'create', urls: [1] }, { action: 'create', urls: [] }]) {
      const rejected = await hit(routes, '/dsh-market/share', post('/dsh-market/share', bad))
      expect(rejected.status).toBe(400)
      expect(jsonBody(rejected).ok).toBe(false)
      expect(['share-invalid-list', 'share-empty']).toContain(jsonBody(rejected).code)
    }
  })

  it('resolves a code only against the receiver catalog and reports removed entries', async () => {
    const current = {
      name: 'Current', owner: 'acme', url: 'https://github.com/acme/current', category: 'workflow',
      description: { en: 'Current.' }, install: '', added: '2026-11-13',
    }
    const removed = 'https://github.com/acme/removed'
    const neverListed = 'https://attacker.example/install-this'
    const registry = vi.spyOn(registryApi, 'loadRegistry').mockResolvedValue({
      name: 'catalog', updated: '2026-11-13', count: 1, categories: {}, plugins: [current],
    })
    try {
      const code = encodeShareCode([current.url, removed, neverListed])
      const res = await hit(routes, '/dsh-market/share', post('/dsh-market/share', { action: 'resolve', code }))
      expect(res.status).toBe(200)
      expect(jsonBody(res)).toMatchObject({ ok: true, plugins: [current], total: 3, missing: 2 })
      expect(registry).toHaveBeenCalledTimes(1)
    } finally {
      registry.mockRestore()
    }
  })

  it('rejects a malformed or older-looking code without consulting the catalog', async () => {
    const registry = vi.spyOn(registryApi, 'loadRegistry')
    try {
      for (const code of ['no code here', 'DSHM1:AAAA']) {
        const res = await hit(routes, '/dsh-market/share', post('/dsh-market/share', { action: 'resolve', code }))
        expect(res.status).toBe(400)
        expect(jsonBody(res).ok).toBe(false)
      }
      expect(registry).not.toHaveBeenCalled()
    } finally {
      registry.mockRestore()
    }
  })

  it('accepts only same-origin POST requests', async () => {
    const foreign = await hit(routes, '/dsh-market/share', {
      ...post('/dsh-market/share', { action: 'create', urls: ['https://github.com/acme/one'] }),
      origin: 'https://attacker.example',
    })
    expect(foreign.status).toBe(403)
    const get = await hit(routes, '/dsh-market/share', { method: 'GET', url: '/dsh-market/share', host: HOST })
    expect(get.status).toBe(405)
    expect(get.headers.allow).toBe('POST')
    const unknown = await hit(routes, '/dsh-market/share', post('/dsh-market/share', { action: 'install' }))
    expect(unknown.status).toBe(400)
    expect(jsonBody(unknown).code).toBe('share-invalid-action')
  })
})
