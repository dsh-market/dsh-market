/**
 * The switches an administrator's policy turned OFF, as the page last heard
 * them from the server (the catalog response carries them).
 *
 * Module state rather than context: the image gate and the comment button sit
 * in functions far from any component that could receive a prop, and the value
 * is only ever replaced as a whole when a catalog arrives. The default — both
 * allowed — is what everyone with no policy has, so nothing changes for them.
 *
 * The server owns the rules; this only lets the page stop asking for things
 * it was told it may not have.
 */

import { useSyncExternalStore } from 'react'

export interface OrgPolicy {
  /** false: no image from another origin (screenshots, avatars, icons, README images). */
  externalImages: boolean
  /** false: no comment threads. */
  comments: boolean
  /** false: hide the sponsor bar/popover and stop pinning sponsor plugins in Recently added. */
  sponsors: boolean
  /** false: suppress market self-update offers. */
  selfUpdate: boolean
  /** Custom URL for "Submit a plugin", false to hide it, or null for the default link. */
  submitUrl: string | false | null
}

export interface WireOrgPolicy {
  externalImages?: unknown
  comments?: unknown
  sponsors?: unknown
  selfUpdate?: unknown
  submitUrl?: unknown
}

const OPEN: OrgPolicy = {
  externalImages: true,
  comments: true,
  sponsors: true,
  selfUpdate: true,
  submitUrl: null,
}
let current: OrgPolicy = OPEN
const listeners = new Set<() => void>()

function parseSubmitUrl(raw: unknown): string | false | null {
  if (raw === false) return false
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null
  } catch {
    return null
  }
}

function samePolicy(a: OrgPolicy, b: OrgPolicy): boolean {
  return a.externalImages === b.externalImages
    && a.comments === b.comments
    && a.sponsors === b.sponsors
    && a.selfUpdate === b.selfUpdate
    && a.submitUrl === b.submitUrl
}

/** Replace the policy with what the server sent (`undefined`/absent = no restrictions). */
export function setOrgPolicy(sent: WireOrgPolicy | null | undefined): void {
  const next: OrgPolicy = sent === null || sent === undefined
    ? OPEN
    : {
        externalImages: sent.externalImages !== false,
        comments: sent.comments !== false,
        sponsors: sent.sponsors !== false,
        selfUpdate: sent.selfUpdate !== false,
        submitUrl: parseSubmitUrl(sent.submitUrl),
      }
  if (samePolicy(current, next)) return
  current = next
  for (const listener of listeners) listener()
}

export function orgPolicy(): OrgPolicy {
  return current
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Reactive read of the current policy so header/sponsor surfaces update when status or catalog arrives. */
export function useOrgPolicy(): OrgPolicy {
  return useSyncExternalStore(subscribe, orgPolicy, orgPolicy)
}

/** Whether an image URL may be loaded under the policy: any, or only the page's own origin. */
export function imageAllowed(url: string): boolean {
  if (current.externalImages) return true
  try {
    const base = typeof location === 'undefined' ? 'http://localhost/' : location.href
    const parsed = new URL(url, base)
    if (parsed.protocol === 'file:' || parsed.protocol === 'data:') return true
    return typeof location !== 'undefined' && parsed.origin === location.origin
  } catch {
    return false
  }
}
