/**
 * Local-only random rollout seed and deterministic HMAC-SHA256 bucketing
 * (Spec v1.0 §5.1, §5.2).
 *
 * Privacy invariants:
 * - Stored in `<DSH_HOME>/dsh-market/sponsors-rollout.json` (mode 0600).
 * - Completely independent from `telemetry.json`'s `id`.
 * - Never transmitted over the network and never returned in any HTTP response.
 * - If `<DSH_HOME>` is read-only / unwritable, returns `null` without creating
 *   an ephemeral in-memory seed (so the machine never flips groups across boots).
 */

import { createHmac, randomBytes } from 'node:crypto'
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveDshHome } from './home-paths.ts'
import { logEvent } from './log.ts'

const SEED_HEX_RE = /^[0-9a-f]{64}$/u
const BUCKET_DOMAIN_PREFIX = 'dsh-market/sponsors/rollout\0'

export interface RolloutSeedFs {
  readFileSync: typeof readFileSync
  writeFileSync: typeof writeFileSync
  mkdirSync: typeof mkdirSync
  linkSync: typeof linkSync
  unlinkSync: typeof unlinkSync
  renameSync: typeof renameSync
  chmodSync: typeof chmodSync
}

const DEFAULT_FS: RolloutSeedFs = {
  readFileSync,
  writeFileSync,
  mkdirSync,
  linkSync,
  unlinkSync,
  renameSync,
  chmodSync,
}

export function rolloutSeedFile(home: string = resolveDshHome()): string {
  return join(home, 'dsh-market', 'sponsors-rollout.json')
}

function parseSeedFile(raw: string): Buffer | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (record.v !== 1 || typeof record.seed !== 'string' || !SEED_HEX_RE.test(record.seed)) return null
    return Buffer.from(record.seed, 'hex')
  } catch {
    return null
  }
}

function isErrCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === 'object' && (error as { code?: unknown }).code === code
}

function tryReadSeed(file: string, fsImpl: RolloutSeedFs): { status: 'ok'; seed: Buffer } | { status: 'missing' } | { status: 'corrupt' } | { status: 'unreadable' } {
  let content: string
  try {
    content = fsImpl.readFileSync(file, 'utf8')
  } catch (error) {
    if (isErrCode(error, 'ENOENT')) return { status: 'missing' }
    return { status: 'unreadable' }
  }
  const seed = parseSeedFile(content)
  return seed !== null ? { status: 'ok', seed } : { status: 'corrupt' }
}

function createSeedExclusive(file: string, fsImpl: RolloutSeedFs): Buffer | null {
  const seed = randomBytes(32)
  const payload = JSON.stringify({ v: 1, seed: seed.toString('hex') }) + '\n'
  const tmp = `${file}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
  try {
    fsImpl.mkdirSync(dirname(file), { recursive: true })
    fsImpl.writeFileSync(tmp, payload, { mode: 0o600 })
    try { fsImpl.chmodSync(tmp, 0o600) } catch { /* Windows or restricted FS */ }
    try {
      fsImpl.linkSync(tmp, file)
      return seed
    } catch (error) {
      if (isErrCode(error, 'EEXIST')) {
        // Another process created the file first — adopt the winner's seed.
        const existing = tryReadSeed(file, fsImpl)
        return existing.status === 'ok' ? existing.seed : null
      }
      return null
    }
  } catch {
    return null
  } finally {
    try { fsImpl.unlinkSync(tmp) } catch { /* already gone or never created */ }
  }
}

export interface ReadOrCreateSeedOptions {
  file?: string
  home?: string
  fs?: Partial<RolloutSeedFs>
  now?: () => number
}

/**
 * Read the local 32-byte rollout seed, or create it atomically and exclusively.
 * Returns `null` if `<DSH_HOME>` is read-only / inaccessible (never synthesizes
 * an in-memory fallback seed).
 */
export function readOrCreateSeed(options: ReadOrCreateSeedOptions = {}): Buffer | null {
  const file = options.file ?? rolloutSeedFile(options.home)
  const fsImpl: RolloutSeedFs = { ...DEFAULT_FS, ...options.fs }
  const first = tryReadSeed(file, fsImpl)
  if (first.status === 'ok') return first.seed
  if (first.status === 'unreadable') return null

  if (first.status === 'corrupt') {
    const stamp = String((options.now ?? Date.now)())
    const backup = `${file}.corrupt-${stamp}`
    try {
      fsImpl.renameSync(file, backup)
      logEvent('info', 'sponsors', `corrupt rollout seed moved to ${backup}; creating a fresh seed`)
    } catch {
      // If we cannot rename it out of the way (e.g. read-only directory),
      // bail cleanly rather than inventing an ephemeral in-memory seed.
      return null
    }
  }

  return createSeedExclusive(file, fsImpl)
}

/**
 * Deterministic bucket 0–99 for `(seed, rolloutId)`.
 * Same `(seed, rolloutId)` is always identical; changing `rolloutId` shuffles
 * independently.
 */
export function rolloutBucket(seed: Buffer, rolloutId: string): number {
  const mac = createHmac('sha256', seed)
    .update(`${BUCKET_DOMAIN_PREFIX}${rolloutId}`)
    .digest()
  return mac.readUInt32BE(0) % 100
}

/**
 * Whether this machine falls inside `percent` (0–100) for `rolloutId`.
 * Monotonic in `percent` for a fixed `rolloutId`. When `seed === null`
 * (read-only DSH_HOME), only `percent >= 100` matches.
 */
export function inRollout(seed: Buffer | null, rolloutId: string, percent: number): boolean {
  if (percent >= 100) return true
  if (percent <= 0 || seed === null) return false
  return rolloutBucket(seed, rolloutId) < percent
}
