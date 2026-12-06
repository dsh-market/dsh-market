/**
 * Profile-level fresh-release blockers (#1252).
 *
 * pnpm checks the WHOLE lockfile against `minimumReleaseAge` before it lets
 * any change through. One young entry (say `dsh-mobile-plugin@0.5.71`) makes
 * every update, install and removal of that profile fail, whichever plugin
 * the user clicked. The update check only judges each plugin's own target
 * (#945), so every row still looked updatable.
 *
 * The market does not ask the registry for the publish time of every lockfile
 * entry. It learns from the first refusal instead: pnpm prints each offending
 * `name@version` with its publish time, and that is kept here until the wait
 * ends. No extra registry traffic, and nothing is guessed: a time that cannot
 * be read is recorded as unknown and held for a short, fixed time (#961).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { JSON_SCHEMA, load as loadYaml } from 'js-yaml'
import { compareSemver, satisfiesRange } from './check.ts'
import { marketFetch } from './net.ts'
import { registryFor } from './npmrc.ts'
import { activeRegion, routesFor } from './regions.ts'
import { isExactReleaseVersion, strictPublishTime, type NpmPackument } from './release-candidates.ts'
import { NPM_NAME_RE } from './sources.ts'

export type DependencySection = 'dependencies' | 'optionalDependencies' | 'devDependencies'

const DEPENDENCY_SECTIONS: readonly DependencySection[] = ['dependencies', 'optionalDependencies', 'devDependencies']

export interface ManifestDriftAnchor {
  section: DependencySection
  dep: string
  spec: string
}

export interface ReleaseBlocker {
  name: string
  version: string
  /** ISO time pnpm printed, or null when it printed none we can read. */
  publishedAt: string | null
  /** ISO time the safety wait ends, or null when it cannot be worked out. */
  readyAt: string | null
}

/** A blocker handed to the store, optionally anchored to a drifted manifest row (#1323). */
export interface LearnedReleaseBlocker extends ReleaseBlocker {
  manifest?: ManifestDriftAnchor
}

interface StoredBlocker extends LearnedReleaseBlocker {
  /** Epoch ms the market learned of it; only used to expire an unknown time. */
  learnedAt: number
}

/** One npm dependency in `package.json` that disagrees with `pnpm-lock.yaml` (#1323). */
export interface DriftedManifestDep {
  section: DependencySection
  dep: string
  pkgName: string
  selector: string
  manifestSpec: string
}

/** How long a blocker with an unknown end time is believed (same as #961). */
export const UNKNOWN_BLOCKER_TTL_MS = 30 * 60 * 1000
const MAX_BLOCKERS = 50
const MAX_DRIFT_LOOKUPS = 12
const DRIFT_LOOKUP_CONCURRENCY = 4
const DRIFT_FETCH_TIMEOUT_MS = 5_000
const FILE = join('.dsh-market', 'release-blockers.json')

const ISO_TIME = /\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})/
const LINE = /^\s*((?:@[^/\s@]+\/)?[^\s@]+)@(\d[^\s]*?)\s+was published at\b(.*)$/

/** `a-{x,y}` becomes `a-x`, `a-y`; any other name is returned as is. */
function expandBraces(name: string): string[] {
  const match = /^(.*)\{([^{}]+)\}(.*)$/.exec(name)
  if (match === null) return [name]
  return match[2]!.split(',').map(part => `${match[1]}${part.trim()}${match[3]}`)
}

/**
 * Read the entries pnpm refused out of its violation output.
 * @param output - pnpm's combined stdout and stderr.
 * @param windowMs - the profile's effective wait, or null when it is unknown.
 * @param now - epoch ms, injectable for tests.
 * @returns one blocker per `name@version`; empty when the output names none.
 */
export function parseReleaseAgeBlockers(output: string, windowMs: number | null, now = Date.now()): ReleaseBlocker[] {
  // Only the lockfile verification lists entries that are already in the
  // profile. Any other release-age failure is about a target and says nothing
  // about what else would be refused.
  if (!output.includes('ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION') || !/lockfile entr(?:y|ies) failed verification/.test(output)) return []
  const seen = new Set<string>()
  const blockers: ReleaseBlocker[] = []
  for (const line of output.split(/\r?\n/)) {
    const match = LINE.exec(line)
    if (match === null) continue
    const time = ISO_TIME.exec(match[3] ?? '')?.[0]
    const published = time === undefined ? Number.NaN : Date.parse(time)
    const publishedAt = Number.isFinite(published) ? new Date(published).toISOString() : null
    // A window that would already have ended contradicts pnpm's refusal: the
    // market is reading a different wait than pnpm used. Say "unknown" rather
    // than record a wait that is over and would never be believed.
    const ready = publishedAt === null || windowMs === null ? null : published + windowMs
    const readyAt = ready === null || ready <= now ? null : new Date(ready).toISOString()
    for (const name of expandBraces(match[1]!)) {
      const key = `${name}@${match[2]!}`
      if (seen.has(key)) continue
      seen.add(key)
      blockers.push({ name, version: match[2]!, publishedAt, readyAt })
      if (blockers.length >= MAX_BLOCKERS) return blockers
    }
  }
  return blockers
}

function exactVersionOf(selector: string): string | null {
  const trimmed = selector.trim()
  const stripped = trimmed.startsWith('=') || trimmed.startsWith('v') || trimmed.startsWith('V')
    ? trimmed.slice(1).trim()
    : trimmed
  return isExactReleaseVersion(stripped) ? stripped : null
}

function parseRegistryManifestSpec(dep: string, rawSpec: string): { pkgName: string; selector: string; manifestSpec: string } | null {
  const manifestSpec = rawSpec.trim()
  if (manifestSpec === '') return null
  if (/^npm:/i.test(manifestSpec)) {
    const alias = /^npm:((?:@[^/@\s]+\/)?[^@\s]+)(?:@(.*))?$/i.exec(manifestSpec)
    if (alias === null) return null
    const pkgName = alias[1]!
    if (!NPM_NAME_RE.test(pkgName)) return null
    const selector = (alias[2] ?? '').trim() || 'latest'
    return { pkgName, selector, manifestSpec }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(manifestSpec) || manifestSpec.includes('/')) return null
  if (!NPM_NAME_RE.test(dep)) return null
  return { pkgName: dep, selector: manifestSpec, manifestSpec }
}

function readLockImporter(dir: string): Record<string, unknown> | null {
  let text: string
  try { text = readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8') } catch { return null }
  let parsed: unknown
  try { parsed = loadYaml(text, { schema: JSON_SCHEMA }) } catch { return null }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const doc = parsed as Record<string, unknown>
  if (Object.hasOwn(doc, 'importers')) {
    const importers = doc.importers
    if (importers === null || typeof importers !== 'object' || Array.isArray(importers)) return null
    const root = (importers as Record<string, unknown>)['.']
    return root !== null && typeof root === 'object' && !Array.isArray(root)
      ? root as Record<string, unknown>
      : {}
  }
  if (DEPENDENCY_SECTIONS.some(section => Object.hasOwn(doc, section))) return doc
  return null
}

function extractLockedVersion(raw: string, pkgName: string): string | null {
  let base = raw.trim().split('(')[0]?.trim() ?? ''
  if (base.startsWith(`${pkgName}@`)) base = base.slice(pkgName.length + 1)
  return isExactReleaseVersion(base) ? base : null
}

function isLockedEntryDrifted(
  importer: Record<string, unknown>,
  section: DependencySection,
  dep: string,
  parsedSpec: { pkgName: string; selector: string; manifestSpec: string },
): boolean {
  const group = importer[section]
  if (group === null || typeof group !== 'object' || Array.isArray(group) || !Object.hasOwn(group, dep)) return true
  const locked = (group as Record<string, unknown>)[dep]
  if (locked === undefined || locked === null) return true
  const lockedSpec = typeof locked === 'object' && typeof (locked as { specifier?: unknown }).specifier === 'string'
    ? ((locked as { specifier: string }).specifier).trim()
    : null
  const rawVersion = typeof locked === 'string'
    ? locked
    : typeof locked === 'object' && typeof (locked as { version?: unknown }).version === 'string'
      ? (locked as { version: string }).version
      : null
  const lockedVersion = rawVersion === null ? null : extractLockedVersion(rawVersion, parsedSpec.pkgName)
  const exact = exactVersionOf(parsedSpec.selector)
  if (lockedSpec !== null) {
    if (lockedSpec !== parsedSpec.manifestSpec) return true
    if (exact !== null && lockedVersion !== null && lockedVersion !== exact) return true
    return false
  }
  if (lockedVersion === null) return true
  if (exact !== null) return lockedVersion !== exact
  return satisfiesRange(lockedVersion, parsedSpec.selector) !== true
}

/**
 * Direct registry dependencies in `package.json` that differ from (or are
 * absent from) `pnpm-lock.yaml` (#1323).
 *
 * Returns empty when either file is absent or unreadable — inference only runs
 * when a real lockfile drift can be demonstrated from disk.
 */
export function findDriftedManifestDeps(dir: string): DriftedManifestDep[] {
  let pkg: unknown
  try { pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) } catch { return [] }
  if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) return []
  const importer = readLockImporter(dir)
  if (importer === null) return []
  const drifted: DriftedManifestDep[] = []
  for (const section of DEPENDENCY_SECTIONS) {
    const group = (pkg as Record<string, unknown>)[section]
    if (group === null || typeof group !== 'object' || Array.isArray(group)) continue
    for (const [dep, rawSpec] of Object.entries(group as Record<string, unknown>)) {
      if (typeof rawSpec !== 'string') continue
      const parsedSpec = parseRegistryManifestSpec(dep, rawSpec)
      if (parsedSpec === null) continue
      if (isLockedEntryDrifted(importer, section, dep, parsedSpec)) {
        drifted.push({ section, dep, ...parsedSpec })
      }
    }
  }
  return drifted
}

type ExclusionRule = { scopeWildcard: boolean; packageName: string; exemptPackage: boolean; versions: Set<string> }

/**
 * Parse `minimumReleaseAgeExclude` rules for a profile, fail-closed (`null`)
 * whenever an external or unrecognized exclusion setting could exempt a package
 * that this code cannot verify.
 */
function readProfileExclusionRules(dir: string): ExclusionRule[] | null {
  const nativeTransitiveSetting = (key: string, value: string | undefined): boolean => {
    const normalized = key.replace(/[-_]/g, '').toLowerCase()
    return (normalized === 'minimumreleaseagestrict' || normalized === 'minimumreleaseageignoremissingtime')
      && /^(?:true|false)$/i.test(value?.trim() ?? '')
  }
  const envWindowSetting = (key: string, value: string | undefined): boolean =>
    key.replace(/[-_]/g, '').toLowerCase() === 'minimumreleaseage' && /^\d+$/.test(value?.trim() ?? '')
  for (const [key, value] of Object.entries(process.env)) {
    const setting = /(?:^|_)(minimum[-_]?release[-_]?age[\w-]*)/i.exec(key)
    if (setting !== null && !envWindowSetting(setting[1]!, value) && !nativeTransitiveSetting(setting[1]!, value)) return null
  }
  let npmrc = ''
  try { npmrc = readFileSync(join(dir, '.npmrc'), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
  }
  for (const setting of npmrc.matchAll(/^\s*(minimum[-_]?release[-_]?age[^\s=]*)\s*=([^\r\n]*)/gmi)) {
    const isNpmrcWindow = setting[1] === 'minimum-release-age' && /^\d+$/.test(setting[2]?.trim() ?? '')
    if (!isNpmrcWindow && !nativeTransitiveSetting(setting[1]!, setting[2])) return null
  }
  let source = ''
  try { source = readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
  }
  let doc: unknown
  try { doc = loadYaml(source, { schema: JSON_SCHEMA }) } catch { return null }
  if (doc === null || doc === undefined) return []
  if (typeof doc !== 'object' || Array.isArray(doc)) return null
  const policy = doc as Record<string, unknown>
  if (policy.minimumReleaseAgeStrict !== undefined && typeof policy.minimumReleaseAgeStrict !== 'boolean') return null
  if (policy.minimumReleaseAgeIgnoreMissingTime !== undefined && typeof policy.minimumReleaseAgeIgnoreMissingTime !== 'boolean') return null
  const entries = policy.minimumReleaseAgeExclude
  if (entries === undefined) return []
  if (!Array.isArray(entries) || !entries.every(value => typeof value === 'string')) return null
  const rules: ExclusionRule[] = []
  for (const entry of entries as string[]) {
    const at = entry.indexOf('@', entry.startsWith('@') ? 1 : 0)
    const packageName = at < 0 ? entry : entry.slice(0, at)
    const scopeWildcard = /^@[A-Za-z0-9._~-]+\/\*$/.test(packageName)
    if (!scopeWildcard && !/^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+$/.test(packageName)) return null
    if (scopeWildcard && at >= 0) return null
    if (at < 0) {
      rules.push({ scopeWildcard, packageName, exemptPackage: true, versions: new Set() })
      continue
    }
    const selectors = entry.slice(at + 1).split(/[ \t]*\|\|[ \t]*/)
    if (selectors.some(version => !isExactReleaseVersion(version))) return null
    rules.push({ scopeWildcard, packageName, exemptPackage: false, versions: new Set(selectors) })
  }
  return rules
}

/** pnpm 11 evaluates exclusion rules in order and stops at the first name match. */
function exclusionsFor(rules: readonly ExclusionRule[], pkgName: string): { exemptPackage: boolean; exemptVersions: ReadonlySet<string> } {
  for (const rule of rules) {
    const applies = rule.scopeWildcard ? pkgName.startsWith(rule.packageName.slice(0, -1)) : rule.packageName === pkgName
    if (applies) return { exemptPackage: rule.exemptPackage, exemptVersions: rule.versions }
  }
  return { exemptPackage: false, exemptVersions: new Set() }
}

function blockerFromDriftedPackument(
  candidate: DriftedManifestDep,
  packument: NpmPackument,
  windowMs: number,
  exclusions: { exemptPackage: boolean; exemptVersions: ReadonlySet<string> },
  now: number,
): LearnedReleaseBlocker | null {
  if (exclusions.exemptPackage) return null
  const versions = packument?.versions
  const times = packument?.time
  if (versions === null || typeof versions !== 'object' || Array.isArray(versions)) return null
  if (times === null || typeof times !== 'object' || Array.isArray(times)) return null

  const matching: string[] = []
  const exact = exactVersionOf(candidate.selector)
  if (exact !== null) {
    if (!Object.hasOwn(versions, exact)) return null
    matching.push(exact)
  } else {
    const distTags = packument['dist-tags']
    const isDistTag = /^[A-Za-z][A-Za-z0-9._-]*$/.test(candidate.selector)
      && candidate.selector !== 'x' && candidate.selector !== 'X'
      && distTags !== null && typeof distTags === 'object' && !Array.isArray(distTags)
      && Object.hasOwn(distTags, candidate.selector)
    if (isDistTag) {
      const tagged = (distTags as Record<string, unknown>)[candidate.selector]
      if (typeof tagged !== 'string' || !isExactReleaseVersion(tagged) || !Object.hasOwn(versions, tagged)) return null
      matching.push(tagged)
    } else {
      for (const version of Object.keys(versions)) {
        if (!isExactReleaseVersion(version)) continue
        const matched = satisfiesRange(version, candidate.selector)
        if (matched === null) return null
        if (matched) matching.push(version)
      }
    }
  }
  if (matching.length === 0) return null

  const young: Array<{ version: string; published: number; ready: number }> = []
  for (const version of matching) {
    if (exclusions.exemptVersions.has(version)) return null
    const published = strictPublishTime((times as Record<string, unknown>)[version])
    if (published === null || published > now) return null
    if (published <= now - windowMs) return null
    const ready = published + windowMs
    if (!Number.isFinite(ready) || ready <= now) return null
    young.push({ version, published, ready })
  }
  if (young.length === 0) return null
  // For a range satisfied only by young releases, the earliest maturity is
  // when pnpm can first satisfy the range again.
  young.sort((a, b) => a.ready - b.ready || compareSemver(b.version, a.version))
  const chosen = young[0]!
  return {
    name: candidate.pkgName,
    version: chosen.version,
    publishedAt: new Date(chosen.published).toISOString(),
    readyAt: new Date(chosen.ready).toISOString(),
    manifest: { section: candidate.section, dep: candidate.dep, spec: candidate.manifestSpec },
  }
}

async function fetchRegistryPackument(name: string): Promise<NpmPackument | null> {
  try {
    const registry = registryFor(name, routesFor(activeRegion()).npmRegistry)
    const res = await marketFetch(`${registry}/${encodeURIComponent(name)}`, {
      signal: AbortSignal.timeout(DRIFT_FETCH_TIMEOUT_MS),
      headers: { accept: 'application/json', 'user-agent': 'dsh-market' },
    })
    if (!res.ok) return null
    const doc = await res.json() as unknown
    return doc !== null && typeof doc === 'object' && !Array.isArray(doc) ? doc as NpmPackument : null
  } catch {
    return null
  }
}

/**
 * Infer profile release-age blockers from drifted `package.json` entries when
 * pnpm fails with `ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED` and prints
 * no package names (#1323).
 *
 * Fail-closed: only drifted/newly-added registry dependencies whose matching
 * versions are all confirmed inside `windowMs` (and not excluded by
 * `minimumReleaseAgeExclude`) are returned. Never throws.
 */
export async function inferDriftedReleaseBlockers(
  dir: string,
  windowMs: number | null,
  options: { now?: number; fetchPackument?: (name: string) => Promise<NpmPackument | null> } = {},
): Promise<LearnedReleaseBlocker[]> {
  const now = options.now ?? Date.now()
  if (windowMs === null || windowMs <= 0 || !Number.isFinite(windowMs) || !Number.isFinite(now)) return []
  const rules = readProfileExclusionRules(dir)
  if (rules === null) return []
  const candidates = findDriftedManifestDeps(dir).slice(0, MAX_DRIFT_LOOKUPS)
  if (candidates.length === 0) return []

  const fetchPackument = options.fetchPackument ?? fetchRegistryPackument
  const uniqueNames = [...new Set(candidates.map(candidate => candidate.pkgName))]
  const packuments = new Map<string, NpmPackument | null>()
  let cursor = 0
  const workers = Array.from({ length: Math.min(DRIFT_LOOKUP_CONCURRENCY, uniqueNames.length) }, async () => {
    while (cursor < uniqueNames.length) {
      const pkgName = uniqueNames[cursor++]!
      let doc: NpmPackument | null = null
      try { doc = await fetchPackument(pkgName) } catch { doc = null }
      packuments.set(pkgName, doc)
    }
  })
  await Promise.all(workers)

  const seen = new Set<string>()
  const blockers: LearnedReleaseBlocker[] = []
  for (const candidate of candidates) {
    const packument = packuments.get(candidate.pkgName)
    if (packument == null) continue
    const blocker = blockerFromDriftedPackument(candidate, packument, windowMs, exclusionsFor(rules, candidate.pkgName), now)
    if (blocker === null) continue
    const key = `${blocker.name}@${blocker.version}`
    if (seen.has(key)) continue
    seen.add(key)
    blockers.push(blocker)
    if (blockers.length >= MAX_BLOCKERS) break
  }
  return blockers
}

const memory = new Map<string, StoredBlocker[]>()

function parseManifestAnchor(value: unknown): ManifestDriftAnchor | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Partial<ManifestDriftAnchor>
  if (!DEPENDENCY_SECTIONS.includes(raw.section as DependencySection)) return undefined
  if (typeof raw.dep !== 'string' || typeof raw.spec !== 'string') return undefined
  return { section: raw.section as DependencySection, dep: raw.dep, spec: raw.spec }
}

function load(dir: string): StoredBlocker[] {
  const cached = memory.get(dir)
  if (cached !== undefined) return cached
  let loaded: StoredBlocker[] = []
  try {
    const raw = JSON.parse(readFileSync(join(dir, FILE), 'utf8')) as { blockers?: unknown }
    if (Array.isArray(raw.blockers)) {
      loaded = raw.blockers.flatMap((item): StoredBlocker[] => {
        const entry = item as Partial<StoredBlocker> | null
        if (entry === null || typeof entry !== 'object') return []
        if (typeof entry.name !== 'string' || typeof entry.version !== 'string' || typeof entry.learnedAt !== 'number') return []
        const manifest = parseManifestAnchor(entry.manifest)
        return [{
          name: entry.name, version: entry.version, learnedAt: entry.learnedAt,
          publishedAt: typeof entry.publishedAt === 'string' ? entry.publishedAt : null,
          readyAt: typeof entry.readyAt === 'string' ? entry.readyAt : null,
          ...(manifest === undefined ? {} : { manifest }),
        }]
      })
    }
  } catch { /* no file, or unreadable: start empty */ }
  memory.set(dir, loaded)
  return loaded
}

function save(dir: string, blockers: StoredBlocker[]): void {
  memory.set(dir, blockers)
  try {
    const file = join(dir, FILE)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, JSON.stringify({ blockers }))
  } catch { /* memory still holds it; a restart just relearns on the next refusal */ }
}

/** Remember what pnpm just refused, replacing whatever was known for this profile. */
export function recordReleaseBlockers(dir: string, blockers: readonly LearnedReleaseBlocker[], now = Date.now()): void {
  if (blockers.length === 0) return
  save(dir, blockers.map(blocker => ({ ...blocker, learnedAt: now })))
}

/** Forget every blocker of this profile (a mutation went through without a bypass). */
export function clearReleaseBlockers(dir: string): void {
  if (load(dir).length === 0) return
  save(dir, [])
}

/** Test seam: drop the in-memory copy so the next read comes from disk (a restart). */
export function forgetReleaseBlockerMemory(): void {
  memory.clear()
}

/** Whether the lockfile still pins `name@version`; `missingFallback` when unreadable. */
function lockfileStillHas(dir: string, blocker: ReleaseBlocker, missingFallback = true): boolean {
  let text: string
  try { text = readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8') } catch { return missingFallback }
  const escaped = `${blocker.name}@${blocker.version}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[\\s'"/(])${escaped}(?![\\w.+-])`, 'm').test(text)
}

/** Whether the drifted manifest declaration that caused this blocker still disagrees with the lockfile. */
function manifestStillDrifts(dir: string, anchor: ManifestDriftAnchor): boolean {
  let pkg: unknown
  try { pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) } catch { return true }
  if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) return false
  const group = (pkg as Record<string, unknown>)[anchor.section]
  if (group === null || typeof group !== 'object' || Array.isArray(group) || !Object.hasOwn(group, anchor.dep)) return false
  const currentSpec = (group as Record<string, unknown>)[anchor.dep]
  if (typeof currentSpec !== 'string' || currentSpec.trim() !== anchor.spec) return false
  const importer = readLockImporter(dir)
  if (importer === null) return true
  const parsedSpec = parseRegistryManifestSpec(anchor.dep, anchor.spec)
  if (parsedSpec === null) return false
  return isLockedEntryDrifted(importer, anchor.section, anchor.dep, parsedSpec)
}

/**
 * The blockers that still hold, with the ended and the departed dropped.
 * A blocker ends at its time, or after {@link UNKNOWN_BLOCKER_TTL_MS} when
 * the time is unknown, or as soon as neither the lockfile nor its drifted
 * manifest declaration still holds it.
 */
export function activeReleaseBlockers(dir: string, now = Date.now()): ReleaseBlocker[] {
  const all = load(dir)
  if (all.length === 0) return []
  const live = all.filter(blocker => {
    const withinWindow = blocker.readyAt === null
      ? blocker.learnedAt + UNKNOWN_BLOCKER_TTL_MS > now
      : Date.parse(blocker.readyAt) > now
    if (!withinWindow) return false
    if (blocker.manifest === undefined) return lockfileStillHas(dir, blocker, true)
    return lockfileStillHas(dir, blocker, false) || manifestStillDrifts(dir, blocker.manifest)
  })
  if (live.length !== all.length) save(dir, live)
  return live.map(({ learnedAt: _learnedAt, manifest: _manifest, ...blocker }) => blocker)
}

/** The one blocker to name: an unknown time first (nothing is certain), else the last to end. */
export function headlineBlocker(blockers: readonly ReleaseBlocker[]): ReleaseBlocker | null {
  let best: ReleaseBlocker | null = null
  for (const blocker of blockers) {
    if (blocker.readyAt === null) return blocker
    if (best === null || Date.parse(blocker.readyAt) > Date.parse(best.readyAt!)) best = blocker
  }
  return best
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** `11-19 12:56` in the server's local time. */
function clock(at: string): string {
  const date = new Date(at)
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** What the update route says when it declines to start (bilingual, `zh / en`). */
export function releaseBlockedMessage(blocker: ReleaseBlocker): string {
  const what = `${blocker.name} ${blocker.version}`
  if (blocker.readyAt === null) {
    const reason = blocker.publishedAt === null
      ? { zh: '发布时间信息可能缺失', en: 'Publication time may be missing' }
      : { zh: '发布时间已知，但等待期结束时间无法确认', en: 'Publication time is known, but the end of the safety wait could not be verified' }
    return `无法确认 ${what} 是否已通过安全等待期。${reason.zh}，更新未开始；仅等待不一定能解决。请导出日志反馈。 / Unable to verify the safety wait for ${what}. ${reason.en}. The update was not started; waiting alone may not help. Export the log for troubleshooting.`
  }
  const when = clock(blocker.readyAt)
  return `要等 ${what} 满安全等待期（约 ${when}）后才能更新。在那之前，任何插件都更新不了，所以没有开始。 / Updates wait until ${what} has passed the safety wait (about ${when}). Until then no plugin can be updated, so nothing was started.`
}
