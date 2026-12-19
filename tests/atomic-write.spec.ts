/**
 * Atomic manifest writes and the bounded Windows rename retry (#1455).
 *
 * On Windows a reader holding package.json open without delete sharing makes
 * `renameSync(temp, target)` fail with EPERM/EACCES/EBUSY until the handle
 * closes. The retry loop is driven by injected primitives here, and a real
 * share-locked file (PowerShell, Windows only) proves the bundle writers
 * survive the same error a user sees in the market's update flow.
 */

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync as realRenameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ATOMIC_RENAME_ATTEMPTS,
  ATOMIC_RENAME_BASE_DELAY_MS,
  ATOMIC_RENAME_MAX_DELAY_MS,
  writeFileAtomicSync,
} from '../src/atomic-write.ts'
import { applyBundleOrder } from '../src/order.ts'
import { addProfileBundle } from '../src/profile.ts'

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: operation not permitted, rename`), { code })
}

describe('writeFileAtomicSync (#1455)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dshm-atomic-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('replaces the target and leaves no temp file behind', () => {
    const file = join(dir, 'package.json')
    writeFileSync(file, 'old')
    writeFileAtomicSync(file, 'new')
    expect(readFileSync(file, 'utf8')).toBe('new')
    expect(readdirSync(dir)).toEqual(['package.json'])
  })

  it.each(['EPERM', 'EACCES', 'EBUSY'])('retries a transient %s for as long as the lock lasts on Windows', (code) => {
    const file = join(dir, `manifest-${code}.json`)
    writeFileSync(file, 'old')
    const waits: number[] = []
    let calls = 0
    writeFileAtomicSync(file, `new-${code}`, {
      platform: 'win32',
      rename: (source, target) => {
        calls += 1
        if (calls <= 2) throw fsError(code)
        realRenameSync(source, target)
      },
      wait: ms => { waits.push(ms) },
    })
    expect(calls).toBe(3)
    expect(waits).toEqual([ATOMIC_RENAME_BASE_DELAY_MS, ATOMIC_RENAME_BASE_DELAY_MS * 2])
    expect(readFileSync(file, 'utf8')).toBe(`new-${code}`)
    expect(readdirSync(dir)).toEqual([`manifest-${code}.json`])
  })

  it('does not retry those codes off Windows, where they are real permission answers', () => {
    const file = join(dir, 'package.json')
    writeFileSync(file, 'old')
    const waits: number[] = []
    let calls = 0
    expect(() => writeFileAtomicSync(file, 'new', {
      platform: 'linux',
      rename: () => {
        calls += 1
        throw fsError('EACCES')
      },
      wait: ms => { waits.push(ms) },
    })).toThrow(/EACCES/)
    expect(calls).toBe(1)
    expect(waits).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe('old')
    expect(readdirSync(dir)).toEqual(['package.json'])
  })

  it.each(['ENOSPC', 'ENOENT', 'EISDIR'])('fails on the first %s even on Windows', (code) => {
    const file = join(dir, 'package.json')
    writeFileSync(file, 'old')
    let calls = 0
    const waits: number[] = []
    expect(() => writeFileAtomicSync(file, 'new', {
      platform: 'win32',
      rename: () => {
        calls += 1
        throw fsError(code)
      },
      wait: ms => { waits.push(ms) },
    })).toThrow(new RegExp(code))
    expect(calls).toBe(1)
    expect(waits).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe('old')
    expect(readdirSync(dir)).toEqual(['package.json'])
  })

  it('gives up after the bounded budget, keeps the old target, and removes the temp file', () => {
    const file = join(dir, 'package.json')
    writeFileSync(file, 'old')
    const waits: number[] = []
    let calls = 0
    let caught: NodeJS.ErrnoException | undefined
    try {
      writeFileAtomicSync(file, 'new', {
        platform: 'win32',
        rename: () => {
          calls += 1
          throw fsError('EPERM')
        },
        wait: ms => { waits.push(ms) },
      })
    } catch (error) {
      caught = error as NodeJS.ErrnoException
    }
    expect(caught?.code).toBe('EPERM')
    expect(calls).toBe(ATOMIC_RENAME_ATTEMPTS)
    expect(waits).toHaveLength(ATOMIC_RENAME_ATTEMPTS - 1)
    expect(waits[0]).toBe(ATOMIC_RENAME_BASE_DELAY_MS)
    expect(waits.at(-1)).toBe(ATOMIC_RENAME_MAX_DELAY_MS)
    expect(waits.every((ms, index) => ms === Math.min(ATOMIC_RENAME_BASE_DELAY_MS * (index + 1), ATOMIC_RENAME_MAX_DELAY_MS))).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('old')
    expect(readdirSync(dir)).toEqual(['package.json'])
  })
})

/**
 * Start a PowerShell child that holds `file` open with FileShare.Read (no
 * write / delete sharing) for `milliseconds`, resolving once the handle is
 * held. Rename over that file fails with EPERM until the child releases it.
 */
async function holdExclusiveReader(file: string, milliseconds: number): Promise<{ done: Promise<void> }> {
  const escaped = file.replace(/'/g, "''")
  const script = [
    `$fs = [System.IO.File]::Open('${escaped}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)`,
    "[Console]::Out.WriteLine('LOCKED')",
    `Start-Sleep -Milliseconds ${milliseconds}`,
    '$fs.Close()',
  ].join('; ')
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', chunk => { if (String(chunk).includes('LOCKED')) resolve() })
    child.on('error', reject)
    child.on('exit', code => {
      if (code !== 0) reject(new Error(`lock helper exited with ${code}: ${stderr}`))
    })
  })
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', code => { if (code === 0) resolve(); else reject(new Error(`lock helper exited with ${code}: ${stderr}`)) })
  })
  return { done }
}

describe('profile manifest writers under a real Windows file lock (#1455)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dshm-atomic-lock-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function writeManifest(bundles: string[]): string {
    const file = join(dir, 'package.json')
    writeFileSync(file, `${JSON.stringify({ name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles } } }, null, 2)}\n`)
    return file
  }

  it.runIf(process.platform === 'win32')('addProfileBundle writes through a transient EPERM lock', async () => {
    const file = writeManifest(['@deepseek-ai/dsh-base', 'dshmarket'])
    const lock = await holdExclusiveReader(file, 1000)
    try {
      expect(addProfileBundle(dir, 'dsh-postgres-backends')).toBe(true)
    } finally {
      await lock.done
    }
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as { dsh: { profile: { bundles: string[] } } }
    expect(manifest.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', 'dshmarket', 'dsh-postgres-backends'])
    expect(readdirSync(dir)).toEqual(['package.json'])
  }, 20000)

  it.runIf(process.platform === 'win32')('applyBundleOrder succeeds through a transient EPERM lock', async () => {
    const file = writeManifest(['@deepseek-ai/dsh-base', 'alpha', 'beta'])
    const lock = await holdExclusiveReader(file, 1000)
    let result: ReturnType<typeof applyBundleOrder> | undefined
    try {
      result = applyBundleOrder(dir, ['beta', 'alpha'])
    } finally {
      await lock.done
    }
    expect(result).toEqual({ ok: true, bundles: ['@deepseek-ai/dsh-base', 'beta', 'alpha'] })
    expect(readdirSync(dir)).toEqual(['package.json'])
  }, 20000)
})
