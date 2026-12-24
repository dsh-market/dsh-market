import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AUTO_UPDATE_RETRY_BASE_MS, automaticUpdateCandidates, createAutoUpdateCoordinator, type AutoUpdateCandidate } from '../src/auto-update.ts'
import type { UpdateStatus } from '../src/updates.ts'

const quiet = { disabled: [] as string[], blocked: [] as string[], updateExempt: [] as string[] }
const status = (overrides: Partial<UpdateStatus> = {}): UpdateStatus => ({
  kind: 'npm', version: '1.0.0', current: '1.0.0', latest: '2.0.0', updateAvailable: true, ...overrides,
})

let dir: string
let stateFile: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dshm-auto-update-'))
  stateFile = join(dir, 'state.json')
})
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })

function coordinator(run: (candidate: AutoUpdateCandidate) => Promise<{ status: number; payload: unknown }>, options: { enabled?: boolean; now?: () => number; boot?: string } = {}) {
  return createAutoUpdateCoordinator({ enabled: options.enabled ?? true, stateFile, quiet: () => quiet, run, ...(options.now === undefined ? {} : { now: options.now }), ...(options.boot === undefined ? {} : { boot: options.boot }) })
}
const flush = async (): Promise<void> => { await new Promise(resolve => setImmediate(resolve)) }

describe('automatic update selection', () => {
  it('requires a complete npm offer with an exact pin', () => {
    expect(automaticUpdateCandidates({
      widget: status(), prerelease: status({ latest: '2.0.0-beta.1' }), git: status({ kind: 'github' }),
      linked: status({ kind: 'linked' }), generation: status({ kind: 'generation' }), plain: status({ notAPlugin: true }),
      restoring: status({ restoreRequired: true }), moving: status({ sourceMigration: { kind: 'npm-rename', from: 'old', target: 'new', repo: 'a/b' } as never }),
      held: status({ heldUpdate: { latest: '3.0.0', until: '2026-01-01' } }), blocked: status({ profileBlocked: { name: 'other', version: '1.0', readyAt: null } }),
      host: status({ hostUpdateBlocked: { version: '2.0.0', requirement: '>=2', hostVersion: '1' } }), sideways: status({ channelSwitch: '2.0.0' }),
      stale: status({ checkFailed: true }), checked: status({ checkError: 'unavailable' }), current: status({ updateAvailable: false }),
    }, quiet)).toEqual([{ name: 'widget', from: '1.0.0', to: '2.0.0', pin: { compatVersion: '2.0.0' } }])
  })

  it('prefers a compatible target and respects persistent quiet lists and self-update exclusion', () => {
    expect(automaticUpdateCandidates({
      widget: status({ eligibleVersion: '2.0.0', compatibleVersion: '1.9.0' }),
      'dsh-market': status(), 'dshmarket': status(), off: status(), hidden: status(), exempt: status(),
    }, { disabled: ['off'], blocked: ['hidden'], updateExempt: ['exempt'] })).toEqual([
      { name: 'widget', from: '1.0.0', to: '1.9.0', pin: { compatVersion: '1.9.0' } },
    ])
  })
})

describe('automatic update coordinator', () => {
  it('is silent unless enabled and runs at most one pinned offer per scheduled check', async () => {
    const run = vi.fn(async () => ({ status: 200, payload: { ok: true } }))
    const disabled = coordinator(run, { enabled: false })
    disabled.onScheduledCheck({ a: status(), b: status() })
    await flush()
    expect(run).not.toHaveBeenCalled()
    disabled.setEnabled(true)
    disabled.onScheduledCheck({ b: status(), a: status() })
    disabled.onScheduledCheck({ b: status(), a: status() })
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0]?.[0]).toMatchObject({ name: 'a', pin: { compatVersion: '2.0.0' } })
    expect(disabled.snapshot().lastOutcome).toMatchObject({ name: 'a', status: 'installed' })
    disabled.dispose()
  })

  it('treats a successful update that leaves the old host module running as pending restart', async () => {
    const run = vi.fn(async () => ({
      status: 200,
      payload: { ok: true, activation: { widget: { state: 'restart', hot: false } } },
    }))
    const c = coordinator(run, { boot: 'boot-1' })
    c.onScheduledCheck({ widget: status() })
    await flush()
    expect(c.snapshot()).toMatchObject({ running: false, pendingRestart: true, retryAt: null, lastOutcome: { status: 'restart-required' } })
    c.onScheduledCheck({ widget: status() })
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    c.dispose()
    const restarted = coordinator(run, { boot: 'boot-2' })
    expect(restarted.snapshot()).toMatchObject({ pendingRestart: false, lastOutcome: { status: 'installed' } })
    restarted.dispose()
  })

  it('persists exponential backoff across restart and only retries when due', async () => {
    let now = 1_000_000
    const run = vi.fn(async () => ({ status: 502, payload: { ok: false } }))
    const first = coordinator(run, { now: () => now })
    first.onScheduledCheck({ widget: status() })
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    expect(first.snapshot().lastOutcome?.status).toBe('failed')
    first.onScheduledCheck({ widget: status() })
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    expect(first.snapshot().retryAt).toBe(now + AUTO_UPDATE_RETRY_BASE_MS)
    first.dispose()
    const reopened = coordinator(run, { now: () => now })
    reopened.onScheduledCheck({ widget: status() })
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    now += AUTO_UPDATE_RETRY_BASE_MS
    reopened.onScheduledCheck({ widget: status() })
    await flush()
    expect(run).toHaveBeenCalledTimes(2)
    reopened.dispose()
  })

  it('clears the target backoff after success or a changed/removed offer', async () => {
    let now = 5_000_000
    const run = vi.fn(async () => ({ status: 502, payload: { ok: false } }))
    const c = coordinator(run, { now: () => now })
    c.onScheduledCheck({ widget: status() })
    await flush()
    c.onScheduledCheck({ widget: status({ latest: '3.0.0' }) })
    await flush()
    expect(run.mock.calls[1]?.[0]).toMatchObject({ to: '3.0.0' })
    c.dispose()
  })

  it('defers without backoff while another operation or an agent holds the profile', async () => {
    let now = 50_000
    const run = vi.fn()
      .mockResolvedValueOnce({ status: 409, payload: { busy: true } })
      .mockResolvedValueOnce({ status: 409, payload: { agentsBusy: true } })
      .mockResolvedValueOnce({ status: 200, payload: { ok: true } })
    const c = coordinator(run, { now: () => now })
    c.onScheduledCheck({ widget: status() })
    await flush()
    expect(c.snapshot()).toMatchObject({ running: false, retryAt: null })
    expect(c.snapshot().lastOutcome?.status).toBe('deferred')
    c.onScheduledCheck({ widget: status() })
    await flush()
    expect(c.snapshot().lastOutcome?.status).toBe('deferred')
    c.onScheduledCheck({ widget: status() })
    await flush()
    expect(run).toHaveBeenCalledTimes(3)
    expect(c.snapshot().lastOutcome?.status).toBe('installed')
    c.dispose()
  })

  it('single-flights a slow update and stops after a restart requirement until a new process', async () => {
    let release!: () => void
    const run = vi.fn(async () => {
      await new Promise<void>(resolve => { release = resolve })
      return { status: 409, payload: { ok: false, failureCode: 'RESTART_REQUIRED' } }
    })
    const now = () => 1000
    const c = coordinator(run, { now, boot: 'first-boot' })
    c.onScheduledCheck({ a: status(), b: status() })
    await flush()
    expect(c.snapshot().running).toBe(true)
    c.onScheduledCheck({ a: status(), b: status() })
    expect(run).toHaveBeenCalledTimes(1)
    release()
    await flush()
    expect(c.snapshot()).toMatchObject({ running: false, pendingRestart: true })
    expect(c.snapshot().lastOutcome?.status).toBe('restart-required')
    c.onScheduledCheck({ a: status(), b: status() })
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    c.dispose()
    const remounted = coordinator(run, { now, boot: 'first-boot' })
    expect(remounted.snapshot()).toMatchObject({ pendingRestart: true, lastOutcome: { status: 'restart-required' } })
    remounted.dispose()
    const restarted = coordinator(run, { now, boot: 'next-boot' })
    expect(restarted.snapshot()).toMatchObject({ pendingRestart: false, lastOutcome: { status: 'installed' } })
    restarted.dispose()
  })

  it('does not chase a stale target and records a normal retry delay', async () => {
    const now = () => 100
    const run = vi.fn(async () => ({ status: 409, payload: { staleTarget: true, error: 'changed' } }))
    const c = coordinator(run, { now })
    c.onScheduledCheck({ widget: status() })
    await flush()
    expect(c.snapshot().lastOutcome?.status).toBe('stale')
    expect(c.snapshot().retryAt).toBe(100 + AUTO_UPDATE_RETRY_BASE_MS)
    c.dispose()
  })

  it.each(['RESTART_REQUIRED', 'PROFILE_RELEASE_BLOCKED'])('holds automatic updates after the route refuses with %s', async failureCode => {
    const run = vi.fn(async () => ({ status: 502, payload: { ok: false, failureCode } }))
    const c = coordinator(run, { boot: 'boot-1' })
    c.onScheduledCheck({ widget: status() })
    await flush()
    expect(c.snapshot()).toMatchObject({ pendingRestart: true, retryAt: null, lastOutcome: { status: 'restart-required' } })
    c.onScheduledCheck({ widget: status() })
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    c.dispose()
  })
})
