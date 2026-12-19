import { renameSync, rmSync, writeFileSync } from 'node:fs'

/**
 * Bounded retry for the rename step of an atomic write on Windows.
 *
 * `renameSync(temp, target)` replaces the target by name. POSIX only needs a
 * writable directory, but on Windows a process holding the target open
 * without delete sharing (an antivirus scanner, the search indexer, a sync
 * client, another reader) makes the rename fail with EPERM, EACCES or EBUSY
 * for as long as that handle lives — usually milliseconds to a few hundred.
 * One attempt turns that brief overlap into a failed write (#1455: a profile
 * update lost a bundle row because both the removal and the rollback's
 * restore failed with EPERM on an otherwise healthy `package.json`).
 *
 * The same rename is retried over a short bounded window so the lock can
 * clear without giving up the atomic replace. Only those three codes retry,
 * and only on Windows: on POSIX an EPERM/EACCES from rename is a real answer
 * (read-only directory), so it must fail immediately. Every other code
 * (ENOSPC, ENOENT, ...) is permanent and propagates on the first attempt.
 */
export const ATOMIC_RENAME_ATTEMPTS = 16
export const ATOMIC_RENAME_BASE_DELAY_MS = 25
export const ATOMIC_RENAME_MAX_DELAY_MS = 300

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

/** Injectable primitives: tests drive the retry loop without a real file lock. */
export interface AtomicWriteOptions {
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** Defaults to `fs.renameSync`. */
  rename?: (source: string, target: string) => void
  /** Defaults to a synchronous sleep. */
  wait?: (milliseconds: number) => void
}

/**
 * Synchronous sleep. Callers are synchronous themselves (the manifest writes
 * sit behind `renameSync`-based helpers that must return a boolean), and the
 * wait is bounded: around 2.9s total only if a lock never clears.
 */
function waitSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function replaceFileAtomicSync(source: string, target: string, options: AtomicWriteOptions): void {
  const rename = options.rename ?? renameSync
  const wait = options.wait ?? waitSync
  const attempts = (options.platform ?? process.platform) === 'win32' ? ATOMIC_RENAME_ATTEMPTS : 1
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename(source, target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (attempt >= attempts || typeof code !== 'string' || !TRANSIENT_RENAME_CODES.has(code)) throw error
      wait(Math.min(ATOMIC_RENAME_BASE_DELAY_MS * attempt, ATOMIC_RENAME_MAX_DELAY_MS))
    }
  }
}

/**
 * Write `content` atomically: a uniquely named temp file in the same
 * directory is written first, then renamed over `file`, so a crash or failed
 * write never leaves a truncated target. A transient Windows lock on the
 * target is retried (see above); when the rename still fails, the temp file
 * is removed and the original error is rethrown, leaving the target exactly
 * as it was.
 */
export function writeFileAtomicSync(file: string, content: string, options: AtomicWriteOptions = {}): void {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    writeFileSync(temp, content)
    replaceFileAtomicSync(temp, file, options)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* surface the original write failure */ }
    throw error
  }
}
