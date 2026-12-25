import { EventEmitter } from 'node:events'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetPolicyCache, setConfigPolicyPath } from '../src/policy.ts'
import { forgetCatalog } from '../src/registry.ts'
import { mountMarketRoutes } from '../src/routes.ts'
import { setSponsorPublicKeysForTests } from '../src/sponsors-keys.ts'
import {
  BUILTIN_SPONSORS_REVISION,
} from '../src/sponsors-builtin.generated.ts'
import {
  resetSponsorsRuntimeForTests,
  setSponsorsCacheRootForTests,
  SPONSORS_FIRST_PAINT_BUDGET_MS,
  waitForSponsorsUpdate,
} from '../src/sponsors.ts'
import { SPONSORS_SCHEMA_ID, SPONSORS_SIG_PREFIX } from '../src/sponsors-verify.ts'

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const temps: string[] = []
const prevHome = process.env.DSH_HOME
const prevSponsorsUrl = process.env.DSH_MARKET_SPONSORS_URL

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function makeKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { pubPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey }
}

function signBytes(raw: Buffer, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'], keyId = 'k1') {
  const sig = sign(null, Buffer.concat([SPONSORS_SIG_PREFIX, raw]), privateKey).toString('base64')
  return Buffer.from(JSON.stringify({ alg: 'ed25519', keyId, sig }), 'utf8')
}

function makePayload(revision: number, sponsorId = `sp-${String(revision)}`) {
  return {
    schema: SPONSORS_SCHEMA_ID,
    revision,
    issuedAt: '2026-12-25T08:00:00Z',
    control: { applyPercent: 100 },
    revokedKeys: [],
    stable: {
      sponsors: [{
        id: sponsorId,
        name: { zh: `${sponsorId}中文`, en: `${sponsorId} EN` },
        scope: { zh: '简介', en: 'Tagline' },
        url: `https://${sponsorId}.example.com/?utm_content=market`,
        pluginUrl: `https://${sponsorId}.example.com/?utm_content=plugin`,
        plugins: [`@${sponsorId}/plugin`],
        mark: TINY_PNG,
        until: null,
      }],
      pinned: [],
    },
    canary: null,
  }
}

function makeCatalogBody() {
  return JSON.stringify({
    version: '1.0.0',
    updated: '2026-12-25',
    count: 1,
    categories: { tools: { en: 'Tools', zh: '工具' } },
    plugins: [{ name: 'demo', url: 'https://github.com/o/demo', category: 'tools', description: { en: 'd', zh: 'd' }, install: 'demo' }],
  })
}

function mountFixture(profileDir: string) {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void> | void>()
  const dispose = mountMarketRoutes({
    webServer: {
      register(route: { path: string; handler: (req: unknown, res: unknown) => Promise<void> | void }) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    loader: { entries: () => [] },
    plugin: () => ({ await: () => Promise.resolve(), dispose: () => {} }),
    on: () => () => {},
  } as never, { profile: 'web', profileDirectory: profileDir, region: 'global' })

  const callRoute = async (
    urlPath: string,
    method = 'GET',
    headers: Record<string, string> = {},
    hooks?: { onStart?: (io: { req: EventEmitter; res: EventEmitter & { readonly writableEnded: boolean } }) => void },
  ) => {
    const pathname = new URL(urlPath, 'http://127.0.0.1:8787').pathname
    const reqEmitter = new EventEmitter()
    const resEmitter = new EventEmitter()
    let status = 0
    let body = ''
    let writableEnded = false
    const req = Object.assign(reqEmitter, {
      method,
      url: urlPath,
      headers: { host: '127.0.0.1:8787', ...headers },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { /* empty */ },
    })
    const res = Object.assign(resEmitter, {
      get writableEnded() { return writableEnded },
      writeHead(code: number) { status = code },
      end(chunk?: string) {
        body += chunk ?? ''
        writableEnded = true
      },
    })
    const pending = Promise.resolve(routes.get(pathname)!(req, res))
    hooks?.onStart?.({ req: reqEmitter, res: resEmitter as EventEmitter & { readonly writableEnded: boolean } })
    await pending
    return {
      status,
      body,
      json: body ? JSON.parse(body) as Record<string, unknown> : null,
      resListenerCount: resEmitter.listenerCount('close'),
    }
  }

  return { routes, dispose, callRoute }
}

afterEach(() => {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  if (prevSponsorsUrl === undefined) delete process.env.DSH_MARKET_SPONSORS_URL
  else process.env.DSH_MARKET_SPONSORS_URL = prevSponsorsUrl
  setConfigPolicyPath(null)
  resetPolicyCache()
  forgetCatalog()
  setSponsorPublicKeysForTests(null)
  setSponsorsCacheRootForTests(null)
  resetSponsorsRuntimeForTests()
  vi.restoreAllMocks()
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true })
  }
})

describe('Phase 2 routes: 300ms parallel budget & GET /dsh-market/sponsors?after=&have= (Spec §7.1, §7.2, §12)', () => {
  it('returns fresh sponsors with no pending flag when parallel refresh finishes within 300ms', async () => {
    const home = makeTemp('dshm-p2-fast-')
    const profileDir = join(home, 'profile')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"dependencies":{}}')
    process.env.DSH_HOME = home
    process.env.DSH_MARKET_SPONSORS_URL = 'https://sponsors.mock.test/sponsors-market.json'

    const k1 = makeKeypair()
    setSponsorPublicKeysForTests({ k1: k1.pubPem })

    const raw = Buffer.from(JSON.stringify(makePayload(88, 'fast-sponsor')), 'utf8')
    const sig = signBytes(raw, k1.privateKey, 'k1')

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://sponsors.mock.test/sponsors-market.json') {
        await new Promise(resolve => setTimeout(resolve, 25))
        return new Response(raw, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === 'https://sponsors.mock.test/sponsors-market.json.sig') {
        return new Response(sig, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(makeCatalogBody(), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    const { dispose, callRoute } = mountFixture(profileDir)
    try {
      const res = await callRoute('/dsh-market/registry')
      expect(res.status).toBe(200)
      const sp = res.json?.sponsors as Record<string, unknown>
      expect(sp).toBeDefined()
      expect(sp.revision).toBe(88)
      expect(sp.pending).toBeUndefined()
      expect((sp.list as Array<{ id: string }>).map(s => s.id)).toEqual(['fast-sponsor'])
      expect('variant' in sp).toBe(false)
      expect('rolloutId' in sp).toBe(false)
      expect('bucket' in sp).toBe(false)
      expect('seed' in sp).toBe(false)
    } finally {
      await dispose()
    }
  })

  it('caps page-0 wait at 300ms with pending:true, shares inflight promise on /dsh-market/sponsors, and answers 200/204 accurately', async () => {
    const home = makeTemp('dshm-p2-late-')
    const profileDir = join(home, 'profile')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"dependencies":{}}')
    process.env.DSH_HOME = home
    process.env.DSH_MARKET_SPONSORS_URL = 'https://sponsors.mock.test/sponsors-market.json'

    const k1 = makeKeypair()
    setSponsorPublicKeysForTests({ k1: k1.pubPem })

    const raw89 = Buffer.from(JSON.stringify(makePayload(89, 'late-sponsor')), 'utf8')
    const sig89 = signBytes(raw89, k1.privateKey, 'k1')

    let sponsorJsonHits = 0
    let releaseSlowSponsor!: () => void
    const slowGate = new Promise<void>(resolve => { releaseSlowSponsor = resolve })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://sponsors.mock.test/sponsors-market.json') {
        sponsorJsonHits += 1
        await slowGate
        return new Response(raw89, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === 'https://sponsors.mock.test/sponsors-market.json.sig') {
        return new Response(sig89, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(makeCatalogBody(), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    const { dispose, callRoute } = mountFixture(profileDir)
    try {
      // 1) Page 0 times out at ~300ms while sponsor fetch is still blocked -> returns built-in with pending:true.
      const t0 = performance.now()
      const page0 = await callRoute('/dsh-market/registry')
      const elapsed = performance.now() - t0
      expect(page0.status).toBe(200)
      expect(elapsed).toBeGreaterThanOrEqual(SPONSORS_FIRST_PAINT_BUDGET_MS - 40)
      expect(elapsed).toBeLessThan(1200)
      const sp0 = page0.json?.sponsors as { revision: number; hash: string; pending?: boolean }
      expect(sp0.revision).toBe(BUILTIN_SPONSORS_REVISION)
      expect(sp0.pending).toBe(true)
      expect(sponsorJsonHits).toBe(1)

      // 2) Late follow-up shares the SAME inflight promise (no second upstream fetch!).
      const latePromise = callRoute(`/dsh-market/sponsors?after=${String(sp0.revision)}&have=${encodeURIComponent(sp0.hash)}`)
      releaseSlowSponsor()
      const late = await latePromise
      expect(sponsorJsonHits).toBe(1)
      expect(late.status).toBe(200)
      expect(late.json).toBeDefined()
      expect(late.json!.revision).toBe(89)
      expect('pending' in late.json!).toBe(false)
      expect('variant' in late.json!).toBe(false)
      expect('rolloutId' in late.json!).toBe(false)
      expect((late.json!.list as Array<{ id: string }>).map(s => s.id)).toEqual(['late-sponsor'])

      // 3) Same `have` hash -> 204 No Content!
      const hash89 = String(late.json!.hash)
      const sameRes = await callRoute(`/dsh-market/sponsors?after=89&have=${encodeURIComponent(hash89)}`)
      expect(sameRes.status).toBe(204)

      // 4) Non-GET -> 405, cross-origin -> 403.
      expect((await callRoute('/dsh-market/sponsors', 'POST')).status).toBe(405)
      expect((await callRoute('/dsh-market/sponsors', 'GET', { origin: 'https://evil.example' })).status).toBe(403)

      // 5) policy.sponsors=false -> 204 immediately.
      const policyFile = join(home, 'policy.json')
      writeFileSync(policyFile, JSON.stringify({ sponsors: false }))
      setConfigPolicyPath(policyFile)
      resetPolicyCache()
      const polRes = await callRoute('/dsh-market/sponsors?after=1&have=other')
      expect(polRes.status).toBe(204)
    } finally {
      releaseSlowSponsor()
      await dispose()
    }
  })

  it('does NOT wait for slow sponsors when catalog fetch fails (502)', async () => {
    const home = makeTemp('dshm-p2-502-')
    const profileDir = join(home, 'profile')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"dependencies":{}}')
    process.env.DSH_HOME = home
    process.env.DSH_MARKET_SPONSORS_URL = 'https://sponsors.mock.test/sponsors-market.json'

    const k1 = makeKeypair()
    setSponsorPublicKeysForTests({ k1: k1.pubPem })

    let releaseSlow!: () => void
    const slowGate = new Promise<void>(resolve => { releaseSlow = resolve })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('https://sponsors.mock.test/')) {
        await slowGate
        return new Response('err', { status: 500 })
      }
      // Catalog sources all fail immediately -> /dsh-market/registry answers 502.
      return new Response('upstream down', { status: 503 })
    }))

    const { dispose, callRoute } = mountFixture(profileDir)
    try {
      const t0 = performance.now()
      const res = await callRoute('/dsh-market/registry')
      const elapsed = performance.now() - t0
      expect(res.status).toBe(502)
      // Must return immediately without waiting the 300ms sponsor budget!
      expect(elapsed).toBeLessThan(200)
    } finally {
      releaseSlow()
      await dispose()
    }
  })

  it('returns null (204) when revision increases with identical effectiveHash, and aborts cleanly on disconnect/maxWaitMs', async () => {
    const home = makeTemp('dshm-p2-samehash-')
    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }

    // Same sponsor content across rev 90 and rev 91 -> identical effectiveHash!
    const raw90 = Buffer.from(JSON.stringify(makePayload(90, 'unchanged-sp')), 'utf8')
    const sig90 = signBytes(raw90, k1.privateKey, 'k1')
    const first = await waitForSponsorsUpdate({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig90 : raw90, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(first?.revision).toBe(90)
    const hash90 = first!.hash

    // Now advance time > 30m so a refresh runs and fetches rev 91 with the EXACT SAME sponsor content.
    const raw91 = Buffer.from(JSON.stringify(makePayload(91, 'unchanged-sp')), 'utf8')
    const sig91 = signBytes(raw91, k1.privateKey, 'k1')
    const second = await waitForSponsorsUpdate({
      home,
      now: () => Date.now() + 31 * 60_000,
      after: 90,
      have: hash90,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig91 : raw91, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    // Revision is larger (91 > 90) but effectiveHash is identical -> returns null (204)!
    expect(second).toBeNull()

    // Aborting mid-wait resolves immediately without leaking timers.
    const controller = new AbortController()
    let releaseHung!: () => void
    const hung = new Promise<Response>(resolve => {
      releaseHung = () => resolve(new Response('err', { status: 500 }))
    })
    const waitPromise = waitForSponsorsUpdate({
      home,
      now: () => Date.now() + 62 * 60_000,
      after: 91,
      have: hash90,
      maxWaitMs: 12_000,
      signal: controller.signal,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(() => hung) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    const t0 = performance.now()
    controller.abort()
    const aborted = await waitPromise
    expect(aborted).toBeNull()
    expect(performance.now() - t0).toBeLessThan(200)
    releaseHung()
  })

  it('ignores request stream close on bodyless GET but aborts & cleans up on premature response close', async () => {
    const home = makeTemp('dshm-p2-disc-')
    const profileDir = join(home, 'profile')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"dependencies":{}}')
    process.env.DSH_HOME = home
    process.env.DSH_MARKET_SPONSORS_URL = 'https://sponsors.mock.test/sponsors-market.json'

    const k1 = makeKeypair()
    setSponsorPublicKeysForTests({ k1: k1.pubPem })

    const raw95 = Buffer.from(JSON.stringify(makePayload(95, 'survive-req-close')), 'utf8')
    const sig95 = signBytes(raw95, k1.privateKey, 'k1')

    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    let releaseSecond!: () => void
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve })
    let callIdx = 0

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://sponsors.mock.test/sponsors-market.json') {
        callIdx += 1
        if (callIdx === 1) {
          await firstGate
          return new Response(raw95, { status: 200, headers: { 'content-type': 'application/json' } })
        }
        await secondGate
        return new Response('err', { status: 500 })
      }
      if (url === 'https://sponsors.mock.test/sponsors-market.json.sig') {
        return new Response(sig95, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(makeCatalogBody(), { status: 200 })
    }))

    const { dispose, callRoute } = mountFixture(profileDir)
    try {
      // 1) Node 24+ emits `request` `close` right after reading an empty GET body:
      //    route MUST NOT abort; once upstream finishes it still returns 200 and cleans up listener.
      const res1 = await callRoute('/dsh-market/sponsors?after=1&have=old', 'GET', {}, {
        onStart({ req }) {
          req.emit('close')
          setTimeout(() => releaseFirst(), 25)
        },
      })
      expect(res1.status).toBe(200)
      expect(res1.json?.revision).toBe(95)
      expect(res1.resListenerCount).toBe(0)

      // 2) Premature `response` `close` before `writableEnded` MUST abort immediately and clean up listener!
      resetSponsorsRuntimeForTests()
      rmSync(join(home, 'dsh-market', 'sponsors-cache'), { recursive: true, force: true })
      const t0 = performance.now()
      const res2 = await callRoute('/dsh-market/sponsors?after=95&have=old', 'GET', {}, {
        onStart({ res }) {
          setTimeout(() => res.emit('close'), 20)
        },
      })
      expect(performance.now() - t0).toBeLessThan(300)
      expect(res2.status).toBe(0)
      expect(res2.resListenerCount).toBe(0)
    } finally {
      releaseFirst()
      releaseSecond()
      await dispose()
    }
  })
})
