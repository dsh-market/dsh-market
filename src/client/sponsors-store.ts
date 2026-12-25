/**
 * Client-side reactive sponsor store (Spec v1.0 §3.4, §7.2, §7.3, §7.4).
 *
 * Mirrors `org-policy.ts`'s `useSyncExternalStore` pattern:
 * - Tracks monotonic `latest` (by `revision`) and per-slot `applied` snapshots
 *   (`bar` for the header/popover, `strip` for "Recently added").
 * - Monotonic revision guard: `R' <= latest.revision` is ignored.
 * - Same-hash short-circuit: `R' > latest.revision` with identical `hash`
 *   advances `latest.revision` without notifying subscribers or re-rendering.
 * - Different-hash transition (including rollbacks): updates `latest` and marks
 *   affected slots `pending` so surfaces only swap at safe moments.
 * - `ready` starts `false` until the first catalog response settles, preventing
 *   a first-paint sponsor flash for enterprise users with `policy.sponsors=false`.
 */

import { useSyncExternalStore } from 'react'
import { SPONSORS, SPONSORS_PINNED, SPONSORS_REVISION, type GeneratedSponsor } from './sponsors.generated.ts'

export type ClientSponsor = GeneratedSponsor

export interface SponsorsSnapshot {
  revision: number
  hash: string
  list: readonly ClientSponsor[]
  pinned: readonly string[]
}

export interface WireSponsorsPayload {
  revision?: unknown
  hash?: unknown
  list?: unknown
  pinned?: unknown
}

export type SponsorSlot = 'bar' | 'strip'

export interface SponsorsStoreState {
  latest: SponsorsSnapshot
  applied: Record<SponsorSlot, SponsorsSnapshot>
  pending: Record<SponsorSlot, boolean>
  ready: boolean
}

/**
 * Exact epoch ms when a sponsor's `until` date ("YYYY-MM-DD") expires:
 * 23:59:59.999 Asia/Shanghai (exclusive bound = next day 00:00+08:00 = 16:00:00Z).
 */
export function sponsorEndsAt(until: string): number {
  return Date.parse(`${until}T00:00:00+08:00`) + 86_400_000
}

/** Whether a sponsor with `until` is active at `now` (epoch ms). */
export function isSponsorActive(until: string | null, now = Date.now()): boolean {
  if (until === null) return true
  const end = sponsorEndsAt(until)
  return !Number.isNaN(end) && now < end
}

const BUILTIN_SNAPSHOT: SponsorsSnapshot = {
  revision: SPONSORS_REVISION,
  hash: `builtin:${String(SPONSORS_REVISION)}`,
  list: SPONSORS,
  pinned: SPONSORS_PINNED,
}

function initialState(): SponsorsStoreState {
  return {
    latest: BUILTIN_SNAPSHOT,
    applied: { bar: BUILTIN_SNAPSHOT, strip: BUILTIN_SNAPSHOT },
    pending: { bar: false, strip: false },
    ready: false,
  }
}

let current: SponsorsStoreState = initialState()
let hasServerRevision = false
let applyOnNextInitial = true
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function isStringRecord(value: unknown): value is Record<'zh' | 'en', string> & Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (typeof rec.zh !== 'string' || typeof rec.en !== 'string') return false
  for (const entry of Object.values(rec)) {
    if (typeof entry !== 'string') return false
  }
  return true
}

function parseWireSponsor(raw: unknown): ClientSponsor | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || r.id === '') return null
  if (!isStringRecord(r.name) || !isStringRecord(r.scope)) return null
  if (typeof r.url !== 'string' || typeof r.pluginUrl !== 'string') return null
  if (!Array.isArray(r.plugins) || !r.plugins.every(p => typeof p === 'string')) return null
  const mark = typeof r.mark === 'string' ? r.mark : (typeof r.logo === 'string' ? r.logo : null)
  if (mark === null) return null
  if (r.until !== null && typeof r.until !== 'string') return null
  return {
    id: r.id,
    name: r.name,
    scope: r.scope,
    url: r.url,
    pluginUrl: r.pluginUrl,
    plugins: [...r.plugins],
    mark,
    logo: mark,
    ...(typeof r.markDark === 'string' ? { markDark: r.markDark } : {}),
    ...(typeof r.markWidth === 'number' ? { markWidth: r.markWidth } : {}),
    ...(typeof r.pluginLogo === 'string' ? { pluginLogo: r.pluginLogo } : {}),
    until: r.until,
  }
}

function parseWirePayload(wire: WireSponsorsPayload | null | undefined): SponsorsSnapshot | null {
  if (wire === null || wire === undefined || typeof wire !== 'object') return null
  if (typeof wire.revision !== 'number' || !Number.isInteger(wire.revision) || wire.revision < 1) return null
  if (typeof wire.hash !== 'string' || wire.hash === '') return null
  if (!Array.isArray(wire.list)) return null
  const list: ClientSponsor[] = []
  for (const item of wire.list) {
    const parsed = parseWireSponsor(item)
    if (parsed === null) return null
    list.push(parsed)
  }
  const pinned: string[] = Array.isArray(wire.pinned)
    ? wire.pinned.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    : []
  return { revision: wire.revision, hash: wire.hash, list, pinned }
}

export interface ReceiveSponsorsOptions {
  /**
   * True for the first server payload on page load (before slots have been
   * rendered to the user), so both `bar` and `strip` adopt it immediately.
   */
  initial?: boolean
}

/**
 * Ingest a server-resolved sponsors snapshot.
 *
 * - `revision < latest.revision` (once server-initialized): ignored (monotonic
 *   anti-rollback floor).
 * - `revision >= latest.revision` with same `hash`: if `revision` increased,
 *   updates `latest.revision` silently without notifying subscribers or
 *   triggering re-renders.
 * - `revision >= latest.revision` with different `hash` (including a same-
 *   revision transition when `canary.until` expires): updates `latest` and
 *   marks slots whose applied hash differs as `pending` (or clears `pending`
 *   if a rollback matches what is still applied on screen).
 */
export function receiveSponsors(
  wire: WireSponsorsPayload | null | undefined,
  options: ReceiveSponsorsOptions = {},
): boolean {
  const next = parseWirePayload(wire)
  if (next === null) return false

  if (options.initial === true && (!hasServerRevision || applyOnNextInitial)) {
    if (hasServerRevision && next.revision < current.latest.revision) {
      return false
    }
    const unchanged = hasServerRevision
      && next.hash === current.latest.hash
      && next.hash === current.applied.bar.hash
      && next.hash === current.applied.strip.hash
      && !current.pending.bar
      && !current.pending.strip
      && current.ready
    hasServerRevision = true
    applyOnNextInitial = false
    if (unchanged) {
      if (next.revision > current.latest.revision) {
        current.latest = { ...current.latest, revision: next.revision }
      }
      return false
    }
    current = {
      latest: next,
      applied: { bar: next, strip: next },
      pending: { bar: false, strip: false },
      ready: true,
    }
    emit()
    return true
  }

  if (hasServerRevision && next.revision < current.latest.revision) {
    return false
  }

  if (hasServerRevision && next.hash === current.latest.hash) {
    // Advance the monotonic floor in place without changing snapshot identity
    // or notifying subscribers so components do not re-render.
    if (next.revision > current.latest.revision) {
      current.latest = { ...current.latest, revision: next.revision }
    }
    return false
  }

  hasServerRevision = true
  current = {
    latest: next,
    applied: current.applied,
    pending: {
      bar: next.hash !== current.applied.bar.hash,
      strip: next.hash !== current.applied.strip.hash,
    },
    ready: true,
  }
  emit()
  return true
}

/**
 * Arm immediate slot adoption for the next market open (called when the market
 * panel unmounts, so closing and reopening applies the newly fetched page-0
 * sponsor list right away without hot-swapping an already-open view).
 */
export function armSponsorsApplyOnNextOpen(): void {
  applyOnNextInitial = true
}

/** Disarm one-shot initial adoption (e.g. when pending slots were already applied on mount). */
export function disarmSponsorsApplyOnNextOpen(): void {
  applyOnNextInitial = false
}

/** Commit `latest` into a specific display slot at a safe moment. */
export function applySponsorSlot(slot: SponsorSlot): boolean {
  const target = current.latest
  if (current.applied[slot].hash === target.hash && !current.pending[slot]) return false
  current = {
    ...current,
    applied: { ...current.applied, [slot]: target },
    pending: { ...current.pending, [slot]: false },
  }
  emit()
  return true
}

/** Mark the sponsor bar ready after the first catalog request finishes (even if it carried no sponsors field or errored). */
export function markSponsorsReady(): void {
  if (current.ready) return
  current = { ...current, ready: true }
  emit()
}

export function getSponsorsState(): SponsorsStoreState {
  return current
}

export function getAppliedSponsors(slot: SponsorSlot): SponsorsSnapshot {
  return current.applied[slot]
}

export function getLatestSponsors(): SponsorsSnapshot {
  return current.latest
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useSponsorsStore(): SponsorsStoreState {
  return useSyncExternalStore(subscribe, getSponsorsState, getSponsorsState)
}

/** Reset module state between tests. */
export function resetSponsorsStore(): void {
  hasServerRevision = false
  applyOnNextInitial = true
  current = initialState()
  emit()
}
