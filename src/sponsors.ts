/**
 * Server-side effective sponsor resolution and canonical hashing (Spec v1.0 §5.3, §5.4, §7.2).
 *
 * Phase 0 scope: purely local — no network fetches, no remote cache, no circuit
 * breaker. Reads the built-in snapshot or an optional local preview file via
 * `DSH_MARKET_SPONSORS_FILE`, evaluates rollout bucketing with the local seed,
 * and returns only the effective list + hash to the browser (never exposing
 * `seed`, bucket, `variant`, or `rolloutId` on `/dsh-market/registry`).
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { logEvent } from './log.ts'
import { getPolicy } from './policy.ts'
import { BUILTIN_SPONSORS, BUILTIN_SPONSORS_PINNED, BUILTIN_SPONSORS_REVISION } from './sponsors-builtin.generated.ts'
import { inRollout, readOrCreateSeed } from './sponsors-rollout.ts'
import {
  validateSponsorsPayload,
  type VerifiedSponsor,
  type VerifiedSponsorList,
  type VerifiedSponsorsPayload,
} from './sponsors-verify.ts'

export const FEATURE_ROLLOUT_ID = 'feature:remote-sponsors-v1'

export interface EffectiveSponsors {
  revision: number
  variant: 'builtin' | 'stable' | 'canary'
  sponsors: VerifiedSponsor[]
  pinned: string[]
  hash: string
}

export interface WireSponsors {
  revision: number
  hash: string
  list: VerifiedSponsor[]
  pinned: string[]
}

export interface ResolveSponsorsContext {
  env?: NodeJS.ProcessEnv
  seed: Buffer | null
  now?: number
  prerelease?: boolean
  policy?: { sponsors?: boolean }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

function normalizeSponsorForHash(s: VerifiedSponsor): Record<string, unknown> {
  return {
    id: s.id,
    mark: s.mark,
    ...(s.markDark !== undefined ? { markDark: s.markDark } : {}),
    ...(s.markWidth !== undefined ? { markWidth: s.markWidth } : {}),
    name: s.name,
    ...(s.pluginLogo !== undefined ? { pluginLogo: s.pluginLogo } : {}),
    pluginUrl: s.pluginUrl,
    plugins: s.plugins,
    scope: s.scope,
    until: s.until,
    url: s.url,
  }
}

/**
 * Canonical 16-hex-char SHA-256 digest of the effective visible list
 * (`{ sponsors, pinned }` only — excludes `revision`, `rolloutId`, `percent`,
 * `canary.until`, and `control`).
 */
export function effectiveHash(list: {
  sponsors: readonly VerifiedSponsor[]
  pinned?: readonly string[]
}): string {
  const canonical = stableStringify({
    pinned: list.pinned ?? [],
    sponsors: list.sponsors.map(normalizeSponsorForHash),
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)
}

export function builtinEffective(): EffectiveSponsors {
  const sponsors = [...BUILTIN_SPONSORS]
  const pinned = [...BUILTIN_SPONSORS_PINNED]
  return {
    revision: BUILTIN_SPONSORS_REVISION,
    variant: 'builtin',
    sponsors,
    pinned,
    hash: effectiveHash({ sponsors, pinned }),
  }
}

/**
 * Pure resolution of the effective sponsor list for this machine (Spec §5.3, §5.4).
 *
 * Precedence:
 *   1. Enterprise policy (`policy.sponsors === false`) -> `null`
 *   2. `DSH_MARKET_SPONSORS === '0'` -> built-in snapshot
 *   3. Candidate payload (`p`) evaluated with `DSH_MARKET_SPONSORS_CHANNEL`,
 *      `prerelease`, and HMAC-SHA256 rollout buckets.
 */
export function resolveEffective(
  payload: VerifiedSponsorsPayload | null,
  ctx: ResolveSponsorsContext,
): EffectiveSponsors | null {
  if (ctx.policy?.sponsors === false) return null
  const env = ctx.env ?? {}
  if (env.DSH_MARKET_SPONSORS === '0') return builtinEffective()
  if (payload === null) return builtinEffective()

  const ov = env.DSH_MARKET_SPONSORS_CHANNEL
  const forced = ov === 'canary' || ov === 'stable'
  const prerelease = ctx.prerelease === true
  const apply = forced || prerelease
    || inRollout(ctx.seed, FEATURE_ROLLOUT_ID, payload.control.applyPercent)
  if (!apply) return builtinEffective()

  const now = ctx.now ?? Date.now()
  const canary = payload.canary
  const live = canary !== null && now < Date.parse(canary.until)
  const useCanary = live
    && ov !== 'stable'
    && (ov === 'canary' || prerelease || inRollout(ctx.seed, canary.rolloutId, canary.percent))
  const list: VerifiedSponsorList = useCanary ? canary! : payload.stable

  return {
    revision: payload.revision,
    variant: useCanary ? 'canary' : 'stable',
    sponsors: list.sponsors,
    pinned: list.pinned,
    hash: effectiveHash(list),
  }
}

/**
 * Load and validate a local preview payload from `DSH_MARKET_SPONSORS_FILE`
 * (absolute path only, no network, no signature check, no cache write).
 */
export function loadLocalSponsorsFile(filePath: string | undefined): VerifiedSponsorsPayload | null {
  if (filePath === undefined || filePath.trim() === '') return null
  const trimmed = filePath.trim()
  if (!isAbsolute(trimmed)) {
    logEvent('warn', 'sponsors', `DSH_MARKET_SPONSORS_FILE must be an absolute path: ${trimmed}`)
    return null
  }
  let raw: Buffer
  try {
    raw = readFileSync(trimmed)
  } catch (error) {
    logEvent('warn', 'sponsors', `failed to read DSH_MARKET_SPONSORS_FILE (${trimmed}): ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
  const checked = validateSponsorsPayload(raw)
  if (!checked.ok) {
    logEvent('warn', 'sponsors', `invalid DSH_MARKET_SPONSORS_FILE (${trimmed}): ${checked.error}`)
    return null
  }
  return checked.value
}

export interface LocalSponsorsOptions {
  env?: NodeJS.ProcessEnv
  now?: number
  version?: string
  home?: string
  seedFile?: string
  policy?: { sponsors?: boolean }
}

/**
 * Phase 0 server-side resolution entry point: purely local (no network).
 * Respects `policy.sponsors === false` > `DSH_MARKET_SPONSORS=0` >
 * `DSH_MARKET_SPONSORS_FILE` > `DSH_MARKET_SPONSORS_CHANNEL` > rollout bucket.
 */
export function resolveLocalSponsors(options: LocalSponsorsOptions = {}): EffectiveSponsors | null {
  const policy = options.policy ?? getPolicy()
  if (policy.sponsors === false) return null
  const env = options.env ?? process.env
  if (env.DSH_MARKET_SPONSORS === '0') return builtinEffective()

  const filePayload = loadLocalSponsorsFile(env.DSH_MARKET_SPONSORS_FILE)
  const seed = filePayload !== null
    ? readOrCreateSeed({ home: options.home, file: options.seedFile })
    : null
  const prerelease = typeof options.version === 'string' && /-/.test(options.version)
  return resolveEffective(filePayload, {
    env,
    seed,
    now: options.now,
    prerelease,
    policy,
  })
}

/** Strip internal fields (`variant`, etc.) before sending to the browser (§7.2). */
export function toWireSponsors(effective: EffectiveSponsors | null): WireSponsors | undefined {
  if (effective === null) return undefined
  return {
    revision: effective.revision,
    hash: effective.hash,
    list: effective.sponsors,
    pinned: effective.pinned,
  }
}
