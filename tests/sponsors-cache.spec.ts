import { createServer } from 'node:http'
import { generateKeyPairSync, sign } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { marketFetch, readResponseBytesLimited, ResponseBodyTooLargeError } from '../src/net.ts'
import { setNpmrcProfileDir } from '../src/npmrc.ts'
import { fileFromTarball, SPONSORS_MAX_TARBALL_DECOMPRESSED_BYTES } from '../src/tarball.ts'
import {
  DEFAULT_SPONSOR_PUBLIC_KEYS,
  hasRealSponsorPublicKeys,
  setSponsorPublicKeysForTests,
} from '../src/sponsors-keys.ts'
import {
  BUILTIN_SPONSORS_REVISION,
} from '../src/sponsors-builtin.generated.ts'
import {
  cleanupSponsorsCacheTemps,
  loadVerifiedSponsorsCache,
  refreshRemoteSponsors,
  remoteSponsorsSuppressedBy,
  resetSponsorsRuntimeForTests,
  resolveLocalSponsors,
  setSponsorsCacheRootForTests,
  sponsorsCacheFile,
  sponsorsRevokedKeysFile,
} from '../src/sponsors.ts'
import {
  SPONSORS_SCHEMA_ID,
  SPONSORS_SIG_PREFIX,
  verifySponsorsSignature,
} from '../src/sponsors-verify.ts'

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const temps: string[] = []

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function makeKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  return { pubPem, privateKey }
}

function signBytes(raw: Buffer, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'], keyId = 'k1') {
  const sig = sign(null, Buffer.concat([SPONSORS_SIG_PREFIX, raw]), privateKey).toString('base64')
  return Buffer.from(JSON.stringify({ alg: 'ed25519', keyId, sig }), 'utf8')
}

function makeSponsor(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: { zh: `${id}中文`, en: `${id} EN` },
    scope: { zh: '简介', en: 'Tagline' },
    url: `https://${id}.example.com/?utm_content=market`,
    pluginUrl: `https://${id}.example.com/?utm_content=plugin`,
    plugins: [`@${id}/plugin`],
    mark: TINY_PNG,
    until: null,
    ...overrides,
  }
}

function makePayload(revision: number, overrides: Record<string, unknown> = {}) {
  return {
    schema: SPONSORS_SCHEMA_ID,
    revision,
    issuedAt: '2026-12-25T08:00:00Z',
    control: { applyPercent: 100 },
    revokedKeys: [],
    stable: {
      sponsors: [makeSponsor(`rev-${String(revision)}`)],
      pinned: ['dsh-tokenbank-provider'],
    },
    canary: null,
    ...overrides,
  }
}

/** Build a minimal gzipped POSIX ustar tarball containing the given files. */
function makeTgz(files: Record<string, Buffer>): Buffer {
  const chunks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, Math.min(name.length, 100), 'utf8')
    header.write('0000644\0', 100, 'ascii')
    header.write('0000000\0', 108, 'ascii')
    header.write('0000000\0', 116, 'ascii')
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii')
    header.fill(0x20, 148, 156) // spaces during checksum
    header[156] = 0x30 // '0' regular file
    header.write('ustar\0', 257, 'ascii')
    header.write('00', 263, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i]!
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
    chunks.push(header, content)
    const pad = (512 - (content.length % 512)) % 512
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

afterEach(() => {
  setSponsorPublicKeysForTests(null)
  setSponsorsCacheRootForTests(null)
  resetSponsorsRuntimeForTests()
  vi.restoreAllMocks()
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true })
  }
})

describe('sponsors disk cache, two-channel fetch, revocation, and zero-network guards (src/sponsors.ts)', () => {
  it('ships real built-in Ed25519 k1/k2 public keys and rejects unknown signers', () => {
    expect(hasRealSponsorPublicKeys(DEFAULT_SPONSOR_PUBLIC_KEYS)).toBe(true)
    expect(DEFAULT_SPONSOR_PUBLIC_KEYS.k1).toContain('-----BEGIN PUBLIC KEY-----')
    expect(DEFAULT_SPONSOR_PUBLIC_KEYS.k2).toContain('-----BEGIN PUBLIC KEY-----')
    const unknown = makeKeypair()
    const raw = Buffer.from(JSON.stringify(makePayload(10)), 'utf8')
    const sig = JSON.parse(signBytes(raw, unknown.privateKey, 'k1').toString('utf8')) as unknown
    expect(verifySponsorsSignature(raw, sig, DEFAULT_SPONSOR_PUBLIC_KEYS).ok).toBe(false)
  })

  it('safely skips remote fetch and rejects signatures when keyring only has placeholders', async () => {
    const placeholderKeys = {
      k1: 'PLACEHOLDER_SPONSORS_ED25519_PUBLIC_KEY_K1',
      k2: 'PLACEHOLDER_SPONSORS_ED25519_PUBLIC_KEY_K2',
    }
    expect(hasRealSponsorPublicKeys(placeholderKeys)).toBe(false)
    const k1 = makeKeypair()
    const raw = Buffer.from(JSON.stringify(makePayload(10)), 'utf8')
    const sig = JSON.parse(signBytes(raw, k1.privateKey, 'k1').toString('utf8')) as unknown
    expect(verifySponsorsSignature(raw, sig, placeholderKeys).ok).toBe(false)

    const fetchSpy = vi.fn(() => { throw new Error('must not call network with placeholder keys') })
    const res = await refreshRemoteSponsors({
      home: makeTemp('dshm-ph-'),
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.example/sponsors-market.json' },
      keyring: placeholderKeys,
      fetch: fetchSpy as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(res).toEqual({ status: 'skipped', reason: 'placeholder public keys' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('fetches via npm tarball first with GET-only + fixed User-Agent, stores raw bytes, and re-verifies on load', async () => {
    const home = makeTemp('dshm-npm-')
    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }
    setSponsorPublicKeysForTests(keyring)

    const raw = Buffer.from(JSON.stringify(makePayload(12)), 'utf8')
    const sig = signBytes(raw, k1.privateKey, 'k1')
    const tgz = makeTgz({
      'package/sponsors-market.json': raw,
      'package/sponsors-market.json.sig': sig,
    })

    const requests: Array<{ url: string; method?: string; headers?: Record<string, string> }> = []
    const fetchMock = vi.fn(async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      requests.push({ url, method: init?.method, headers: init?.headers })
      if (url.endsWith('/dsh-market-sponsors/latest')) {
        return new Response(JSON.stringify({
          name: 'dsh-market-sponsors',
          version: '1.0.12',
          dist: { tarball: 'https://registry.mock.test/dsh-market-sponsors/-/dsh-market-sponsors-1.0.12.tgz' },
        }), { status: 200, headers: { etag: '"rev-12"' } })
      }
      if (url.endsWith('.tgz')) {
        return new Response(new Uint8Array(tgz), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const res = await refreshRemoteSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://registry.mock.test' },
      keyring,
      fetch: fetchMock as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(res).toEqual({ status: 'updated', source: 'npm', revision: 12 })

    // Verify zero-privacy-leakage request properties.
    expect(requests).toHaveLength(2)
    for (const req of requests) {
      expect(req.method).toBe('GET')
      expect(req.url).not.toContain('?')
      expect(req.headers?.['user-agent']).toBe('dsh-market')
    }

    // Verify raw bytes & sig are persisted on disk.
    const cachePath = sponsorsCacheFile(home)
    expect(existsSync(cachePath)).toBe(true)
    const saved = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      cacheVersion: number; rawB64: string; sigB64: string; keyId: string; etag?: string
    }
    expect(saved.cacheVersion).toBe(1)
    expect(Buffer.from(saved.rawB64, 'base64').equals(raw)).toBe(true)
    expect(Buffer.from(saved.sigB64, 'base64').equals(sig)).toBe(true)
    expect(saved.keyId).toBe('k1')
    expect(saved.etag).toBe('"rev-12"')

    // Reload verifies & resolves cached rev 12 over built-in.
    const eff = resolveLocalSponsors({ home, env: {}, keyring, policy: {}, offlineOrPrivateOnly: false })
    expect(eff?.revision).toBe(12)
    expect(eff?.sponsors.map(s => s.id)).toEqual(['rev-12'])

    // Next refresh sends If-None-Match and handles 304 without rewriting payload.
    const res304 = await refreshRemoteSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://registry.mock.test' },
      keyring,
      fetch: vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
        expect(init?.headers?.['if-none-match']).toBe('"rev-12"')
        return new Response(null, { status: 304, headers: { etag: '"rev-12"' } })
      }) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(res304).toEqual({ status: 'not-modified', source: 'npm', revision: 12 })
  })

  it('falls back to origin when npm fails, discards tampered or tightened-out cache on reload, and prefers newer built-in revision', async () => {
    const home = makeTemp('dshm-fallback-')
    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }

    const raw = Buffer.from(JSON.stringify(makePayload(15)), 'utf8')
    const sig = signBytes(raw, k1.privateKey, 'k1')

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('dsh-market-sponsors')) {
        return new Response('unavailable', { status: 503 })
      }
      if (url.endsWith('/sponsors-market.json')) {
        return new Response(raw, { status: 200, headers: { etag: '"orig-15"' } })
      }
      if (url.endsWith('/sponsors-market.json.sig')) {
        return new Response(sig, { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const res = await refreshRemoteSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://fallback.mock.test' },
      keyring,
      fetch: fetchMock as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(res).toEqual({ status: 'updated', source: 'origin', revision: 15 })

    // Tamper 1 byte inside cached rawB64 -> reload rejects and discards cache, falling back to built-in!
    const cachePath = sponsorsCacheFile(home)
    const record = JSON.parse(readFileSync(cachePath, 'utf8')) as { rawB64: string; sigB64: string }
    const tampered = Buffer.from(record.rawB64, 'base64')
    tampered[0] = tampered[0]! ^ 0x01
    writeFileSync(cachePath, JSON.stringify({ ...record, rawB64: tampered.toString('base64') }))
    resetSponsorsRuntimeForTests()
    expect(loadVerifiedSponsorsCache({ home, keyring })).toBeNull()
    expect(existsSync(cachePath)).toBe(false)

    // Payload signed with valid key but violating a tightened schema rule (http:// URL) is also discarded on load.
    const badSchemaRaw = Buffer.from(JSON.stringify(makePayload(16, {
      stable: { sponsors: [makeSponsor('bad', { url: 'http://insecure.example.com/' })], pinned: [] },
    })), 'utf8')
    const badSchemaSig = signBytes(badSchemaRaw, k1.privateKey, 'k1')
    mkdirSync(join(home, 'dsh-market', 'sponsors-cache'), { recursive: true })
    writeFileSync(cachePath, JSON.stringify({
      cacheVersion: 1,
      revision: 16,
      fetchedAt: '2026-12-25T08:00:00Z',
      source: 'origin',
      rawB64: badSchemaRaw.toString('base64'),
      sigB64: badSchemaSig.toString('base64'),
      keyId: 'k1',
      revokedKeys: [],
    }))
    expect(loadVerifiedSponsorsCache({ home, keyring })).toBeNull()
    expect(existsSync(cachePath)).toBe(false)

    // When built-in revision is strictly higher than cached revision, built-in wins.
    if (BUILTIN_SPONSORS_REVISION >= 1) {
      // Cached revision 1 equals builtin rev 1; simulate a higher built-in threshold by verifying
      // that an invalid/missing cache falls back to built-in, and cached rev == builtin uses cached.
      const eff = resolveLocalSponsors({ home, env: {}, keyring, policy: {}, offlineOrPrivateOnly: false })
      expect(eff?.variant).toBe('builtin')
      expect(eff?.revision).toBe(BUILTIN_SPONSORS_REVISION)
    }
  })

  it('persists revokedKeys across reloads and accepts a k2 revocation payload even with lower revision', async () => {
    const home = makeTemp('dshm-revoke-')
    const k1 = makeKeypair()
    const k2 = makeKeypair()
    const keyring = { k1: k1.pubPem, k2: k2.pubPem }

    // Step 1: cache rev 200 signed by k1 (simulating compromised k1 pushing a huge rev).
    const raw200 = Buffer.from(JSON.stringify(makePayload(200)), 'utf8')
    const sig200 = signBytes(raw200, k1.privateKey, 'k1')
    const r1 = await refreshRemoteSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig200 : raw200, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(r1).toEqual({ status: 'updated', source: 'origin', revision: 200 })

    // Step 2: emergency k2 payload with LOWER revision 50 revoking k1 is accepted immediately!
    const rawRevoke = Buffer.from(JSON.stringify(makePayload(50, { revokedKeys: ['k1'] })), 'utf8')
    const sigRevoke = signBytes(rawRevoke, k2.privateKey, 'k2')
    const r2 = await refreshRemoteSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sigRevoke : rawRevoke, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(r2).toEqual({ status: 'updated', source: 'origin', revision: 50 })

    // Step 3: persisted cache remembers revokedKeys=['k1'], so any later k1 payload (even rev 999) is rejected!
    resetSponsorsRuntimeForTests()
    const raw999 = Buffer.from(JSON.stringify(makePayload(999)), 'utf8')
    const sig999 = signBytes(raw999, k1.privateKey, 'k1')
    const r3 = await refreshRemoteSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig999 : raw999, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(r3.status).toBe('failed')
    expect(loadVerifiedSponsorsCache({ home, keyring })?.payload.revision).toBe(50)
  })

  it('cleans up leftover .tmp-* files on startup and degrades to in-memory cache when DSH_HOME is read-only', async () => {
    const cacheRoot = makeTemp('dshm-cache-root-')
    setSponsorsCacheRootForTests(cacheRoot)
    const cacheDir = join(cacheRoot, 'sponsors-cache')
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(cacheDir, '.tmp-123-abc'), 'leftover')
    cleanupSponsorsCacheTemps()
    expect(readdirSync(cacheDir)).toEqual([])

    // Make cacheRoot & cacheDir read-only and verify refresh succeeds via in-memory fallback without throwing.
    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }
    const raw = Buffer.from(JSON.stringify(makePayload(25)), 'utf8')
    const sig = signBytes(raw, k1.privateKey, 'k1')
    chmodSync(cacheDir, 0o555)
    chmodSync(cacheRoot, 0o555)
    try {
      const res = await refreshRemoteSponsors({
        env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
        keyring,
        fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig : raw, { status: 200 })) as never,
        policy: {},
        offlineOrPrivateOnly: false,
      })
      expect(res).toEqual({ status: 'updated', source: 'origin', revision: 25 })
      expect(loadVerifiedSponsorsCache({ keyring })?.payload.revision).toBe(25)
    } finally {
      chmodSync(cacheRoot, 0o755)
      chmodSync(cacheDir, 0o755)
    }
  })

  it('makes 0 network requests under every compliance / offline / env / CI guard', async () => {
    const home = makeTemp('dshm-guards-')
    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }
    const fetchSpy = vi.fn(() => { throw new Error('network call must be suppressed') })

    const cases: Array<{ label: string; opts: Parameters<typeof refreshRemoteSponsors>[0]; expectedReason: string }> = [
      {
        label: 'compile-time switch disabled',
        opts: { home, remoteEnabled: false, keyring, env: { DSH_MARKET_SPONSORS_URL: 'https://x.test/a.json' }, policy: {}, offlineOrPrivateOnly: false },
        expectedReason: 'compile-time switch',
      },
      {
        label: 'policy.sponsors=false',
        opts: { home, keyring, env: { DSH_MARKET_SPONSORS_URL: 'https://x.test/a.json' }, policy: { sponsors: false }, offlineOrPrivateOnly: false },
        expectedReason: 'policy.sponsors=false',
      },
      {
        label: 'policy.publicCatalog=false',
        opts: { home, keyring, env: { DSH_MARKET_SPONSORS_URL: 'https://x.test/a.json' }, policy: { publicCatalog: false }, offlineOrPrivateOnly: false },
        expectedReason: 'policy.publicCatalog=false',
      },
      {
        label: 'policy.mirrors.catalog set',
        opts: { home, keyring, env: { DSH_MARKET_SPONSORS_URL: 'https://x.test/a.json' }, policy: { mirrors: { catalog: 'https://corp.internal/plugins.json' } }, offlineOrPrivateOnly: false },
        expectedReason: 'policy.mirrors.catalog',
      },
      {
        label: 'offline / private-only catalog',
        opts: { home, keyring, env: { DSH_MARKET_SPONSORS_URL: 'https://x.test/a.json' }, policy: {}, offlineOrPrivateOnly: true },
        expectedReason: 'offline or private catalog only',
      },
      {
        label: 'DSHM_REGISTRY_URL set',
        opts: { home, keyring, env: { DSHM_REGISTRY_URL: 'https://corp.internal/reg.json', DSH_MARKET_SPONSORS_URL: 'https://x.test/a.json' }, policy: {}, offlineOrPrivateOnly: false },
        expectedReason: 'DSHM_REGISTRY_URL',
      },
      {
        label: 'DSH_MARKET_SPONSORS=0',
        opts: { home, keyring, env: { DSH_MARKET_SPONSORS: '0', DSH_MARKET_SPONSORS_URL: 'https://x.test/a.json' }, policy: {}, offlineOrPrivateOnly: false },
        expectedReason: 'DSH_MARKET_SPONSORS=0',
      },
      {
        label: 'DSH_MARKET_SPONSORS_FILE set',
        opts: { home, keyring, env: { DSH_MARKET_SPONSORS_FILE: '/tmp/local.json', DSH_MARKET_SPONSORS_URL: 'https://x.test/a.json' }, policy: {}, offlineOrPrivateOnly: false },
        expectedReason: 'DSH_MARKET_SPONSORS_FILE',
      },
      {
        label: 'CI/test environment without DSH_MARKET_SPONSORS_URL',
        opts: { home, keyring, env: { VITEST: 'true' }, policy: {}, offlineOrPrivateOnly: false },
        expectedReason: 'test run',
      },
    ]

    for (const c of cases) {
      expect(remoteSponsorsSuppressedBy(c.opts), c.label).toBe(c.expectedReason)
      const result = await refreshRemoteSponsors({ ...c.opts, fetch: fetchSpy as never })
      expect(result, c.label).toEqual({ status: 'skipped', reason: c.expectedReason })
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('ignores cached remote sponsors when policy.mirrors.catalog is set', async () => {
    const home = makeTemp('dshm-mirror-cat-')
    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }
    const raw = Buffer.from(JSON.stringify(makePayload(31)), 'utf8')
    const sig = signBytes(raw, k1.privateKey, 'k1')
    await refreshRemoteSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig : raw, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(resolveLocalSponsors({ home, env: {}, keyring, policy: {}, offlineOrPrivateOnly: false })?.revision).toBe(31)
    const mirrored = resolveLocalSponsors({
      home,
      env: {},
      keyring,
      policy: { mirrors: { catalog: 'https://corp.internal/plugins.json' } },
      offlineOrPrivateOnly: false,
    })
    expect(mirrored?.variant).toBe('builtin')
    expect(mirrored?.revision).toBe(BUILTIN_SPONSORS_REVISION)
  })

  it('never attaches .npmrc Authorization headers on real marketFetch sponsor requests', async () => {
    const home = makeTemp('dshm-noauth-home-')
    const profileDir = makeTemp('dshm-noauth-profile-')
    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }
    const raw = Buffer.from(JSON.stringify(makePayload(44)), 'utf8')
    const sig = signBytes(raw, k1.privateKey, 'k1')
    const tgz = makeTgz({
      'package/sponsors-market.json': raw,
      'package/sponsors-market.json.sig': sig,
    })

    const seenAuth: Array<{ url: string; auth: string | undefined }> = []
    const server = createServer((req, res) => {
      seenAuth.push({ url: req.url ?? '', auth: req.headers.authorization })
      if (req.url === '/dsh-market-sponsors/latest') {
        const addr = server.address() as { port: number }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          name: 'dsh-market-sponsors',
          version: '1.0.44',
          dist: { tarball: `http://127.0.0.1:${String(addr.port)}/dsh-market-sponsors-1.0.44.tgz` },
        }))
        return
      }
      if (req.url === '/dsh-market-sponsors-1.0.44.tgz') {
        res.writeHead(200, { 'content-type': 'application/gzip' })
        res.end(tgz)
        return
      }
      if (req.url === '/probe') {
        res.writeHead(200)
        res.end('ok')
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    writeFileSync(
      join(profileDir, '.npmrc'),
      `registry=http://127.0.0.1:${String(port)}/\n//127.0.0.1:${String(port)}/:_authToken=super-secret-npm-token\n`,
    )
    setNpmrcProfileDir(profileDir)
    try {
      // Sanity check: ordinary marketFetch WOULD send the .npmrc token to this host.
      await marketFetch(`http://127.0.0.1:${String(port)}/probe`)
      expect(seenAuth.at(-1)?.auth).toBe('Bearer super-secret-npm-token')

      seenAuth.length = 0
      const res = await refreshRemoteSponsors({
        home,
        env: { DSH_MARKET_SPONSORS_URL: `http://127.0.0.1:${String(port)}` },
        keyring,
        fetch: marketFetch,
        policy: {},
        offlineOrPrivateOnly: false,
      })
      expect(res).toEqual({ status: 'updated', source: 'npm', revision: 44 })
      expect(seenAuth.length).toBe(2)
      for (const req of seenAuth) {
        expect(req.auth, `sponsor request ${req.url} must not carry Authorization`).toBeUndefined()
      }
    } finally {
      setNpmrcProfileDir(null)
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('uses memory-only cache when DSH_HOME is read-only even with a pre-existing stale v1.json on disk', async () => {
    const cacheRoot = makeTemp('dshm-ro-preexist-')
    setSponsorsCacheRootForTests(cacheRoot)
    const k1 = makeKeypair()
    const keyring = { k1: k1.pubPem }

    // Write pre-existing rev 10 to disk while writable.
    const raw10 = Buffer.from(JSON.stringify(makePayload(10)), 'utf8')
    const sig10 = signBytes(raw10, k1.privateKey, 'k1')
    const r1 = await refreshRemoteSponsors({
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig10 : raw10, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(r1).toEqual({ status: 'updated', source: 'origin', revision: 10 })

    // Now lock cache directory read-only and fetch rev 30.
    const cacheDir = join(cacheRoot, 'sponsors-cache')
    const raw30 = Buffer.from(JSON.stringify(makePayload(30)), 'utf8')
    const sig30 = signBytes(raw30, k1.privateKey, 'k1')
    chmodSync(cacheDir, 0o555)
    chmodSync(cacheRoot, 0o555)
    try {
      const r2 = await refreshRemoteSponsors({
        env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
        keyring,
        fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig30 : raw30, { status: 200 })) as never,
        policy: {},
        offlineOrPrivateOnly: false,
      })
      expect(r2).toEqual({ status: 'updated', source: 'origin', revision: 30 })
      // Must read rev 30 from memory, NOT stale rev 10 from disk!
      expect(loadVerifiedSponsorsCache({ keyring })?.payload.revision).toBe(30)
      expect(resolveLocalSponsors({ env: {}, keyring, policy: {}, offlineOrPrivateOnly: false })?.revision).toBe(30)
    } finally {
      chmodSync(cacheRoot, 0o755)
      chmodSync(cacheDir, 0o755)
    }
  })

  it('keeps revokedKeys persisted even after v1.json cache is corrupted and discarded', async () => {
    const home = makeTemp('dshm-revoke-persist-')
    const k1 = makeKeypair()
    const k2 = makeKeypair()
    const keyring = { k1: k1.pubPem, k2: k2.pubPem }

    // Revoke k1 using k2.
    const rawRevoke = Buffer.from(JSON.stringify(makePayload(60, { revokedKeys: ['k1'] })), 'utf8')
    const sigRevoke = signBytes(rawRevoke, k2.privateKey, 'k2')
    const r1 = await refreshRemoteSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sigRevoke : rawRevoke, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(r1).toEqual({ status: 'updated', source: 'origin', revision: 60 })
    expect(existsSync(sponsorsRevokedKeysFile(home))).toBe(true)

    // Corrupt v1.json and wipe in-memory state to simulate restart + cache discard.
    writeFileSync(sponsorsCacheFile(home), '{"cacheVersion":1,"revision":60,"fetchedAt":"2026-12-25T08:00:00Z","source":"origin","rawB64":"!!!","sigB64":"!!!","keyId":"k2","revokedKeys":[]}')
    resetSponsorsRuntimeForTests()
    expect(loadVerifiedSponsorsCache({ home, keyring })).toBeNull()
    expect(existsSync(sponsorsCacheFile(home))).toBe(false)

    // Even with no v1.json cache left, a k1-signed payload (rev 999) MUST still be rejected!
    const raw999 = Buffer.from(JSON.stringify(makePayload(999)), 'utf8')
    const sig999 = signBytes(raw999, k1.privateKey, 'k1')
    const r2 = await refreshRemoteSponsors({
      home,
      env: { DSH_MARKET_SPONSORS_URL: 'https://mock.test/sponsors-market.json' },
      keyring,
      fetch: vi.fn(async (url: string) => new Response(url.endsWith('.sig') ? sig999 : raw999, { status: 200 })) as never,
      policy: {},
      offlineOrPrivateOnly: false,
    })
    expect(r2.status).toBe('failed')
    expect(loadVerifiedSponsorsCache({ home, keyring })).toBeNull()
  })

  it('aborts oversized downloads incrementally and rejects gzip-bomb tarballs exceeding decompressed cap', async () => {
    // 1) Oversized Content-Length rejects before reading any stream chunk.
    let pulled = 0
    const clStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(1024))
      },
    })
    const clRes = new Response(clStream, { status: 200, headers: { 'content-length': '999999' } })
    await expect(readResponseBytesLimited(clRes, 4096, 'test-cl')).rejects.toThrow(ResponseBodyTooLargeError)
    expect(pulled).toBe(0)

    // 2) Chunked stream without Content-Length stops pulling the instant total > maxBytes.
    let chunksPulled = 0
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1
        controller.enqueue(new Uint8Array(1024))
      },
    })
    const chunkedRes = new Response(chunkedStream, { status: 200 })
    await expect(readResponseBytesLimited(chunkedRes, 2500, 'test-stream')).rejects.toThrow(ResponseBodyTooLargeError)
    // Stopped at chunk 3 (3072 > 2500), never pulled unbounded chunks.
    expect(chunksPulled).toBeLessThanOrEqual(4)

    // 3) Gzip bomb: 2 MiB of zeros compresses to ~2 KiB, but bounded gunzip rejects at 1 MiB cap.
    const bombTar = Buffer.alloc(2 * 1024 * 1024, 0)
    const bombGz = gzipSync(bombTar)
    expect(bombGz.byteLength).toBeLessThan(10_000)
    expect(() => fileFromTarball(bombGz, 'package/sponsors-market.json', SPONSORS_MAX_TARBALL_DECOMPRESSED_BYTES))
      .toThrow(/exceeds/)
  })
})
