/**
 * Dynamic sponsors loader, disk cache, four-layer kill-switch/circuit breaker,
 * effective-list resolution, background refresh scheduler, and Phase 2
 * first-paint 300ms budget / late follow-up support
 * (Spec v1.0 §4, §5, §6, §7.1, §7.2, §8).
 *
 * Timing:
 * - Background refresh: 30s after startup, every 6h, and on page open when
 *   cache is older than 30m.
 * - First-paint budget: `/dsh-market/registry` page 0 starts refresh in
 *   parallel with catalog load and waits at most 300ms from request start
 *   (never waits when catalog fails with 502 or `policy.sponsors === false`).
 * - Late follow-up: `GET /dsh-market/sponsors?after=&have=` shares the inflight
 *   refresh up to 12s and answers 200 only when `effectiveHash` changed.
 * - Zero privacy leakage: GET only, no cookies, no `.npmrc` Authorization, no
 *   query params/user IDs, fixed `User-Agent: dsh-market`; rollout seed/bucket
 *   never leaves this host.
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { catalogConfig } from './catalogs.ts'
import { resolveDshHome } from './home-paths.ts'
import { logEvent } from './log.ts'
import { marketFetch, readResponseBytesLimited } from './net.ts'
import { getPolicy, type Policy } from './policy.ts'
import { activeRegion, routesFor } from './regions.ts'
import { BUILTIN_SPONSORS, BUILTIN_SPONSORS_PINNED, BUILTIN_SPONSORS_REVISION } from './sponsors-builtin.generated.ts'
import { getSponsorPublicKeys, hasRealSponsorPublicKeys } from './sponsors-keys.ts'
import { inRollout, readOrCreateSeed } from './sponsors-rollout.ts'
import {
  MAX_PAYLOAD_BYTES,
  validateSponsorsPayload,
  verifySignedSponsorsPayload,
  type PayloadAcceptanceState,
  type VerifiedSponsor,
  type VerifiedSponsorList,
  type VerifiedSponsorsPayload,
} from './sponsors-verify.ts'
import { absoluteTarballUrl, extractFilesFromTarball, SPONSORS_MAX_TARBALL_DECOMPRESSED_BYTES } from './tarball.ts'

/** Gate ①: compile-time master switch for remote sponsor fetching (§6). */
export const REMOTE_SPONSORS_ENABLED = true

export const FEATURE_ROLLOUT_ID = 'feature:remote-sponsors-v1'
export const SPONSORS_NPM_PACKAGE = 'dsh-market-sponsors'
export const SPONSORS_ORIGIN_BASE = 'https://dshmarket.com'
export const SPONSORS_FETCH_TIMEOUT_MS = 8_000
export const SPONSORS_FETCH_RETRIES = 2
export const SPONSORS_START_DELAY_MS = 30_000
export const SPONSORS_RECHECK_MS = 6 * 60 * 60 * 1000
export const SPONSORS_OPEN_STALE_MS = 30 * 60 * 1000
export const SPONSORS_BREAKER_THRESHOLD = 3
export const SPONSORS_FAILURE_PAUSE_MS = 6 * 60 * 60 * 1000
export const SPONSORS_FAULT_PAUSE_MS = 24 * 60 * 60 * 1000
/** Phase 2 (§7.1): max parallel first-paint wait on `/dsh-market/registry` page 0. */
export const SPONSORS_FIRST_PAINT_BUDGET_MS = 300
/** Phase 2 (§7.1): max hang time for `GET /dsh-market/sponsors?after=&have=`. */
export const SPONSORS_LATE_WAIT_MAX_MS = 12_000
/** Streaming download caps to prevent memory amplification before validation. */
export const SPONSORS_MAX_META_BYTES = 64 * 1024
export const SPONSORS_MAX_TARBALL_BYTES = 512 * 1024
export const SPONSORS_MAX_SIG_BYTES = 4 * 1024

const TARBALL_JSON_PATH = 'package/sponsors-market.json'
const TARBALL_SIG_PATH = 'package/sponsors-market.json.sig'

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
  /** Present ONLY on `/dsh-market/registry` page 0 when a refresh outlasted the 300ms budget. */
  pending?: true
}

export interface SponsorsCacheRecord {
  cacheVersion: 1
  revision: number
  fetchedAt: string
  source: 'npm' | 'origin'
  etag?: string
  rawB64: string
  sigB64: string
  keyId: string
  revokedKeys: string[]
}

export interface SponsorsBreakerState {
  consecutiveFailures: number
  failurePauseUntil: number
  faultPauseUntil: number
}

export interface SponsorsDiagnosticsStatus {
  /** Human-facing list edition number (maps to effective revision; never labelled "revision" in UI). */
  versionNumber: number
  /** ISO timestamp of last remote update, or null when using the built-in snapshot. */
  updatedAt: string | null
  /** Active local env override kind, if any. */
  envOverride: 'canary' | 'stable' | 'file' | 'off' | null
  /** Epoch ms until which remote updates are paused by a local circuit breaker, or null. */
  pausedUntil: number | null
  /** Reason for active pause ('failures' = 6h fetch/verify breaker, 'fault' = 24h render fault). */
  pauseReason: 'failures' | 'fault' | null
  /** Hidden by enterprise policy. */
  disabledByPolicy: boolean
}

export interface ResolveSponsorsContext {
  env?: NodeJS.ProcessEnv
  seed: Buffer | null
  now?: number
  prerelease?: boolean
  policy?: Pick<Policy, 'sponsors'>
}

export interface SponsorsRuntimeOptions {
  env?: NodeJS.ProcessEnv
  now?: () => number
  version?: string
  home?: string
  seedFile?: string
  policy?: Partial<Policy>
  fetch?: typeof marketFetch
  keyring?: Readonly<Record<string, string>>
  remoteEnabled?: boolean
  offlineOrPrivateOnly?: boolean
}

let testCacheRoot: string | null = null
let memoryCache: SponsorsCacheRecord | null = null
let cacheMemoryOnly = false
let memoryBreaker: SponsorsBreakerState = { consecutiveFailures: 0, failurePauseUntil: 0, faultPauseUntil: 0 }
let breakerMemoryOnly = false
let memoryRevokedKeys: string[] = []
let revokedMemoryOnly = false
let writeGeneration = 0
let inflightRefresh: Promise<RefreshSponsorsResult> | null = null

export function setSponsorsCacheRootForTests(dir: string | null): void {
  testCacheRoot = dir
  memoryCache = null
  cacheMemoryOnly = false
  memoryBreaker = { consecutiveFailures: 0, failurePauseUntil: 0, faultPauseUntil: 0 }
  breakerMemoryOnly = false
  memoryRevokedKeys = []
  revokedMemoryOnly = false
  writeGeneration += 1
  inflightRefresh = null
}

export function resetSponsorsRuntimeForTests(): void {
  memoryCache = null
  cacheMemoryOnly = false
  memoryBreaker = { consecutiveFailures: 0, failurePauseUntil: 0, faultPauseUntil: 0 }
  breakerMemoryOnly = false
  memoryRevokedKeys = []
  revokedMemoryOnly = false
  writeGeneration += 1
  inflightRefresh = null
}

function sponsorsBaseDir(home?: string): string {
  if (testCacheRoot !== null) return testCacheRoot
  return join(home ?? resolveDshHome(), 'dsh-market')
}

export function sponsorsCacheDir(home?: string): string {
  return join(sponsorsBaseDir(home), 'sponsors-cache')
}

export function sponsorsCacheFile(home?: string): string {
  return join(sponsorsCacheDir(home), 'v1.json')
}

export function sponsorsRevokedKeysFile(home?: string): string {
  return join(sponsorsCacheDir(home), 'revoked-keys.json')
}

function hasPolicyCatalogMirror(policy: Partial<Policy>): boolean {
  return typeof policy.mirrors?.catalog === 'string' && policy.mirrors.catalog.trim() !== ''
}

export function sponsorsBreakerFile(home?: string): string {
  return join(sponsorsCacheDir(home), 'breaker.json')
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

export function builtinEffective(revisionOverride?: number): EffectiveSponsors {
  const sponsors = [...BUILTIN_SPONSORS]
  const pinned = [...BUILTIN_SPONSORS_PINNED]
  return {
    revision: revisionOverride !== undefined ? Math.max(BUILTIN_SPONSORS_REVISION, revisionOverride) : BUILTIN_SPONSORS_REVISION,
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
 *
 * When a signed payload's `control.applyPercent` excludes this machine (e.g.
 * remote kill switch `applyPercent=0`), the built-in list is returned WITH
 * `payload.revision` preserved so already-open tabs do not ignore the fallback
 * due to monotonic revision checks.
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
  if (!apply) return builtinEffective(payload.revision)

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

/** Remove leftover `.tmp-*` files in `sponsors-cache/` from interrupted writes (§4.5). */
export function cleanupSponsorsCacheTemps(home?: string): void {
  const dir = sponsorsCacheDir(home)
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('.tmp-')) continue
      try { unlinkSync(join(dir, name)) } catch { /* ignore */ }
    }
  } catch { /* directory may not exist yet or be unreadable */ }
}

function writeJsonAtomic(file: string, data: unknown): boolean {
  const dir = dirname(file)
  const tmp = join(dir, `.tmp-${String(process.pid)}-${randomBytes(6).toString('hex')}`)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
    renameSync(tmp, file)
    return true
  } catch {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    return false
  }
}

function readPersistedRevokedKeys(home?: string): string[] {
  const merged = new Set<string>(memoryRevokedKeys)
  if (!revokedMemoryOnly) {
    try {
      const parsed = JSON.parse(readFileSync(sponsorsRevokedKeysFile(home), 'utf8')) as { revokedKeys?: unknown }
      if (Array.isArray(parsed?.revokedKeys)) {
        for (const k of parsed.revokedKeys) {
          if (typeof k === 'string' && k !== '') merged.add(k)
        }
      }
    } catch { /* file absent or unreadable */ }
  }
  const rawRecord = readRawCacheRecord(home)
  if (rawRecord !== null) {
    for (const k of rawRecord.revokedKeys) {
      if (k !== '') merged.add(k)
    }
  }
  return [...merged]
}

function persistRevokedKeys(keys: readonly string[], home?: string): string[] {
  const merged = new Set<string>(readPersistedRevokedKeys(home))
  for (const k of keys) {
    if (typeof k === 'string' && k !== '') merged.add(k)
  }
  const next = [...merged]
  memoryRevokedKeys = next
  if (next.length > 0) {
    const wrote = writeJsonAtomic(sponsorsRevokedKeysFile(home), { v: 1, revokedKeys: next })
    revokedMemoryOnly = !wrote
  }
  return next
}

function readRawCacheRecord(home?: string): SponsorsCacheRecord | null {
  if (cacheMemoryOnly) return memoryCache
  const file = sponsorsCacheFile(home)
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (isValidCacheRecordShape(parsed)) return parsed
    return null
  } catch {
    return memoryCache
  }
}

function isValidCacheRecordShape(value: unknown): value is SponsorsCacheRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const r = value as Record<string, unknown>
  return r.cacheVersion === 1
    && typeof r.revision === 'number' && Number.isInteger(r.revision) && r.revision >= 1
    && typeof r.fetchedAt === 'string'
    && (r.source === 'npm' || r.source === 'origin')
    && typeof r.rawB64 === 'string' && r.rawB64.length > 0
    && typeof r.sigB64 === 'string' && r.sigB64.length > 0
    && typeof r.keyId === 'string' && r.keyId.length > 0
    && Array.isArray(r.revokedKeys) && r.revokedKeys.every(k => typeof k === 'string')
    && (r.etag === undefined || typeof r.etag === 'string')
}

function discardCache(home?: string): void {
  // Preserve any revokedKeys stored inside the cache record before deleting it
  // so discarding a corrupt or tightened-out cache can never un-revoke a key.
  const existing = readRawCacheRecord(home)
  if (existing !== null && existing.revokedKeys.length > 0) {
    persistRevokedKeys(existing.revokedKeys, home)
  }
  memoryCache = null
  try {
    rmSync(sponsorsCacheFile(home), { force: true })
  } catch {
    // Read-only DSH_HOME: stay in memory-only mode so stale disk cache is not re-read.
    cacheMemoryOnly = true
  }
}

export interface LoadedCache {
  record: SponsorsCacheRecord
  payload: VerifiedSponsorsPayload
  rawBytes: Buffer
  keyId: string
  revokedKeys: string[]
}

/**
 * Load the cached raw bytes + signature, re-verify the Ed25519 signature and
 * re-validate the payload schema every time (§4.5, R2). Invalid or tightened-out
 * caches are discarded cleanly so callers fall back to the built-in snapshot.
 */
export function loadVerifiedSponsorsCache(options: {
  home?: string
  keyring?: Readonly<Record<string, string>>
} = {}): LoadedCache | null {
  const record = readRawCacheRecord(options.home)
  if (record === null) return null

  const keyring = options.keyring ?? getSponsorPublicKeys()
  if (!hasRealSponsorPublicKeys(keyring)) return null

  let rawBytes: Buffer
  let sigObj: unknown
  try {
    rawBytes = Buffer.from(record.rawB64, 'base64')
    sigObj = JSON.parse(Buffer.from(record.sigB64, 'base64').toString('utf8'))
  } catch {
    logEvent('warn', 'sponsors', 'cached payload could not be decoded; discarding cache')
    discardCache(options.home)
    return null
  }

  const persistedRevoked = readPersistedRevokedKeys(options.home)
  const verified = verifySignedSponsorsPayload(rawBytes, sigObj, keyring, {
    revokedKeys: persistedRevoked,
  })
  if (!verified.ok) {
    logEvent('warn', 'sponsors', `cached payload rejected on reload (${verified.error}); discarding cache`)
    discardCache(options.home)
    return null
  }

  return {
    record,
    payload: verified.value.payload,
    rawBytes,
    keyId: verified.value.keyId,
    revokedKeys: verified.value.revokedKeys,
  }
}

function saveCacheRecord(record: SponsorsCacheRecord, expectedGen: number, home?: string): void {
  if (expectedGen !== writeGeneration) return
  if (record.revokedKeys.length > 0) {
    persistRevokedKeys(record.revokedKeys, home)
  }
  memoryCache = record
  // Read-only DSH_HOME degrades to memory-only mode so stale disk files never override memory (§4.5).
  const wrote = writeJsonAtomic(sponsorsCacheFile(home), record)
  cacheMemoryOnly = !wrote
}

export function readSponsorsBreaker(home?: string): SponsorsBreakerState {
  if (breakerMemoryOnly) return { ...memoryBreaker }
  const file = sponsorsBreakerFile(home)
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    return {
      consecutiveFailures: typeof parsed.consecutiveFailures === 'number' && Number.isFinite(parsed.consecutiveFailures)
        ? Math.max(0, Math.floor(parsed.consecutiveFailures)) : 0,
      failurePauseUntil: typeof parsed.failurePauseUntil === 'number' && Number.isFinite(parsed.failurePauseUntil)
        ? parsed.failurePauseUntil : 0,
      faultPauseUntil: typeof parsed.faultPauseUntil === 'number' && Number.isFinite(parsed.faultPauseUntil)
        ? parsed.faultPauseUntil : 0,
    }
  } catch {
    return { ...memoryBreaker }
  }
}

function writeSponsorsBreaker(state: SponsorsBreakerState, home?: string): void {
  memoryBreaker = { ...state }
  const wrote = writeJsonAtomic(sponsorsBreakerFile(home), state)
  breakerMemoryOnly = !wrote
}

function recordSponsorFailure(now: number, reason: string, home?: string): SponsorsBreakerState {
  const prev = readSponsorsBreaker(home)
  const consecutiveFailures = prev.consecutiveFailures + 1
  const tripped = consecutiveFailures >= SPONSORS_BREAKER_THRESHOLD
  const next: SponsorsBreakerState = {
    consecutiveFailures: tripped ? 0 : consecutiveFailures,
    failurePauseUntil: tripped ? now + SPONSORS_FAILURE_PAUSE_MS : prev.failurePauseUntil,
    faultPauseUntil: prev.faultPauseUntil,
  }
  writeSponsorsBreaker(next, home)
  if (tripped) {
    logEvent('warn', 'sponsors', `remote refresh paused for 6h after ${String(SPONSORS_BREAKER_THRESHOLD)} consecutive failures (${reason})`)
  } else {
    logEvent('warn', 'sponsors', `remote refresh failed (${String(consecutiveFailures)}/${String(SPONSORS_BREAKER_THRESHOLD)}): ${reason}`)
  }
  return next
}

function recordSponsorSuccess(home?: string): void {
  const prev = readSponsorsBreaker(home)
  if (prev.consecutiveFailures === 0 && prev.failurePauseUntil === 0) return
  writeSponsorsBreaker({
    consecutiveFailures: 0,
    failurePauseUntil: 0,
    faultPauseUntil: prev.faultPauseUntil,
  }, home)
}

/**
 * Record a local browser rendering fault caught by `SponsorErrorBoundary` (§6 Gate ③).
 * Disables remote sponsors locally for 24 hours; never sends anything over the network.
 */
export function recordSponsorClientFault(options: { home?: string; now?: () => number } = {}): SponsorsBreakerState {
  const now = (options.now ?? Date.now)()
  const prev = readSponsorsBreaker(options.home)
  const next: SponsorsBreakerState = {
    ...prev,
    faultPauseUntil: now + SPONSORS_FAULT_PAUSE_MS,
  }
  writeSponsorsBreaker(next, options.home)
  logEvent('warn', 'sponsors', 'sponsor UI render fault reported locally; remote sponsors paused for 24h')
  return next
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

/**
 * Why outbound remote sponsor fetching is suppressed right now, or `null` when
 * permitted (Spec §4.1, §6, §8; CI/test gating mirrors `telemetry.ts:70`).
 */
export function remoteSponsorsSuppressedBy(options: SponsorsRuntimeOptions = {}): string | null {
  if ((options.remoteEnabled ?? REMOTE_SPONSORS_ENABLED) === false) return 'compile-time switch'
  const policy = options.policy !== undefined ? { ...getPolicy(), ...options.policy } : getPolicy()
  if (policy.sponsors === false) return 'policy.sponsors=false'
  if (policy.publicCatalog === false) return 'policy.publicCatalog=false'
  if (hasPolicyCatalogMirror(policy)) return 'policy.mirrors.catalog'
  const offlineOrPrivate = options.offlineOrPrivateOnly ?? !catalogConfig().publicEnabled
  if (offlineOrPrivate) return 'offline or private catalog only'

  const env = options.env ?? process.env
  if ((env.DSHM_REGISTRY_URL ?? '').trim() !== '') return 'DSHM_REGISTRY_URL'
  if (env.DSH_MARKET_SPONSORS === '0') return 'DSH_MARKET_SPONSORS=0'
  if ((env.DSH_MARKET_SPONSORS_FILE ?? '').trim() !== '') return 'DSH_MARKET_SPONSORS_FILE'

  const overriddenUrl = (env.DSH_MARKET_SPONSORS_URL ?? '').trim() !== ''
  if (!overriddenUrl && env.CI !== undefined && env.CI !== '' && env.CI !== '0' && env.CI !== 'false') return 'CI'
  if (!overriddenUrl && (env.VITEST !== undefined || env.NODE_ENV === 'test')) return 'test run'

  const keyring = options.keyring ?? getSponsorPublicKeys()
  if (!hasRealSponsorPublicKeys(keyring)) return 'placeholder public keys'

  const now = (options.now ?? Date.now)()
  const breaker = readSponsorsBreaker(options.home)
  if (now < breaker.faultPauseUntil) return 'client render fault breaker (24h)'
  if (now < breaker.failurePauseUntil) return 'consecutive failure breaker (6h)'
  return null
}

type FetchOutcome =
  | { kind: 'not-modified'; source: 'npm' | 'origin'; etag?: string }
  | { kind: 'fetched'; source: 'npm' | 'origin'; rawBytes: Buffer; sigBytes: Buffer; etag?: string }

const FETCH_HEADERS_BASE: Readonly<Record<string, string>> = Object.freeze({
  accept: 'application/json',
  'user-agent': 'dsh-market',
})

// Node's marketFetch carries no cookie jar; only GET + fixed User-Agent are sent.
async function fetchFromNpm(
  registryBase: string,
  etag: string | undefined,
  fetchImpl: typeof marketFetch,
): Promise<FetchOutcome> {
  const base = registryBase.replace(/\/+$/u, '')
  const metaUrl = `${base}/${encodeURIComponent(SPONSORS_NPM_PACKAGE)}/latest`
  const metaRes = await fetchImpl(metaUrl, {
    method: 'GET',
    omitAuth: true,
    headers: { ...FETCH_HEADERS_BASE, ...(etag !== undefined ? { 'if-none-match': etag } : {}) },
    signal: AbortSignal.timeout(SPONSORS_FETCH_TIMEOUT_MS),
  })
  if (metaRes.status === 304) {
    await metaRes.body?.cancel().catch(() => {})
    return { kind: 'not-modified', source: 'npm', etag: metaRes.headers.get('etag') ?? etag }
  }
  if (!metaRes.ok) {
    await metaRes.body?.cancel().catch(() => {})
    throw new Error(`HTTP ${String(metaRes.status)} reading ${SPONSORS_NPM_PACKAGE} metadata`)
  }
  const nextEtag = metaRes.headers.get('etag') ?? undefined
  const metaBuf = await readResponseBytesLimited(metaRes, SPONSORS_MAX_META_BYTES, `${SPONSORS_NPM_PACKAGE} metadata`)
  const meta = JSON.parse(metaBuf.toString('utf8')) as { dist?: { tarball?: unknown } }
  const tarball = typeof meta.dist?.tarball === 'string' ? meta.dist.tarball : null
  if (tarball === null) throw new Error(`${SPONSORS_NPM_PACKAGE} metadata missing dist.tarball`)
  const tarUrl = absoluteTarballUrl(tarball, base)
  const tarRes = await fetchImpl(tarUrl, {
    method: 'GET',
    omitAuth: true,
    headers: { 'user-agent': 'dsh-market' },
    signal: AbortSignal.timeout(SPONSORS_FETCH_TIMEOUT_MS),
  })
  if (!tarRes.ok) {
    await tarRes.body?.cancel().catch(() => {})
    throw new Error(`HTTP ${String(tarRes.status)} reading ${SPONSORS_NPM_PACKAGE} tarball`)
  }
  const tarBuf = await readResponseBytesLimited(tarRes, SPONSORS_MAX_TARBALL_BYTES, `${SPONSORS_NPM_PACKAGE} tarball`)
  const extracted = extractFilesFromTarball(
    tarBuf,
    [TARBALL_JSON_PATH, TARBALL_SIG_PATH] as const,
    SPONSORS_MAX_TARBALL_DECOMPRESSED_BYTES,
  )
  const rawBytes = extracted[TARBALL_JSON_PATH]
  const sigBytes = extracted[TARBALL_SIG_PATH]
  if (rawBytes === null) throw new Error(`${SPONSORS_NPM_PACKAGE} tarball missing ${TARBALL_JSON_PATH}`)
  if (sigBytes === null) throw new Error(`${SPONSORS_NPM_PACKAGE} tarball missing ${TARBALL_SIG_PATH}`)
  if (rawBytes.byteLength > MAX_PAYLOAD_BYTES) throw new Error(`${TARBALL_JSON_PATH} exceeds ${String(MAX_PAYLOAD_BYTES)} bytes`)
  if (sigBytes.byteLength > SPONSORS_MAX_SIG_BYTES) throw new Error(`${TARBALL_SIG_PATH} exceeds ${String(SPONSORS_MAX_SIG_BYTES)} bytes`)
  return { kind: 'fetched', source: 'npm', rawBytes, sigBytes, etag: nextEtag }
}

async function fetchFromOrigin(
  originBase: string,
  etag: string | undefined,
  fetchImpl: typeof marketFetch,
): Promise<FetchOutcome> {
  const base = originBase.replace(/\/+$/u, '')
  const jsonUrl = base.endsWith('.json') ? base : `${base}/sponsors-market.json`
  const sigUrl = `${jsonUrl}.sig`
  const jsonRes = await fetchImpl(jsonUrl, {
    method: 'GET',
    omitAuth: true,
    headers: { ...FETCH_HEADERS_BASE, ...(etag !== undefined ? { 'if-none-match': etag } : {}) },
    signal: AbortSignal.timeout(SPONSORS_FETCH_TIMEOUT_MS),
  })
  if (jsonRes.status === 304) {
    await jsonRes.body?.cancel().catch(() => {})
    return { kind: 'not-modified', source: 'origin', etag: jsonRes.headers.get('etag') ?? etag }
  }
  if (!jsonRes.ok) {
    await jsonRes.body?.cancel().catch(() => {})
    throw new Error(`HTTP ${String(jsonRes.status)} reading ${jsonUrl}`)
  }
  const nextEtag = jsonRes.headers.get('etag') ?? undefined
  const rawBytes = await readResponseBytesLimited(jsonRes, MAX_PAYLOAD_BYTES, jsonUrl)

  const sigRes = await fetchImpl(sigUrl, {
    method: 'GET',
    omitAuth: true,
    headers: FETCH_HEADERS_BASE,
    signal: AbortSignal.timeout(SPONSORS_FETCH_TIMEOUT_MS),
  })
  if (!sigRes.ok) {
    await sigRes.body?.cancel().catch(() => {})
    throw new Error(`HTTP ${String(sigRes.status)} reading ${sigUrl}`)
  }
  const sigBytes = await readResponseBytesLimited(sigRes, SPONSORS_MAX_SIG_BYTES, sigUrl)
  return { kind: 'fetched', source: 'origin', rawBytes, sigBytes, etag: nextEtag }
}

export interface RefreshSponsorsResult {
  status: 'skipped' | 'updated' | 'not-modified' | 'failed'
  reason?: string
  source?: 'npm' | 'origin'
  revision?: number
}

/**
 * Perform one background refresh of remote sponsors: npm first, origin fallback,
 * 8s timeout, 2 retries per source, ETag/304, Ed25519 + schema verification,
 * atomic disk cache write, and 3-failure 6h circuit breaker. Never throws.
 */
export async function refreshRemoteSponsors(options: SponsorsRuntimeOptions = {}): Promise<RefreshSponsorsResult> {
  const suppressed = remoteSponsorsSuppressedBy(options)
  if (suppressed !== null) return { status: 'skipped', reason: suppressed }

  if (inflightRefresh !== null) return inflightRefresh

  const run = async (): Promise<RefreshSponsorsResult> => {
    const startMs = Date.now()
    const nowFn = options.now ?? Date.now
    const gen = ++writeGeneration
    const fetchImpl = options.fetch ?? marketFetch
    const keyring = options.keyring ?? getSponsorPublicKeys()
    const env = options.env ?? process.env

    try {
      const prior = loadVerifiedSponsorsCache({ home: options.home, keyring })
      const persistedRevoked = readPersistedRevokedKeys(options.home)
      const priorState: PayloadAcceptanceState = prior === null
        ? { revokedKeys: persistedRevoked }
        : {
            currentRevision: prior.payload.revision,
            currentRawBytes: prior.rawBytes,
            currentKeyId: prior.keyId,
            revokedKeys: [...new Set([...persistedRevoked, ...prior.revokedKeys])],
          }

      const override = (env.DSH_MARKET_SPONSORS_URL ?? '').trim()
      const npmBase = override !== '' && !override.endsWith('.json')
        ? override
        : routesFor(activeRegion()).npmRegistry
      const originBase = override !== '' ? override : SPONSORS_ORIGIN_BASE

      const channels: Array<{ name: 'npm' | 'origin'; run: () => Promise<FetchOutcome> }> = override.endsWith('.json')
        ? [{ name: 'origin', run: () => fetchFromOrigin(originBase, prior?.record.source === 'origin' ? prior.record.etag : undefined, fetchImpl) }]
        : [
            { name: 'npm', run: () => fetchFromNpm(npmBase, prior?.record.source === 'npm' ? prior.record.etag : undefined, fetchImpl) },
            { name: 'origin', run: () => fetchFromOrigin(originBase, prior?.record.source === 'origin' ? prior.record.etag : undefined, fetchImpl) },
          ]

      let lastError = 'no sponsor source succeeded'
      for (const ch of channels) {
        for (let attempt = 0; attempt < SPONSORS_FETCH_RETRIES; attempt += 1) {
          try {
            const outcome = await ch.run()
            if (outcome.kind === 'not-modified') {
              if (prior !== null) {
                saveCacheRecord({
                  ...prior.record,
                  fetchedAt: new Date(nowFn()).toISOString(),
                  ...(outcome.etag !== undefined ? { etag: outcome.etag } : {}),
                }, gen, options.home)
              }
              recordSponsorSuccess(options.home)
              logEvent('info', 'sponsors', `refresh 304 via ${outcome.source} (${String(Date.now() - startMs)}ms)`)
              return { status: 'not-modified', source: outcome.source, revision: prior?.payload.revision }
            }

            let sigObj: unknown
            try {
              sigObj = JSON.parse(outcome.sigBytes.toString('utf8'))
            } catch {
              throw new Error('signature file is not valid JSON')
            }
            const accepted = verifySignedSponsorsPayload(outcome.rawBytes, sigObj, keyring, priorState)
            if (!accepted.ok) {
              throw new Error(accepted.error)
            }

            const nextRecord: SponsorsCacheRecord = {
              cacheVersion: 1,
              revision: accepted.value.payload.revision,
              fetchedAt: new Date(nowFn()).toISOString(),
              source: outcome.source,
              ...(outcome.etag !== undefined ? { etag: outcome.etag } : {}),
              rawB64: outcome.rawBytes.toString('base64'),
              sigB64: outcome.sigBytes.toString('base64'),
              keyId: accepted.value.keyId,
              revokedKeys: accepted.value.revokedKeys,
            }
            saveCacheRecord(nextRecord, gen, options.home)
            recordSponsorSuccess(options.home)
            logEvent(
              'info',
              'sponsors',
              `refreshed rev ${String(nextRecord.revision)} via ${outcome.source} (${String(Date.now() - startMs)}ms${accepted.value.bypassedRevision ? ', key-revocation' : ''})`,
            )
            return { status: 'updated', source: outcome.source, revision: nextRecord.revision }
          } catch (error) {
            lastError = `${ch.name}: ${error instanceof Error ? error.message : String(error)}`
          }
        }
      }

      recordSponsorFailure(nowFn(), lastError, options.home)
      return { status: 'failed', reason: lastError }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      recordSponsorFailure(nowFn(), reason, options.home)
      return { status: 'failed', reason }
    }
  }

  inflightRefresh = run().finally(() => { inflightRefresh = null })
  return inflightRefresh
}

/**
 * Start the background sponsor refresh schedule (30s after host boot, then
 * every 6 hours). Cleans up leftover `.tmp-*` cache files on start.
 */
export function startSponsorsRefresh(options: SponsorsRuntimeOptions = {}): () => void {
  cleanupSponsorsCacheTemps(options.home)
  let stopped = false
  let interval: ReturnType<typeof setInterval> | undefined
  const delay = setTimeout(() => {
    if (stopped) return
    void refreshRemoteSponsors(options)
    interval = setInterval(() => {
      if (!stopped) void refreshRemoteSponsors(options)
    }, SPONSORS_RECHECK_MS)
    interval.unref?.()
  }, SPONSORS_START_DELAY_MS)
  delay.unref?.()
  return () => {
    stopped = true
    clearTimeout(delay)
    if (interval !== undefined) clearInterval(interval)
  }
}

export interface OpenRefreshHandle {
  promise: Promise<RefreshSponsorsResult>
  isSettled: () => boolean
}

function cacheNeedsOpenRefresh(options: SponsorsRuntimeOptions): boolean {
  if (remoteSponsorsSuppressedBy(options) !== null) return false
  const now = (options.now ?? Date.now)()
  const record = readRawCacheRecord(options.home)
  const fetchedAtMs = record === null ? NaN : Date.parse(record.fetchedAt)
  return record === null || Number.isNaN(fetchedAtMs) || now - fetchedAtMs >= SPONSORS_OPEN_STALE_MS
}

/**
 * Start (or join) a background refresh when the page opens and the local cache
 * is absent or older than 30 minutes (Spec §7.1). Returns `null` when no
 * network refresh is needed or remote sponsors are suppressed.
 */
export function startOpenRefreshIfNeeded(options: SponsorsRuntimeOptions = {}): OpenRefreshHandle | null {
  if (remoteSponsorsSuppressedBy(options) !== null) return null
  let promise: Promise<RefreshSponsorsResult> | null = inflightRefresh
  if (promise === null) {
    if (!cacheNeedsOpenRefresh(options)) return null
    promise = refreshRemoteSponsors(options)
  }
  let settled = false
  const tracked = promise.then(
    result => { settled = true; return result },
    () => { settled = true; return { status: 'failed' as const, reason: 'unexpected' } },
  )
  return {
    promise: tracked,
    isSettled: () => settled,
  }
}

/**
 * Wait for `handle` up to `remainingMs` (always clearing the timer). Returns
 * `true` if the refresh settled within the budget, or `false` if still pending.
 */
export async function awaitSponsorsBudget(
  handle: OpenRefreshHandle,
  remainingMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (handle.isSettled()) return true
  if (signal?.aborted === true) return false
  if (remainingMs <= 0) {
    // Allow already-resolved microtasks to mark `settled` before declaring pending.
    await Promise.resolve()
    return handle.isSettled()
  }
  return await new Promise<boolean>(resolve => {
    let done = false
    const finish = (settled: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(settled)
    }
    const onAbort = () => finish(false)
    const timer = setTimeout(() => finish(handle.isSettled()), remainingMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    void handle.promise.then(() => finish(true), () => finish(true))
  })
}

/**
 * Called on market page open: triggers a non-blocking background refresh if the
 * cache is absent or older than 30 min.
 */
export function maybeRefreshSponsorsOnOpen(options: SponsorsRuntimeOptions = {}): void {
  void startOpenRefreshIfNeeded(options)
}

export interface WaitSponsorsUpdateOptions extends SponsorsRuntimeOptions {
  /** Client's last known revision (`?after=<rev>`). */
  after?: number
  /** Client's current effective hash (`?have=<hash>`). */
  have?: string
  /** Override max hang time (capped at `SPONSORS_LATE_WAIT_MAX_MS`). */
  maxWaitMs?: number
  /** Aborted when the client disconnects before the refresh finishes. */
  signal?: AbortSignal
}

/**
 * Phase 2 late follow-up (`GET /dsh-market/sponsors?after=<rev>&have=<hash>`, Spec §7.1–§7.2):
 * - Returns `null` (204) when `policy.sponsors === false`.
 * - Shares any inflight refresh promise (or starts one if cache >= 30m stale),
 *   waiting up to 12s (aborting cleanly on client disconnect with no timer leak).
 * - Returns wire sponsors (200, without `pending`) ONLY when the resolved
 *   `effectiveHash` differs from `have` (and `revision >= after` when provided);
 *   same hash (even with a larger revision) returns `null` (204).
 */
export async function waitForSponsorsUpdate(
  options: WaitSponsorsUpdateOptions = {},
): Promise<WireSponsors | null> {
  const policy = options.policy !== undefined ? { ...getPolicy(), ...options.policy } : getPolicy()
  if (policy.sponsors === false) return null

  const handle = startOpenRefreshIfNeeded(options)
  if (handle !== null) {
    const capMs = Math.min(
      Math.max(0, options.maxWaitMs ?? SPONSORS_LATE_WAIT_MAX_MS),
      SPONSORS_LATE_WAIT_MAX_MS,
    )
    await awaitSponsorsBudget(handle, capMs, options.signal)
  }
  if (options.signal?.aborted === true) return null

  const effective = resolveLocalSponsors({
    env: options.env,
    now: options.now?.(),
    version: options.version,
    home: options.home,
    seedFile: options.seedFile,
    policy: options.policy,
    keyring: options.keyring,
    remoteEnabled: options.remoteEnabled,
    offlineOrPrivateOnly: options.offlineOrPrivateOnly,
  })
  if (effective === null) return null
  if (options.after !== undefined && effective.revision < options.after) return null
  if (options.have !== undefined && options.have !== '' && effective.hash === options.have) return null
  if (options.have === undefined && options.after !== undefined && effective.revision <= options.after) return null

  return toWireSponsors(effective) ?? null
}

export interface LocalSponsorsOptions {
  env?: NodeJS.ProcessEnv
  now?: number
  version?: string
  home?: string
  seedFile?: string
  policy?: Partial<Policy>
  keyring?: Readonly<Record<string, string>>
  remoteEnabled?: boolean
  offlineOrPrivateOnly?: boolean
}

/**
 * Resolve the currently effective sponsor list from local state only (zero
 * network wait):
 *   1. `policy.sponsors === false` -> `null`
 *   2. `DSH_MARKET_SPONSORS=0` -> built-in snapshot
 *   3. `DSH_MARKET_SPONSORS_FILE` -> validated local preview file (no sig check, no cache write)
 *   4. Verified local disk/memory cache if `revision >= BUILTIN_SPONSORS_REVISION`
 *      and remote sponsors are not disabled by policy/breaker/offline-only mode
 *   5. Built-in snapshot
 */
export function resolveLocalSponsors(options: LocalSponsorsOptions = {}): EffectiveSponsors | null {
  const policy = options.policy !== undefined ? { ...getPolicy(), ...options.policy } : getPolicy()
  if (policy.sponsors === false) return null

  const env = options.env ?? process.env
  if (env.DSH_MARKET_SPONSORS === '0') return builtinEffective()

  const prerelease = typeof options.version === 'string' && /-/.test(options.version)
  const now = options.now ?? Date.now()

  const filePayload = loadLocalSponsorsFile(env.DSH_MARKET_SPONSORS_FILE)
  if (filePayload !== null) {
    const seed = readOrCreateSeed({ home: options.home, file: options.seedFile })
    return resolveEffective(filePayload, { env, seed, now, prerelease, policy })
  }

  // Respect compile-time kill switch, offline/private-only catalog, policy.mirrors.catalog, DSHM_REGISTRY_URL, and 24h fault breaker.
  const offlineOrPrivate = options.offlineOrPrivateOnly ?? !catalogConfig().publicEnabled
  const remoteAllowed = (options.remoteEnabled ?? REMOTE_SPONSORS_ENABLED)
    && policy.publicCatalog !== false
    && !hasPolicyCatalogMirror(policy)
    && !offlineOrPrivate
    && (env.DSHM_REGISTRY_URL ?? '').trim() === ''
  const faultPaused = now < readSponsorsBreaker(options.home).faultPauseUntil

  let activePayload: VerifiedSponsorsPayload | null = null
  if (remoteAllowed) {
    const cached = loadVerifiedSponsorsCache({ home: options.home, keyring: options.keyring })
    if (faultPaused) {
      // Preserve cached revision when falling back to built-in during a 24h
      // fault pause (matching applyPercent=0), so already-open tabs at
      // rev >= 2 accept the built-in fallback on /dsh-market/sponsors and
      // on panel reopen without requiring a full page reload.
      const fallbackRevision = cached !== null && cached.payload.revision >= BUILTIN_SPONSORS_REVISION
        ? cached.payload.revision
        : undefined
      return builtinEffective(fallbackRevision)
    }
    if (cached !== null && cached.payload.revision >= BUILTIN_SPONSORS_REVISION) {
      activePayload = cached.payload
    }
  }

  const seed = activePayload !== null
    ? readOrCreateSeed({ home: options.home, file: options.seedFile })
    : null
  return resolveEffective(activePayload, { env, seed, now, prerelease, policy })
}

/** Strip internal fields (`variant`, etc.) before sending to the browser (§7.2). */
export function toWireSponsors(
  effective: EffectiveSponsors | null,
  options: { pending?: boolean } = {},
): WireSponsors | undefined {
  if (effective === null) return undefined
  return {
    revision: effective.revision,
    hash: effective.hash,
    list: effective.sponsors,
    pinned: effective.pinned,
    ...(options.pending === true ? { pending: true as const } : {}),
  }
}

/** Plain-language-ready status metadata for the collapsed Diagnostics section (§8). */
export function getSponsorsDiagnosticsStatus(options: LocalSponsorsOptions = {}): SponsorsDiagnosticsStatus {
  const policy = options.policy !== undefined ? { ...getPolicy(), ...options.policy } : getPolicy()
  if (policy.sponsors === false) {
    return {
      versionNumber: BUILTIN_SPONSORS_REVISION,
      updatedAt: null,
      envOverride: null,
      pausedUntil: null,
      pauseReason: null,
      disabledByPolicy: true,
    }
  }
  const env = options.env ?? process.env
  const now = options.now ?? Date.now()
  const envOverride: SponsorsDiagnosticsStatus['envOverride'] = env.DSH_MARKET_SPONSORS === '0'
    ? 'off'
    : (env.DSH_MARKET_SPONSORS_FILE ?? '').trim() !== ''
      ? 'file'
      : env.DSH_MARKET_SPONSORS_CHANNEL === 'canary'
        ? 'canary'
        : env.DSH_MARKET_SPONSORS_CHANNEL === 'stable'
          ? 'stable'
          : null

  const breaker = readSponsorsBreaker(options.home)
  const pauseReason: SponsorsDiagnosticsStatus['pauseReason'] = now < breaker.faultPauseUntil
    ? 'fault'
    : now < breaker.failurePauseUntil
      ? 'failures'
      : null
  const pausedUntil = pauseReason === 'fault'
    ? breaker.faultPauseUntil
    : pauseReason === 'failures'
      ? breaker.failurePauseUntil
      : null

  const effective = resolveLocalSponsors(options)
  const cached = loadVerifiedSponsorsCache({ home: options.home, keyring: options.keyring })
  const usingCached = cached !== null && effective !== null && effective.variant !== 'builtin' && effective.revision === cached.payload.revision && envOverride !== 'file' && envOverride !== 'off'

  return {
    versionNumber: effective?.revision ?? BUILTIN_SPONSORS_REVISION,
    updatedAt: usingCached ? cached.record.fetchedAt : null,
    envOverride,
    pausedUntil,
    pauseReason,
    disabledByPolicy: false,
  }
}
