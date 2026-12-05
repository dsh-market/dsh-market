/**
 * The on-disk revalidation snapshot (#1338). A bad file is a miss, never a
 * thrown catalog, and a write that fails does not escape to the caller.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  SERVED_SCHEMA, SERVED_TMP_STALE_MS, flushServedWrites, forgetServedAll, readServed, scheduleServedWrite,
  servedKeyHash, servedReadableKeysForTests, servedSnapshotPath, setServedCacheRootForTests,
  setServedForgetFailForTests, setServedWritesFailForTests, sweepStaleServedTemps,
} from '../src/catalog-served-cache.ts'

const KEY = 'url:https://user:secret@example.test/plugins.json?token=abc'
const KEY_B = 'url:https://other.example/plugins.json'
const RECORD = {
  key: KEY,
  etag: 'W/"abc"',
  modified: null,
  version: null,
  data: { plugins: [{ name: 'one' }] },
}
const RECORD_B = {
  key: KEY_B,
  etag: 'W/"bbb"',
  modified: null,
  version: null,
  data: { plugins: [{ name: 'two' }] },
}

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dshm-served-unit-'))
  setServedCacheRootForTests(root)
  setServedWritesFailForTests(false)
  setServedForgetFailForTests(false)
})
afterEach(async () => {
  setServedWritesFailForTests(false)
  setServedForgetFailForTests(false)
  // Cancel any write aimed at this root before deleting it, then wait so a
  // deferred write cannot recreate files under a path we are about to rm.
  setServedCacheRootForTests(null)
  await flushServedWrites()
  rmSync(root, { recursive: true, force: true })
})

describe('catalog served cache', () => {
  it('round-trips a confirmed snapshot without storing the source URL', async () => {
    scheduleServedWrite(RECORD)
    await flushServedWrites()
    expect(readServed(KEY)).toEqual(RECORD)
    expect(servedSnapshotPath(KEY).endsWith('plugins.json')).toBe(false)

    const onDisk = JSON.parse(readFileSync(servedSnapshotPath(KEY), 'utf8')) as Record<string, unknown>
    expect(onDisk.keyHash).toBe(servedKeyHash(KEY))
    expect(onDisk.key).toBeUndefined()
    expect(JSON.stringify(onDisk)).not.toContain('secret')
    expect(JSON.stringify(onDisk)).not.toContain('token=abc')
    if (process.platform !== 'win32') {
      expect(statSync(root).mode & 0o777).toBe(0o700)
      expect(statSync(servedSnapshotPath(KEY)).mode & 0o777).toBe(0o600)
    }

    writeFileSync(servedSnapshotPath(KEY), JSON.stringify({
      schema: SERVED_SCHEMA,
      keyHash: servedKeyHash('url:https://other.test/plugins.json'),
      etag: RECORD.etag,
      modified: null,
      version: null,
      data: RECORD.data,
    }))
    expect(readServed(KEY)).toBeNull()
    expect(existsSync(servedSnapshotPath(KEY))).toBe(false)
  })

  it('discards a corrupt file and a foreign schema so the next read does not pay again', () => {
    mkdirSync(root, { recursive: true })
    writeFileSync(servedSnapshotPath(KEY), '{')
    expect(readServed(KEY)).toBeNull()
    expect(existsSync(servedSnapshotPath(KEY))).toBe(false)

    writeFileSync(servedSnapshotPath(KEY), JSON.stringify({ schema: 'other', keyHash: servedKeyHash(KEY) }))
    expect(readServed(KEY)).toBeNull()
    expect(existsSync(servedSnapshotPath(KEY))).toBe(false)
  })

  it('discards a plaintext-key file instead of treating it as current', () => {
    mkdirSync(root, { recursive: true })
    writeFileSync(servedSnapshotPath(KEY), JSON.stringify({ schema: SERVED_SCHEMA, ...RECORD }))
    expect(readServed(KEY)).toBeNull()
    expect(existsSync(servedSnapshotPath(KEY))).toBe(false)
  })

  it('swallows a write failure, removes the temp file, and drops every slot on forget', async () => {
    setServedWritesFailForTests(true)
    scheduleServedWrite(RECORD)
    await expect(flushServedWrites()).resolves.toBeUndefined()
    expect(readServed(KEY)).toBeNull()
    expect(readdirSync(root).filter(name => name.includes('.tmp-'))).toEqual([])

    setServedWritesFailForTests(false)
    scheduleServedWrite(RECORD)
    await flushServedWrites()
    forgetServedAll()
    expect(readServed(KEY)).toBeNull()
  })

  it('ignores leftover files when forget cannot clear the directory', async () => {
    scheduleServedWrite(RECORD)
    await flushServedWrites()
    expect(readServed(KEY)?.etag).toBe('W/"abc"')

    setServedForgetFailForTests(true)
    forgetServedAll()
    expect(servedReadableKeysForTests()).toEqual(new Set())
    expect(existsSync(servedSnapshotPath(KEY))).toBe(true)
    expect(readServed(KEY)).toBeNull()

    setServedForgetFailForTests(false)
    scheduleServedWrite(RECORD)
    await flushServedWrites()
    expect(servedReadableKeysForTests()).toEqual(new Set([KEY]))
    expect(readServed(KEY)?.etag).toBe('W/"abc"')
  })

  it('re-admits only the key rewritten after a failed forget, not sibling leftovers', async () => {
    scheduleServedWrite(RECORD)
    scheduleServedWrite(RECORD_B)
    await flushServedWrites()
    expect(readServed(KEY)?.etag).toBe('W/"abc"')
    expect(readServed(KEY_B)?.etag).toBe('W/"bbb"')

    setServedForgetFailForTests(true)
    forgetServedAll()
    expect(existsSync(servedSnapshotPath(KEY))).toBe(true)
    expect(existsSync(servedSnapshotPath(KEY_B))).toBe(true)
    expect(readServed(KEY)).toBeNull()
    expect(readServed(KEY_B)).toBeNull()

    setServedForgetFailForTests(false)
    scheduleServedWrite(RECORD)
    await flushServedWrites()
    expect(readServed(KEY)?.etag).toBe('W/"abc"')
    expect(readServed(KEY_B)).toBeNull()
    expect(existsSync(servedSnapshotPath(KEY_B))).toBe(true)
  })

  it('removes stale .tmp-* orphans but leaves a fresh in-flight temp alone', () => {
    mkdirSync(root, { recursive: true })
    const stale = join(root, 'dead.json.tmp-1-1-aaaa')
    const fresh = join(root, 'live.json.tmp-1-1-bbbb')
    writeFileSync(stale, 'x')
    writeFileSync(fresh, 'y')
    const old = (Date.now() - SERVED_TMP_STALE_MS - 1_000) / 1000
    utimesSync(stale, old, old)

    expect(sweepStaleServedTemps(root)).toBe(1)
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(fresh)).toBe(true)

    // A read triggers the once-per-root sweep as well.
    writeFileSync(stale, 'x')
    utimesSync(stale, old, old)
    setServedCacheRootForTests(root)
    expect(readServed(KEY)).toBeNull()
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
  })
})
