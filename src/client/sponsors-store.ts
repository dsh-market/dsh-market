/**
 * Client-side reactive sponsor store (Spec v1.0 §3.4, §7.1-§7.4).
 *
 * Mirrors `org-policy.ts`'s `useSyncExternalStore` pattern:
 * - Tracks monotonic `latest` (by `revision`) and per-slot `applied` snapshots
 *   (`bar` for the header/popover, `strip` for "Recently added").
 * - Monotonic revision guard: strictly older `revision < latest.revision` is
 *   ignored; `revision >= latest.revision` with identical `hash` advances
 *   `latest.revision` silently without notifying subscribers or re-rendering;
 *   `revision >= latest.revision` with different `hash` (including `canary.until`
 *   expiry on the same revision) updates `latest` and marks affected slots `pending`.
 * - Phase 2: triggers one silent late follow-up (`GET /dsh-market/sponsors?after=&have=`)
 *   when page 0 carries `pending: true`, or when returning to Discover / tab
 *   visibility after >= 30 minutes.
 * - `ready` starts `false` until the first catalog response settles, preventing
 *   a first-paint sponsor flash for enterprise users with `policy.sponsors=false`.
 */

import { useSyncExternalStore } from 'react'
import { api } from './market-data.ts'
import { orgPolicy } from './org-policy.ts'
import { SPONSORS, SPONSORS_PINNED, SPONSORS_REVISION, type GeneratedSponsor } from './sponsors.generated.ts'

export const SPONSORS_RECHECK_CLIENT_MS = 30 * 60 * 1000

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
  pending?: unknown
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
let lastCheckedAt = 0
let inflightLateCheck: Promise<boolean> | null = null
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

/** Record that the client just synced sponsors with the host (page 0 or late check). */
export function noteSponsorsChecked(now = Date.now()): void {
  lastCheckedAt = now
}

export function getLastSponsorsCheckedAt(): number {
  return lastCheckedAt
}

export interface LateSponsorsFetchOptions {
  /** Bypass the 30-minute client throttle (used when page 0 returned `pending: true`). */
  force?: boolean
  now?: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

/**
 * Phase 2 (§7.1): send one silent `GET /dsh-market/sponsors?after=<rev>&have=<hash>`
 * follow-up. Returns `true` if a new sponsor list was ingested; failures and
 * 204 responses are completely silent and never retried.
 */
export async function fetchLateSponsorsUpdate(options: LateSponsorsFetchOptions = {}): Promise<boolean> {
  if (!orgPolicy().sponsors) return false
  const now = options.now ?? Date.now()
  if (options.force !== true && lastCheckedAt > 0 && now - lastCheckedAt < SPONSORS_RECHECK_CLIENT_MS) {
    return false
  }
  if (inflightLateCheck !== null) return inflightLateCheck

  const fetchFn = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)
  if (fetchFn === undefined) return false

  const query = new URLSearchParams({
    after: String(current.latest.revision),
    have: current.latest.hash,
  })
  const url = `${api('/dsh-market/sponsors')}?${query.toString()}`
  // Stamp the throttle timestamp on dispatch so a failed check does not retry
  // immediately on every tab switch or visibility change (§7.1).
  lastCheckedAt = now

  const run = async (): Promise<boolean> => {
    try {
      const response = await fetchFn(url, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (response.status === 204) {
        return false
      }
      if (!response.ok) return false
      const body = await response.json() as WireSponsorsPayload
      return receiveSponsors(body)
    } catch {
      // Silent failure, no retries (§7.1).
      return false
    }
  }

  inflightLateCheck = run().finally(() => { inflightLateCheck = null })
  return inflightLateCheck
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
  lastCheckedAt = 0
  inflightLateCheck = null
  current = initialState()
  emit()
}
