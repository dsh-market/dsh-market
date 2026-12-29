import { generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountMarketRoutes } from '../src/routes.ts'
import { setSponsorPublicKeysForTests } from '../src/sponsors-keys.ts'
import {
  BUILTIN_SPONSORS_REVISION,
} from '../src/sponsors-builtin.generated.ts'
import {
  builtinEffective,
  getSponsorsDiagnosticsStatus,
  readSponsorsBreaker,
  recordSponsorClientFault,
  refreshRemoteSponsors,
  resetSponsorsRuntimeForTests,
  resolveLocalSponsors,
  setSponsorsCacheRootForTests,
  SPONSORS_FAILURE_PAUSE_MS,
  SPONSORS_FAULT_PAUSE_MS,
  waitForSponsorsUpdate,
} from '../src/sponsors.ts'
import { SPONSORS_SCHEMA_ID, SPONSORS_SIG_PREFIX } from '../src/sponsors-verify.ts'

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const temps: string[] = []
const prevHome = process.env.DSH_HOME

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

function makePayload(revision: number) {
  return {
    schema: SPONSORS_SCHEMA_ID,
    revision,
    issuedAt: '2026-12-25T08:00:00Z',
    control: { applyPercent: 100 },
    revokedKeys: [],
    stable: {
      sponsors: [{
        id: `sp-${String(revision)}`,
        name: { zh: '测试', en: 'Test' },
        scope: { zh: '简介', en: 'Tagline' },
        url: 'https://test.example.com/?utm_content=market',
        pluginUrl: 'https://test.example.com/?utm_content=plugin',
        plugins: ['@test/plugin'],
        mark: TINY_PNG,
        until: null,
      }],
      pinned: [],
    },
    canary: null,
  }
}

afterEach(() => {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  setSponsorPublicKeysForTests(null)
  setSponsorsCacheRootForTests(null)
  resetSponsorsRuntimeForTests()
  vi.restoreAllMocks()
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true })
  }
})

describe('sponsors local circuit breakers and /dsh-market/sponsors/fault (Spec §6 Gate ③)', () => {
  it('trips a 6-hour pause after 3 consecutive fetch/verify failures and resumes after 6 hours', async () => {
    const home = makeTemp('dshm-breaker-')
    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }
    const baseNow = Date.parse('2026-12-25T10:00:00Z')
    let now = baseNow

    const failingFetch = vi.fn(async () => new Response('error', { status: 500 }))
    const opts = {
      home,
      now: () => now,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: failingFetch as never,
      policy: {},
      offlineOrPrivateOnly: false,
    }

    expect((await refreshRemoteSponsors(opts)).status).toBe('failed')
    expect(readSponsorsBreaker(home).consecutiveFailures).toBe(1)
    expect(readSponsorsBreaker(home).failurePauseUntil).toBe(0)

    expect((await refreshRemoteSponsors(opts)).status).toBe('failed')
    expect(readSponsorsBreaker(home).consecutiveFailures).toBe(2)

    expect((await refreshRemoteSponsors(opts)).status).toBe('failed')
    const tripped = readSponsorsBreaker(home)
    expect(tripped.failurePauseUntil).toBe(baseNow + SPONSORS_FAILURE_PAUSE_MS)

    // During 6h pause: zero network calls, diagnostics reports pauseReason='failures'.
    failingFetch.mockClear()
    const skipped = await refreshRemoteSponsors(opts)
    expect(skipped).toEqual({ status: 'skipped', reason: 'consecutive failure breaker (6h)' })
    expect(failingFetch).not.toHaveBeenCalled()

    const diag = getSponsorsDiagnosticsStatus({ home, now: baseNow + 60_000, env: {}, keyring, policy: {}, offlineOrPrivateOnly: false })
    expect(diag.pauseReason).toBe('failures')
    expect(diag.pausedUntil).toBe(baseNow + SPONSORS_FAILURE_PAUSE_MS)

    // After 6h pause elapses: refresh is allowed again and resets breaker on success.
    now = baseNow + SPONSORS_FAILURE_PAUSE_MS + 1
    const raw = Buffer.from(JSON.stringify(makePayload(40)), 'utf8')
    const sig = signBytes(raw, k1.privateKey, 'k1')
    const recovered = await refreshRemoteSponsors({
      ...opts,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig : raw, { status: 200 })) as never,
    })
    expect(recovered).toEqual({ status: 'updated', source: 'origin', revision: 40 })
    expect(readSponsorsBreaker(home).consecutiveFailures).toBe(0)
    expect(readSponsorsBreaker(home).failurePauseUntil).toBe(0)
  })

  it('trips a 24-hour pause via POST /dsh-market/sponsors/fault, guards origin/method, keeps /registry fast, and exposes safe diagnostics', async () => {
    const home = makeTemp('dshm-fault-')
    const profileDir = join(home, 'profile')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"dependencies":{}}')
    process.env.DSH_HOME = home

    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }
    setSponsorPublicKeysForTests(keyring)

    // Populate a valid cached rev 55 first.
    const raw = Buffer.from(JSON.stringify(makePayload(55)), 'utf8')
    const sig = signBytes(raw, k1.privateKey, 'k1')
    await refreshRemoteSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig : raw, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(resolveLocalSponsors({ home, env: {}, keyring, policy: {}, offlineOrPrivateOnly: false })?.revision).toBe(55)

    // Stub catalog fetch for /dsh-market/registry.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      version: '1.0.0',
      updated: '2026-12-25',
      count: 1,
      categories: { tools: { en: 'Tools', zh: '工具' } },
      plugins: [{ name: 'demo', url: 'https://github.com/o/demo', category: 'tools', description: { en: 'd', zh: 'd' }, install: 'demo' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })))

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

    const callRoute = async (path: string, method: string, headers: Record<string, string> = {}) => {
      let status = 0
      let body = ''
      await routes.get(path)!({
        method,
        url: path,
        headers: { host: '127.0.0.1:8787', ...headers },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { /* empty */ },
      }, {
        writeHead(code: number) { status = code },
        end(chunk?: string) { body += chunk ?? '' },
      })
      return { status, body }
    }

    try {
      // GET -> 405, cross-origin POST -> 403, same-origin POST -> 204.
      expect((await callRoute('/dsh-market/sponsors/fault', 'GET')).status).toBe(405)
      expect((await callRoute('/dsh-market/sponsors/fault', 'POST', { origin: 'https://evil.example' })).status).toBe(403)

      const before = Date.now()
      const faultRes = await callRoute('/dsh-market/sponsors/fault', 'POST', { origin: 'http://127.0.0.1:8787' })
      expect(faultRes.status).toBe(204)

      const state = readSponsorsBreaker(home)
      expect(state.faultPauseUntil).toBeGreaterThanOrEqual(before + SPONSORS_FAULT_PAUSE_MS - 1000)

      // During 24h fault pause: local resolution falls back to built-in snapshot,
      // and /dsh-market/registry page 0 still responds 200 immediately.
      const t0 = performance.now()
      const reg = await callRoute('/dsh-market/registry', 'GET')
      const elapsed = performance.now() - t0
      expect(reg.status).toBe(200)
      expect(elapsed).toBeLessThan(1000)
      const regJson = JSON.parse(reg.body) as { sponsors?: { revision: number; hash: string } }
      // Preserves cached revision (55) while serving built-in list so open tabs accept fallback without F5.
      expect(regJson.sponsors?.revision).toBe(55)
      expect(regJson.sponsors?.hash).toBe(builtinEffective(55).hash)

      // /dsh-market/check includes plain-language-ready sponsorsStatus without internal rollout secrets.
      const check = await callRoute('/dsh-market/check', 'GET')
      expect(check.status).toBe(200)
      const checkJson = JSON.parse(check.body) as { sponsorsStatus?: Record<string, unknown> }
      expect(checkJson.sponsorsStatus).toBeDefined()
      expect(checkJson.sponsorsStatus?.pauseReason).toBe('fault')
      expect(checkJson.sponsorsStatus?.updatedAt).toBeNull()
      expect(checkJson.sponsorsStatus?.disabledByPolicy).toBe(false)
      expect('seed' in checkJson.sponsorsStatus!).toBe(false)
      expect('bucket' in checkJson.sponsorsStatus!).toBe(false)
      expect('rolloutId' in checkJson.sponsorsStatus!).toBe(false)
      expect('variant' in checkJson.sponsorsStatus!).toBe(false)
    } finally {
      await dispose()
    }
  })

  it('recordSponsorClientFault suppresses remote refreshes for 24h', async () => {
    const home = makeTemp('dshm-fault-unit-')
    const now = Date.parse('2026-12-25T12:00:00Z')
    recordSponsorClientFault({ home, now: () => now })
    const k1 = makeKeypair()
    const fetchSpy = vi.fn(() => { throw new Error('must not fetch during fault pause') })
    const res = await refreshRemoteSponsors({
      home,
      now: () => now + 60_000,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring: { k1: k1.pubPem },
      fetch: fetchSpy as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(res).toEqual({ status: 'skipped', reason: 'client render fault breaker (24h)' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('keeps 6h failure breaker and 24h fault breaker active in memory when DSH_HOME is read-only with a pre-existing breaker.json', async () => {
    const cacheRoot = makeTemp('dshm-ro-breaker-')
    setSponsorsCacheRootForTests(cacheRoot)
    const cacheDir = join(cacheRoot, 'sponsors-cache')
    mkdirSync(cacheDir, { recursive: true })
    // Pre-existing breaker.json with zeroed counters on disk.
    writeFileSync(join(cacheDir, 'breaker.json'), JSON.stringify({
      consecutiveFailures: 0,
      failurePauseUntil: 0,
      faultPauseUntil: 0,
    }))

    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }
    const baseNow = Date.parse('2026-12-25T10:00:00Z')
    const failingFetch = vi.fn(async () => new Response('error', { status: 500 }))
    const opts = {
      now: () => baseNow,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: failingFetch as never,
      policy: {},
      offlineOrPrivateOnly: false,
    }

    chmodSync(cacheDir, 0o555)
    chmodSync(cacheRoot, 0o555)
    try {
      expect((await refreshRemoteSponsors(opts)).status).toBe('failed')
      expect((await refreshRemoteSponsors(opts)).status).toBe('failed')
      expect((await refreshRemoteSponsors(opts)).status).toBe('failed')
      // Memory breaker MUST NOT be overwritten by the old zeroed breaker.json on disk!
      expect(readSponsorsBreaker().failurePauseUntil).toBe(baseNow + SPONSORS_FAILURE_PAUSE_MS)
      failingFetch.mockClear()
      expect(await refreshRemoteSponsors(opts)).toEqual({ status: 'skipped', reason: 'consecutive failure breaker (6h)' })
      expect(failingFetch).not.toHaveBeenCalled()

      // /fault 24h breaker also works in memory even with pre-existing zeroed disk breaker.json.
      recordSponsorClientFault({ now: () => baseNow })
      expect(readSponsorsBreaker().faultPauseUntil).toBe(baseNow + SPONSORS_FAULT_PAUSE_MS)
      expect(await refreshRemoteSponsors(opts)).toEqual({ status: 'skipped', reason: 'client render fault breaker (24h)' })
    } finally {
      chmodSync(cacheRoot, 0o755)
      chmodSync(cacheDir, 0o755)
    }
  })

  it('A1+A5: fault fallback preserves cached revision for open tabs and never misreports cached updatedAt on a newer cached revision or the builtin revision', async () => {
    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }
    const baseNow = Date.parse('2026-12-25T10:00:00Z')

    // Case 1: cached remote revision above the builtin revision -> fault ->
    // open tab keeps that cached revision on /sponsors, diagnostics updatedAt is null.
    // Offset from BUILTIN_SPONSORS_REVISION so a future builtin bump cannot
    // shadow the cached payload.
    const cachedRevision = BUILTIN_SPONSORS_REVISION + 4
    const home5 = makeTemp('dshm-a1-rev5-')
    const raw5 = Buffer.from(JSON.stringify(makePayload(cachedRevision)), 'utf8')
    const sig5 = signBytes(raw5, k1.privateKey, 'k1')
    const refreshed5 = await refreshRemoteSponsors({
      home: home5,
      now: () => baseNow,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig5 : raw5, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(refreshed5).toEqual({ status: 'updated', source: 'origin', revision: cachedRevision })
    const before5 = resolveLocalSponsors({ home: home5, now: baseNow, version: '1.89.0', env: {}, keyring, policy: {}, offlineOrPrivateOnly: false })!
    expect(before5.variant).toBe('stable')
    expect(before5.revision).toBe(cachedRevision)
    expect(getSponsorsDiagnosticsStatus({ home: home5, now: baseNow, version: '1.89.0', env: {}, keyring, policy: {}, offlineOrPrivateOnly: false }).updatedAt).not.toBeNull()

    recordSponsorClientFault({ home: home5, now: () => baseNow + 1000 })
    const after5 = resolveLocalSponsors({ home: home5, now: baseNow + 2000, version: '1.89.0', env: {}, keyring, policy: {}, offlineOrPrivateOnly: false })!
    expect(after5.variant).toBe('builtin')
    expect(after5.revision).toBe(cachedRevision)
    expect(after5.hash).toBe(builtinEffective(cachedRevision).hash)

    const late5 = await waitForSponsorsUpdate({
      home: home5,
      now: () => baseNow + 2000,
      version: '1.89.0',
      after: cachedRevision,
      have: before5.hash,
      env: {},
      keyring,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(late5).not.toBeNull()
    expect(late5?.revision).toBe(cachedRevision)
    expect(late5?.hash).toBe(builtinEffective(cachedRevision).hash)

    const diag5 = getSponsorsDiagnosticsStatus({ home: home5, now: baseNow + 2000, version: '1.89.0', env: {}, keyring, policy: {}, offlineOrPrivateOnly: false })
    expect(diag5.pauseReason).toBe('fault')
    expect(diag5.updatedAt).toBeNull()

    // Case 2: cached rev 1 (matching BUILTIN_SPONSORS_REVISION) -> fault -> diagnostics updatedAt MUST be null.
    resetSponsorsRuntimeForTests()
    const home1 = makeTemp('dshm-a5-rev1-')
    const raw1 = Buffer.from(JSON.stringify(makePayload(BUILTIN_SPONSORS_REVISION)), 'utf8')
    const sig1 = signBytes(raw1, k1.privateKey, 'k1')
    const refreshed1 = await refreshRemoteSponsors({
      home: home1,
      now: () => baseNow,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig1 : raw1, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(refreshed1).toEqual({ status: 'updated', source: 'origin', revision: BUILTIN_SPONSORS_REVISION })
    recordSponsorClientFault({ home: home1, now: () => baseNow + 1000 })
    const diag1 = getSponsorsDiagnosticsStatus({ home: home1, now: baseNow + 2000, version: '1.89.0', env: {}, keyring, policy: {}, offlineOrPrivateOnly: false })
    expect(diag1.pauseReason).toBe('fault')
    expect(diag1.updatedAt).toBeNull()
  })
})
