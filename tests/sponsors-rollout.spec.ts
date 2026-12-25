import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { exportLogs } from '../src/log.ts'
import { mountMarketRoutes } from '../src/routes.ts'
import { inRollout, readOrCreateSeed, rolloutBucket, rolloutSeedFile } from '../src/sponsors-rollout.ts'

const temps: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()!
    try { chmodSync(dir, 0o755) } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('HMAC-SHA256 rollout bucketing (src/sponsors-rollout.ts)', () => {
  it('is deterministic per (seed, rolloutId) and monotonic across 10 -> 30 -> 50 -> 100%', () => {
    const seeds = Array.from({ length: 500 }, () => randomBytes(32))
    const id = '2026-12-modelgo-logo'
    for (const seed of seeds) {
      const b1 = rolloutBucket(seed, id)
      const b2 = rolloutBucket(seed, id)
      expect(b1).toBe(b2)
      expect(b1).toBeGreaterThanOrEqual(0)
      expect(b1).toBeLessThan(100)
    }

    const hit10 = new Set(seeds.filter(s => inRollout(s, id, 10)))
    const hit30 = new Set(seeds.filter(s => inRollout(s, id, 30)))
    const hit50 = new Set(seeds.filter(s => inRollout(s, id, 50)))
    const hit100 = new Set(seeds.filter(s => inRollout(s, id, 100)))

    for (const s of hit10) expect(hit30.has(s)).toBe(true)
    for (const s of hit30) expect(hit50.has(s)).toBe(true)
    for (const s of hit50) expect(hit100.has(s)).toBe(true)
    expect(hit100.size).toBe(seeds.length)
  })

  it('handles 0%, 100%, and null seed edge cases', () => {
    const seed = randomBytes(32)
    expect(inRollout(seed, 'r1', 0)).toBe(false)
    expect(inRollout(seed, 'r1', 100)).toBe(true)
    expect(inRollout(null, 'r1', 0)).toBe(false)
    expect(inRollout(null, 'r1', 50)).toBe(false)
    expect(inRollout(null, 'r1', 99)).toBe(false)
    expect(inRollout(null, 'r1', 100)).toBe(true)
  })

  it('has ~10% hit rate and ~1% cross-rolloutId overlap across 100,000 seeds', () => {
    const N = 100_000
    let hitsA = 0
    let hitsB = 0
    let overlap = 0
    const buf = Buffer.alloc(32)
    for (let i = 0; i < N; i += 1) {
      buf.writeUInt32BE(i, 0)
      buf.writeUInt32BE((i ^ 0x9e3779b9) >>> 0, 4)
      const a = rolloutBucket(buf, 'rollout-alpha') < 10
      const b = rolloutBucket(buf, 'rollout-beta') < 10
      if (a) hitsA += 1
      if (b) hitsB += 1
      if (a && b) overlap += 1
    }
    const rateA = hitsA / N
    const rateB = hitsB / N
    const rateOverlap = overlap / N
    expect(rateA).toBeGreaterThan(0.095)
    expect(rateA).toBeLessThan(0.105)
    expect(rateB).toBeGreaterThan(0.095)
    expect(rateB).toBeLessThan(0.105)
    expect(rateOverlap).toBeGreaterThan(0.007)
    expect(rateOverlap).toBeLessThan(0.013)
  })
})

describe('rollout seed file lifecycle', () => {
  it('creates a 0600 seed file when missing, independent of telemetry.json, and reuses it on subsequent reads', () => {
    const home = tempDir('dshm-seed-')
    const file = rolloutSeedFile(home)
    expect(existsSync(file)).toBe(false)

    const seed1 = readOrCreateSeed({ home })
    expect(seed1).not.toBeNull()
    expect(seed1!.length).toBe(32)
    expect(existsSync(file)).toBe(true)
    expect(existsSync(join(home, 'dsh-market', 'telemetry.json'))).toBe(false)

    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { v: number; seed: string }
    expect(parsed.v).toBe(1)
    expect(parsed.seed).toBe(seed1!.toString('hex'))
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }

    const seed2 = readOrCreateSeed({ home })
    expect(seed2?.equals(seed1!)).toBe(true)
  })

  it('adopts the winner seed when concurrent creation triggers linkSync EEXIST', () => {
    const home = tempDir('dshm-race-')
    const file = rolloutSeedFile(home)
    const winner = randomBytes(32)
    let raceFired = false

    const result = readOrCreateSeed({
      home,
      fs: {
        linkSync(existingPath, newPath) {
          if (!raceFired) {
            raceFired = true
            writeFileSync(newPath, JSON.stringify({ v: 1, seed: winner.toString('hex') }), { mode: 0o600 })
            const err = Object.assign(new Error('EEXIST'), { code: 'EEXIST' })
            throw err
          }
          throw new Error(`unexpected second linkSync(${String(existingPath)})`)
        },
      },
    })

    expect(raceFired).toBe(true)
    expect(result).not.toBeNull()
    expect(result!.equals(winner)).toBe(true)
    // Temporary file was cleaned up.
    const leftover = readdirSync(join(home, 'dsh-market')).filter(name => name.endsWith('.tmp'))
    expect(leftover).toEqual([])
  })

  it('renames a corrupt seed file to .corrupt-<timestamp>, logs an info event, and recreates a valid seed', () => {
    const home = tempDir('dshm-corrupt-')
    const file = rolloutSeedFile(home)
    mkdirSync(join(home, 'dsh-market'), { recursive: true })
    writeFileSync(file, '{not-valid-json')

    const fresh = readOrCreateSeed({ home, now: () => 1_766_600_000_000 })
    expect(fresh).not.toBeNull()
    expect(fresh!.length).toBe(32)
    expect(existsSync(`${file}.corrupt-1766600000000`)).toBe(true)
    expect(readFileSync(`${file}.corrupt-1766600000000`, 'utf8')).toBe('{not-valid-json')
    expect(readOrCreateSeed({ home })?.equals(fresh!)).toBe(true)
    expect(exportLogs({})).toContain('corrupt rollout seed moved')
  })

  it('returns null on a read-only DSH_HOME without synthesizing an ephemeral in-memory seed', () => {
    const home = tempDir('dshm-ro-')
    const roDir = join(home, 'dsh-market')
    mkdirSync(roDir, { recursive: true })
    const file = rolloutSeedFile(home)

    const result = readOrCreateSeed({
      file,
      fs: {
        writeFileSync() {
          throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' })
        },
      },
    })
    expect(result).toBeNull()
    expect(existsSync(file)).toBe(false)
    expect(inRollout(result, 'any-rollout', 50)).toBe(false)
    expect(inRollout(result, 'any-rollout', 100)).toBe(true)
  })

  it('never leaks the rollout seed in any HTTP route response', async () => {
    const home = tempDir('dshm-leak-')
    const profileDir = join(home, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"dependencies":{}}')
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const seed = readOrCreateSeed({ home })!
      const seedHex = seed.toString('hex')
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

      try {
        for (const [path, handler] of routes) {
          let payload = ''
          const req = {
            method: 'GET',
            url: path,
            headers: { host: '127.0.0.1:8787' },
            socket: { remoteAddress: '127.0.0.1' },
            async *[Symbol.asyncIterator]() { /* empty */ },
          }
          const res = {
            writeHead() {},
            end(chunk?: string) { payload += chunk ?? '' },
          }
          await handler(req, res)
          expect(payload, `route ${path} must not leak rollout seed`).not.toContain(seedHex)
        }
      } finally {
        await dispose()
      }
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })
})
