import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetPolicyCache, setConfigPolicyPath } from '../src/policy.ts'
import { mountMarketRoutes } from '../src/routes.ts'
import {
  builtinEffective,
  effectiveHash,
  resolveEffective,
  resolveLocalSponsors,
} from '../src/sponsors.ts'
import { rolloutBucket } from '../src/sponsors-rollout.ts'
import { SPONSORS_SCHEMA_ID, type VerifiedSponsor, type VerifiedSponsorsPayload } from '../src/sponsors-verify.ts'

const TINY_PNG = 'data:image/png;base64,' + Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString('base64')

function makeSponsor(id: string, over: Partial<VerifiedSponsor> = {}): VerifiedSponsor {
  return {
    id,
    name: { zh: `赞助-${id}`, en: `Sponsor ${id}` },
    scope: { zh: '测试简介', en: 'Test scope' },
    url: `https://${id}.example/?utm_content=stable`,
    pluginUrl: `https://${id}.example/?utm_content=plugin`,
    plugins: [`@${id}/plugin`],
    mark: TINY_PNG,
    until: null,
    ...over,
  }
}

function findSeedInRange(rolloutId: string, min: number, maxExclusive: number): Buffer {
  for (let i = 0; i < 10_000; i += 1) {
    const seed = randomBytes(32)
    const bucket = rolloutBucket(seed, rolloutId)
    if (bucket >= min && bucket < maxExclusive) return seed
  }
  throw new Error(`could not find seed in [${String(min)}, ${String(maxExclusive)}) for ${rolloutId}`)
}

const temps: string[] = []
afterEach(() => {
  setConfigPolicyPath(null)
  resetPolicyCache()
  vi.unstubAllGlobals()
  delete process.env.DSH_MARKET_SPONSORS
  delete process.env.DSH_MARKET_SPONSORS_FILE
  delete process.env.DSH_MARKET_SPONSORS_CHANNEL
  while (temps.length > 0) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('resolveEffective & effectiveHash — Scenarios A & B (Spec §10)', () => {
  const S = { sponsors: [makeSponsor('stable-a')], pinned: ['pin-s'] }
  const C = { sponsors: [makeSponsor('canary-a')], pinned: ['pin-c'] }
  const hashS = effectiveHash(S)
  const hashC = effectiveHash(C)
  const now = Date.parse('2026-12-26T00:00:00Z')
  const untilFuture = '2027-01-08T16:00:00Z'
  const rolloutR = '2026-12-rollout-r'

  const seedA = findSeedInRange(rolloutR, 0, 10)    // bucket < 10
  const seedB = findSeedInRange(rolloutR, 10, 50)   // 10 <= bucket < 50
  const seedC = findSeedInRange(rolloutR, 50, 100)  // bucket >= 50

  it('Scenario A: 10% -> 50% -> 100% promote produces at most one hash transition per group', () => {
    const rev42: VerifiedSponsorsPayload = {
      schema: SPONSORS_SCHEMA_ID, revision: 42, issuedAt: '2026-12-25T08:00:00Z',
      control: { applyPercent: 100 }, revokedKeys: [], stable: S, canary: null,
    }
    const rev43: VerifiedSponsorsPayload = {
      ...rev42, revision: 43,
      canary: { rolloutId: rolloutR, percent: 10, until: untilFuture, ...C },
    }
    const rev44: VerifiedSponsorsPayload = {
      ...rev42, revision: 44,
      canary: { rolloutId: rolloutR, percent: 50, until: untilFuture, ...C },
    }
    const rev45: VerifiedSponsorsPayload = {
      ...rev42, revision: 45, stable: C, canary: null,
    }

    const run = (p: VerifiedSponsorsPayload, seed: Buffer) =>
      resolveEffective(p, { seed, now, prerelease: false })!

    // rev 42: all see S
    expect(run(rev42, seedA).hash).toBe(hashS)
    expect(run(rev42, seedB).hash).toBe(hashS)
    expect(run(rev42, seedC).hash).toBe(hashS)

    // rev 43 (10%): only group A transitions S -> C
    expect(run(rev43, seedA).hash).toBe(hashC)
    expect(run(rev43, seedB).hash).toBe(hashS)
    expect(run(rev43, seedC).hash).toBe(hashS)

    // rev 44 (50%): group A stays C (same hash, no re-render), group B transitions S -> C, group C stays S
    expect(run(rev44, seedA).hash).toBe(hashC)
    expect(run(rev44, seedB).hash).toBe(hashC)
    expect(run(rev44, seedC).hash).toBe(hashS)

    // rev 45 (promote stable=C): groups A & B keep exact same hash C; group C transitions S -> C
    expect(run(rev45, seedA).hash).toBe(hashC)
    expect(run(rev45, seedB).hash).toBe(hashC)
    expect(run(rev45, seedC).hash).toBe(hashC)
  })

  it('Scenario B: immediate rollback at 10% returns group A to exact S hash while B/C stay unchanged', () => {
    const rev43: VerifiedSponsorsPayload = {
      schema: SPONSORS_SCHEMA_ID, revision: 43, issuedAt: '2026-12-25T08:00:00Z',
      control: { applyPercent: 100 }, revokedKeys: [], stable: S,
      canary: { rolloutId: rolloutR, percent: 10, until: untilFuture, ...C },
    }
    const rev44Abort: VerifiedSponsorsPayload = {
      ...rev43, revision: 44, stable: S, canary: null,
    }

    expect(resolveEffective(rev43, { seed: seedA, now })!.hash).toBe(hashC)
    expect(resolveEffective(rev44Abort, { seed: seedA, now })!.hash).toBe(hashS)
    expect(resolveEffective(rev44Abort, { seed: seedB, now })!.hash).toBe(hashS)
    expect(resolveEffective(rev44Abort, { seed: seedC, now })!.hash).toBe(hashS)
  })

  it('excludes revision, rolloutId, percent, canary.until, and control from effectiveHash', () => {
    const h1 = effectiveHash(S)
    const h2 = effectiveHash({ sponsors: [...S.sponsors], pinned: [...S.pinned] })
    expect(h1).toBe(h2)
    expect(h1).toMatch(/^[0-9a-f]{16}$/)
    expect(h1).not.toBe(hashC)
  })

  it('handles applyPercent=0, expired canary.until, prerelease, and channel overrides', () => {
    const payload: VerifiedSponsorsPayload = {
      schema: SPONSORS_SCHEMA_ID, revision: 50, issuedAt: '2026-12-25T08:00:00Z',
      control: { applyPercent: 0 }, revokedKeys: [], stable: S,
      canary: { rolloutId: rolloutR, percent: 10, until: untilFuture, ...C },
    }
    const builtin = builtinEffective()

    // applyPercent=0 returns built-in snapshot for ordinary release while
    // preserving payload.revision so open clients do not drop the kill-switch update.
    const killed = resolveEffective(payload, { seed: seedA, now, prerelease: false })!
    expect(killed.variant).toBe('builtin')
    expect(killed.hash).toBe(builtin.hash)
    expect(killed.revision).toBe(50)

    // Prerelease (beta/dev) bypasses applyPercent and always sees live canary.
    expect(resolveEffective(payload, { seed: seedC, now, prerelease: true })!.hash).toBe(hashC)

    // CHANNEL=canary forces canary even for group C and applyPercent=0.
    expect(resolveEffective(payload, { seed: seedC, now, env: { DSH_MARKET_SPONSORS_CHANNEL: 'canary' } })!.hash).toBe(hashC)

    // CHANNEL=stable forces stable even for group A and prerelease.
    expect(resolveEffective(payload, { seed: seedA, now, prerelease: true, env: { DSH_MARKET_SPONSORS_CHANNEL: 'stable' } })!.hash).toBe(hashS)

    // Expired canary.until falls back to stable even when CHANNEL=canary.
    const expiredNow = Date.parse('2027-01-08T16:00:00Z')
    expect(resolveEffective(payload, { seed: seedA, now: expiredNow, env: { DSH_MARKET_SPONSORS_CHANNEL: 'canary' } })!.hash).toBe(hashS)
  })
})

describe('env override precedence, _FILE zero-network, and /dsh-market/registry integration', () => {
  it('reads DSH_MARKET_SPONSORS_FILE locally with zero fetch calls and no cache writes, obeying strict precedence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dshm-sfile-'))
    temps.push(dir)
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const previewFile = join(dir, 'preview.json')
    const previewPayload: VerifiedSponsorsPayload = {
      schema: SPONSORS_SCHEMA_ID,
      revision: 99,
      issuedAt: '2026-12-25T08:00:00Z',
      control: { applyPercent: 100 },
      revokedKeys: [],
      stable: { sponsors: [makeSponsor('preview-stable')], pinned: ['pin-1'] },
      canary: {
        rolloutId: '2026-12-preview',
        percent: 0,
        until: '2027-01-08T16:00:00Z',
        sponsors: [makeSponsor('preview-canary')],
        pinned: ['pin-2'],
      },
    }
    writeFileSync(previewFile, JSON.stringify(previewPayload))

    const fetchSpy = vi.fn(() => { throw new Error('network must not be called in Phase 0') })
    vi.stubGlobal('fetch', fetchSpy)

    // 1) _FILE + _CHANNEL=canary resolves canary without network or cache files.
    const resCanary = resolveLocalSponsors({
      home,
      now: Date.parse('2026-12-26T00:00:00Z'),
      env: { DSH_MARKET_SPONSORS_FILE: previewFile, DSH_MARKET_SPONSORS_CHANNEL: 'canary' },
      policy: {},
    })
    expect(resCanary?.revision).toBe(99)
    expect(resCanary?.sponsors.map(s => s.id)).toEqual(['preview-canary'])
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(readdirSync(join(home, 'dsh-market'))).toEqual(['sponsors-rollout.json'])

    // 2) DSH_MARKET_SPONSORS=0 beats _FILE and _CHANNEL.
    const resOff = resolveLocalSponsors({
      home,
      env: { DSH_MARKET_SPONSORS: '0', DSH_MARKET_SPONSORS_FILE: previewFile, DSH_MARKET_SPONSORS_CHANNEL: 'canary' },
      policy: {},
    })
    expect(resOff?.variant).toBe('builtin')
    expect(resOff?.hash).toBe(builtinEffective().hash)

    // 3) Enterprise policy.sponsors=false beats EVERYTHING (returns null).
    const resPolicy = resolveLocalSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_FILE: previewFile, DSH_MARKET_SPONSORS_CHANNEL: 'canary' },
      policy: { sponsors: false },
    })
    expect(resPolicy).toBeNull()
  })

  it('serves local sponsors on /dsh-market/registry page 0 without leaking variant/rolloutId, and omits under policy.sponsors=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dshm-reg-'))
    temps.push(dir)
    const profileDir = join(dir, 'profile')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"dependencies":{}}')

    const previewFile = join(dir, 'preview.json')
    writeFileSync(previewFile, JSON.stringify({
      schema: SPONSORS_SCHEMA_ID,
      revision: 77,
      issuedAt: '2026-12-25T08:00:00Z',
      control: { applyPercent: 100 },
      revokedKeys: [],
      stable: { sponsors: [makeSponsor('local-preview')], pinned: ['pin-preview'] },
      canary: null,
    }))
    process.env.DSH_MARKET_SPONSORS_FILE = previewFile

    // Stub catalog network fetch so /dsh-market/registry returns a tiny local catalog.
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

    const hitRegistry = async (url = '/dsh-market/registry') => {
      let status = 0
      let body = ''
      await routes.get('/dsh-market/registry')!({
        method: 'GET',
        url,
        headers: { host: '127.0.0.1:8787' },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { /* empty */ },
      }, {
        writeHead(code: number) { status = code },
        end(chunk?: string) { body += chunk ?? '' },
      })
      return { status, json: JSON.parse(body) as Record<string, unknown> }
    }

    try {
      const okRes = await hitRegistry('/dsh-market/registry')
      expect(okRes.status).toBe(200)
      const sp = okRes.json.sponsors as Record<string, unknown>
      expect(sp).toBeDefined()
      expect(sp.revision).toBe(77)
      expect(typeof sp.hash).toBe('string')
      expect((sp.list as Array<{ id: string }>).map(s => s.id)).toEqual(['local-preview'])
      expect(sp.pinned).toEqual(['pin-preview'])
      // Never expose rollout internals on the wire.
      expect('variant' in sp).toBe(false)
      expect('rolloutId' in sp).toBe(false)
      expect('seed' in sp).toBe(false)
      expect('bucket' in sp).toBe(false)

      // Enterprise policy.sponsors=false omits `sponsors` completely even when _FILE is set.
      const policyFile = join(dir, 'policy.json')
      writeFileSync(policyFile, JSON.stringify({ sponsors: false }))
      setConfigPolicyPath(policyFile)
      resetPolicyCache()
      const policyRes = await hitRegistry('/dsh-market/registry')
      expect(policyRes.status).toBe(200)
      expect('sponsors' in policyRes.json).toBe(false)
    } finally {
      await dispose()
    }
  })
})
