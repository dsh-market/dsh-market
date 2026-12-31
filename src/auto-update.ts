/** Opt-in, single-flight updates on a successful background check. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isExactReleaseVersion, isStableReleaseVersion } from './release-candidates.ts'
import type { UpdateStatus } from './updates.ts'

export const AUTO_UPDATE_RETRY_BASE_MS = 6 * 60 * 60_000
export const AUTO_UPDATE_RETRY_MAX_MS = 72 * 60 * 60_000

const SELF_NAMES = new Set(['dshmarket', 'dsh-market'])

export interface AutoUpdateOutcome {
  at: number
  name: string
  from: string | null
  to: string
  status: 'installed' | 'restart-required' | 'failed' | 'deferred' | 'stale'
}

export interface AutoUpdateSnapshot {
  enabled: boolean
  running: boolean
  pendingRestart: boolean
  lastOutcome: AutoUpdateOutcome | null
  retryAt: number | null
}

export interface AutoUpdateCandidate {
  name: string
  from: string | null
  to: string
  /** Only one of these is sent. Never resolve latest again in the update route. */
  pin: { compatVersion: string } | { eligibleVersion: string }
}

interface StoredRetry {
  target: string
  failures: number
  retryAt: number
}

interface StoredState {
  version: 1
  retries: Record<string, StoredRetry>
  lastOutcome: AutoUpdateOutcome | null
  restartBoot: string | null
}

export type AutoUpdateQuiet = { disabled: string[]; blocked: string[]; updateExempt: string[] }

function validOutcome(value: unknown): value is AutoUpdateOutcome {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Partial<AutoUpdateOutcome>
  return typeof item.at === 'number' && Number.isFinite(item.at)
    && typeof item.name === 'string' && item.name !== ''
    && (item.from === null || typeof item.from === 'string')
    && typeof item.to === 'string' && item.to !== ''
    && ['installed', 'restart-required', 'failed', 'deferred', 'stale'].includes(String(item.status))
}

function validStored(value: unknown): StoredState {
  const empty: StoredState = { version: 1, retries: {}, lastOutcome: null, restartBoot: null }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return empty
  const record = value as { retries?: unknown; lastOutcome?: unknown; restartBoot?: unknown }
  const retries: Record<string, StoredRetry> = {}
  if (record.retries !== null && typeof record.retries === 'object' && !Array.isArray(record.retries)) {
    for (const [name, raw] of Object.entries(record.retries)) {
      if (name === '' || raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const entry = raw as Partial<StoredRetry>
      if (typeof entry.target === 'string' && entry.target !== ''
        && typeof entry.failures === 'number' && Number.isInteger(entry.failures) && entry.failures > 0
        && typeof entry.retryAt === 'number' && Number.isFinite(entry.retryAt)) {
        retries[name] = { target: entry.target, failures: entry.failures, retryAt: entry.retryAt }
      }
    }
  }
  return { version: 1, retries, lastOutcome: validOutcome(record.lastOutcome) ? record.lastOutcome : null, restartBoot: typeof record.restartBoot === 'string' ? record.restartBoot : null }
}

/**
 * Apply the same conservative filters to every offered update. A missing
 * exact target, a source change, or a host decision is a reason to leave the
 * row for the user, never a reason to let the installer re-resolve latest.
 */
export function automaticUpdateCandidates(
  updates: Readonly<Record<string, UpdateStatus>>,
  quiet: AutoUpdateQuiet,
): AutoUpdateCandidate[] {
  const excluded = new Set([...quiet.disabled, ...quiet.blocked, ...quiet.updateExempt, ...SELF_NAMES])
  const result: AutoUpdateCandidate[] = []
  for (const [name, status] of Object.entries(updates)) {
    if (excluded.has(name) || status.kind !== 'npm' || status.updateAvailable !== true) continue
    if (status.checkFailed === true || status.checkError !== undefined || status.notAPlugin === true
      || status.restoreRequired === true || status.sourceMigration !== undefined
      || status.heldUpdate !== undefined || status.profileBlocked !== undefined
      || status.hostUpdateBlocked !== undefined || status.channelSwitch !== undefined) continue
    let pin: AutoUpdateCandidate['pin']
    let to: string
    if (isExactReleaseVersion(status.compatibleVersion)) {
      pin = { compatVersion: status.compatibleVersion }
      to = status.compatibleVersion
    } else if (isStableReleaseVersion(status.eligibleVersion)) {
      pin = { eligibleVersion: status.eligibleVersion }
      to = status.eligibleVersion
    } else if (isStableReleaseVersion(status.latest)) {
      // Without a desktop mature-version token, the existing route pins the
      // exact npm release through compatVersion. eligibleVersion is advisory
      // there and would let the installer resolve `latest` again.
      pin = { compatVersion: status.latest }
      to = status.latest
    } else continue
    result.push({ name, from: status.version ?? status.current ?? null, to, pin })
  }
  return result.sort((a, b) => a.name.localeCompare(b.name))
}

export interface AutoUpdateCoordinator {
  snapshot(): AutoUpdateSnapshot
  setEnabled(enabled: boolean): void
  onScheduledCheck(updates: Readonly<Record<string, UpdateStatus>>): void
  dispose(): void
}

interface AutoUpdateDependencies {
  enabled: boolean
  stateFile: string
  /** Identifies one process boot so a hot remount cannot clear a restart hold. */
  boot?: string
  quiet(): AutoUpdateQuiet
  now?: () => number
  run(candidate: AutoUpdateCandidate): Promise<{ status: number; payload: unknown }>
  onError?(error: unknown): void
}

function readStored(path: string): StoredState {
  try {
    return validStored(JSON.parse(readFileSync(path, 'utf8')) as unknown)
  } catch {
    return { version: 1, retries: {}, lastOutcome: null, restartBoot: null }
  }
}

function writeStored(path: string, value: StoredState): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = path + '.' + process.pid + '.tmp'
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 })
    renameSync(temporary, path)
  } catch {
    // Backoff is a refinement. A profile on a read-only filesystem can still
    // update manually; it must not lose the feature or crash the host.
  }
}

/** One coordinator per mounted market. No timer of its own: it only follows a successful scheduled check. */
export function createAutoUpdateCoordinator(deps: AutoUpdateDependencies): AutoUpdateCoordinator {
  const now = deps.now ?? Date.now
  const boot = deps.boot ?? 'boot'
  let enabled = deps.enabled
  let running = false
  let disposed = false
  let stored = readStored(deps.stateFile)
  let pendingRestart = stored.restartBoot === boot
  // A restart is what a previous boot's restart-required outcome was waiting for.
  if (!pendingRestart) {
    if (stored.lastOutcome?.status === 'restart-required') {
      stored.lastOutcome = { ...stored.lastOutcome, status: 'installed' }
    }
    if (stored.restartBoot !== null) {
      stored.restartBoot = null
      writeStored(deps.stateFile, stored)
    }
  }

  const save = (): void => { writeStored(deps.stateFile, stored) }
  const remember = (outcome: AutoUpdateOutcome): void => {
    stored.lastOutcome = outcome
    save()
  }
  const backOff = (candidate: AutoUpdateCandidate, at: number): number => {
    const previous = stored.retries[candidate.name]
    const failures = (previous !== undefined && previous.target === candidate.to ? previous.failures : 0) + 1
    const retryAt = at + Math.min(AUTO_UPDATE_RETRY_MAX_MS, AUTO_UPDATE_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 8))
    stored.retries[candidate.name] = { target: candidate.to, failures, retryAt }
    save()
    return retryAt
  }

  const runOne = async (candidate: AutoUpdateCandidate): Promise<void> => {
    let result: { status: number; payload: unknown }
    try {
      result = await deps.run(candidate)
    } catch (error) {
      deps.onError?.(error)
      if (disposed) return
      backOff(candidate, now())
      remember({ at: now(), name: candidate.name, from: candidate.from, to: candidate.to, status: 'failed' })
      return
    }
    if (disposed) return
    const at = now()
    const body = result.payload !== null && typeof result.payload === 'object' && !Array.isArray(result.payload)
      ? result.payload as Record<string, unknown> : {}
    const outcome = (status: AutoUpdateOutcome['status']): void => {
      remember({ at, name: candidate.name, from: candidate.from, to: candidate.to, status })
    }
    if (result.status === 409 && (body.busy === true || body.agentsBusy === true)) {
      // Someone else is using the profile. Do not poll or reserve the lock;
      // the ordinary background schedule is the only retry source.
      outcome('deferred')
      return
    }
    if (body.failureCode === 'RESTART_REQUIRED' || body.failureCode === 'PROFILE_RELEASE_BLOCKED') {
      pendingRestart = true
      stored.restartBoot = boot
      delete stored.retries[candidate.name]
      save()
      outcome('restart-required')
      return
    }
    if (result.status >= 200 && result.status < 300 && body.ok === true) {
      delete stored.retries[candidate.name]
      const activations = body.activation !== null && typeof body.activation === 'object' && !Array.isArray(body.activation)
        ? body.activation as Record<string, unknown> : undefined
      const activation = activations?.[candidate.name]
      const state = activation !== null && typeof activation === 'object'
        ? (activation as { state?: unknown }).state : undefined
      if (state === 'restart') {
        // A successful install can leave the previous host module running.
        // The response then reports `restart`, without a failure code. Keep
        // this updated version pending until the host actually restarts so a
        // later timer does not treat it as a fresh, unapplied offer.
        pendingRestart = true
        stored.restartBoot = boot
        outcome('restart-required')
        return
      }
      outcome('installed')
      return
    }
    if (result.status === 409 && body.staleTarget === true) {
      backOff(candidate, at)
      outcome('stale')
      return
    }
    backOff(candidate, at)
    outcome('failed')
  }

  return {
    snapshot: () => {
      const at = now()
      let retryAt: number | null = null
      for (const retry of Object.values(stored.retries)) {
        if (retry.retryAt <= at) continue
        if (retryAt === null || retry.retryAt < retryAt) retryAt = retry.retryAt
      }
      return { enabled, running, pendingRestart, lastOutcome: stored.lastOutcome, retryAt }
    },
    setEnabled: value => { enabled = value },
    onScheduledCheck: updates => {
      if (disposed || !enabled || running || pendingRestart) return
      const candidates = automaticUpdateCandidates(updates, deps.quiet())
      const byName = new Map(candidates.map(candidate => [candidate.name, candidate]))
      let pruned = false
      for (const name of Object.keys(stored.retries)) {
        if (byName.get(name)?.to !== stored.retries[name]!.target) {
          delete stored.retries[name]
          pruned = true
        }
      }
      const previousOutcome = stored.lastOutcome
      if (previousOutcome !== null && (previousOutcome.status === 'failed' || previousOutcome.status === 'stale' || previousOutcome.status === 'deferred')
        && byName.get(previousOutcome.name)?.to !== previousOutcome.to) {
        // The user updated it by hand, changed sources, or removed it since.
        stored.lastOutcome = null
        pruned = true
      }
      if (pruned) save()
      const at = now()
      const candidate = candidates.find(item => {
        const retry = stored.retries[item.name]
        return retry === undefined || retry.retryAt <= at
      })
      if (candidate === undefined) return
      running = true
      void runOne(candidate).finally(() => { running = false })
    },
    dispose: () => { disposed = true },
  }
}
