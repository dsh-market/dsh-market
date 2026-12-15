/**
 * Catalog sources beyond the public one: an organization's own list of
 * plugins, in the same shape as the public `plugins.json`.
 *
 * Where they come from:
 * - the policy file's `catalogs` (locked; the user cannot remove them), and
 * - the user's own, added in the market's settings (stored in the profile's
 *   market state) unless the policy says `"userCatalogs": false`.
 *
 * This module holds everything about them EXCEPT the public catalog, whose
 * fetch path (and its 304 validator) stays in src/registry.ts exactly as it
 * was. `loadRegistry` there calls in here only when something is configured;
 * with nothing configured it never gets here, which is what makes "no policy,
 * no user catalogs" the same requests as before.
 *
 * ## Failure
 *
 * A source that cannot be read costs the user that source, not the market:
 * every source is fetched on its own, what loaded is merged, and each failure
 * is reported per source as a code plus detail (`SourceError`) for the UI to
 * say in the user's language. Secrets: header values and `.npmrc` tokens are
 * never put into a message — {@link scrub} removes any configured header value
 * and URL credentials from every failure text before it leaves this module.
 */

import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { readFileSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePublicAddress } from './backup.ts'
import { BODY_STALL_TIMEOUT_MS, HEADERS_TIMEOUT_MS, readBodyWhileProgressing } from './body-progress.ts'
import { compareSemver, isSemver } from './check.ts'
import { expandHomePath } from './home-paths.ts'
import { logEvent } from './log.ts'
import { marketFetch } from './net.ts'
import { isInsideOfflineRoot, resolveBundleFile } from './offline.ts'
import {
  asLabel, CATALOG_ID_RE, expandEnv, getPolicy, globMatch, pinnedVersion, PUBLIC_SOURCE_ID, type LocalizedLabel, type Policy,
} from './policy.ts'
import type { Registry, RegistryPlugin } from './registry.ts'
import { NPM_NAME_RE } from './sources.ts'

/** A saved user catalog: a URL or an absolute file path, nothing secret. */
export interface UserCatalog {
  id: string
  url?: string
  file?: string
}

export const MAX_USER_CATALOGS = 8

export type SourceErrorCode =
  | 'network' | 'timeout' | 'auth' | 'http' | 'invalid' | 'empty' | 'file' | 'env' | 'policy'

/** What went wrong with one source: a code the UI words, plus a short detail. */
export interface SourceError {
  code: SourceErrorCode
  detail: string
}

/** What the settings list and the Discover banner know about one source. No secrets, ever. */
export interface SourceInfo {
  id: string
  kind: 'public' | 'policy' | 'user'
  label: LocalizedLabel
  /** Host and path (or file path) for display; no credentials, no query. */
  where: string
  /** `off`: the policy turned the public catalog off. */
  status: 'ok' | 'failed' | 'off'
  count: number
  /** Entries skipped because they were not usable (no name, no link, no category). */
  skipped: number
  error?: SourceError
  /** Set by the organization: the user cannot remove or switch it. */
  locked: boolean
  /** Its entries install from package files shipped with it, not from a registry. */
  offline?: true
}

/** The public catalog's label, as plugin cards and the source list show it. */
export const PUBLIC_LABEL: LocalizedLabel = { zh: '公开目录', en: 'Public catalog' }

/** A source ready to fetch: what to read, and the headers it needs. */
export interface ExtraSource {
  id: string
  kind: 'policy' | 'user'
  label: LocalizedLabel
  url?: string
  file?: string
  /** Unexpanded; `${ENV}` is expanded per request. */
  headers: Record<string, string>
}

// ---------------------------------------------------------------------------
// Configuration: policy + the user's saved catalogs.

let userCatalogs: UserCatalog[] = []

/** Replace the user's saved catalogs (read from the profile's market state). */
export function setUserCatalogs(list: readonly UserCatalog[]): void {
  userCatalogs = [...list]
}

export function currentUserCatalogs(): readonly UserCatalog[] {
  return userCatalogs
}

export interface CatalogConfig {
  policy: Policy
  publicEnabled: boolean
  extras: ExtraSource[]
  /** Anything beyond "the public catalog and nothing else". */
  active: boolean
  /** Changes whenever what would be fetched (or filtered) changes. */
  signature: string
}

/** Where a user catalog reads from, with the host's own tilde forms expanded. */
function userSource(entry: UserCatalog): ExtraSource {
  const fallback = fallbackLabel(entry)
  return {
    id: entry.id,
    kind: 'user',
    label: fallback,
    ...(entry.url !== undefined ? { url: entry.url } : {}),
    ...(entry.file !== undefined ? { file: entry.file } : {}),
    headers: {},
  }
}

/** Host name or file name: a label for a catalog that did not name itself. */
export function fallbackLabel(entry: Pick<UserCatalog, 'url' | 'file'>): LocalizedLabel {
  let text = ''
  if (entry.url !== undefined) {
    try { text = new URL(entry.url).hostname } catch { text = '' }
  } else if (entry.file !== undefined) {
    text = basename(entry.file, extname(entry.file))
  }
  text = text === '' ? 'catalog' : text.slice(0, 40)
  return { zh: text, en: text }
}

/** The sources and filters in force right now. Cheap: the policy is cached. */
export function catalogConfig(): CatalogConfig {
  const policy = getPolicy()
  const extras: ExtraSource[] = policy.catalogs.map(entry => ({
    id: entry.id,
    kind: 'policy',
    label: entry.label,
    ...(entry.url !== undefined ? { url: entry.url } : {}),
    ...(entry.file !== undefined ? { file: entry.file } : {}),
    headers: entry.headers,
  }))
  if (policy.userCatalogs) {
    const taken = new Set(extras.map(source => source.id))
    for (const entry of userCatalogs) {
      if (!taken.has(entry.id)) extras.push(userSource(entry))
    }
  }
  const active = extras.length > 0 || !policy.publicCatalog || policy.allow !== null || policy.deny.length > 0 || Object.keys(policy.pins).length > 0
  return {
    policy,
    publicEnabled: policy.publicCatalog,
    extras,
    active,
    signature: JSON.stringify([
      policy.publicCatalog, policy.allow, policy.deny, policy.pins,
      extras.map(source => [source.id, source.url ?? null, source.file ?? null, source.headers]),
    ]),
  }
}

// ---------------------------------------------------------------------------
// Failures, without secrets.

/** Remove URL credentials, query strings, and any configured header value from a text. */
export function scrub(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join('***')
    // `Bearer abc` is configured whole, but a server may echo only the token.
    const token = /^\s*(?:bearer|basic|token)\s+(\S+)\s*$/iu.exec(secret)?.[1]
    if (token !== undefined && token.length >= 4) out = out.split(token).join('***')
  }
  return out
    .replace(/(\bhttps?:\/\/)[^\s/@]+@/giu, '$1***@')
    .replace(/(\bhttps?:\/\/[^\s?#]+)\?[^\s#]*/giu, '$1?***')
}

/** The plain location of a source for display: host and path, or the file path. */
export function displayWhere(source: Pick<ExtraSource, 'url' | 'file'>): string {
  if (source.file !== undefined) return source.file
  if (source.url === undefined) return ''
  try {
    const url = new URL(source.url)
    return `${url.host}${url.pathname === '/' ? '' : url.pathname}`
  } catch {
    return ''
  }
}

function failure(error: unknown, secrets: readonly string[]): SourceError {
  if (error instanceof SourceFailure) return { code: error.code, detail: scrub(error.detail, secrets).slice(0, 200) }
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : ''
  const detail = scrub(cause !== '' && /fetch failed/iu.test(message) ? cause : message, secrets).slice(0, 200)
  if (name === 'TimeoutError' || /timeout|timed out|no new data/iu.test(message)) return { code: 'timeout', detail }
  return { code: 'network', detail }
}

class SourceFailure extends Error {
  readonly code: SourceErrorCode
  readonly detail: string
  constructor(code: SourceErrorCode, detail: string) {
    super(`${code}: ${detail}`)
    this.code = code
    this.detail = detail
  }
}

// ---------------------------------------------------------------------------
// Reading one source.

interface Cached {
  /** What the validator belongs to: the location and the expanded headers. */
  stamp: string
  etag: string | null
  modified: string | null
  /** File sources: change detection. */
  fileStamp: string | null
  digest: string
  registry: Registry
  label: LocalizedLabel | null
  skipped: number
  offline: boolean
}

const cache = new Map<string, Cached>()
const lastLogged = new Map<string, string>()

/** Drop every validator, so the next read of each source is unconditional. */
export function forgetExtraCatalogs(): void {
  cache.clear()
}

/**
 * A git source an entry may install from, as pnpm's spec, or null.
 *
 * https and ssh remotes (plus plain http for hosts that only speak it), an
 * optional `#ref`. A password in the address is refused: a catalog is shared
 * text, and a secret does not belong in it. ssh keys are the machine's own.
 */
export function normalizeGitSpec(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  const ref = '(?:#[A-Za-z0-9][A-Za-z0-9._/@^~+-]{0,120})?'
  let spec: string | null = null
  if (new RegExp(`^git\\+(?:https?|ssh)://[^\\s#@:/]+(?::\\d+)?(?:/[^\\s#]*)?${ref}$`, 'u').test(text.replace(/\/\/[^\s/@]*@/u, '//'))) spec = text
  else if (new RegExp(`^(?:https?|ssh)://[^\\s#]+\\.git${ref}$`, 'u').test(text.replace(/\/\/[^\s/@]*@/u, '//'))) spec = `git+${text}`
  else {
    const scp = new RegExp(`^([A-Za-z0-9._-]+)@([A-Za-z0-9][A-Za-z0-9.-]*):([^\\s#]+)(${ref})$`, 'u').exec(text)
    if (scp !== null) spec = `git+ssh://${scp[1]!}@${scp[2]!}/${scp[3]!}${scp[4] ?? ''}`
  }
  if (spec === null) return null
  try {
    const url = new URL(spec.replace(/^git\+/u, '').replace(/#.*$/u, ''))
    if (url.password !== '' || (url.protocol !== 'ssh:' && url.username !== '')) return null
    // A host that starts with a dash would be read as an option by git.
    if (!/^[A-Za-z0-9[]/u.test(url.hostname)) return null
  } catch { return null }
  return spec
}

const FORMAT1_COMMIT_RE = /^[0-9a-f]{40}$/iu
// Must match `GIT_SUBPATH_SELECTOR_RE` in `src/dsh-cli.ts` (`[A-Za-z0-9._-/]`).
const FORMAT1_SUBPATH_RE = /^[A-Za-z0-9._/-]+$/u

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function localizedTextToRecord(value: unknown, maxLen: number): Record<string, string> | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    const text = trimmed.slice(0, maxLen)
    return { zh: text, en: text }
  }
  if (!isPlainObject(value)) return null
  const out: Record<string, string> = {}
  for (const [lang, raw] of Object.entries(value)) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '') continue
    out[lang] = trimmed.slice(0, maxLen)
  }
  if (Object.keys(out).length === 0) return null
  // Map BCP-47 region subtags (`zh-CN`, `en-US`, `ja-JP`) to the short codes
  // the market UI looks up when the short code is absent.
  for (const [lang, text] of Object.entries(out)) {
    const base = lang.toLowerCase().split(/[-_]/u)[0]
    if (base !== undefined && base !== '' && out[base] === undefined) out[base] = text
  }
  return out
}

function asSafeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (parsed.username !== '' || parsed.password !== '') return null
    if (!/^[A-Za-z0-9[]/u.test(parsed.hostname)) return null
    return parsed.href
  } catch {
    return null
  }
}

function cleanFormat1Subpath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/^\/+|\/+$/gu, '')
  if (cleaned === '') return ''
  if (!FORMAT1_SUBPATH_RE.test(cleaned)) return null
  const segments = cleaned.split('/')
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) return null
  return cleaned
}

function format1GitSpec(source: Record<string, unknown>): { gitSpec: string; repoUrl: string; commit: string; subpath: string } | null {
  if (typeof source.url !== 'string' || typeof source.commit !== 'string') return null
  const commit = source.commit.trim().toLowerCase()
  if (!FORMAT1_COMMIT_RE.test(commit)) return null
  let parsed: URL
  try {
    parsed = new URL(source.url.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') return null
  if (!/^[A-Za-z0-9[]/u.test(parsed.hostname)) return null
  let subpath = ''
  if (source.path !== undefined) {
    const cleaned = cleanFormat1Subpath(source.path)
    if (cleaned === null) return null
    subpath = cleaned
  }
  const suffix = subpath !== '' ? `&path:/${subpath}` : ''
  return {
    gitSpec: `git+${parsed.href}#${commit}${suffix}`,
    repoUrl: parsed.href,
    commit,
    subpath,
  }
}

function monorepoSubpathUrl(baseUrl: string, subpath: string, ref = 'HEAD'): string | null {
  if (subpath === '') return null
  try {
    const parsed = new URL(baseUrl)
    if (parsed.hostname.toLowerCase() !== 'github.com') return null
    const parts = parsed.pathname.split('/').filter(Boolean)
    if (parts.length !== 2) return null
    const repo = parts[1]!.replace(/\.git$/iu, '')
    return `https://github.com/${parts[0]!}/${repo}/tree/${ref}/${subpath}`
  } catch {
    return null
  }
}

function format1IconUrl(value: unknown, sourceUrl?: string): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  let parsed: URL
  try {
    if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed) || trimmed.startsWith('//')) {
      parsed = new URL(trimmed)
    } else if (sourceUrl !== undefined) {
      const base = new URL(sourceUrl)
      if (base.protocol !== 'https:') return null
      parsed = new URL(trimmed, base)
    } else {
      return null
    }
  } catch {
    return null
  }
  // Match the client's `safeIcon` boundary: HTTPS raster images only (no SVG,
  // no embedded credentials, no `data:`/`http:`/`file:`/`javascript:`).
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null
  if (/\.svg$/iu.test(parsed.pathname)) return null
  return parsed.href
}

function timestampToIsoDate(value: unknown): { date: string; ms: number } | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  const ms = value > 1e12 ? value : value * 1000
  const date = new Date(ms)
  const year = date.getUTCFullYear()
  if (!Number.isFinite(year) || year < 2000 || year > 2100) return null
  return { date: date.toISOString().slice(0, 10), ms }
}

function ownerFromUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.hostname.toLowerCase() === 'github.com') {
      const owner = parsed.pathname.split('/').filter(Boolean)[0]
      if (owner !== undefined) return owner
    }
  } catch { /* non-URL */ }
  return ''
}

/**
 * Normalize an official `@deepseek-ai/dsh-plugin-market-index` Format 1 document
 * into the market's internal `Registry` shape.
 *
 * Security boundary:
 * - Only validated npm package names (`NPM_NAME_RE`) and pinned HTTPS git
 *   commits (40-hex SHA + optional clean relative subpath) are accepted.
 * - Custom per-entry `source.registry` URLs are intentionally ignored so an
 *   index cannot redirect package installs to an unconfigured registry without
 *   the user's or organization's `.npmrc`.
 * - Icons are restricted to HTTPS raster URLs (relative paths resolved only
 *   against an HTTPS `sourceUrl`).
 */
function cleanFormat1Entries(
  doc: Record<string, unknown>,
  sourceUrl?: string,
): { plugins: RegistryPlugin[]; skipped: number; categories: Record<string, Record<string, string>>; updated: string; label: LocalizedLabel | null } {
  const plugins: RegistryPlugin[] = []
  let skipped = 0
  let newestMs = 0
  const today = new Date().toISOString().slice(0, 10)

  const categories: Record<string, Record<string, string>> = {}
  const docMeta = isPlainObject(doc.metadata) ? doc.metadata : null
  if (docMeta !== null && isPlainObject(docMeta.categories)) {
    for (const [id, rawCat] of Object.entries(docMeta.categories)) {
      if (id.trim() === '') continue
      const parsed = isPlainObject(rawCat)
        ? localizedTextToRecord(rawCat.title, 60)
        : localizedTextToRecord(rawCat, 60)
      if (parsed !== null) categories[id] = parsed
    }
  }

  const seenUrls = new Set<string>()
  for (const raw of doc.plugins as unknown[]) {
    if (!isPlainObject(raw)) { skipped += 1; continue }
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (!NPM_NAME_RE.test(name) || !Array.isArray(raw.versions) || raw.versions.length === 0) {
      skipped += 1
      continue
    }

    interface ParsedVersion {
      version: string
      publishMs: number
      publishDate: string | null
      kind: 'npm' | 'git'
      gitSpec?: string
      repoUrl?: string
      commit?: string
      subpath?: string
    }

    const validVersions: ParsedVersion[] = []
    for (const rawVer of raw.versions) {
      if (!isPlainObject(rawVer)) continue
      const version = typeof rawVer.version === 'string' ? rawVer.version.trim() : ''
      if (!isSemver(version)) continue
      if (!isPlainObject(rawVer.source)) continue
      const ts = timestampToIsoDate(rawVer.publishTimestamp)
      if (rawVer.source.type === 'npm') {
        validVersions.push({
          version,
          publishMs: ts?.ms ?? 0,
          publishDate: ts?.date ?? null,
          kind: 'npm',
        })
      } else if (rawVer.source.type === 'git') {
        const git = format1GitSpec(rawVer.source)
        if (git !== null) {
          validVersions.push({
            version,
            publishMs: ts?.ms ?? 0,
            publishDate: ts?.date ?? null,
            kind: 'git',
            gitSpec: git.gitSpec,
            repoUrl: git.repoUrl,
            commit: git.commit,
            subpath: git.subpath,
          })
        }
      }
    }

    if (validVersions.length === 0) { skipped += 1; continue }
    validVersions.sort((a, b) => compareSemver(b.version, a.version) || (b.publishMs - a.publishMs))
    const latest = validVersions[0]!
    if (latest.publishMs > newestMs) newestMs = latest.publishMs

    const repoObj = isPlainObject(raw.repository) ? raw.repository : null
    const repoDir = repoObj !== null ? cleanFormat1Subpath(repoObj.directory) : null
    const subpath = (latest.subpath !== undefined && latest.subpath !== '')
      ? latest.subpath
      : (repoDir !== null && repoDir !== '' ? repoDir : '')
    const baseUrl = asSafeHttpUrl(repoObj?.url)
      ?? asSafeHttpUrl(raw.homepage)
      ?? (latest.kind === 'git' ? latest.repoUrl! : `https://www.npmjs.com/package/${name}`)
    let url = (subpath !== '' ? monorepoSubpathUrl(baseUrl, subpath, latest.commit ?? 'HEAD') : null) ?? baseUrl
    // Ensure monorepo sibling packages sharing one repository URL never collide
    // in `mergeSources` or `/dsh-market/install` URL lookup.
    if (seenUrls.has(url.toLowerCase())) {
      url = latest.kind === 'npm'
        ? `https://www.npmjs.com/package/${name}`
        : `${url.replace(/#.*$/u, '')}#${encodeURIComponent(name)}`
    }
    seenUrls.add(url.toLowerCase())

    const author = typeof raw.author === 'string'
      ? raw.author.trim()
      : isPlainObject(raw.author) && typeof raw.author.name === 'string'
        ? raw.author.name.trim()
        : ''
    const owner = author !== '' ? author : ownerFromUrl(url)

    const description = localizedTextToRecord(raw.description, 400)
      ?? localizedTextToRecord(raw.title, 200)
      ?? {}

    const meta = isPlainObject(raw.metadata) ? raw.metadata : null
    const rawCategory = meta?.category
    const categoryList = (Array.isArray(rawCategory) ? rawCategory : [rawCategory])
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .map(item => item.trim())
    const category = categoryList.length === 0
      ? 'other'
      : categoryList.length === 1 ? categoryList[0]! : categoryList

    const icon = format1IconUrl(raw.icon, sourceUrl)
    const sortKeys = meta !== null && isPlainObject(meta.sortKeys) ? meta.sortKeys : null
    const downloads = sortKeys !== null && typeof sortKeys.downloads === 'number' && Number.isFinite(sortKeys.downloads) && sortKeys.downloads >= 0
      ? Math.trunc(sortKeys.downloads)
      : undefined
    const stars = sortKeys !== null && typeof sortKeys.stars === 'number' && Number.isFinite(sortKeys.stars) && sortKeys.stars >= 0
      ? Math.trunc(sortKeys.stars)
      : undefined

    plugins.push({
      name,
      owner,
      url,
      category,
      description,
      npm: latest.kind === 'npm' ? name : null,
      install: latest.kind === 'npm' ? name : latest.gitSpec!,
      added: latest.publishDate ?? today,
      version: latest.version,
      ...(latest.kind === 'git' ? { git: latest.gitSpec! } : {}),
      ...(icon !== null ? { icon } : {}),
      ...(downloads !== undefined ? { downloads } : {}),
      ...(stars !== undefined ? { stars } : {}),
    })
  }

  return {
    plugins,
    skipped,
    categories,
    updated: newestMs > 0 ? new Date(newestMs).toISOString().slice(0, 10) : (typeof doc.updated === 'string' ? doc.updated : ''),
    label: localizedTextToRecord(doc.title, 60) ?? asLabel(doc.label ?? doc.name),
  }
}

/** Entries a private catalog may carry, made safe to hand to the rest of the market. */
function cleanEntries(value: unknown, baseDir?: string, sourceUrl?: string): { plugins: RegistryPlugin[]; skipped: number; categories: Record<string, Record<string, string>>; updated: string; label: LocalizedLabel | null } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new SourceFailure('invalid', 'not a catalog document')
  const doc = value as Record<string, unknown>
  if (typeof doc.format === 'number') {
    if (doc.format !== 1) throw new SourceFailure('invalid', `unsupported market index format ${String(doc.format)}`)
    if (!Array.isArray(doc.plugins)) throw new SourceFailure('invalid', 'no "plugins" list')
    return cleanFormat1Entries(doc, sourceUrl)
  }
  if (!Array.isArray(doc.plugins)) throw new SourceFailure('invalid', 'no "plugins" list')
  const plugins: RegistryPlugin[] = []
  let skipped = 0
  const today = new Date().toISOString().slice(0, 10)
  for (const raw of doc.plugins as unknown[]) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { skipped += 1; continue }
    const entry = raw as Record<string, unknown>
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    const url = typeof entry.url === 'string' ? entry.url.trim() : ''
    const categories = (Array.isArray(entry.category) ? entry.category : [entry.category])
      .filter((item): item is string => typeof item === 'string' && item !== '')
    if (name === '' || !/^https?:\/\//iu.test(url) || categories.length === 0) { skipped += 1; continue }
    const npm = typeof entry.npm === 'string' && entry.npm !== '' ? entry.npm : null
    const description = typeof entry.description === 'string'
      ? { zh: entry.description, en: entry.description }
      : entry.description !== null && typeof entry.description === 'object' && !Array.isArray(entry.description)
        ? Object.fromEntries(Object.entries(entry.description as Record<string, unknown>).filter(([, text]) => typeof text === 'string')) as Record<string, string>
        : {}
    // A catalog cannot claim to be another source: the market stamps `source`
    // itself after the merge, so a stray one is dropped here.
    const {
      source: _claimed, offlineTarball: _offline, pinned: _pinned, git: _git, tarball: declaredTarball, screenshots: _shots, ...rest
    } = entry as Record<string, unknown>
    // A package file that ships with the catalog: resolved here, once, against
    // the catalog's own directory, and kept as an absolute path the install
    // reads. The request never names a path; a bad one skips the entry.
    let offlineTarball: string | undefined
    if (typeof declaredTarball === 'string' && baseDir !== undefined && !/^https?:/iu.test(declaredTarball)) {
      const resolved = resolveBundleFile(baseDir, declaredTarball)
      if (resolved === null) { skipped += 1; continue }
      offlineTarball = resolved
    }
    const git = normalizeGitSpec(entry.git)
    if (entry.git !== undefined && git === null) { skipped += 1; continue }
    const screenshots = Array.isArray(entry.screenshots)
      ? entry.screenshots.filter((item): item is string => typeof item === 'string' && /^https:\/\//iu.test(item)).slice(0, 6)
      : []
    plugins.push({
      ...rest,
      name,
      owner: typeof entry.owner === 'string' ? entry.owner : '',
      url,
      category: categories.length === 1 ? categories[0]! : categories,
      description,
      npm,
      install: typeof entry.install === 'string' && entry.install !== '' ? entry.install : npm ?? name,
      added: typeof entry.added === 'string' ? entry.added : today,
      ...(typeof declaredTarball === 'string' && offlineTarball === undefined ? { tarball: declaredTarball } : {}),
      ...(offlineTarball === undefined ? {} : { offlineTarball }),
      ...(git === null ? {} : { git }),
      ...(screenshots.length === 0 ? {} : { screenshots }),
    } as RegistryPlugin)
  }
  const categories: Record<string, Record<string, string>> = {}
  if (doc.categories !== null && typeof doc.categories === 'object' && !Array.isArray(doc.categories)) {
    for (const [id, label] of Object.entries(doc.categories as Record<string, unknown>)) {
      const parsed = asLabel(label)
      if (parsed !== null) categories[id] = parsed
    }
  }
  return {
    plugins,
    skipped,
    categories,
    updated: typeof doc.updated === 'string' ? doc.updated : '',
    label: asLabel(doc.label ?? doc.name),
  }
}

function digestOf(bytes: string): string {
  return createHash('sha1').update(bytes).digest('hex').slice(0, 16)
}

const MAX_CATALOG_REDIRECTS = 5
const MAX_REMOTE_CATALOG_REDIRECTS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/** Well-known cloud instance-metadata hostnames blocked for every catalog fetch. */
const METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'instance-data',
  'instance-data.ec2.internal',
])

function unbracketedHost(hostname: string): string {
  const lower = hostname.toLowerCase()
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
}

/** Decode an IPv4-mapped IPv6 literal (`::ffff:169.254.x.x` or WHATWG hex `::ffff:a9fe:a9fe`). */
function ipv4FromMappedIpv6(bare: string): string | null {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(bare)
  if (dotted !== null) return dotted[1]!
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/iu.exec(bare)
  if (hex !== null) {
    const hi = Number.parseInt(hex[1]!, 16)
    const lo = Number.parseInt(hex[2]!, 16)
    if (Number.isFinite(hi) && Number.isFinite(lo)) {
      return `${String((hi >> 8) & 0xff)}.${String(hi & 0xff)}.${String((lo >> 8) & 0xff)}.${String(lo & 0xff)}`
    }
  }
  return null
}

/** Whether an IPv4 or IPv6 literal points at a link-local or cloud metadata address. */
export function isMetadataOrLinkLocalIp(ip: string): boolean {
  const bare = unbracketedHost(ip)
  const family = isIP(bare)
  if (family === 4) {
    const octets = bare.split('.').map(Number)
    if (octets.length !== 4) return false
    const [a, b, c, d] = octets
    // 169.254.0.0/16 (link-local + AWS/GCP/Azure IMDS) and 100.100.100.200 (Alibaba Cloud IMDS)
    if (a === 169 && b === 254) return true
    if (a === 100 && b === 100 && c === 100 && d === 200) return true
    return false
  }
  if (family === 6) {
    const mapped = ipv4FromMappedIpv6(bare)
    if (mapped !== null) return isMetadataOrLinkLocalIp(mapped)
    // Link-local fe80::/10
    const first = Number.parseInt(bare.split(':', 1)[0] || '0', 16)
    if (Number.isFinite(first) && first >= 0xfe80 && first <= 0xfebf) return true
    // AWS IPv6 IMDS fd00:ec2::254
    if (/^fd00:0*ec2:(?:0*:){0,5}0*254$/iu.test(bare)) return true
    return false
  }
  return false
}

/** Whether a URL hostname names a cloud metadata or link-local endpoint. */
export function isMetadataOrLinkLocalTarget(hostname: string): boolean {
  const bare = unbracketedHost(hostname).replace(/\.$/u, '')
  if (bare === '') return true
  if (METADATA_HOSTNAMES.has(bare)) return true
  if (isIP(bare) !== 0) return isMetadataOrLinkLocalIp(bare)
  return false
}

export interface CatalogFetchOptions {
  /** True when initiated by a remote `--trusted-host` request rather than local loopback/Desktop. */
  remoteRequest?: boolean
  /** Override public-IP resolver (for deterministic tests). */
  resolvePublic?: (hostname: string) => Promise<{ address: string; family: 4 | 6 }>
  /** Override DNS lookup used for metadata/link-local guard on local/policy URLs (tests). */
  lookupHost?: (hostname: string) => Promise<Array<{ address: string }>>
}

async function defaultLookupHost(hostname: string): Promise<Array<{ address: string }>> {
  return await lookup(hostname, { all: true, verbatim: true })
}

async function validateCatalogUrl(target: URL, options: CatalogFetchOptions): Promise<void> {
  if (isMetadataOrLinkLocalTarget(target.hostname)) {
    throw new SourceFailure('http', 'blocked address')
  }
  if (options.remoteRequest === true) {
    if (target.protocol !== 'https:') {
      throw new SourceFailure('http', 'blocked address')
    }
    try {
      const resolved = await (options.resolvePublic ?? resolvePublicAddress)(target.hostname)
      if (isMetadataOrLinkLocalIp(resolved.address)) {
        throw new SourceFailure('http', 'blocked address')
      }
    } catch (error) {
      if (error instanceof SourceFailure) throw error
      throw new SourceFailure('http', 'blocked address')
    }
    return
  }
  // Local user and admin policy catalogs may use internal HTTP/private IPs
  // (ENTERPRISE.md), and corporate proxies may resolve internal names that
  // local DNS cannot. Still block any hostname that resolves locally to a
  // cloud-metadata or link-local IP.
  const bare = unbracketedHost(target.hostname)
  if (isIP(bare) === 0) {
    let addresses: Array<{ address: string }> = []
    try {
      addresses = await (options.lookupHost ?? defaultLookupHost)(bare)
    } catch {
      // Unresolvable locally (e.g. proxy-only internal hostname or test stub).
    }
    if (addresses.some(({ address }) => isMetadataOrLinkLocalIp(address))) {
      throw new SourceFailure('http', 'blocked address')
    }
  }
}

async function fetchCatalogWithOriginBoundHeaders(
  url: string,
  headers: Record<string, string>,
  conditionalHeaders: Record<string, string>,
  signal: AbortSignal,
  options: CatalogFetchOptions = {},
): Promise<{ res: Response; sameOrigin: boolean }> {
  let currentUrl = url
  const initialUrl = new URL(url)
  await validateCatalogUrl(initialUrl, options)
  const initialOrigin = initialUrl.origin
  const maxRedirects = options.remoteRequest === true ? MAX_REMOTE_CATALOG_REDIRECTS : MAX_CATALOG_REDIRECTS
  let allowCustomHeaders = true

  for (let hop = 0; ; hop += 1) {
    const hopHeaders = allowCustomHeaders ? { ...headers, ...conditionalHeaders } : {}
    const res = await marketFetch(currentUrl, { signal, headers: hopHeaders, redirect: 'manual' })
    if (!REDIRECT_STATUSES.has(res.status)) return { res, sameOrigin: allowCustomHeaders }

    const location = res.headers.get('location')
    if (location === null) return { res, sameOrigin: allowCustomHeaders }
    void res.body?.cancel().catch(() => {})
    if (hop >= maxRedirects) throw new SourceFailure('http', 'too many redirects')

    let nextUrl: URL
    try {
      nextUrl = new URL(location, currentUrl)
    } catch {
      throw new SourceFailure('http', String(res.status))
    }
    if (
      (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:')
      || nextUrl.username !== ''
      || nextUrl.password !== ''
    ) {
      throw new SourceFailure('http', 'unsupported redirect')
    }
    await validateCatalogUrl(nextUrl, options)
    if (nextUrl.origin !== initialOrigin) allowCustomHeaders = false
    currentUrl = nextUrl.href
  }
}

/**
 * Read one source. Throws a {@link SourceFailure} the caller turns into an
 * error shown for this source only.
 *
 * `fresh` skips the validator: adding a catalog must test the real thing.
 */
async function readSource(
  source: ExtraSource, fresh: boolean, env: NodeJS.ProcessEnv, fetchOptions: CatalogFetchOptions = {},
): Promise<{ cached: Cached; secrets: string[] }> {
  const secrets: string[] = []
  const headers: Record<string, string> = {}
  const missing: string[] = []
  for (const [name, template] of Object.entries(source.headers)) {
    const expanded = expandEnv(template, env)
    missing.push(...expanded.missing)
    headers[name] = expanded.value
    if (expanded.value !== '') secrets.push(expanded.value)
  }
  if (missing.length > 0) {
    throw new SourceFailure('env', [...new Set(missing)].join(', '))
  }
  const previous = fresh ? undefined : cache.get(source.id)

  if (source.file !== undefined) {
    // A directory is an unpacked bundle: its catalog is `plugins.json` inside.
    const file = (() => {
      try { return statSync(source.file).isDirectory() ? join(source.file, 'plugins.json') : source.file } catch { return source.file }
    })()
    let info
    try { info = statSync(file) } catch (error) {
      throw new SourceFailure('file', (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found' : error instanceof Error ? error.message : String(error))
    }
    const fileStamp = `${String(info.mtimeMs)}:${String(info.size)}`
    const stamp = `file:${file}`
    if (previous !== undefined && previous.stamp === stamp && previous.fileStamp === fileStamp) return { cached: previous, secrets }
    let text: string
    try { text = readFileSync(file, 'utf8') } catch (error) {
      throw new SourceFailure('file', error instanceof Error ? error.message : String(error))
    }
    return { cached: remember(source, stamp, null, null, fileStamp, text, previous, dirname(file)), secrets }
  }

  const url = source.url!
  const stamp = `url:${url}:${digestOf(JSON.stringify(headers))}`
  const reusable = previous !== undefined && previous.stamp === stamp ? previous : undefined
  const conditionalHeaders: Record<string, string> = {}
  if (reusable?.etag != null) conditionalHeaders['if-none-match'] = reusable.etag
  else if (reusable?.modified != null) conditionalHeaders['if-modified-since'] = reusable.modified
  const controller = new AbortController()
  const deadline = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
  }, HEADERS_TIMEOUT_MS)
  let fetched: { res: Response; sameOrigin: boolean }
  try {
    fetched = await fetchCatalogWithOriginBoundHeaders(url, headers, conditionalHeaders, controller.signal, fetchOptions)
  } finally {
    clearTimeout(deadline)
  }
  const { res, sameOrigin } = fetched
  if (sameOrigin && res.status === 304 && reusable !== undefined) return { cached: reusable, secrets }
  if (res.status === 401 || res.status === 403) throw new SourceFailure('auth', String(res.status))
  if (!res.ok) throw new SourceFailure('http', String(res.status))
  const text = new TextDecoder().decode(await readBodyWhileProgressing(res, BODY_STALL_TIMEOUT_MS, 'the catalog'))
  return {
    cached: remember(
      source,
      stamp,
      sameOrigin ? res.headers.get('etag') : null,
      sameOrigin ? res.headers.get('last-modified') : null,
      null,
      text,
      previous,
    ),
    secrets,
  }
}

function remember(
  source: ExtraSource, stamp: string, etag: string | null, modified: string | null, fileStamp: string | null,
  text: string, previous: Cached | undefined, baseDir?: string,
): Cached {
  const digest = digestOf(text)
  // The same content is the same object: nothing downstream (the discovery
  // snapshot, the client's generation check) should see a change that is not one.
  if (previous !== undefined && previous.stamp === stamp && previous.digest === digest) {
    const kept = { ...previous, etag, modified, fileStamp }
    cache.set(source.id, kept)
    return kept
  }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch {
    throw new SourceFailure('invalid', 'not JSON')
  }
  const clean = cleanEntries(parsed, baseDir, source.url)
  if (clean.plugins.length === 0) throw new SourceFailure('empty', clean.skipped > 0 ? `${String(clean.skipped)} unusable entries` : '')
  const registry: Registry = {
    updated: clean.updated,
    count: clean.plugins.length,
    categories: clean.categories,
    plugins: clean.plugins,
  }
  const cached: Cached = { stamp, etag, modified, fileStamp, digest, registry, label: clean.label, skipped: clean.skipped, offline: clean.plugins.some(plugin => plugin.offlineTarball !== undefined) }
  cache.set(source.id, cached)
  return cached
}

export interface ExtraResult {
  info: SourceInfo
  registry: Registry | null
}

/** Read one source and report it; never throws. */
export async function loadExtra(
  source: ExtraSource,
  options: { fresh?: boolean; env?: NodeJS.ProcessEnv } & CatalogFetchOptions = {},
): Promise<ExtraResult> {
  const base = {
    id: source.id,
    kind: source.kind,
    where: displayWhere(source),
    locked: source.kind === 'policy',
  } as const
  const secrets = Object.values(source.headers)
  try {
    const { cached } = await readSource(source, options.fresh === true, options.env ?? process.env, {
      remoteRequest: options.remoteRequest,
      resolvePublic: options.resolvePublic,
      lookupHost: options.lookupHost,
    })
    lastLogged.delete(source.id)
    // A user's catalog may name itself; the organization's label always wins.
    const label = source.kind === 'user' && cached.label !== null ? cached.label : source.label
    return {
      info: { ...base, label, status: 'ok', count: cached.registry.plugins.length, skipped: cached.skipped, ...(cached.offline ? { offline: true as const } : {}) },
      registry: cached.registry,
    }
  } catch (error) {
    const reported = failure(error, secrets)
    const line = `${reported.code}:${reported.detail}`
    if (lastLogged.get(source.id) !== line) {
      lastLogged.set(source.id, line)
      logEvent('warn', 'catalog', `catalog source "${source.id}" (${base.where}) could not be read — ${reported.code}${reported.detail === '' ? '' : `: ${reported.detail}`}`)
    }
    return {
      info: { ...base, label: source.label, status: 'failed', count: 0, skipped: 0, error: reported },
      registry: null,
    }
  }
}

// ---------------------------------------------------------------------------
// Merging and filtering.

function repoKeyOf(entry: { name: string; owner?: string | null; url?: string | null }): string | null {
  if (typeof entry.url === 'string' && entry.url !== '') {
    try {
      const parsed = new URL(entry.url)
      if (parsed.hostname.toLowerCase() === 'github.com') {
        const parts = parsed.pathname.split('/').filter(Boolean)
        if (parts.length >= 2) return `${parts[0]}/${parts[1]!.replace(/\.git$/iu, '')}`
      }
    } catch { /* non-URL entry */ }
  }
  if (typeof entry.owner === 'string' && entry.owner.trim() !== '') {
    return `${entry.owner.trim()}/${entry.name}`
  }
  return null
}

function patternMatchesEntry(
  pattern: string,
  names: readonly string[],
  repoKey: string | null,
): boolean {
  if (names.some(name => globMatch(pattern, name))) return true
  // Only match `owner/repo` when the pattern explicitly looks like a repo glob
  // (contains `/` and is not an `@scope/pkg` npm pattern), so plain `a*` rules
  // never accidentally match unrelated packages by repository owner.
  if (repoKey !== null && pattern.includes('/') && !pattern.startsWith('@')) {
    return globMatch(pattern, repoKey)
  }
  return false
}

/** Whether the policy's `allow` / `deny` lists let this entry be shown and installed. */
export function entryAllowed(
  entry: Pick<RegistryPlugin, 'name' | 'npm'> & { owner?: string | null; url?: string | null },
  allow: readonly string[] | null,
  deny: readonly string[] = [],
): boolean {
  const names = [entry.name, typeof entry.npm === 'string' ? entry.npm : ''].filter(name => name !== '')
  const repoKey = repoKeyOf(entry)
  if (deny.length > 0 && deny.some(pattern => patternMatchesEntry(pattern, names, repoKey))) return false
  if (allow === null) return true
  return allow.some(pattern => patternMatchesEntry(pattern, names, repoKey))
}

export interface MergeInput {
  /** The public catalog, or null when it is off or failed. */
  publicRegistry: Registry | null
  publicInfo: SourceInfo | null
  /** In priority order: policy catalogs, then the user's. */
  extras: readonly { info: SourceInfo; registry: Registry | null }[]
  allow: readonly string[] | null
  /** Glob patterns hidden and blocked even when allowed. */
  deny?: readonly string[]
  /** The administrator's exact-version pins by npm package name. */
  pins?: Readonly<Record<string, string>>
}

/**
 * Combine the sources. Pure.
 *
 * - The same repository URL, or the same npm package, in two sources: the
 *   private one wins (earlier private sources before later ones). One plugin
 *   must not appear as two cards because two catalogs both list it.
 * - Private entries come first: they are why the organization set this up.
 * - Categories merge; a category id a private entry uses that nothing
 *   describes shows under its own id.
 * - `source` is stamped here on every private entry, and removed from public
 *   ones, so a catalog cannot pass itself off as another source.
 * - `allow` filters the union; `pins` fix the version an entry shows and installs.
 */
export function mergeSources(input: MergeInput): Registry {
  const taken = new Set<string>()
  const takenNpm = new Set<string>()
  const merged: RegistryPlugin[] = []
  const categories: Registry['categories'] = {}
  const infos: SourceInfo[] = []
  if (input.publicInfo !== null) infos.push(input.publicInfo)
  for (const { info, registry } of input.extras) {
    infos.push(info)
    if (registry === null) continue
    for (const plugin of registry.plugins) {
      const key = plugin.url.toLowerCase()
      const npm = typeof plugin.npm === 'string' ? plugin.npm.toLowerCase() : ''
      if (taken.has(key) || (npm !== '' && takenNpm.has(npm))) continue
      taken.add(key)
      if (npm !== '') takenNpm.add(npm)
      merged.push({ ...plugin, source: { id: info.id, label: info.label } })
    }
  }
  const publicPlugins = (input.publicRegistry?.plugins ?? []).flatMap(plugin => {
    if (taken.has(plugin.url.toLowerCase())) return []
    if (typeof plugin.npm === 'string' && takenNpm.has(plugin.npm.toLowerCase())) return []
    if (plugin.source === undefined) return [plugin]
    const { source: _stray, ...rest } = plugin
    return [rest as RegistryPlugin]
  })
  Object.assign(categories, input.publicRegistry?.categories ?? {})
  for (const { registry } of input.extras) {
    for (const [id, label] of Object.entries(registry?.categories ?? {})) categories[id] ??= label
  }
  const pins = input.pins ?? {}
  const deny = input.deny ?? []
  const plugins = [...merged, ...publicPlugins].filter(plugin => entryAllowed(plugin, input.allow, deny)).map(plugin => {
    const pin = typeof plugin.npm === 'string' && Object.keys(pins).length > 0 ? pinnedVersion(plugin.npm, { pins } as Policy) : undefined
    // A pinned entry shows the pinned version, and says why.
    return pin === undefined ? plugin : { ...plugin, version: pin, pinned: pin }
  })
  for (const plugin of plugins) {
    const ids = Array.isArray(plugin.category) ? plugin.category : [plugin.category]
    for (const id of ids) categories[id] ??= { zh: id, en: id }
  }
  const extraDigest = digestOf(JSON.stringify(input.extras.map(({ info, registry }) => [info.id, registry?.plugins ?? null])))
  const updated = input.publicRegistry === null
    ? `private-${extraDigest}`
    : input.extras.some(({ registry }) => registry !== null) ? `${input.publicRegistry.updated}+${extraDigest}` : input.publicRegistry.updated
  return { updated, count: plugins.length, categories, plugins, sources: infos }
}

// ---------------------------------------------------------------------------
// The user's own "add a catalog".

/** What a person typed into the add box, as a source, or why not. */
export function parseCatalogInput(text: string): { url?: string; file?: string } | { error: 'empty' | 'credentials' | 'unrecognized' } {
  const value = text.trim()
  if (value === '') return { error: 'empty' }
  if (/^https?:\/\//iu.test(value)) {
    try {
      const url = new URL(value)
      if (url.username !== '' || url.password !== '') return { error: 'credentials' }
      return { url: url.href }
    } catch {
      return { error: 'unrecognized' }
    }
  }
  if (/^file:\/\//iu.test(value)) {
    try { return { file: fileURLToPath(value) } } catch { return { error: 'unrecognized' } }
  }
  const expanded = expandHomePath(value)
  if (isAbsolute(expanded)) return { file: expanded }
  return { error: 'unrecognized' }
}

/** A stable id for a user catalog, so adding the same thing twice is one entry. */
export function userCatalogId(entry: { url?: string; file?: string }): string {
  return `user-${digestOf(entry.url ?? entry.file ?? '').slice(0, 8)}`
}

/** Read a candidate once, for the add box: the count on success, the reason on failure. */
export async function probeCatalog(
  entry: { url?: string; file?: string },
  env: NodeJS.ProcessEnv = process.env,
  options: CatalogFetchOptions = {},
): Promise<ExtraResult> {
  const id = userCatalogId(entry)
  return await loadExtra({
    id, kind: 'user', label: fallbackLabel(entry), ...entry, headers: {},
  }, { fresh: true, env, ...options })
}

/** The shape the id of a saved catalog must have; stored state is untrusted. */
export function validUserCatalog(value: unknown): UserCatalog | null {
  if (value === null || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const url = typeof raw.url === 'string' ? parseCatalogInput(raw.url) : null
  const file = typeof raw.file === 'string' && isAbsolute(raw.file) ? raw.file : null
  if ((url === null) === (file === null)) return null
  const where = url !== null ? ('url' in url ? { url: url.url } : null) : { file: file! }
  if (where === null) return null
  const id = userCatalogId(where)
  if (!CATALOG_ID_RE.test(id) || id === PUBLIC_SOURCE_ID) return null
  return { id, ...where }
}
