/**
 * Access to the curated list from awesome-dsh-plugin.com. Each new load
 * revalidates the catalog with its source.
 */

import { BODY_STALL_TIMEOUT_MS, HEADERS_TIMEOUT_MS, readBodyWhileProgressing } from './body-progress.ts'
import { logEvent } from './log.ts'
import { configuredProxy, describeFetchError, fetchErrorDetails, marketFetch } from './net.ts'
import { TarballTooLargeError, catalogFromPackage } from './catalog-npm.ts'
import {
  discardServed, forgetServedAll, readServed, scheduleServedWrite, type ServedRecord,
} from './catalog-served-cache.ts'
import { activeRegion, catalogSourcesFor, routesFor, type CatalogSource, type Region } from './regions.ts'
import { NPM_NAME_RE } from './sources.ts'
import {
  catalogConfig, forgetExtraCatalogs, loadExtra, mergeSources, PUBLIC_LABEL, type ExtraResult, type SourceInfo,
} from './catalogs.ts'

/**
 * How long a successful catalog load may take before it leaves a line behind.
 *
 * A load that fails already documents itself: the thrown message carries the
 * elapsed time and the attempt count. A load that SUCCEEDS carries nothing,
 * so a market that took forty seconds and one that took two produce the same
 * export — "(none — the buffer starts empty on every start)" — and a report
 * cannot tell them apart (#1181: thirteen seconds, twenty, forty on the same
 * machine, five minutes on the run that failed, all with an empty session).
 * The threshold sits above any healthy load, so the ordinary case stays quiet.
 */
const SLOW_CATALOG_MS = 5_000

export interface RegistryPlugin {
  name: string
  owner: string
  url: string
  /** One legacy category id or several category ids. */
  category: string | string[]
  description: Record<string, string>
  npm?: string | null
  tarball?: string | null
  stars?: number | null
  starsCheckedAt?: string | null
  /** All public Release assets in this repository, lifetime count; never npm's window. */
  githubReleaseDownloads?: number | null
  githubReleaseDownloadsCheckedAt?: string | null
  /** Public package declarations at this exact pinned install tag. */
  releaseManifest?: {
    tarball: string
    checkedAt: string
    version: string | null
    enginesDsh: string | null
    peerDependencies: Record<string, string>
  }
  /**
   * Registry downloads in the last 30 days (npm + npmmirror when available),
   * when the entry has a published package. `null`/absent means "no npm
   * package" — a coverage gap, not a zero — so sorting must not read it as
   * "less popular than 0".
   */
  downloads?: number | null
  /** Optional 30-day breakdown between npmjs.org and registry.npmmirror.com. */
  downloadsNpm?: number | null
  downloadsNpmmirror?: number | null
  /** Source-reported download window (YYYY-MM-DD), not lifetime totals. */
  downloadsStart?: string | null
  downloadsEnd?: string | null
  /** When the source checked this statistic; never the client's fetch time. */
  downloadsCheckedAt?: string | null
  /**
   * Registry `dist-tags.latest` from awesome-dsh-plugin (#348). A string when
   * known; `null`/absent when github-only or not yet backfilled — the UI
   * omits the byline segment rather than showing a placeholder.
   */
  version?: string | null
  /**
   * Catalog-declared storefront tile (icon). Same trust boundary as screenshots:
   * the catalog is untrusted input, so the client re-validates the URL before
   * creating an <img>. Absent = fall back to the owner's GitHub avatar.
   */
  icon?: string | null

  install: string
  added: string
  /**
   * Which catalog this entry came from. Present ONLY on entries from a
   * catalog the organization or the user added; the public catalog's entries
   * carry none, so a plain install looks exactly as it always did. Stamped by
   * the market after merging, never taken from a catalog's own text.
   */
  source?: { id: string; label: Record<string, string> }
  /**
   * Internal repository to install from (`git+https://…#ref`, `git+ssh://…`).
   * Honored only on an entry from an added catalog — the market stamps
   * `source` itself — and never taken from a request.
   */
  git?: string
  /**
   * Absolute path of a package file that ships with an offline bundle. Set by
   * the market while reading a file catalog, after checking it lies inside
   * that catalog's own directory; a catalog's own text cannot set it.
   */
  offlineTarball?: string
  /** The version an administrator's policy fixed this entry to. */
  pinned?: string
  /** Curated screenshot URLs. */
  screenshots?: string[]
  /**
   * Catalog-side deprecation flags (#60): supplied by awesome-dsh-plugin,
   * absent for every normal entry — the market only consumes them, so a
   * catalog without the fields behaves exactly as before.
   */
  deprecated?: boolean
  /** Catalog name of the suggested replacement plugin, when deprecated. */
  replacement?: string
  /**
   * npm package names this entry used BEFORE its current one (#1012).
   *
   * The catalog is the only place a rename can be stated ahead of time: the
   * old name's npm metadata is gone (no dist-tags, no `deprecated` message),
   * so nothing the market can fetch still knows the two names are one plugin.
   * Same trust boundary as `deprecated`/`replacement` — absent for every
   * normal entry, and a catalog without the field behaves exactly as before.
   *
   * Values are validated where they are consumed (normalized by
   * {@link pluginPreviousNpm}, cross-entry rules in scripts/validate-registry.mjs):
   * a former name must never be a live package in the catalog, and one former
   * name may only have one successor.
   */
  previousNpm?: string[]
  /**
   * Capability disclosure (#401): what a static scan of the artifact a user
   * would install reported touching — `shell`, `network`, `credentials`,
   * `fs-read`, `fs-write`, `env`, `llm`, `dynamic-code`, ...
   *
   * Disclosure, not a verdict, and the type says so by being ABSENT when the
   * entry was never scanned: `capabilities: []` means "scanned, nothing
   * detected" and `undefined` means "we could not look". The two render
   * differently (未检出 vs 未扫描) because they are different sentences, and
   * only one of them is a statement about the plugin.
   */
  capabilities?: string[]
  /** Combinations a reader should look at, in the scanner's own words. */
  capabilityRedLines?: string[]
  /** When the scan behind those fields ran (ISO 8601). */
  capabilityCheckedAt?: string | null
}

/**
 * Category ids for one catalog entry, de-duplicated in declaration order.
 *
 * Catalog JSON is an external input, so malformed array members are omitted
 * here and an entry with no usable category is rejected by `asRegistry`.
 */
export function pluginCategories(plugin: Pick<RegistryPlugin, 'category'>): string[] {
  const values: unknown[] = Array.isArray(plugin.category) ? plugin.category : [plugin.category]
  const categories: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string' || value === '' || seen.has(value)) continue
    seen.add(value)
    categories.push(value)
  }
  return categories
}

export interface Registry {
  updated: string
  count: number
  categories: Record<string, Record<string, string>>
  plugins: RegistryPlugin[]
  /** Per-source status; present only when more than the public catalog is configured. */
  sources?: SourceInfo[]
}

/**
 * Former npm names for one catalog entry, normalized (#1012).
 *
 * Catalog JSON is external input, so a malformed declaration is dropped
 * rather than trusted: only syntactically valid npm names survive, an entry
 * may not list itself (its own `npm` or `name`), and duplicates collapse in
 * declaration order. Cross-entry rules — a former name that is still live
 * elsewhere, or two entries claiming one former name — cannot be judged per
 * entry; the validator enforces them for the catalog, and
 * `findCatalogRename` fails closed on ambiguity at runtime.
 */
export function pluginPreviousNpm(
  plugin: Pick<RegistryPlugin, 'name' | 'npm' | 'previousNpm'>,
): string[] {
  const declared: unknown = plugin.previousNpm
  const values: unknown[] = Array.isArray(declared) ? declared : declared === undefined || declared === null ? [] : [declared]
  const own = new Set<string>([plugin.name.toLowerCase()])
  if (typeof plugin.npm === 'string' && plugin.npm !== '') own.add(plugin.npm.toLowerCase())
  const names: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string' || value === '' || !NPM_NAME_RE.test(value)) continue
    const key = value.toLowerCase()
    if (own.has(key) || seen.has(key)) continue
    seen.add(key)
    names.push(value)
  }
  return names
}

/**
 * Where the curated list comes from now lives in the region routing table
 * (src/regions.ts), because it is one of several addresses that move
 * together when a user changes download region.
 *
 * `DSHM_REGISTRY_URL` keeps its meaning there, unchanged: overridable
 * through the process environment ONLY — the layer-3 e2e points it at a
 * local fixture catalog so the install route can be driven end to end
 * without publishing anything.
 *
 * This does not weaken the install route's registry check. That check exists
 * to stop a malicious PAGE from POSTing an arbitrary source at the local
 * server; a page cannot set environment variables, and anyone who can set
 * this process's environment already controls the process. What the override
 * changes is WHICH list is curated, never WHETHER the check runs.
 */





type ServedSnapshot = {
  /** Which source issued this, so a validator is never sent to another one. */
  key: string
  etag: string | null
  modified: string | null
  /** The published version, for the npm route — its equivalent of an ETag. */
  version: string | null
  data: Registry
}

/**
 * The catalog we were last served, with the validator identifying it.
 *
 * This is NOT the cache that was removed, and the difference is the whole
 * point. That cache SKIPPED the request for an hour and answered from
 * memory — it asserted freshness without ever asking. This asks the origin
 * on each new load; concurrent readers share that validation. The validator
 * lets the origin answer "still the same" (304) instead of resending a megabyte.
 * `data` below is only returned after the origin confirms it is current.
 *
 * Snapshots are kept per source key so a multi-source public list does not
 * force a disk re-read of every earlier origin just because the last success
 * was a fallback.
 *
 * This map is only the public `fetchCatalog` path (official URL / catalog npm
 * package — typically 1–3 keys per region). User and policy catalogs go
 * through `loadExtra` and a separate in-memory cache; they do not add entries
 * here and are not bounded by `MAX_USER_CATALOGS`. `forgetCatalog()` clears
 * the map when the region or catalog configuration changes.
 *
 * The same snapshots are also written under DSH_HOME (#1338), because the
 * catalog is now ~20 MB and a restart otherwise pays a full download every
 * time. Disk does not skip the request and it is not a fallback: a restart
 * still asks the origin, and a failure is still a failure. A write that
 * fails is logged and ignored — the load that just succeeded must not
 * become an error because the disk was full. The file is not named
 * `plugins.json`, so it cannot be mistaken for the catalog itself.
 */
const servedByKey = new Map<string, ServedSnapshot>()

let pendingCatalog: { key: string; result: Promise<Registry> } | null = null
// Each new load or explicit reset supersedes the previous cache writer.
let catalogRevision = 0

/** Identity of a catalog source, for scoping the validator to its origin. */
function sourceKey(source: CatalogSource): string {
  return source.kind === 'npm' ? `npm:${source.registry}/${source.pkg}` : `url:${source.url}`
}

/** A parsed catalog, or a thrown explanation of why it is not one. */
function asRegistry(value: unknown): Registry {
  const data = value as Registry
  if (!Array.isArray(data.plugins) || data.plugins.length === 0) throw new Error('the catalog came back empty')
  const plugins = data.plugins.map((plugin, index) => {
    const category = pluginCategories(plugin)
    if (category.length === 0) throw new Error(`catalog plugin ${String(index)} carries no usable category`)
    const previousNpm = pluginPreviousNpm(plugin)
    // An entry with nothing usable to declare looks exactly like one that
    // declared nothing, so the field stays absent rather than becoming [].
    if (previousNpm.length === 0) {
      const { previousNpm: _declared, ...rest } = plugin
      return { ...rest, category }
    }
    return { ...plugin, category, previousNpm }
  })
  return { ...data, plugins }
}

/**
 * Drop the validator and detach any earlier load, so the next call starts an
 * unconditional request. Earlier callers can still receive their own result.
 */
export function forgetCatalog(): void {
  servedByKey.clear()
  pendingCatalog = null
  pendingMerged = null
  lastMerged = null
  forgetExtraCatalogs()
  // Bump before touching disk so an in-flight publish cannot reinstate memory
  // even when clearing the directory throws (read-only home, Windows lock).
  catalogRevision += 1
  forgetServedAll()
}

/**
 * Drop only the in-memory snapshot, leaving the disk copy in place.
 *
 * Tests use this to stand in for a process restart. {@link forgetCatalog}
 * also deletes the disk copy, which is what a user retry must do.
 */
export function resetServedMemoryForTests(): void {
  servedByKey.clear()
  pendingCatalog = null
  pendingMerged = null
  lastMerged = null
}

/**
 * The catalog, revalidated on each new load. Discovery and the update check
 * share a revalidation while it is in flight for the same configured sources.
 *
 * There used to be three answers here — live, a one-hour in-memory cache,
 * and a snapshot bundled into the npm package — and only the first was
 * correct. The other two were indistinguishable from it on screen, so a
 * machine that could not reach the registry browsed the publish-time file
 * (839 entries against 1367 live, and frozen forever for anyone on an older
 * release), while a machine that COULD reach it still saw an hour-old
 * listing of a catalog that grows by ~250 entries a day.
 *
 * For a catalog, stale is not a degraded answer, it is a wrong one: a plugin
 * published this morning reads as "does not exist". So there is one source
 * now, and a failure is a failure — the caller reports it and offers a
 * retry, which is a state the user can act on. In particular a network
 * failure is NEVER answered from a previous snapshot: an origin that cannot
 * be reached has not confirmed anything, and quietly handing back the last
 * catalog would rebuild exactly the fallback this replaced.
 * @throws when the catalog cannot be fetched or does not look like one.
 */
function loadPublicCatalog(region: Region): Promise<Registry> {
  const ownSources = routesFor(region).catalog.length
  const catalogSources = catalogSourcesFor(region)
  const key = JSON.stringify([region, ownSources, catalogSources.map(sourceKey)])
  if (pendingCatalog?.key === key) return pendingCatalog.result

  const revision = ++catalogRevision
  const result = fetchCatalog(region, ownSources, catalogSources, revision).finally(() => {
    if (revision === catalogRevision) pendingCatalog = null
  })
  pendingCatalog = { key, result }
  return result
}

/** Every source failed (or the only one did): the message for the page, and what each source said. */
export class CatalogLoadError extends Error {
  readonly sources: SourceInfo[]
  constructor(message: string, sources: SourceInfo[]) {
    super(message)
    this.name = 'CatalogLoadError'
    this.sources = sources
  }
}

let pendingMerged: { key: string; result: Promise<Registry> } | null = null
/** The last merge, reused while none of its inputs changed (callers key caches on the object). */
let lastMerged: { inputs: unknown[]; allow: string; out: Registry } | null = null

/**
 * The catalog, revalidated on each new load: the public catalog plus whatever
 * the organization's policy and the user added.
 *
 * With nothing configured this IS {@link loadPublicCatalog} — the same
 * requests, the same object — which is the promise that a user with no policy
 * and no extra catalogs sees no change. Otherwise every source is read on its
 * own, in parallel: one that fails costs the user that source and is reported
 * in `sources`, never the others.
 * @throws when nothing could be loaded; {@link CatalogLoadError} carries the per-source detail.
 */
export function loadRegistry(region: Region = activeRegion()): Promise<Registry> {
  const config = catalogConfig()
  if (!config.active) return loadPublicCatalog(region)
  const key = JSON.stringify([region, config.signature])
  if (pendingMerged?.key === key) return pendingMerged.result
  const result = loadMerged(region, config).finally(() => {
    if (pendingMerged?.result === result) pendingMerged = null
  })
  pendingMerged = { key, result }
  return result
}

async function loadMerged(region: Region, config: ReturnType<typeof catalogConfig>): Promise<Registry> {
  const publicLoad: Promise<{ registry: Registry } | { error: unknown }> | null = config.publicEnabled
    ? loadPublicCatalog(region).then(registry => ({ registry }), (error: unknown) => ({ error }))
    : null
  const extras: ExtraResult[] = await Promise.all(config.extras.map(source => loadExtra(source)))
  const publicResult = publicLoad === null ? null : await publicLoad
  const publicRegistry = publicResult !== null && 'registry' in publicResult ? publicResult.registry : null
  const publicInfo: SourceInfo = {
    id: 'public',
    kind: 'public',
    label: PUBLIC_LABEL,
    where: '',
    status: publicResult === null ? 'off' : publicRegistry !== null ? 'ok' : 'failed',
    count: publicRegistry?.plugins.length ?? 0,
    skipped: 0,
    locked: config.policy.publicCatalog === false,
    ...(publicResult !== null && 'error' in publicResult
      ? { error: { code: 'network' as const, detail: (publicResult.error instanceof Error ? publicResult.error.message : String(publicResult.error)).slice(0, 400) } }
      : {}),
  }
  const loaded = extras.filter(extra => extra.registry !== null)
  if (publicRegistry === null && loaded.length === 0) {
    const sources = [...(publicResult === null ? [] : [publicInfo]), ...extras.map(extra => extra.info)]
    // The public catalog's own explanation reads best when it is the only
    // source there is; otherwise name the first thing that broke.
    const message = publicResult !== null && 'error' in publicResult && config.extras.length === 0
      ? (publicResult.error instanceof Error ? publicResult.error.message : String(publicResult.error))
      : sources.map(source => `${source.id}: ${source.error?.code ?? 'off'}${source.error?.detail ? ` ${source.error.detail}` : ''}`).join(' · ')
    throw new CatalogLoadError(message === '' ? 'no catalog is available' : message, sources)
  }
  const inputs: unknown[] = [publicRegistry, ...extras.map(extra => extra.registry)]
  const stamp = JSON.stringify([config.policy.allow, config.policy.deny, config.policy.pins, publicInfo, extras.map(extra => extra.info)])
  if (lastMerged !== null && lastMerged.allow === stamp
    && lastMerged.inputs.length === inputs.length && lastMerged.inputs.every((value, index) => value === inputs[index])) {
    return lastMerged.out
  }
  const out = mergeSources({
    publicRegistry,
    publicInfo: publicResult === null ? null : publicInfo,
    extras,
    allow: config.policy.allow,
    deny: config.policy.deny,
    pins: config.policy.pins,
  })
  lastMerged = { inputs, allow: stamp, out }
  return out
}

/**
 * The snapshot this source may revalidate, from memory or from disk.
 *
 * Read inside the source loop, not once for the whole list: the first source
 * can fail and a later one still have a saved body. A disk record is parsed
 * again here; a shape that is no longer a catalog is a miss, not an error,
 * and the unusable file is discarded so the next start does not re-read it.
 */
function reusableFor(key: string): ServedSnapshot | null {
  const memory = servedByKey.get(key)
  if (memory !== undefined) return memory
  const disk = readServed(key)
  if (disk === null) return null
  try {
    const snapshot: ServedSnapshot = {
      key: disk.key,
      etag: disk.etag,
      modified: disk.modified,
      version: disk.version,
      data: asRegistry(disk.data),
    }
    servedByKey.set(key, snapshot)
    return snapshot
  } catch {
    discardServed(key)
    return null
  }
}

/** True when the origin left something a restart can send back as a validator. */
function hasValidator(snapshot: ServedSnapshot): boolean {
  return snapshot.etag != null || snapshot.modified != null || snapshot.version != null
}

/** Remember a body the origin just confirmed. `persist` is false when the disk copy is already that body. */
function publishServed(revision: number, snapshot: ServedSnapshot, persist: boolean): void {
  if (revision !== catalogRevision) return
  servedByKey.set(snapshot.key, snapshot)
  // A 200 with no etag, last-modified, or npm version cannot be revalidated
  // after a restart — writing ~20 MB would only pay for a full download later.
  if (!persist || !hasValidator(snapshot)) return
  const record: ServedRecord = {
    key: snapshot.key,
    etag: snapshot.etag,
    modified: snapshot.modified,
    version: snapshot.version,
    data: snapshot.data,
  }
  scheduleServedWrite(record)
}

type CatalogFailure = { source: string; reason: string; dnsHost?: string }

async function fetchCatalog(region: Region, ownSources: number, catalogSources: CatalogSource[], revision: number): Promise<Registry> {
  const started = Date.now()
  let last: unknown
  let attempts = 0
  /**
   * Every source that failed, in order (#750).
   *
   * Only the LAST failure used to be reported, so a primary source that was
   * DNS-blocked, refused, or answering 404 disappeared from the message as
   * soon as the fallback failed too: the user was told about the mirror they
   * never chose (and can do nothing about) and not about the one that broke
   * first. Which source said what IS the diagnosis here — the two fail for
   * different reasons, and usually only one of them is worth acting on.
   */
  const failures: CatalogFailure[] = []
  // Sources in order, each a fallback for the one before it. The catalog is
  // the FIRST request the market makes, so a mirror that has gone down must
  // mean a slow market rather than an empty one — the list ends at the
  // address that has always worked.
  //
  // The list runs one entry past the region's own sources on purpose (#891):
  // the region probe measures the npm registry, so it cannot see a network
  // where npm is fast and the catalog's host is blocked — and the region is
  // decided once and persisted. The catalog's published package, on the
  // registry the probe just proved reachable, is the repair that needs
  // neither the probe nor the decision to change.
  for (const [sourceIndex, source] of catalogSources.entries()) {
    const key = sourceKey(source)
    // Once per source, not once per attempt. A retry must not parse the
    // saved catalog a second time before the origin has answered.
    const reusable = reusableFor(key)
    const servedBy = <T>(data: T): T => {
      if (sourceIndex >= ownSources) {
        logEvent('warn', 'registry', `catalog: the ${region} sources did not answer; read the catalog package from ${key} instead (#891)`)
      }
      // Success is silent by default, which is what makes a slow one
      // undiagnosable: the export says the same thing whether the market
      // appeared in two seconds or in forty (#1181). One line above the
      // threshold, none below it.
      const elapsed = Date.now() - started
      if (elapsed >= SLOW_CATALOG_MS) {
        logEvent('info', 'registry', `catalog: ${key} answered in ${(elapsed / 1000).toFixed(1)}s after ${String(attempts)} request attempt(s)`)
      }
      return data
    }
    // Two attempts each. A catalog fetch crossing a long, lossy path fails
    // transiently often enough that one retry is worth more than the second
    // or two it costs — and with nothing behind this call any more, a
    // transient failure is a market with no plugins in it.
    for (let attempt = 0; attempt < 2; attempt++) {
      attempts += 1
      try {
        // A validator only ever goes back to the source that issued it.
        // Carried across a region switch it could earn a "not modified" from
        // an origin whose body we have never seen.
        if (source.kind === 'npm') {
          const { version, data } = await catalogFromPackage(
            source.registry, source.pkg, reusable?.version ?? undefined,
          )
          // `data === null` means the published version is the one in hand.
          if (data === null && reusable !== null) {
            publishServed(revision, { key, etag: null, modified: null, version, data: reusable.data }, false)
            return servedBy(reusable.data)
          }
          if (data === null) throw new Error('the catalog package reported no change with nothing to reuse')
          const parsed = asRegistry(data)
          publishServed(revision, { key, etag: null, modified: null, version, data: parsed }, true)
          return servedBy(parsed)
        }
        // ETag first: it is exact, while a date has one-second resolution and
        // a catalog republished twice within the same second would validate
        // as unchanged. Only one is sent — an origin given both must satisfy
        // both, which turns a weak ETag match into an unnecessary 200.
        const headers: Record<string, string> = {}
        if (reusable?.etag != null) headers['if-none-match'] = reusable.etag
        else if (reusable?.modified != null) headers['if-modified-since'] = reusable.modified

        // Headers and body run on different clocks. The fixed budget covers
        // only the wait for the response to START; the body itself is read
        // under a stall watchdog, because the catalog takes longer than any
        // honest fixed budget on a slow link, and "bytes still moving" is the
        // one signal that separates slow from stuck.
        const controller = new AbortController()
        const headersDeadline = setTimeout(
          () => {
            controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
          },
          HEADERS_TIMEOUT_MS,
        )
        let res: Response
        try {
          res = await marketFetch(source.url, { signal: controller.signal, headers })
        } finally {
          clearTimeout(headersDeadline)
        }
        if (res.status === 304) {
          // Only reachable when we sent a validator, so `reusable` is present.
          // Guarded anyway: answering a 304 with nothing to reuse would
          // otherwise surface as a confusing parse error on an empty body.
          if (reusable === null) throw new Error('the catalog answered "not modified" with nothing to revalidate')
          publishServed(revision, {
            key,
            etag: reusable.etag,
            modified: reusable.modified,
            version: null,
            data: reusable.data,
          }, false)
          return servedBy(reusable.data)
        }
        if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
        const data = asRegistry(JSON.parse(new TextDecoder().decode(
          await readBodyWhileProgressing(res, BODY_STALL_TIMEOUT_MS),
        )))
        publishServed(revision, {
          key, etag: res.headers.get('etag'), modified: res.headers.get('last-modified'), version: null, data,
        }, true)
        return servedBy(data)
      } catch (error) {
        last = error
        const { reason, code, hostname } = fetchErrorDetails(error)
        // A proxy or tarball host can be shared by otherwise distinct sources.
        // Prefer the name Node actually tried to resolve when it is available.
        let dnsHost: string | undefined
        if (code === 'EAI_AGAIN' || code === 'ENOTFOUND') {
          const url = source.kind === 'npm' ? source.registry : source.url
          dnsHost = (hostname ?? URL.parse(url)?.hostname)?.toLowerCase().replace(/\.$/u, '')
        }
        failures.push({ source: key, reason, dnsHost })
        // Exceeding the decompressed size cap is a deterministic property of
        // the published tarball, not a transient network glitch; retrying the
        // same mirror would only re-download the same multi-megabyte archive
        // (#1500).
        if (error instanceof TarballTooLargeError) break
      }
    }
    // Every source here is a fallback for the one before it, so this failure
    // may never reach the screen: the market reads the catalog from the next
    // source and looks fine, while a mirror this person configured and cannot
    // see failing stays broken (#1117). One line per source per load — the
    // full list is still in the thrown message when everything fails.
    const ownFailure = failures.findLast(failure => failure.source === key)
    if (ownFailure !== undefined && sourceIndex + 1 < catalogSources.length) {
      logEvent('warn', 'registry', `catalog: ${key} failed, reading from a later source — ${ownFailure.reason.slice(0, 200)}`)
    }
  }
  throw new Error(describeFetchFailure(last, Date.now() - started, attempts, failures))
}

/**
 * A catalog failure with the facts needed to classify it, in the message
 * itself.
 *
 * The market shows this string and the log export carries it, so it is the
 * whole of what a bug report will contain. "The operation was aborted due to
 * timeout" alone cannot distinguish a slow link from a blocked one from a
 * proxy this process cannot use — and Node's `fetch` ignores HTTP_PROXY
 * entirely (measured on Node 25), so a machine whose only route out is a
 * proxy fails here every time while every other tool on it works.
 */
export function describeFetchFailure(
  error: unknown,
  elapsedMs: number,
  attempts = 2,
  failures: readonly CatalogFailure[] = [],
): string {
  const reason = describeFetchError(error)
  const proxy = configuredProxy()
  const parts = [`${reason} (${String(Math.round(elapsedMs / 1000))}s, ${String(attempts)} attempts)`]
  // Keep the hint ahead of the attempt list: merged catalogs clip this detail at 400 characters.
  // Retries on a single host and mixed failures do not point to a shared DNS problem (#1489).
  if (failures.every(entry => entry.dnsHost) && new Set(failures.map(entry => entry.dnsHost)).size > 1) {
    parts.push('Multiple catalog hosts could not be resolved. Please check your local DNS and network connection.')
  }
  if (proxy !== null) {
    parts.push(`tried through the configured proxy ${proxy.replace(/\/\/[^@]*@/u, '//***@')}`)
  }
  // The sources that failed BEFORE the last one, so the primary's own reason
  // survives into the message instead of being replaced by the fallback's
  // (#750). One entry per source, reasons clipped: this lands in a banner, and
  // the first reason is usually the only actionable one.
  const earlier = failures.slice(0, -1)
  if (earlier.length > 0) {
    parts.push(`earlier: ${earlier.map(entry => `${entry.source} — ${entry.reason.slice(0, 160)}`).join(' · ')}`)
  }
  return parts.join(' · ')
}

