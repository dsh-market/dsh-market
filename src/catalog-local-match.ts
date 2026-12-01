/**
 * Catalog matching for locally linked / file: installs. Shared by the host
 * restore route and the Market client so both refuse the same wrong guesses.
 */

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function validSubpath(subpath: string): boolean {
  if (!/^[A-Za-z0-9_./-]+$/.test(subpath)) return false
  return !subpath.split('/').some(seg => seg === '' || seg === '.' || seg === '..')
}

/**
 * Keys a catalog URL contributes to restore matching.
 * A `/tree/` entry is ONLY its exact `#path:` id — never the bare repo —
 * so a collection-root identity cannot select a sibling subpackage.
 */
function catalogMatchKeys(url: string): { path: string | null; repo: string | null } {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\/tree\/[^/]+\/(.+?))?\/?$/.exec(url)
  if (m === null || !REPO_RE.test(m[1]!)) return { path: null, repo: null }
  const subpath = m[2] ?? null
  if (subpath !== null && !validSubpath(subpath)) return { path: null, repo: null }
  const repo = m[1]!.toLowerCase()
  return subpath === null
    ? { path: null, repo }
    : { path: `${repo}#path:/${subpath.toLowerCase()}`, repo: null }
}

function catalogKeysMatchHints(
  keys: { path: string | null; repo: string | null } | undefined,
  hintSet: ReadonlySet<string>,
): boolean {
  if (keys === undefined) return false
  return (keys.path !== null && hintSet.has(keys.path))
    || (keys.repo !== null && hintSet.has(keys.repo))
}

interface CatalogMatchIndex<T> {
  byName: Map<string, T[]>
  byPath: Map<string, { plugin: T; index: number }>
  byRepo: Map<string, Array<{ plugin: T; index: number }>>
  treeRepos: Set<string>
  keysOf: Map<T, { path: string | null; repo: string | null }>
}

/**
 * Inverted index built once per catalog array identity (#1338).
 *
 * At 14k+ entries, scanning the whole catalog and running URL regexes per
 * installed package took O(installed × catalog) on cold render of Installed.
 * Indexing once per array makes every lookup O(1) while preserving exact
 * catalog-order tie-breaking.
 */
const catalogIndexCache = new WeakMap<object, CatalogMatchIndex<unknown>>()

function indexForCatalog<T extends { name: string; npm?: string | null; url: string }>(
  plugins: readonly T[],
): CatalogMatchIndex<T> {
  const cached = catalogIndexCache.get(plugins)
  if (cached !== undefined) return cached as CatalogMatchIndex<T>
  const byName = new Map<string, T[]>()
  const byPath = new Map<string, { plugin: T; index: number }>()
  const byRepo = new Map<string, Array<{ plugin: T; index: number }>>()
  const treeRepos = new Set<string>()
  const keysOf = new Map<T, { path: string | null; repo: string | null }>()
  const addName = (key: string, plugin: T): void => {
    let list = byName.get(key)
    if (list === undefined) {
      list = []
      byName.set(key, list)
    }
    list.push(plugin)
  }
  for (let i = 0; i < plugins.length; i++) {
    const plugin = plugins[i]!
    const lowerName = plugin.name.toLowerCase()
    addName(lowerName, plugin)
    if (typeof plugin.npm === 'string') {
      const lowerNpm = plugin.npm.toLowerCase()
      if (lowerNpm !== lowerName) addName(lowerNpm, plugin)
    }
    const keys = catalogMatchKeys(plugin.url)
    keysOf.set(plugin, keys)
    if (keys.path !== null) {
      if (!byPath.has(keys.path)) byPath.set(keys.path, { plugin, index: i })
      treeRepos.add(keys.path.slice(0, keys.path.indexOf('#path:/')))
    } else if (keys.repo !== null) {
      let list = byRepo.get(keys.repo)
      if (list === undefined) {
        list = []
        byRepo.set(keys.repo, list)
      }
      list.push({ plugin, index: i })
    }
  }
  const built: CatalogMatchIndex<T> = { byName, byPath, byRepo, treeRepos, keysOf }
  catalogIndexCache.set(plugins, built as CatalogMatchIndex<unknown>)
  return built
}

/**
 * The catalog entry a locally linked / file: install should restore to.
 * Exact `#path:` identities win, then collection-root identities against
 * root-only catalog rows, then a unique name/npm match when nothing
 * contradicts it. A bare repo identity never selects a root row while
 * `/tree/` siblings exist for that repo — the checkout did not say which
 * package it is, and guessing wrong installs a different plugin.
 * Same-named forks without identities or a matching hint stay unmatched
 * rather than guessing; declared repo evidence that matches nothing in the
 * catalog must not fall back to a coincidental unique name.
 */

/**
 * Memo for findCatalogEntryForLocal, keyed on the catalog array identity and
 * then the full lookup input (#589).
 *
 * The market client calls this once per rendered card for every link:/file:
 * dependency, and each call filtered the whole catalog and walked every URL —
 * measured ~300ms per render at 24 cards against a 3,627-entry catalog, on
 * every keystroke of the search box. The result is a pure function of the
 * catalog, the name, the identities, and the hints, so caching by the array
 * identity never serves a stale answer: a refetched catalog is a new array,
 * and the old inner map becomes collectable. Null results are cached too —
 * they are the common answer for same-named forks without evidence.
 *
 * The input key is the JSON form of the whole tuple, not a delimiter join:
 * an empty array and an array holding one empty string serialize
 * differently, and the matcher treats them differently (`identitySet.size >
 * 0` chooses the evidence branch), so the key must not conflate them
 * (#485's lesson: weak signals must never override strong ones).
 */
const localMatchCache = new WeakMap<object, Map<string, unknown>>()

export function findCatalogEntryForLocal<T extends { name: string; npm?: string | null; url: string }>(
  plugins: readonly T[],
  name: string,
  identities: readonly string[] = [],
  hints: readonly string[] = [],
): T | null {
  const cacheKey = JSON.stringify([name, identities, hints])
  let byCatalog = localMatchCache.get(plugins)
  if (byCatalog === undefined) {
    byCatalog = new Map()
    localMatchCache.set(plugins, byCatalog)
  }
  const hit = byCatalog.get(cacheKey)
  if (hit !== undefined) return hit as T | null
  const result = findCatalogEntryForLocalUncached(plugins, name, identities, hints)
  byCatalog.set(cacheKey, result)
  return result
}

function findCatalogEntryForLocalUncached<T extends { name: string; npm?: string | null; url: string }>(
  plugins: readonly T[],
  name: string,
  identities: readonly string[],
  hints: readonly string[],
): T | null {
  const index = indexForCatalog(plugins)
  const byName = index.byName.get(name.toLowerCase()) ?? []
  const identitySet = new Set(identities.map(value => value.toLowerCase()))
  const hintSet = new Set(hints.map(value => value.toLowerCase()))
  if (identitySet.size > 0) {
    let bestPath: { plugin: T; index: number } | undefined
    for (const id of identitySet) {
      const hit = index.byPath.get(id)
      if (hit !== undefined && (bestPath === undefined || hit.index < bestPath.index)) bestPath = hit
    }
    if (bestPath !== undefined) return bestPath.plugin
    const byNameSet = new Set(byName)
    let bestRoot: { plugin: T; index: number } | undefined
    for (const id of identitySet) {
      const candidates = index.byRepo.get(id)
      if (candidates === undefined) continue
      const hasTree = index.treeRepos.has(id)
      for (const candidate of candidates) {
        if (bestRoot !== undefined && candidate.index >= bestRoot.index) break
        if (!hasTree || byNameSet.has(candidate.plugin)) {
          bestRoot = candidate
          break
        }
      }
    }
    if (bestRoot !== undefined) return bestRoot.plugin
    return null
  }
  if (byName.length === 1) {
    const only = byName[0]!
    if (hintSet.size > 0 && !catalogKeysMatchHints(index.keysOf.get(only), hintSet)) return null
    return only
  }
  if (byName.length > 1 && hintSet.size > 0) {
    const hinted = byName.find(plugin => catalogKeysMatchHints(index.keysOf.get(plugin), hintSet))
    if (hinted !== undefined) return hinted
  }
  return null
}

function catalogEntriesByName<T extends { name: string; npm?: string | null; url: string }>(
  plugins: readonly T[],
  name: string,
): T[] {
  return indexForCatalog(plugins).byName.get(name.toLowerCase()) ?? []
}

export type CatalogRestoreReason = 'no-catalog' | 'repo-mismatch'

/**
 * Why a local restore was blocked, when findCatalogEntryForLocal returned
 * null — and, when it matched, whether anything but the NAME agreed.
 *
 * `verified` is the difference between "put this back where it came from"
 * and "install the catalog's plugin that happens to share this name". A
 * local checkout with no declared repo — no git remote, no `repository`
 * field — gives the market nothing to match on, so a unique same-named
 * catalog entry is a guess. Usually a good one (#429: the local copy IS a
 * tweaked copy of that entry). Not always: @liuwenji007 reported a fork of
 * their own `dsh-humanizer` restored to a different author's plugin of the
 * same name (#485), which is someone else's code arriving under a button
 * labelled "restore".
 *
 * The match is kept, because refusing it would break the ordinary case, and
 * the caller is told not to present it as a certainty.
 */
export function resolveCatalogRestore<T extends { name: string; npm?: string | null; url: string }>(
  plugins: readonly T[],
  name: string,
  identities: readonly string[] = [],
  hints: readonly string[] = [],
): { ok: true; entry: T; verified: boolean } | { ok: false; reason: CatalogRestoreReason } {
  const entry = findCatalogEntryForLocal(plugins, name, identities, hints)
  if (entry !== null) {
    // Evidence is what every other branch of the matcher requires; the
    // name-only branch is reachable only when there is none of it.
    const verified = identities.length > 0 || hints.length > 0
    return { ok: true, entry, verified }
  }
  const byName = catalogEntriesByName(plugins, name)
  if (byName.length === 0) return { ok: false, reason: 'no-catalog' }
  const identitySet = new Set(identities.map(value => value.toLowerCase()))
  const hintSet = new Set(hints.map(value => value.toLowerCase()))
  if (identitySet.size > 0 || hintSet.size > 0) return { ok: false, reason: 'repo-mismatch' }
  // Only ambiguous same-name rows reach here: a unique name with no evidence
  // would have matched inside findCatalogEntryForLocal.
  return { ok: false, reason: 'no-catalog' }
}
