/**
 * A sponsor's own plugins, pinned at the front of "Recently added" and
 * marked as sponsored for as long as the sponsorship runs (sponsors.json
 * `plugins`: npm names or repository URLs, in sponsor order), followed by
 * data-driven `pinned` entries (e.g. TokenBank).
 */
import type { RegistryPlugin } from './market-data.ts'
import { orgPolicy } from './org-policy.ts'
import { SPONSORS_PINNED } from './sponsors.generated.ts'
import {
  getAppliedSponsors,
  getLatestSponsors,
  isSponsorActive,
  type ClientSponsor,
} from './sponsors-store.ts'

const keyOf = (value: string): string => value.trim().toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '')

/** Data-driven extra pinned recent plugins from sponsors.json (`pinned`). */
export const PINNED_RECENT_PLUGINS: readonly string[] = SPONSORS_PINNED

type Sponsor = ClientSponsor
const active = (sponsors: readonly Sponsor[], now = Date.now()): Sponsor[] =>
  sponsors.filter(sponsor => isSponsorActive(sponsor.until, now))

function matchPluginInList(plugin: RegistryPlugin, sponsors: readonly Sponsor[], now = Date.now()): Sponsor | undefined {
  const names = [plugin.npm, plugin.url]
    .filter((value): value is string => typeof value === 'string' && value !== '')
    .map(keyOf)
  return active(sponsors, now).find(sponsor => sponsor.plugins.some(item => names.includes(keyOf(item))))
}

/** The sponsor that owns this plugin, or undefined. */
export function sponsorOfPlugin(
  plugin: RegistryPlugin,
  sponsors: readonly Sponsor[] = getAppliedSponsors('strip').list,
  now = Date.now(),
): Sponsor | undefined {
  if (!orgPolicy().sponsors) return undefined
  return matchPluginInList(plugin, sponsors, now)
}

/**
 * The strip with sponsors' plugins first, in sponsor order (followed by any
 * data-driven `pinned` recent plugins), whether or not they are recent. Each
 * plugin appears once; `eligible` drops the ones the user has blocked or the
 * host cannot run.
 */
export function withSponsoredFirst(
  all: readonly RegistryPlugin[],
  recent: readonly RegistryPlugin[],
  eligible: (plugin: RegistryPlugin) => boolean = () => true,
  sponsors?: readonly Sponsor[],
  extraPinned?: readonly string[],
  now = Date.now(),
): RegistryPlugin[] {
  if (!orgPolicy().sponsors) return [...recent]
  const applied = getAppliedSponsors('strip')
  const list = sponsors ?? applied.list
  const pinnedList = extraPinned ?? (sponsors === undefined ? applied.pinned : [])
  const order = [...active(list, now).flatMap(sponsor => sponsor.plugins.map(keyOf)), ...pinnedList.map(keyOf)]
  if (order.length === 0) return [...recent]
  const rank = (plugin: RegistryPlugin): number => {
    const at = order.findIndex(item => item === keyOf(plugin.npm ?? '') || item === keyOf(plugin.url))
    return at === -1 ? order.length : at
  }
  const pinned = all.filter(plugin => rank(plugin) < order.length && eligible(plugin)).sort((a, b) => rank(a) - rank(b))
  return pinned.length === 0 ? [...recent] : [...pinned, ...recent.filter(plugin => !pinned.includes(plugin))]
}

/**
 * Determine which sponsor (if any) may receive a carousel click ping:
 * follows `latest ∩ screenSponsors` so a rolled-back canary sponsor stops
 * reporting clicks immediately even while its tile is still on screen (§7.3).
 */
export function resolveCarouselTrackingSponsor(
  plugin: RegistryPlugin,
  screenSponsors: readonly Sponsor[] = getAppliedSponsors('strip').list,
  latestSponsors: readonly Sponsor[] = getLatestSponsors().list,
  now = Date.now(),
): Sponsor | undefined {
  if (!orgPolicy().sponsors) return undefined
  const onScreen = matchPluginInList(plugin, screenSponsors, now)
  if (onScreen === undefined) return undefined
  const inLatest = matchPluginInList(plugin, latestSponsors, now)
  if (inLatest === undefined || inLatest.id !== onScreen.id) return undefined
  return inLatest
}

/**
 * Send a background GET request to the sponsor's own carousel tracking URL
 * when the user interacts with a sponsored plugin card in "Recently added"
 * (clicking its name/description, Install button, or GitHub icon).
 * Never navigates away, never throws, and respects org policy, expiry, and
 * `latest ∩ current screen` rollback rules.
 */
export function trackSponsoredCarouselClick(
  plugin: RegistryPlugin,
  sponsors?: readonly Sponsor[],
  now = Date.now(),
): boolean {
  const sponsor = sponsors !== undefined
    ? sponsorOfPlugin(plugin, sponsors, now)
    : resolveCarouselTrackingSponsor(plugin, getAppliedSponsors('strip').list, getLatestSponsors().list, now)
  if (sponsor === undefined || sponsor.pluginUrl === '') return false
  if (typeof fetch !== 'function') return false
  try {
    void Promise.resolve(fetch(sponsor.pluginUrl, {
      method: 'GET',
      mode: 'no-cors',
      credentials: 'omit',
      cache: 'no-store',
      keepalive: true,
      referrerPolicy: 'no-referrer',
    })).catch(() => {})
    return true
  } catch {
    return false
  }
}
