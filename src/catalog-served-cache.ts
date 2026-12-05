/**
 * Disk copy of the catalog the origin last confirmed (#1338).
 *
 * This is the same validator the in-memory `served` snapshot carries — etag,
 * last-modified, or npm version — plus the body it identified. A restart may
 * read it back and ask the origin "still this?" It is never an answer by
 * itself: a failed origin is still a failure, and a file named like the
 * catalog must not be mistaken for one (so this directory is not `plugins.json`).
 *
 * Slots are keyed by source (`npm:registry/pkg` or `url:…`), not by download
 * region. A validator issued by one origin must not be offered to another.
 * The on-disk envelope stores only a SHA-256 of that key, never the URL
 * itself: a `DSHM_REGISTRY_URL` with embedded credentials must not land in
 * cleartext under DSH_HOME.
 */

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome } from './home-paths.ts'
import { logEvent } from './log.ts'

export const SERVED_SCHEMA = 'dsh-market/catalog-served/v1'

/** Orphan `.tmp-*` older than this are removed on the next read or write. */
export const SERVED_TMP_STALE_MS = 60 * 60 * 1000

export interface ServedRecord {
  key: string
  etag: string | null
  modified: string | null
  version: string | null
  data: unknown
}

let rootOverride: string | null = null
let diskGeneration = 0
let writes: Promise<void> = Promise.resolve()
/**
 * Which on-disk keys {@link readServed} may use — this process only.
 *
 * `null` — unrestricted (normal). After {@link forgetServedAll} cannot delete
 * the directory, this becomes an empty {@link Set}: leftover files must not
 * keep answering conditional requests. Only a key that later writes
 * successfully under the same generation is added back. A successful wipe
 * restores `null`.
 *
 * The allowlist is not persisted. A restart with leftover files on disk
 * starts unrestricted again (`null`); lasting forget across restarts would
 * need a durable marker, which this cache does not keep.
 */
let readableKeys: Set<string> | null = null
/** Test hook: the next disk write throws, the way a full disk would. */
let failWrites = false
/** Test hook: the next forget throws, the way a locked Windows file would. */
let failForget = false
/** One sweep per directory until the root changes or the cache is forgotten. */
let tempsSweptDir: string | null = null

/** Test hook. Production writes do not consult this. */
export function setServedWritesFailForTests(fail: boolean): void {
  failWrites = fail
}

/** Test hook. Production forgets do not consult this. */
export function setServedForgetFailForTests(fail: boolean): void {
  failForget = fail
}

/**
 * Test hook: `null` means unrestricted reads; a Set is the allowlist after a
 * failed forget (empty until a later write re-admits a key).
 */
export function servedReadableKeysForTests(): Set<string> | null {
  return readableKeys === null ? null : new Set(readableKeys)
}

/**
 * Test hook: point the cache at a throwaway directory. `null` restores the
 * default. Bumps the generation so any write aimed at the previous root is
 * abandoned before it can land under a real `~/.dsh`.
 */
export function setServedCacheRootForTests(root: string | null): void {
  diskGeneration += 1
  rootOverride = root
  tempsSweptDir = null
  readableKeys = null
}

export function servedCacheDir(): string {
  if (rootOverride !== null) return rootOverride
  return join(resolveDshHome(), 'dsh-market', 'catalog-served', 'v1')
}

/** Full SHA-256 of the source key — what the file stores instead of the URL. */
export function servedKeyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

/** The file for one source. The name is a hash prefix, never `plugins.json`. */
export function servedSnapshotPath(key: string): string {
  return join(servedCacheDir(), `${servedKeyHash(key).slice(0, 16)}.json`)
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value === 'string') return value
  return undefined
}

function deferToImmediate(): Promise<void> {
  return new Promise(resolve => {
    setImmediate(resolve)
  })
}

/**
 * Drop temp files left by a killed write. Only this directory, only names
 * containing `.tmp-`, and only when older than {@link SERVED_TMP_STALE_MS} —
 * an in-flight write from this process must not be deleted.
 */
export function sweepStaleServedTemps(dir: string = servedCacheDir(), now: number = Date.now()): number {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!name.includes('.tmp-')) continue
    const path = join(dir, name)
    try {
      const age = now - statSync(path).mtimeMs
      if (age < SERVED_TMP_STALE_MS) continue
      rmSync(path, { force: true })
      removed += 1
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logEvent('warn', 'registry', `catalog: could not remove a stale served temp — ${reason}`)
    }
  }
  return removed
}

function maybeSweepTemps(dir: string): void {
  if (tempsSweptDir === dir) return
  tempsSweptDir = dir
  const removed = sweepStaleServedTemps(dir)
  if (removed > 0) {
    logEvent('info', 'registry', `catalog: removed ${String(removed)} stale served temp file(s)`)
  }
}

/** Drop a slot that will never become usable, so the next start does not re-read it. */
export function discardServed(key: string): void {
  readableKeys?.delete(key)
  try {
    rmSync(servedSnapshotPath(key), { force: true })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logEvent('warn', 'registry', `catalog: could not discard a bad served snapshot — ${reason}`)
  }
}

/**
 * The snapshot for `key`, or null when missing, corrupt, or belonging to
 * another slot. A present-but-unusable file is deleted so a restart does not
 * pay another 20 MB read for the same miss.
 */
export function readServed(key: string): ServedRecord | null {
  if (readableKeys !== null && !readableKeys.has(key)) return null
  const dir = servedCacheDir()
  maybeSweepTemps(dir)
  const file = servedSnapshotPath(key)
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    discardServed(key)
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) {
    discardServed(key)
    return null
  }
  const record = parsed as Record<string, unknown>
  if (record.schema !== SERVED_SCHEMA) {
    discardServed(key)
    return null
  }
  // keyHash only — this format never shipped with a plaintext `key`, so a
  // file that still has one (or lacks keyHash) is treated as unusable.
  if (record.keyHash !== servedKeyHash(key)) {
    discardServed(key)
    return null
  }
  const etag = nullableString(record.etag)
  const modified = nullableString(record.modified)
  const version = nullableString(record.version)
  if (etag === undefined || modified === undefined || version === undefined) {
    discardServed(key)
    return null
  }
  if (!('data' in record)) {
    discardServed(key)
    return null
  }
  return { key, etag, modified, version, data: record.data }
}

async function writeServedAsync(
  record: ServedRecord,
  generation: number,
  dir: string,
  file: string,
): Promise<void> {
  const body = `${JSON.stringify({
    schema: SERVED_SCHEMA,
    keyHash: servedKeyHash(record.key),
    etag: record.etag,
    modified: record.modified,
    version: record.version,
    data: record.data,
  })}\n`
  await mkdir(dir, { recursive: true, mode: 0o700 })
  maybeSweepTemps(dir)
  const temp = `${file}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  try {
    await writeFile(temp, body, { mode: 0o600 })
    // Fail after the temp exists so the catch path that removes it is real
    // (a full disk often surfaces on the write, not before it).
    if (failWrites) throw new Error('ENOSPC')
    // A forget that landed while the bytes were being written must not resurrect the slot.
    if (generation !== diskGeneration) {
      await rm(temp, { force: true })
      return
    }
    await rename(temp, file)
    // Re-check after rename: a failed forget during the await must not be
    // undone by admitting this key (or any other leftover) again.
    if (generation !== diskGeneration) {
      await rm(file, { force: true }).catch(() => {})
      return
    }
    readableKeys?.add(record.key)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Remember a confirmed snapshot without blocking the load that produced it.
 * The write is deferred past the current microtask turn so the caller can
 * return the catalog before stringify / disk IO begin. A disk error is logged
 * and swallowed: the caller already has the catalog.
 */
export function scheduleServedWrite(record: ServedRecord): void {
  const generation = diskGeneration
  // Capture paths now: tests clear the root override in afterEach, and a
  // deferred write must not resolve `~/.dsh` after that reset.
  const dir = servedCacheDir()
  const file = servedSnapshotPath(record.key)
  writes = writes.then(() => deferToImmediate()).then(async () => {
    if (generation !== diskGeneration) return
    try {
      await writeServedAsync(record, generation, dir, file)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logEvent('warn', 'registry', `catalog: could not remember the served catalog — ${reason}`)
    }
  })
}

/** Wait until scheduled writes have settled. Tests use this; loads do not. */
export function flushServedWrites(): Promise<void> {
  return writes
}

/**
 * Drop every slot. In-flight writes from before this call do not land.
 * If the directory cannot be removed, only keys rewritten after this call
 * in this process become readable again — leftover files must not keep
 * answering conditional requests after the caller asked to forget. The
 * shield does not survive a restart (see `readableKeys` above).
 */
export function forgetServedAll(): void {
  diskGeneration += 1
  tempsSweptDir = null
  try {
    if (failForget) throw new Error('EBUSY')
    rmSync(servedCacheDir(), { recursive: true, force: true })
    readableKeys = null
  } catch (error) {
    readableKeys = new Set()
    const reason = error instanceof Error ? error.message : String(error)
    logEvent('warn', 'registry', `catalog: could not clear the served catalog on disk — ${reason}`)
  }
}
