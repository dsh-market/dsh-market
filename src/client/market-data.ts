/**
 * Response shapes of the /dsh-market/* host routes plus the pure helpers the
 * Market UI shares between its section and toast components.
 */

import type { DiagnosticReportV1 } from '../diagnostics.ts'
import { findCatalogEntryForLocal } from '../catalog-local-match.ts'
import { SEARCH_SYNONYM_GROUPS } from '../search-synonyms.ts'
import { catalogReleaseSourceOf, NPM_NAME_RE, parseSourceUrl } from '../sources.ts'
import { imageAllowed, orgPolicy } from './org-policy.ts'
import type { StartupRepairSnapshot } from '../startup-repair-report.ts'
import type { CheckoutRecoveryStatus } from '../pending-checkout-links.ts'
export type { SharedHostPackageDependencyFinding } from '../diagnostics.ts'

/** Localized text keyed by language ('zh' / 'en'). */
export type LocalizedText = Record<string, string | undefined>

/** One registry entry from /dsh-market/registry. */
/**
 * Resolve a market API path against the page the UI is served from.
 *
 * Every call used to be root-absolute (`/dsh-market/…`), which the browser
 * resolves against the ORIGIN — so behind a reverse proxy that mounts dsh
 * under a prefix (`https://host/app/my-dsh/`), the panel rendered and then
 * every request in it went to `https://host/dsh-market/…`, missed the prefix
 * rule entirely, and 404'd (#345).
 *
 * Anchored on `document.baseURI`, which is the directory the host serves its
 * UI from. Safe for root deployments because that directory is `/` there, and
 * safe generally because the dsh web UI does not use path routing — measured
 * against a real dsh: `location.pathname` is `/` on the market page, not
 * `/settings/...`, so the directory really is the mount point rather than
 * wherever the user happens to have navigated.
 */
export function api(path: string): string {
  const relative = path.replace(/^\/+/, '')
  if (typeof document === 'undefined') return `/${relative}`
  // Keep search — callers such as installed-compatibility pass ?hostVersion=
  // (#1451). pathname alone dropped the query and the server answered 400.
  const url = new URL(relative, document.baseURI)
  return `${url.pathname}${url.search}`
}

export interface RegistryPlugin {
  name: string
  owner: string
  url: string
  npm?: string | null
  tarball?: string | null
  /** Server-provided revision of this GitHub-only entry's compatibility source. */
  compatibilityRevision?: string
  /** One legacy category id or several category ids. */
  category: string | string[]
  description?: LocalizedText
  stars?: number | null
  starsCheckedAt?: string | null
  /** Lifetime downloads of every public Release asset, not installations or users. */
  githubReleaseDownloads?: number | null
  githubReleaseDownloadsCheckedAt?: string | null
  /**
   * Registry downloads in the last 30 days (npm + npmmirror when available),
   * when the entry has a published package. Absent means "no npm package" —
   * a coverage gap, not a zero.
   */
  downloads?: number | null
  /** Optional 30-day breakdown between npmjs.org and registry.npmmirror.com. */
  downloadsNpm?: number | null
  downloadsNpmmirror?: number | null
  /** Source-reported download window; absent dates must not be inferred. */
  downloadsStart?: string | null
  downloadsEnd?: string | null
  downloadsCheckedAt?: string | null
  /**
   * Catalog npm `latest` (awesome-dsh-plugin / dsh-market#348). Shown in the
   * discover byline only when it is a non-empty string.
   */
  version?: string | null
  added?: string
  install?: string
  /**
   * Catalog-side deprecation flags (#60): absent for every normal entry, so
   * catalogs without the fields render exactly as before.
   */
  deprecated?: boolean
  /** Catalog name of the suggested replacement plugin, when deprecated. */
  replacement?: string
  /**
   * Capability disclosure (#401), scanned at catalog build time from the
   * artifact a user would install. ABSENT means "never scanned" and `[]`
   * means "scanned, nothing detected" — the card renders those two as
   * different sentences (未扫描 / 未检出), because only one of them is a
   * statement about the plugin. Never a verdict: see `capabilityNote`.
   */
  capabilities?: string[]
  capabilityRedLines?: string[]
  capabilityCheckedAt?: string | null
  /** Catalog-declared storefront tile; same image gate as screenshots; optional. */
  icon?: string | null
  /** Author-curated screenshot URLs from the registry (#61); optional. */
  screenshots?: string[]
  /** The version an administrator's policy fixed; the card says so. */
  pinned?: string
  /**
   * Which added catalog listed this entry. Absent for the public catalog's
   * own entries, so nothing about an ordinary card changes.
   */
  source?: { id: string; label: LocalizedText }
}

/** Category ids for one entry, de-duplicated in declaration order. */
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

/**
 * Whether an entry's link is a GitHub repository page. Entries from an added
 * catalog may link to any host, and the GitHub mark beside the name would
 * be a wrong promise for those.
 */
export function linksToGithub(plugin: Pick<RegistryPlugin, 'url' | 'source'>): boolean {
  // The public catalog is GitHub by definition; only added catalogs can differ.
  return plugin.source === undefined || parseSourceUrl(plugin.url) !== null
}

/** Why one catalog could not be read; the page words it, see `sourceErrorText`. */
export interface SourceError {
  code: 'network' | 'timeout' | 'auth' | 'http' | 'invalid' | 'empty' | 'file' | 'env' | 'policy'
  detail: string
}

/** What the server knows about one catalog source. Never carries a secret. */
export interface CatalogSourceInfo {
  id: string
  kind: 'public' | 'policy' | 'user'
  label: LocalizedText
  where: string
  status: 'ok' | 'failed' | 'off'
  count: number
  skipped: number
  error?: SourceError
  locked: boolean
  /** An imported offline bundle: its plugins install from files that came with it. */
  offline?: true
}

/** The catalog payload under `registry` in /dsh-market/registry. */
export interface Registry {
  /** Catalog generation marker; unchanged payload generations share caches. */
  updated: string
  count: number
  categories: Record<string, LocalizedText>
  plugins: RegistryPlugin[]
  /** Present only when more than the public catalog is configured. */
  sources?: CatalogSourceInfo[]
}

/** A source's name in the reader's language, then English, then whatever exists. */
export function sourceLabel(label: LocalizedText | undefined, lang: string): string {
  if (label === undefined) return ''
  return label[lang] || label.en || label.zh || Object.values(label).find(text => text !== undefined && text !== '') || ''
}

/** The sources a reader can filter by: only those that actually loaded. */
export function loadedSources(registry: Pick<Registry, 'sources'> | null): CatalogSourceInfo[] {
  return (registry?.sources ?? []).filter(source => source.status === 'ok')
}

/** The one-line reason a source failed, in the reader's words (what happened, what to do). */
export function sourceErrorText(error: SourceError | undefined, t: Translate): string {
  if (error === undefined) return t('srcErrNetwork')
  const key = {
    network: 'srcErrNetwork', timeout: 'srcErrTimeout', auth: 'srcErrAuth', http: 'srcErrHttp',
    invalid: 'srcErrInvalid', empty: 'srcErrEmpty', file: 'srcErrFile', env: 'srcErrEnv', policy: 'srcErrNetwork',
  }[error.code]
  return t(key).replace('{0}', error.detail)
}

/** Discovery-time verdict derived from a package's public manifest. */
export interface HostCompatibility {
  status: 'compatible' | 'incompatible' | 'unknown'
  basis: 'manifest' | 'undeclared' | 'unavailable'
  requirement: string | null
  declarations: Array<{ kind: 'engine' | 'peer' | 'dependency'; package?: string; range: string }>
  retryAfterMs?: number
  catalogChanged?: true
}

/** npm package name or GitHub catalog URL -> discovery-time host verdict. */
export type HostCompatibilityMap = Record<string, HostCompatibility>

/** Local manifest verdict and exact version read in the same snapshot. */
export type InstalledCompatibilityMap = Record<string, HostCompatibility & { version?: string }>

/**
 * The host requirement an installed row may show, and which version it
 * describes (#1406).
 *
 * The scan can only answer for a catalog entry's version — `describeEntry`
 * sends that version as the hint — while the card's version comes from the
 * profile. Those disagree the moment a package is installed or updated outside
 * the market, or updated past the release the daily catalog still lists, and
 * the row then carries a verdict about a copy the user does not have: a
 * release that declares `>=0.3.0-0` read as incompatible because the catalog
 * entry it replaced declared `<0.3.0-0`. The manifest on disk answers for the
 * version that is actually there, so it wins; the scan stays the answer for a
 * row with nothing on disk to read.
 */
export function installedRowCompatibility(
  onDisk: HostCompatibilityMap | undefined,
  name: string,
  scanKey: string | null,
  scan: HostCompatibilityMap,
): HostCompatibility | undefined {
  const local = onDisk?.[name]
  if (local !== undefined) return local
  return scanKey === null ? undefined : scan[scanKey]
}

/** Keep GitHub packages in one repository distinct, independently of their display names. */
export function hostCompatibilityKey(plugin: Pick<RegistryPlugin, 'npm' | 'url'>): string | null {
  if (typeof plugin.npm === 'string' && plugin.npm !== '') return NPM_NAME_RE.test(plugin.npm) ? plugin.npm : null
  return parseSourceUrl(plugin.url) === null ? null : plugin.url
}

/** Profile dependency map: package name → install spec. */
export type InstalledMap = Record<string, string>

/**
 * Add active profile Bundles as presence-only catalog entries.
 *
 * The returned map is for catalog matching only. Update and uninstall flows
 * must keep using the dependency-only map because a Bundle supplied by the
 * dsh installation is not owned by the profile package manager.
 */
/** Why a queued operation may no longer be run. */
export type QueuedRowStaleReason = 'gone' | 'no-update' | 'target-changed'

/**
 * Whether a queued operation still applies — `null` when it does.
 *
 * A queued row drains with NO confirmation; that is what queueing means. So a
 * row restored from an old session is a destructive operation launched from a
 * decision the user may have taken back since: queue an uninstall at 10:00,
 * remove the plugin by hand, open the market at 15:00 and it would run. Every
 * kind therefore has to be true RIGHT NOW, and this is the one place that
 * decides — the restore in MarketSection reports what it returns instead of
 * executing it.
 *
 * `install` asks the catalog (the entry may have been delisted), `uninstall`
 * asks the installed map (it may be gone, or the user may have reinstalled
 * it), and `update` asks both plus the update check (the pending release may
 * have landed already).
 */
export function queuedRowApplies(
  row: { kind: 'install' | 'update' | 'uninstall'; name: string; url?: string; restore?: boolean; eligibleVersion?: string; compatVersion?: string; compatibleVersion?: string },
  world: { installed: InstalledMap; updates: Record<string, UpdateStatus>; plugins: readonly RegistryPlugin[] },
): QueuedRowStaleReason | null {
  if (row.kind === 'install') {
    if (row.url === undefined) return 'gone'
    return world.plugins.some(plugin => plugin.url === row.url) ? null : 'gone'
  }
  if (world.installed[row.name] === undefined) return 'gone'
  // A profile-wide wait (#1252) is not "no update any more": the update is
  // still there, it just cannot start yet. Keep the row; the drain says why.
  if (row.kind === 'update' && world.updates[row.name]?.updateAvailable !== true
    && world.updates[row.name]?.profileBlocked === undefined) {
    // A local restore replaces a checkout, not a newer release.
    if (row.restore === true && world.updates[row.name]?.kind === 'linked' &&
        findCatalogEntryForLocal(world.plugins, row.name) !== null) return null
    return 'no-update'
  }
  if (row.kind === 'update' && row.compatVersion === undefined && row.restore !== true &&
      row.compatibleVersion !== world.updates[row.name]?.compatibleVersion) return 'target-changed'
  if (row.kind === 'update' && row.eligibleVersion !== undefined &&
      row.eligibleVersion !== world.updates[row.name]?.eligibleVersion) return 'target-changed'
  return null
}

export function installedForCatalog(installed: InstalledMap, bundles: readonly string[]): InstalledMap {
  return Object.fromEntries([
    ...bundles.map(name => [name, '*'] as const),
    ...Object.entries(installed),
  ])
}

/** Strong repo identities discovered for local link:/file: dependencies (#141). */
export type InstalledRepoIdentities = Record<string, string[]>

/** Weak Git-origin hints used only to disambiguate multiple same-named entries. */
export type InstalledRepoHints = Record<string, string[]>

/** Response of the /dsh-market/gist export action. */
export interface GistExportResult {
  ok: boolean
  gistId: string
  gistUrl: string
}

/**
 * A `link:` the desktop host wrote for one of its generations (#497). The
 * test the server applies (`isGenerationLink` in sources.ts), repeated here
 * because the client bundle cannot import server modules.
 */
export function isGenerationSpec(spec: string): boolean {
  return /^link:/i.test(spec) && /(?:^|[\\/])\.generations[\\/]live[\\/]/i.test(spec)
}

/** Per-package update status from /dsh-market/updates. */
export interface UpdateStatus {
  updateAvailable?: boolean
  /** The source could not be checked, so false is not a no-update verdict. */
  checkFailed?: true
  /** Server-verified precise Desktop stable npm update target. */
  eligibleVersion?: string
  /** Exact alternate release compatible with the running host. */
  compatibleVersion?: string
  /** A newer release requires another host, and no eligible compatible upgrade was found. */
  hostUpdateBlocked?: { version: string; requirement: string | null; hostVersion: string }
  version?: string | null
  /** The latest check failed; any retained update facts came from an earlier successful check. */
  checkError?: 'unavailable'
  /** `github` | `npm` | `linked` | `generation` — the last is a host-managed
      install (#497): `latest` names a newer release, never an offer. */
  kind?: string
  /** What is installed and what the source of truth offers. For a github
      install `current` is the installed commit and `latest` is the repository
      package.json version when readable and comparable (#1512), else the
      remote commit. */
  current?: string | null
  latest?: string | null
  /** With a github version target (#1512), the remote commit that version was
      read from. Update notes keep using this commit as their range boundary. */
  latestCommit?: string
  /** A plain dependency, not a plugin (#793): a newer release may exist but is never offered. */
  notAPlugin?: boolean
  /** A newer build on a tag other than `latest` (#867): named so a pin ahead of
      `latest` does not read as "up to date", never an automatic offer. */
  newerPrerelease?: string
  /** Floating git install whose line moved without a release (#824): the
      unreleased HEAD, shown as a neutral badge — newer commits exist, but the
      market installs versions, not branch heads. */
  unreleasedCommit?: string
  /** Updating this local package switches it to its matched online release. */
  restoreRequired?: boolean
  /** A newer release is still waiting (#945). An older mature release may
      remain available as `eligibleVersion` (#991); this names the held latest.
      `estimated` means the publication time is unknown, not a release-age ETA. */
  heldUpdate?: { latest: string; until: string; estimated?: true }
  /** Another release in this profile is still inside the safety wait, so no
      update can start (#1252). `readyAt` is null when the end is unknown. */
  profileBlocked?: { name: string; version: string; readyAt: string | null }
  /** Explicit source migration; never part of update-all. */
  sourceMigration?:
    | { kind: 'git-to-npm'; repo: string; target: string }
    /**
     * The package was renamed on npm (#1012). Only ever reported from a
     * recorded fact — a failed update that came back under another name — so
     * the row can offer the move instead of asking for uninstall + install.
     */
    | { kind: 'npm-rename'; from: string; target: string }
}

/** Why a Host-owned drain operation is still queued (#411). */
export interface DrainWaitWire {
  reason: 'agents'
  activeCount: number
  activeAgentIds: string[]
  since: number
}

/** One Host-owned deferred operation, as `/status` projects it. */
export interface DrainOperationWire {
  operationId: string
  kind: 'install' | 'update' | 'uninstall'
  name: string
  url?: string
  state: 'accepted' | 'draining' | 'queued-for-mutation' | 'running' | 'verifying' | 'succeeded' | 'failed' | 'cancelled'
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  wait: DrainWaitWire | null
  failure: { code: string; message: string } | null
  outcome: {
    needsRefresh: boolean
    restartRequired: boolean
    activation: string | null
    hot: boolean
  } | null
}

/** A terminal record that outlives a Host restart (no prompt or path data). */
export interface DrainHistoryWire {
  at: number
  id: string
  kind: 'install' | 'update' | 'uninstall'
  name: string
  state: 'succeeded' | 'failed' | 'cancelled'
  agentsAtStart: number
  agentsAtEnd: number
}

/** Poll payload from /dsh-market/status. */
export interface MarketStatus {
  /** Policy switches turned off or overridden by the organization; omitted when open. */
  policy?: Parameters<typeof import('./org-policy.ts').setOrgPolicy>[0]
  /** The official Desktop host's repair of updates interrupted before this start. */
  startupRepair?: StartupRepairSnapshot
  /** The market's own recovery of local links disconnected by a source switch. */
  checkoutRecovery?: CheckoutRecoveryStatus
  /** The market's own version — rendered in the heading so screenshots carry it. */
  version?: string
  /** Whether the profile package manager owns the market dependency. */
  selfManaged?: boolean
  /** True when the desktop installer bundles the market as an optional bundle (#1439). */
  selfHostBundled?: boolean
  /** Legacy single prefix for browser bundles predating githubRoutes. */
  githubProxy?: string | null
  /** Ordered per-service routes; null means the canonical GitHub URL. */
  githubRoutes?: {
    raw?: Array<string | null>
    avatar?: Array<string | null>
  }
  /** Saved UI escape route, if any. */
  githubProxyCustom?: string | null
  /** True when DSHM_GITHUB_PROXY owns the effective route. */
  githubProxyManaged?: boolean
  active?: boolean
  lastLine?: string
  seconds?: number
  installed?: InstalledMap
  pnpm?: boolean
  boot?: string
  /** pnpm ndjson stage, when the structured reporter produced events. */
  phase?: 'resolving' | 'downloading' | 'linking' | 'building' | null
  done?: number
  total?: number | null
  currentPackage?: string | null
  downloaded?: number | null
  size?: number | null
  /** True once the user asked to cancel and the host is killing the run. */
  cancelling?: boolean
  /**
   * The route-level operation lock (#91): stays true through install
   * post-processing after pnpm already exited (progress.active false).
   * Restart must not be offered while it is held.
   */
  busy?: boolean
  /**
   * Ids of currently running agents, sampled from the same guard that refuses
   * mutations while agents run. The client's install queue drains when this
   * is empty and the operation lock is free; absent means idle.
   */
  runningAgents?: string[]
  /** Whether this Host can hold Agents at the maintenance boundary (#411). */
  agentDrain?: boolean
  /** True while a deferred operation owns the mutation lane. */
  drainActive?: boolean
  /** Host-owned deferred operations, active first and recent terminal last. */
  drainOperations?: DrainOperationWire[]
  /** Terminal records from earlier Host processes (terminal journal). */
  drainHistory?: DrainHistoryWire[]
  /**
   * The process supervisor the host detected around itself (systemd, pm2),
   * or null/absent when none. Present so the UI can explain WHY the restart
   * button is missing instead of just omitting it (#229).
   */
  supervisor?: string | null
  /**
   * Debugger latch (#447): `'inspector'` when the host is under a debugger,
   * or null/absent otherwise. Kept separate from `supervisor` and from
   * `restart` so `allowRestart` settings are not conflated with debug state.
   */
  debugger?: string | null
  /**
   * Whether a restart asked for from THIS page could pass the host's fence
   * (#782). False behind a reverse proxy: the restart request is refused there
   * every time, so the banner explains instead of offering a button that cannot
   * work. Absent from an older host, which reads as "reachable" — the old
   * behaviour, never a button taken away on a guess.
   */
  restartReachable?: boolean
  /**
   * Whether this profile offers a market restart route at all. Absent from an
   * older host, which reads as "no button": the banner explains instead.
   */
  restart?: boolean
  /** DSH Desktop owns the process: the market cannot restart it. */
  desktopHost?: boolean
  /** The server can swap in its own newer version without a restart. */
  selfReload?: boolean
}

/**
 * Which explanation the restart banner carries when it has one (#229, #447,
 * #782). Order matters and is the point: a debugger is the strongest reason (the
 * host will not stop at all), then a proxy (the request itself cannot pass),
 * then a supervisor (restart is someone else's job), else the plain how-to.
 *
 * A pure function so the order is pinned by a test and not by the shape of a JSX
 * ternary — the three earlier states each added a branch to that ternary, and
 * the position of a new one is exactly what is easy to get wrong.
 */
export type RestartHintKey = 'restartHintDebugged' | 'restartHintViaProxy' | 'restartHintSupervised' | 'restartHint'
export function restartHintKey(state: {
  debuggerLatch: string | null
  restartReachable: boolean
  supervisor: string | null
}): RestartHintKey {
  if (state.debuggerLatch !== null) return 'restartHintDebugged'
  if (!state.restartReachable) return 'restartHintViaProxy'
  if (state.supervisor !== null) return 'restartHintSupervised'
  return 'restartHint'
}

/** Post-install activation state (P0-2), per installed package. */
export type ActivationState = 'live' | 'restart' | 'incompatible' | 'inert' | 'broken' | 'failed' | 'missing' | 'disabled'

export interface ActivationInfo {
  state: ActivationState
  reasons: string[]
  bundle: boolean
  hot: boolean
  /** Set when this package is a library another installed plugin pulled in (#634). */
  dependencyOf?: string
  /** The bundle that mounts this package by name — host-provided, not the profile's call (#1367). */
  hostProvided?: string
  /** Loaded by the user's own setup, which the market cannot see (#813). */
  loadedByProfile?: true
  /** Explicit dsh.kind library, without a plugin surface. */
  library?: true
  /** Set for an optional dsh-free-search extension (#1526), with `library` for the no-toggle treatment. */
  extensionOf?: 'dsh-free-search'
}

/**
 * The install command shown on a plugin's card, corrected for THIS profile
 * (#872).
 *
 * awesome-dsh-plugin generates the string once, for the catalog — always
 * `dsh plugin --profile web add <spec>` — which is right on a `web` profile
 * and wrong on every other one. On a desktop profile it is more than wrong:
 * the DSH CLI refuses a profile by that name, so the command as printed
 * cannot install anything there at all. Two outcomes, and the caller renders
 * them differently because the user's next step differs:
 *
 * - `command`: the text to show and copy, with the profile it names corrected;
 * - `unusable`: show no command at all (the market's own button is the way),
 *   because handing over a command that cannot work is worse than handing
 *   over none.
 *
 * A command with no `--profile` token is passed through untouched: it is not
 * this function's business to add one.
 */
export function installCommandFor(
  command: unknown,
  profile: string | null | undefined,
): { command: string | null; unusable: boolean } {
  if (typeof command !== 'string' || command.trim() === '') return { command: null, unusable: false }
  const named = /--profile(?:=|\s+)(\S+)/u.exec(command)
  if (named === null) return { command, unusable: false }
  const wanted = typeof profile === 'string' ? profile.trim() : ''
  if (wanted === '') return { command, unusable: false }
  // The CLI refuses the desktop profile by name — inside the running app it
  // can never be used, whatever the install layout is (src/index.ts states
  // the same rule where it chooses the plugin manager).
  if (wanted.toLowerCase() === 'desktop') return { command: null, unusable: true }
  if (named[1] === wanted) return { command, unusable: false }
  return { command: command.replace(named[0], `--profile ${wanted}`), unusable: false }
}

/** The /dsh-market/installed payload (fields the market UI consumes). */
export interface InstalledPayload {
  profile?: string
  installed: InstalledMap
  /** Strong source identities for local link:/file: dependencies (#141). */
  repoIdentities?: InstalledRepoIdentities
  /** Weak local Git-origin hints; never used to reject a unique match. */
  repoHints?: InstalledRepoHints
  activation?: Record<string, ActivationInfo>
  diagnostics?: DiagnosticReportV1
  live?: string[]
  /**
   * What each installed package's own manifest on disk declares about this
   * host (#1406). Present only for a package that is actually in
   * `node_modules`: a row with nothing on disk has no version to describe and
   * keeps asking the discovery scan.
   */
  installedCompatibility?: InstalledCompatibilityMap
  /** Plugins the user switched off; persisted across restarts (#60). */
  disabled?: string[]
  /**
   * Packages whose bundle rows the user patch layer (cordis.patch.yml)
   * disables / force-enables (port of dsh-plugin-hub). Covers toggles made
   * OUTSIDE the market — hand-edited patch files, the dsh CLI — which the
   * market's own disable list never sees.
   */
  patchDisabled?: string[]
  patchForced?: string[]
  /** Custom plugin groups: group name → member package names. */
  groups?: Record<string, string[]>
  /** Display order of group names. */
  groupOrder?: string[]
  /** Catalog entry URLs bookmarked for later install (#414). */
  favorites?: string[]
}

/**
 * A group's derived switch state: all members enabled / all disabled /
 * mixed / no members. Pure — the UI renders exactly this and the group
 * switch itself is never persisted (#60).
 */
export type GroupSwitchState = 'on' | 'off' | 'mixed' | 'empty'

export function groupSwitchState(members: string[] | undefined, disabled: ReadonlySet<string>): GroupSwitchState {
  const list = members ?? []
  if (list.length === 0) return 'empty'
  let anyOn = false
  let anyOff = false
  for (const member of list) {
    if (disabled.has(member)) anyOff = true
    else anyOn = true
  }
  return anyOn && anyOff ? 'mixed' : anyOff ? 'off' : 'on'
}

/**
 * What an installed row's on/off tag is allowed to claim (#1278).
 *
 * The tag reports switch membership: "off" means the market's disable list
 * holds this name. Membership is not availability — a bundle whose package
 * no longer resolves (installed failed, node_modules cleaned, declared by
 * hand) verifies as `missing` and is absent from that list, so the naive
 * answer would be "on": a row claiming a running plugin for a package no
 * boot can load, next to red text asking the user to reinstall it.
 *
 * `null` means the row keeps the activation's own diagnosis instead, which
 * is what inert and broken rows already do (#60).
 */
export function installedStateTag(off: boolean, state: ActivationState | undefined): 'on' | 'off' | null {
  if (state === 'missing') return null
  return off ? 'off' : 'on'
}

/** Registered theme definition surfaced by the theme service snapshot. */
export interface ThemeDef {
  id: string
  colorScheme?: string
  tokens?: Record<string, string | undefined>
}

/** Theme service snapshot; null when the composition has no theme service. */
export interface ThemeSnapshot {
  preference: string
  themes: ThemeDef[]
}

/** Bound locale translator for the dsh-market namespace. */
export type Translate = (key: string) => string

export interface MarketLocaleStore {
  subscribe(callback: () => void): () => void
  getSnapshot(): { active: string }
}

/** Match the languages for which the market registers its own dictionary. */
export function marketUiLocale(active: string): 'zh-CN' | 'en' | 'ja' | 'ru-RU' {
  const language = active.toLowerCase().split(/[-_]/)[0]
  return language === 'zh' ? 'zh-CN' : language === 'ja' ? 'ja' : language === 'ru' ? 'ru-RU' : 'en'
}

/** Release versions get a prefix and commit targets get a short SHA. */
export function displayLatest(latest: string): string {
  // Check commit SHAs before digit-leading versions (#1449): 10/16 of hex SHAs
  // start with 0-9, and semver releases always carry dots so they never match.
  if (/^(?:[0-9a-f]{12,40}|[0-9a-f]{64})$/i.test(latest)) return latest.slice(0, 7)
  if (/^\d/.test(latest)) return 'v' + latest
  return latest
}

/** A time is shown only when a future eligibility deadline is known. */
export function marketHeldVersionText(
  held: NonNullable<UpdateStatus['heldUpdate']>,
  locale: string,
  t: Translate,
): string {
  const version = displayLatest(held.latest)
  const until = new Date(typeof held.until === 'string' ? held.until : NaN)
  const now = new Date()
  if (held.estimated === true || !(until.getTime() > now.getTime())) return version
  const time = new Intl.DateTimeFormat(marketUiLocale(locale), {
    ...(until.toDateString() === now.toDateString() ? {} : { month: 'short', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(until)
  return t('marketVersionAvailableAt').replace('{0}', version).replace('{1}', time)
}

export function avatarColor(name: string): string {
  let hash = 0
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0
  return 'hsl(' + (((hash % 360) + 360) % 360) + ' 55% 52%)'
}

export function readSession(key: string): any {
  try { return JSON.parse(sessionStorage.getItem(key) || 'null') } catch { return null }
}

/** Heuristic: plugins that target a terminal surface rather than the web UI. */
export function looksTerminal(plugin: RegistryPlugin, lang: string): boolean {
  // The package NAME is a claim about the package itself: `dsh-tui` is a
  // terminal surface. Descriptions are not — they mention the terminal for
  // many reasons, including a companion CLI that ships from the same
  // repository (#931). A bare "CLI"/"terminal" mention in prose used to be
  // enough to warn that a web plugin "may not work in the web app", and a
  // warning that fires on ordinary plugins is one users learn to ignore.
  if (/\b(tui|cli|tty|terminal)\b|终端|命令行/i.test(plugin.name)) return true
  const desc = (plugin.description && (plugin.description[lang] || plugin.description.en)) || ''
  // A description can also mention a CLI only to say it is NOT required
  // (#237). Strip bounded negated clauses first.
  const positiveDesc = desc
    .replace(/\b(?:no|without)\b[^.!?;:，。！？；\n]{0,80}\b(?:tui|cli|tty|terminal)\b/gi, '')
    .replace(/(?:无需|无须|不需要|不用)[^。！？；\n]{0,48}(?:tui|cli|tty|terminal|终端|命令行)/gi, '')
  // Only phrases that assert THIS plugin's own surface count.
  return /\b(?:terminal|cli)[ -]only\b|\btui (?:app|plugin|client)\b|\bterminal (?:ui|app|plugin|client)\b|\bcommand[- ]line (?:tool|interface|app|client|plugin)\b|命令行(?:工具|插件|应用|界面|客户端)|终端(?:工具|插件|应用|界面|客户端)|只在终端|仅在终端|需要(?:一个)?终端|在终端(?:里|中)运行/i.test(positiveDesc)
}

/** Sortable field for the Discover list. */
export type SortField = 'downloads' | 'stars' | 'added'
/** Sort direction: desc = newest/most first, asc = oldest/least first. */
export type SortDir = 'desc' | 'asc'
/** Combined sort key sent to visiblePlugins. */
export type SortKey = `${SortField}-${SortDir}`

/** Recency windows for the "published within" filter. */
export type TimeRange = 'all' | 'day' | 'week' | 'month' | 'quarter' | 'year'

/** Days per TimeRange (`all` has no cutoff and is handled by the caller). */
export const TIME_RANGE_DAYS: Record<Exclude<TimeRange, 'all'>, number> = {
  day: 1,
  week: 7,
  month: 30,
  quarter: 90,
  year: 365,
}

/** True when `added` is a date within the last `days` days (inclusive). */
export function withinDays(added: string | undefined, days: number): boolean {
  if (added === undefined || added === '') return false
  const time = Date.parse(added)
  if (Number.isNaN(time)) return false
  const age = Date.now() - time
  return age >= 0 && age <= days * 86_400_000
}

/** Filters and sort order driving the discover list. */
export interface ListQuery {
  /** Active category id, or 'all'. */
  category: string
  /** Raw search input (trimmed and lowercased internally). */
  query: string
  /** UI language for description matching ('zh' / 'en'). */
  lang: string
  /** Category labels indexed by id; omitted by callers that do not need label search. */
  categories?: Record<string, LocalizedText>
  /** 'stars-desc' | 'stars-asc' | 'added-desc' | 'added-asc'; anything else keeps registry order. */
  sort: string
  /** Keep only plugins published within the last N days; undefined = any time. */
  sinceDays?: number
  /** Optional discovery metadata, keyed by the entry's npm package name. */
  hostCompatibility?: HostCompatibilityMap
  /** Hide only entries that are known to be incompatible; unknown stays visible. */
  compatibleWithHost?: boolean
  /** Keep only this catalog's entries; 'all' or absent keeps everything. 'public' is the public catalog. */
  source?: string
}

/**
 * Whether a catalog entry IS the market itself. The catalog still carries
 * it — nothing about the data changes, and the Installed tab still shows it
 * — this is purely "a store has no reason to sell itself to someone already
 * standing in it."
 */
export function isMarketItself(plugin: Pick<RegistryPlugin, 'name' | 'npm'>): boolean {
  return plugin.name === 'dsh-market' || plugin.npm === 'dshmarket'
}

/**
 * A single pass that inserts a separator after the character on the left of
 * every Han ↔ Latin/number boundary. Punctuation is normalized separately
 * below. Keeping this generic lets `MCP管理`, `管理MCP`, and `OAuth2授权`
 * behave like their space-separated forms without product-specific aliases.
 */
const searchScriptBoundary = /(?:\p{Script=Han}(?=[\p{Script=Latin}\p{N}])|[\p{Script=Latin}\p{N}](?=\p{Script=Han}))/gu

/** Normalize package names, human text, and adjacent mixed-script terms alike. */
function searchText(value: string): string {
  return value.normalize('NFKC').toLowerCase()
    .replace(searchScriptBoundary, '$& ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

/**
 * Normalized catalog fields are immutable for the lifetime of one registry
 * entry. Keep them with that entry so typing does not repeat unicode
 * normalization across the whole catalog, while replaced catalogs remain
 * collectible. The raw query is intentionally not cached: it is normalized
 * once per call and would otherwise grow the cache on every keystroke.
 */
const pluginSearchTextCache = new WeakMap<RegistryPlugin, Map<string, string>>()

function cachedPluginSearchText(plugin: RegistryPlugin, value: string): string {
  let fields = pluginSearchTextCache.get(plugin)
  if (fields === undefined) {
    fields = new Map()
    pluginSearchTextCache.set(plugin, fields)
  }
  const hit = fields.get(value)
  if (hit !== undefined) return hit
  const normalized = searchText(value)
  fields.set(value, normalized)
  return normalized
}

/**
 * Synonym lookup built from the curated table in search-synonyms.ts: a
 * normalized term -> the other words that mean the same thing. Built on first
 * use so it can reuse `searchText` above.
 */
let synonymIndex: Map<string, string[]> | null = null

function synonymsOf(term: string): string[] {
  if (synonymIndex === null) {
    const index = new Map<string, Set<string>>()
    for (const group of SEARCH_SYNONYM_GROUPS) {
      const terms = [...new Set(group.terms.map(searchText))].filter(Boolean)
      const broad = (group.broad ?? []).map(searchText).filter(Boolean)
      for (const term of terms) {
        // One-character words would match half the catalog; never expand them.
        if ([...term].length < 2) continue
        const alts = index.get(term) ?? new Set<string>()
        for (const other of [...terms, ...broad]) if (other !== term) alts.add(other)
        index.set(term, alts)
      }
    }
    synonymIndex = new Map([...index].map(([term, alts]) => [term, [...alts]]))
  }
  return synonymIndex.get(term) ?? []
}

/** One thing the user typed (a word, or a whole known phrase) and what else means it. */
interface QueryUnit {
  words: string[]
  alts: Array<(text: string) => boolean>
}

const hanScript = /\p{Script=Han}/u

/**
 * Latin synonyms match whole words only (plus a plural "s"), so `git` never
 * matches "digital" and `qq` never matches inside a longer token. Han words
 * have no word boundaries and match as substrings.
 */
function synonymMatcher(alt: string): (text: string) => boolean {
  if (hanScript.test(alt)) return text => text.includes(alt)
  const exact = ` ${alt} `
  const plural = ` ${alt}s `
  return text => {
    const padded = ` ${text} `
    return padded.includes(exact) || padded.includes(plural)
  }
}

function queryUnits(query: string, tokens: string[]): QueryUnit[] {
  const whole = query === '' ? [] : synonymsOf(query)
  if (whole.length > 0) return [{ words: tokens, alts: whole.map(synonymMatcher) }]
  return tokens.map(token => ({ words: [token], alts: synonymsOf(token).map(synonymMatcher) }))
}

const WEIGHT_NAME = 700
const WEIGHT_OWNER = 400
const WEIGHT_PREFERRED_DESCRIPTION = 280
const WEIGHT_OTHER_DESCRIPTION = 240
const WEIGHT_CATEGORY = 180

/**
 * Relevance within one field. Exact matches beat phrase matches, which beat
 * words scattered through the field; for a multi-word query every word must
 * occur in the same field. A prefix match is NOT ranked above a phrase match
 * anywhere else in the field: most catalog names start with `dsh-`, so that
 * distinction mostly punished the naming convention and overrode the sort
 * the user picked (#815: `computer-use-vision` with 355 downloads above
 * `dsh-computer-use` with 3.6k, under "downloads").
 *
 * Within a tier, one small tie-breaker (16, so it never lifts a hit into the
 * next tier): the query as a whole word beats the query buried in a longer
 * word ("git" in "digital"). Counting repeated mentions was tried and
 * dropped: it rewards keyword stuffing over popularity.
 */
function fieldRelevance(
  plugin: RegistryPlugin,
  value: string | undefined,
  query: string,
  tokens: string[],
  weight: number,
): number {
  if (!value) return 0
  const text = cachedPluginSearchText(plugin, value)
  if (text === '' || !tokens.every(token => text.includes(token))) return 0
  if (text === query) return weight + 300
  const padded = ` ${text} `
  const wholeWord = tokens.every(token => !hanScript.test(token) && padded.includes(` ${token} `))
  return weight + (text.includes(query) ? 200 : 150) + (wholeWord ? 16 : 0)
}

/**
 * Score for a field that only matches through synonyms: every typed unit is
 * present either literally or as a synonym. Always below the lowest literal
 * score (180 + 150), so a literal hit anywhere outranks it.
 */
function synonymFieldRelevance(
  plugin: RegistryPlugin,
  value: string | undefined,
  units: QueryUnit[],
  weight: number,
): number {
  if (!value) return 0
  const text = cachedPluginSearchText(plugin, value)
  if (text === '') return 0
  const ok = units.every(unit => unit.words.every(word => text.includes(word)) || unit.alts.some(match => match(text)))
  return ok ? Math.floor(weight / 10) : 0
}

/**
 * Search ranking is field-aware rather than a popularity-only filter:
 * package identities outrank owners, descriptions, and categories. Words found only through the synonym
 * table (通知 -> 推送) rank below every literal hit. The selected
 * popularity/date sort remains the tie-breaker between equally relevant
 * entries.
 */
function pluginRelevance(
  plugin: RegistryPlugin,
  query: string,
  tokens: string[],
  units: QueryUnit[],
  lang: string,
  categories: Record<string, LocalizedText> | undefined,
): number {
  const descriptions = plugin.description ?? {}
  const preferredLocale = descriptions[lang] ? lang : descriptions.en ? 'en' : null
  const preferredDescription = descriptions[lang] || descriptions.en
  const otherDescriptions = Object.entries(descriptions)
    .filter(([locale, value]) => locale !== preferredLocale && typeof value === 'string')
    .map(([, value]) => value)
  const categoryIds = pluginCategories(plugin)
  const categoryLabels = categoryIds.flatMap(category => Object.values(categories?.[category] ?? {}))

  const best = (scores: number[]) => Math.max(0, ...scores)
  const kinds = [
    best([
      fieldRelevance(plugin, plugin.name, query, tokens, WEIGHT_NAME),
      fieldRelevance(plugin, plugin.npm ?? undefined, query, tokens, WEIGHT_NAME),
    ]),
    fieldRelevance(plugin, plugin.owner, query, tokens, WEIGHT_OWNER),
    best([
      fieldRelevance(plugin, preferredDescription, query, tokens, WEIGHT_PREFERRED_DESCRIPTION),
      ...otherDescriptions.map(value => fieldRelevance(plugin, value, query, tokens, WEIGHT_OTHER_DESCRIPTION)),
    ]),
    best([
      ...categoryIds.map(value => fieldRelevance(plugin, value, query, tokens, WEIGHT_CATEGORY)),
      ...categoryLabels.map(value => fieldRelevance(plugin, value, query, tokens, WEIGHT_CATEGORY)),
    ]),
  ]
  const literal = Math.max(...kinds)
  if (literal > 0) {
    return literal
  }

  if (!units.some(unit => unit.alts.length > 0)) return 0
  return best([
    synonymFieldRelevance(plugin, plugin.name, units, WEIGHT_NAME),
    synonymFieldRelevance(plugin, plugin.npm ?? undefined, units, WEIGHT_NAME),
    synonymFieldRelevance(plugin, plugin.owner, units, WEIGHT_OWNER),
    synonymFieldRelevance(plugin, preferredDescription, units, WEIGHT_PREFERRED_DESCRIPTION),
    ...otherDescriptions.map(value => synonymFieldRelevance(plugin, value, units, WEIGHT_OTHER_DESCRIPTION)),
    ...categoryIds.map(value => synonymFieldRelevance(plugin, value, units, WEIGHT_CATEGORY)),
    ...categoryLabels.map(value => synonymFieldRelevance(plugin, value, units, WEIGHT_CATEGORY)),
  ])
}

/** Compare two already-filtered entries using the user's selected sort. */
function comparePlugins(a: RegistryPlugin, b: RegistryPlugin, sort: string): number {
  // A github:-only entry has no npm package and therefore no download count
  // at all — that is a coverage gap, not a "0 downloads" verdict, and must
  // not be read as less popular than a package that genuinely has zero.
  // Such entries always sort after every entry WITH a real count, in either
  // direction, and are ordered against each other by star count — the only
  // signal available for them — rather than left in an arbitrary tie.
  const hasDownloads = (p: RegistryPlugin): p is RegistryPlugin & { downloads: number } => typeof p.downloads === 'number'
  if (sort === 'downloads-desc') {
    if (hasDownloads(a) && hasDownloads(b)) return b.downloads - a.downloads
    if (hasDownloads(a)) return -1
    if (hasDownloads(b)) return 1
    return (b.stars ?? -1) - (a.stars ?? -1)
  }
  if (sort === 'downloads-asc') {
    if (hasDownloads(a) && hasDownloads(b)) return a.downloads - b.downloads
    if (hasDownloads(a)) return -1
    if (hasDownloads(b)) return 1
    return (a.stars ?? -1) - (b.stars ?? -1)
  }
  if (sort === 'stars-desc') return (b.stars ?? -1) - (a.stars ?? -1)
  if (sort === 'stars-asc') return (a.stars ?? -1) - (b.stars ?? -1)
  if (sort === 'added-desc') return String(b.added).localeCompare(String(a.added))
  if (sort === 'added-asc') return String(a.added).localeCompare(String(b.added))
  return 0
}

/**
 * The discover list: category filter, then the published-within window, then
 * relevance-ranked search across package identity / owner / every localized
 * description / category ids and labels. With no search, only the selected
 * sort applies, preserving the existing discover-list behaviour.
 * Pure — the section renders exactly this.
 */
export function visiblePlugins(plugins: RegistryPlugin[], options: ListQuery): RegistryPlugin[] {
  const query = searchText(options.query)
  const tokens = query.split(' ').filter(Boolean)
  const units = queryUnits(query, tokens)
  const scored = plugins.flatMap((plugin, index) => {
    if (isMarketItself(plugin)) return []
    const categories = pluginCategories(plugin)
    if (options.category !== 'all' && !categories.includes(options.category)) return []
    if (options.source !== undefined && options.source !== 'all' && (plugin.source?.id ?? 'public') !== options.source) return []
    if (options.sinceDays !== undefined && !withinDays(plugin.added, options.sinceDays)) return []
    const compatibilityKey = options.compatibleWithHost === true ? hostCompatibilityKey(plugin) : null
    if (compatibilityKey !== null && options.hostCompatibility?.[compatibilityKey]?.status === 'incompatible') return []
    const relevance = query === '' ? 0 : pluginRelevance(plugin, query, tokens, units, options.lang, options.categories)
    return relevance === 0 && query !== '' ? [] : [{ plugin, relevance, index }]
  })

  return scored.sort((a, b) =>
    b.relevance - a.relevance
    || comparePlugins(a.plugin, b.plugin, options.sort)
    || a.index - b.index,
  ).map(row => row.plugin)
}

/**
 * The category chips offered by Discover: with every source selected the
 * catalog's full list stays as before; with one source selected, only
 * categories that source actually has a (non-market) entry in remain.
 * Uses the same source identity rule as visiblePlugins above.
 */
export function categoriesForSource(
  plugins: readonly RegistryPlugin[],
  categories: Registry['categories'],
  source: string,
): string[] {
  const all = Object.keys(categories)
  if (source === 'all') return all
  const present = new Set<string>()
  for (const plugin of plugins) {
    if (isMarketItself(plugin) || (plugin.source?.id ?? 'public') !== source) continue
    for (const id of pluginCategories(plugin)) present.add(id)
  }
  return all.filter(id => present.has(id))
}

/**
 * Favorites tab listing: only bookmarked catalog entries, then the usual
 * search/sort window. Pure — the section renders exactly this.
 */
export function pluginsForFavorites(
  plugins: RegistryPlugin[],
  favoriteUrls: ReadonlySet<string>,
  options: Omit<ListQuery, 'category'>,
): RegistryPlugin[] {
  const subset = plugins.filter(plugin => favoriteUrls.has(plugin.url))
  return visiblePlugins(subset, { ...options, category: 'all' })
}

/** Bookmarked URLs with no matching catalog entry — delisted or URL changed. */
export function staleFavoriteUrls(urls: readonly string[], plugins: RegistryPlugin[]): string[] {
  if (urls.length === 0) return []
  const catalog = new Set(plugins.map(plugin => plugin.url))
  return urls.filter(url => !catalog.has(url))
}

/** The themes tab listing: theme category only, most-starred first. */
export function themePlugins(plugins: RegistryPlugin[]): RegistryPlugin[] {
  return plugins.filter(p => pluginCategories(p).includes('theme')).sort((a, b) => (b.stars || 0) - (a.stars || 0))
}

/**
 * Category chip order: collapsed with an active non-'all' chip that would
 * otherwise be clipped out of the two-row preview, the active one moves to
 * the front so it stays visible.
 *
 * Reported as "点了某个分类，标签就跑到前面来了，好奇怪": the earlier version
 * moved the active chip to the front unconditionally, so clicking a category
 * that was ALREADY visible inside the two rows still reshuffled it — and
 * every chip after it — for no reason, since nothing was at risk of being
 * hidden. `visibleCount` is how many chips (the 'all' chip included) the
 * two-row clip fits; a category already within that budget in its natural
 * position is left exactly where it was.
 *
 * `visibleCount === null` (not yet measured, e.g. the very first collapsed
 * render) keeps the old unconditional behaviour: with no measurement to
 * check against, guaranteeing visibility is the safe default.
 */
export function orderedCategories(
  categories: string[],
  active: string,
  open: boolean,
  visibleCount: number | null = null,
): string[] {
  if (open || active === 'all') return categories
  if (visibleCount !== null) {
    // One slot of the budget is always the 'all' chip itself.
    const budget = Math.max(0, visibleCount - 1)
    const naturalIndex = categories.indexOf(active)
    if (naturalIndex !== -1 && naturalIndex < budget) return categories
  }
  return [active, ...categories.filter(id => id !== active)]
}

/**
 * Page-number list for the discover pager. With few pages it is simply
 * 1..total; with many it windows around the current page —
 * `1 … n-1 n n+1 … total` (at most five numbered buttons) — so a
 * 400-plugin catalog stays compact instead of a long row of numbered
 * buttons. Always begins with 1 and ends with total, so the first/last
 * pages stay one click away even without the pager's «/» shortcuts.
 */
export function pageItems(current: number, total: number): Array<number | '…'> {
  if (total <= 7) {
    const all: number[] = []
    for (let i = 1; i <= total; i++) all.push(i)
    return all
  }
  const start = Math.max(2, current - 1)
  const end = Math.min(total - 1, current + 1)
  const items: Array<number | '…'> = [1]
  if (start > 2) items.push('…')
  for (let i = start; i <= end; i++) items.push(i)
  if (end < total - 1) items.push('…')
  items.push(total)
  return items
}

/**
 * Unified installed-state matching (#15): both sides collapse to lowercase
 * identity sets — the registry entry contributes its bare name, npm name and
 * owner/repo; the dependency contributes its key and the repo inside its
 * spec — and any exact intersection counts. Exact equality, not substrings,
 * so prefix-related repo names cannot cross-match.
 */
/**
 * Memo for entryIdentities, keyed on the catalog entry object itself.
 *
 * Catalog entries are parsed once and never mutated, so the identity set is
 * a pure function of an object that outlives every call — a WeakMap holds
 * it for exactly as long as the catalog is alive and not one render longer.
 * Worth caching because this is the innermost step of the installed-state
 * matching that runs for every card on screen (#262).
 */
const entryIdCache = new WeakMap<RegistryPlugin, Set<string>>()

function entryIdentities(plugin: RegistryPlugin): Set<string> {
  const cached = entryIdCache.get(plugin)
  if (cached !== undefined) return cached
  const ids = new Set<string>([plugin.name.toLowerCase()])
  if (plugin.npm) ids.add(plugin.npm.toLowerCase())
  // Subpath-aware: a /tree/ entry identifies as repo#path:/sub, never the
  // bare repo — two subpackages of one monorepo must not cross-match.
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\/tree\/[^/]+\/(.+?))?\/?$/.exec(plugin.url)
  if (m !== null) {
    ids.add(m[2] !== undefined ? `${m[1]!.toLowerCase()}#path:/${m[2].toLowerCase()}` : m[1]!.toLowerCase())
  }
  entryIdCache.set(plugin, ids)
  return ids
}

const REPO_ID_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#path:\/[A-Za-z0-9_./-]+)?$/

function addRepoIdentities(ids: Set<string>, values: readonly string[]): void {
  for (const value of values) {
    if (!REPO_ID_RE.test(value)) continue
    const subpath = value.split('#path:/')[1]
    if (subpath !== undefined && subpath.split('/').some(seg => seg === '' || seg === '.' || seg === '..')) continue
    ids.add(value.toLowerCase())
  }
}

/** Repo identities carried by a github shortcut, including `#sha&path:`. */
function githubSpecRepoIds(spec: string): Set<string> {
  const ids = new Set<string>()
  const match = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:#(.*))?$/i.exec(spec)
  if (match === null) return ids
  const repo = match[1]!.toLowerCase()
  let subpath: string | null = null
  for (const selector of (match[2] ?? '').split('&')) {
    if (!selector.startsWith('path:/')) continue
    const candidate = selector.slice('path:/'.length)
    if (!REPO_ID_RE.test(`${repo}#path:/${candidate}`)
      || candidate.split('/').some(seg => seg === '' || seg === '.' || seg === '..')
      || subpath !== null) return new Set()
    subpath = candidate.toLowerCase()
  }
  ids.add(repo)
  if (subpath !== null) ids.add(`${repo}#path:/${subpath}`)
  return ids
}

function depIdentities(name: string, spec: string, repoIdentities: readonly string[] = []): Set<string> {
  const ids = new Set<string>([name.toLowerCase()])
  // A scoped npm key usually mirrors owner/repo — expose that identity so an
  // npm-installed plugin still matches an entry whose npm field is unset.
  const scoped = /^@([^/]+)\/(.+)$/.exec(name)
  if (scoped !== null) ids.add(`${scoped[1]!.toLowerCase()}/${scoped[2]!.toLowerCase()}`)
  for (const id of githubSpecRepoIds(spec)) ids.add(id)
  addRepoIdentities(ids, repoIdentities)
  return ids
}

/**
 * Repo identities stated by the dependency SPEC itself (github: installs) —
 * hard evidence of where the package came from, unlike the name-derived
 * mirror in depIdentities, which is only a matching aid.
 */
function depRepoIds(spec: string, repoIdentities: readonly string[] = []): Set<string> {
  const ids = githubSpecRepoIds(spec)
  addRepoIdentities(ids, repoIdentities)
  return ids
}

/** Repo identity of a registry entry's source url (repo or repo#path form). */
function entryRepoIds(plugin: RegistryPlugin): Set<string> {
  const ids = new Set<string>()
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\/tree\/[^/]+\/(.+?))?\/?$/.exec(plugin.url)
  if (m !== null) {
    ids.add(m[2] !== undefined ? `${m[1]!.toLowerCase()}#path:/${m[2].toLowerCase()}` : m[1]!.toLowerCase())
  }
  return ids
}

/**
 * The curated registry lists distinct plugins sharing one name — twelve
 * name-groups at the time of #66 (both dsh-usage-stats, four dsh-memory…).
 * A name coincidence must not survive contradicting repo evidence: when the
 * dependency's spec pins a github repo AND the entry states one, the repos
 * decide — the loose name/npm identities only apply when at least one side
 * carries no repo evidence (npm installs, non-github entries).
 *
 * Repo evidence only ever decides by repository ROOT. A monorepo catalog
 * entry states `owner/repo#path:/pkg` while an npm-installed manifest
 * usually states the bare `owner/repo` (it rarely declares
 * `repository.directory`), and reading that asymmetry as a source conflict
 * kept a genuinely installed subpackage from ever reading as installed.
 */
/** Repository root: the part before any `#path:/…` subpath selection. */
function repoRoots(ids: ReadonlySet<string>): Set<string> {
  return new Set([...ids].map(id => id.split('#path:/')[0]!))
}
/**
 * An entry's repository roots, per entry object. A pure function of an object
 * that outlives every call, like `entryIdCache` above, and asked about every
 * entry on every pass of the installed matching (#1097).
 */
const entryRootCache = new WeakMap<RegistryPlugin, Set<string>>()

function entryRoots(plugin: RegistryPlugin): Set<string> {
  const cached = entryRootCache.get(plugin)
  if (cached !== undefined) return cached
  const roots = repoRoots(entryRepoIds(plugin))
  entryRootCache.set(plugin, roots)
  return roots
}

/**
 * `sameSourceConflict` for ONE dependency against many entries: the
 * dependency's half is built once, not once per entry (#1097).
 */
function sourceConflictWith(spec: string, repoIdentities: readonly string[] = []): (plugin: RegistryPlugin) => boolean {
  const dep = repoRoots(depRepoIds(spec, repoIdentities))
  if (dep.size === 0) return () => false
  return (plugin) => {
    const entry = entryRoots(plugin)
    if (entry.size === 0) return false
    for (const id of dep) if (entry.has(id)) return false
    return true
  }
}

function sameSourceConflict(plugin: RegistryPlugin, spec: string, repoIdentities: readonly string[] = []): boolean {
  return sourceConflictWith(spec, repoIdentities)(plugin)
}

function repoHintMatches(plugin: RegistryPlugin, hints: readonly string[]): boolean {
  const entry = entryRepoIds(plugin)
  const values = new Set<string>()
  addRepoIdentities(values, hints)
  for (const id of values) if (entry.has(id)) return true
  return false
}

/**
 * Memo for looseMatchCount, keyed on the catalog array then the dep name.
 *
 * This is THE hot path behind "the plugin list is very laggy" (#262). The
 * count answers "how many catalog entries could this installed dependency
 * be?", which depends only on the catalog and the name — not on the card
 * being drawn. But it was called from matchInstalledName, which runs once
 * per installed dependency, which runs once per rendered card: a full scan
 * of ~1800 entries, repeated cards × installed times, on every single
 * render. A profile from the reporter put it at 2.9 seconds, 28% of the
 * whole trace, and a local benchmark measured 48ms per render at 24 cards
 * and 224ms at 96 against a smaller 839-entry catalog.
 *
 * Keyed on the array identity so a refetched catalog gets a fresh map for
 * free — a new parse is a new array, and the old one is collectable.
 */
const looseMatchCountCache = new WeakMap<RegistryPlugin[], Map<string, number>>()

function looseMatchCount(plugins: RegistryPlugin[], name: string): number {
  let byName = looseMatchCountCache.get(plugins)
  if (byName === undefined) {
    byName = new Map<string, number>()
    looseMatchCountCache.set(plugins, byName)
  }
  const hit = byName.get(name)
  if (hit !== undefined) return hit
  // Built once for the whole scan. looseMatches() rebuilt this identity set
  // for every entry it tested, so the allocation alone ran ~1800 times per
  // call before this.
  const dep = depIdentities(name, '')
  let count = 0
  for (const plugin of plugins) {
    for (const id of entryIdentities(plugin)) {
      if (dep.has(id)) { count += 1; break }
    }
  }
  byName.set(name, count)
  return count
}

function looseMatches(plugin: RegistryPlugin, name: string): boolean {
  const dep = depIdentities(name, '')
  for (const id of entryIdentities(plugin)) if (dep.has(id)) return true
  return false
}

// A Release URL identifies the repo and asset, but not a monorepo subpath.
// Discover checks every visible card. Resolve each archive once per catalog,
// and keep the installed package's source evidence out of this shared cache.
const releaseEntryCache = new WeakMap<RegistryPlugin[], Map<string, RegistryPlugin | null>>()

function uniqueReleaseEntry(plugins: RegistryPlugin[], spec: string): RegistryPlugin | undefined {
  if (!spec.startsWith('https://github.com/') || !spec.includes('/releases/')) return undefined
  let bySpec = releaseEntryCache.get(plugins)
  if (bySpec === undefined) {
    bySpec = new Map()
    releaseEntryCache.set(plugins, bySpec)
  }
  const cached = bySpec.get(spec)
  if (cached !== undefined) return cached ?? undefined
  const matches = plugins.filter(plugin =>
    typeof plugin.tarball === 'string' && catalogReleaseSourceOf(spec, plugin) !== null)
  const entry = matches.length === 1 ? matches[0] : undefined
  bySpec.set(spec, entry ?? null)
  return entry
}

/** The installed dependency name a registry entry corresponds to, or null. */
export function matchInstalledName(
  plugin: RegistryPlugin,
  installed: InstalledMap,
  repoIdentities: InstalledRepoIdentities = {},
  plugins?: RegistryPlugin[],
  repoHints: InstalledRepoHints = {},
): string | null {
  const ids = entryIdentities(plugin)
  for (const [name, spec] of Object.entries(installed)) {
    const specStr = String(spec)
    const repos = repoIdentities[name] ?? []
    // Discover badges and theme cards share this helper. Local link:/file:
    // installs must use the same strict catalog row as restore and the
    // Installed tab — a coincidental unique name must not mark someone
    // else's fork as installed (#485).
    if (/^(?:link|file):/i.test(specStr)) {
      if (plugins === undefined) continue
      const entry = findCatalogEntryForLocal(plugins, name, repos, repoHints[name] ?? [])
      if (entry !== null && entry.url === plugin.url) return name
      continue
    }
    const archive = plugins === undefined ? undefined : uniqueReleaseEntry(plugins, specStr)
    if (archive !== undefined) {
      if (archive.url === plugin.url && !sameSourceConflict(plugin, specStr, repos)) return name
      continue
    }
    if (depRepoIds(specStr, repos).size === 0 && plugins !== undefined && looseMatchCount(plugins, name) > 1
      && !repoHintMatches(plugin, repoHints[name] ?? [])) continue
    // The cheap test first: identities meet for a handful of installed
    // dependencies at most, and only those can be a source conflict (#1097).
    // Both terms are pure and the result is their conjunction, so the order
    // changes nothing but the cost.
    let meets = false
    for (const id of depIdentities(name, specStr, repos)) {
      if (ids.has(id)) { meets = true; break }
    }
    if (!meets || sameSourceConflict(plugin, specStr, repos)) continue
    return name
  }
  return null
}

/** The registry entry an installed dependency corresponds to, or undefined. */
export function entryForDep(
  plugins: RegistryPlugin[],
  name: string,
  spec: string,
  repoIdentities: readonly string[] = [],
  repoHints: readonly string[] = [],
): RegistryPlugin | undefined {
  if (depRepoIds(String(spec), repoIdentities).size === 0 && looseMatchCount(plugins, name) > 1) {
    const hinted = plugins.find(plugin => repoHintMatches(plugin, repoHints) && looseMatches(plugin, name))
    if (hinted === undefined) return undefined
  }
  const ids = depIdentities(name, String(spec), repoIdentities)
  const conflicts = sourceConflictWith(String(spec), repoIdentities)
  // A monorepo subpackage manifest states the parent repository plus a
  // `directory`, so its identity list carries BOTH `owner/repo` and
  // `owner/repo#path:/sub`. The bare half also names the collection output
  // root row, and that row almost always comes first in the catalog — so a
  // single `find()` below answers a subpackage with the root row, and its
  // card shows the root plugin description and version. An exact `#path:`
  // hit cannot be ambiguous, so it decides first; the bare-repo pass stays
  // as the fallback for manifests that declare no `repository.directory`.
  const subpaths = new Set([...ids].filter(id => id.includes("#path:/")))
  if (subpaths.size > 0) {
    const exact = plugins.find((plugin) => {
      if (conflicts(plugin)) return false
      for (const id of entryIdentities(plugin)) if (subpaths.has(id)) return true
      return false
    })
    if (exact !== undefined) return exact
  }
  return plugins.find((plugin) => {
    // Identity first: it rejects nearly every entry for a few set lookups,
    // and only the survivors can be a source conflict (#1097).
    let meets = false
    for (const id of entryIdentities(plugin)) if (ids.has(id)) { meets = true; break }
    return meets && !conflicts(plugin)
  })
}

export function isInstalled(
  plugin: RegistryPlugin,
  installed: InstalledMap,
  repoIdentities: InstalledRepoIdentities = {},
  plugins?: RegistryPlugin[],
  repoHints: InstalledRepoHints = {},
): boolean {
  return matchInstalledName(plugin, installed, repoIdentities, plugins, repoHints) !== null
}

/**
 * The header brand mark now lives in MarketSection.tsx as an inline SVG
 * (official-style monochrome glyph, fill="currentColor") so it follows the
 * active theme; the colored assets/logo.svg tile is no longer inlined here.
 */

/** Four representative colors for a theme card's preview strip. */
export function themeSwatch(def: ThemeDef): string[] {
  const tk = def.tokens || {}
  const pick = (names: string[]) => { for (const n of names) { if (tk[n]) return tk[n]! } return null }
  const dark = def.colorScheme === 'dark'
  return [
    pick(['--dsw-alias-bg-base', '--dsw-alias-bg-layer-1']) || (dark ? '#0f1115' : '#ffffff'),
    pick(['--dsw-alias-bg-layer-2', '--dsw-alias-bg-overlay']) || (dark ? '#1a1d23' : '#f3f4f6'),
    pick(['--dsw-alias-brand-primary']) || '#4f6ef7',
    pick(['--dsw-alias-label-primary']) || (dark ? '#e5e7eb' : '#1f2328'),
  ]
}

// ------------------------------------------------------------- screenshots

/**
 * Ordered routes for GitHub URLs this page loads. Set from the status poll,
 * which resolves them from the download region on the server.
 *
 * Module state rather than a prop: avatars and README fetches are built in
 * separate files, and threading the lists through every card would put them
 * in signatures that have no other reason to know about networking.
 *
 * Applied at the LAST moment, never stored. Extracted image URLs stay
 * canonical, so changing region re-renders against the new route instead of
 * leaving a page full of links to a proxy the user just switched away from.
 */
export type ClientGithubService = 'raw' | 'avatar'
export interface ClientGithubRouteCandidate { proxy: string | null; url: string }
export type ClientGithubRoutes = Partial<Record<ClientGithubService, Array<string | null>>>

let githubRoutes: Record<ClientGithubService, Array<string | null>> = {
  raw: [null],
  avatar: [null],
}
const preferredGithubRoutes = new Map<ClientGithubService, string | null>()

function cleanGithubRoutes(value: unknown, fallback: string | null): Array<string | null> {
  if (!Array.isArray(value)) return [fallback]
  const out: Array<string | null> = []
  for (const item of value) {
    if (item !== null && typeof item !== 'string') continue
    const route = typeof item === 'string' ? item.trim().replace(/\/+$/u, '') : null
    if (route === '' || out.includes(route)) continue
    out.push(route)
  }
  return out.length === 0 ? [fallback] : out
}

/** Install server-resolved per-service candidates, with old-host fallback. */
export function setGithubRoutes(routes: ClientGithubRoutes | undefined, fallback: string | null = null): void {
  let changed = false
  for (const service of ['raw', 'avatar'] as const) {
    const next = cleanGithubRoutes(routes?.[service], fallback)
    if (next.length === githubRoutes[service].length
      && next.every((route, index) => route === githubRoutes[service][index])) continue
    githubRoutes[service] = next
    preferredGithubRoutes.delete(service)
    changed = true
  }
  // Failed/empty README results are cached too. A route change is the user's
  // explicit request to try a different path, so an old failure must not win.
  if (changed) readmeShotsCache.clear()
}

/** Apply either a current status payload or its legacy single-prefix shape. */
export function applyGithubRouting(status: Pick<MarketStatus, 'githubRoutes' | 'githubProxy'>): void {
  setGithubRoutes(status.githubRoutes, typeof status.githubProxy === 'string' ? status.githubProxy : null)
}

/** Point every browser-side GitHub request at one legacy prefix. */
export function setGithubProxy(proxy: string | null): void {
  setGithubRoutes({ raw: [proxy], avatar: [proxy] }, proxy)
}

/** First avatar prefix, retained for old consumers and tests. */
export function githubProxyInUse(): string | null {
  return githubRoutes.avatar[0] ?? null
}

/** Candidates for one request, with that service's last winner first. */
export function githubRouteCandidates(service: ClientGithubService, url: string): ClientGithubRouteCandidate[] {
  const routes = [...githubRoutes[service]]
  if (preferredGithubRoutes.has(service)) {
    const preferred = preferredGithubRoutes.get(service)!
    const index = routes.findIndex(route => route === preferred)
    if (index > 0) routes.unshift(...routes.splice(index, 1))
  }
  return routes.map(proxy => ({ proxy, url: proxy === null ? url : `${proxy}/${url}` }))
}

/** Cache a route only after the consumer has validated its expected payload. */
export function rememberGithubRoute(service: ClientGithubService, proxy: string | null): void {
  preferredGithubRoutes.set(service, proxy)
}

/** Test/page-lifetime reset for both configured routes and learned winners. */
export function resetGithubRouting(): void {
  githubRoutes = { raw: [null], avatar: [null] }
  preferredGithubRoutes.clear()
}

/** `url` through the first candidate for its host, retained for compatibility. */
export function githubUrl(url: string): string {
  const service: ClientGithubService = url.includes('avatars.githubusercontent.com') ? 'avatar' : 'raw'
  return githubRouteCandidates(service, url)[0]!.url
}

/**
 * Image hosts screenshots may load from (#61) — GitHub's own hosting only.
 * Any other host is dropped BEFORE an <img> is created: a screenshot URL is
 * a request carrying the user's IP, so registry data and README content are
 * both treated as untrusted here, matching the upstream build gate.
 */
const SCREENSHOT_HOSTS = new Set([
  'raw.githubusercontent.com',
  'user-images.githubusercontent.com',
  'camo.githubusercontent.com',
  'github.com',
])

const MAX_SCREENSHOTS = 6

/** A README image together with the evidence used to rank it as a preview. */
export interface ScreenshotCandidate {
  src: string
  semanticScore: number
  order: number
  curated: boolean
}

/** Dimensions observed from a low-resolution, no-upscale image probe. */
export interface ScreenshotMeasurement {
  src: string
  width: number
  height: number
}

/** One refused candidate and the reason the image gate refused it. */
export interface ScreenshotRejection {
  value: unknown
  reason: string
}

/** The single acceptance rule: the URL to load, or the sentence explaining the refusal. */
type ScreenshotGate = { ok: true; src: string } | { ok: false; reason: string }

function gateScreenshot(value: unknown, anyHost = false): ScreenshotGate {
  if (typeof value !== 'string') return { ok: false, reason: 'not a string' }
  // An organization that forbids outside images: only the page's own origin.
  if (!orgPolicy().externalImages) {
    if (!imageAllowed(value)) return { ok: false, reason: 'blocked by your organization' }
    if (/\.svg$/iu.test(value.split(/[?#]/u)[0]!)) return { ok: false, reason: 'svg is not rendered' }
    return { ok: true, src: value }
  }
  let parsed: URL
  try { parsed = new URL(value) } catch { return { ok: false, reason: 'not a parseable URL' } }
  if (parsed.protocol !== 'https:') return { ok: false, reason: 'not https' }
  // An entry from an added catalog may show images from its own hosts: the
  // catalog is the organization's (or the user's) own choice, not README text.
  if (!anyHost && !SCREENSHOT_HOSTS.has(parsed.hostname)) return { ok: false, reason: `host not allowlisted (${parsed.hostname})` }
  if (/\.svg$/iu.test(parsed.pathname)) return { ok: false, reason: 'svg is not rendered' }
  return { ok: true, src: value }
}

/** Return one safe screenshot URL without applying the public list limit. */
function safeScreenshot(value: unknown, anyHost = false): string | null {
  const gate = gateScreenshot(value, anyHost)
  return gate.ok ? gate.src : null
}

/**
 * A catalog-declared storefront tile. Same https/GitHub-only gate as
 * screenshots (an icon URL is still a request carrying the user's IP) and
 * raster-only, because an SVG tile is a document, not an image.
 */
export function safeIcon(value: unknown, anyHost = false): string | null {
  return safeScreenshot(value, anyHost)
}

/** Whether a screenshot URL is on one of the public image hosts (the only ones a resizing service may be handed). */
export function isPublicImageHost(url: string): boolean {
  try { return SCREENSHOT_HOSTS.has(new URL(url).hostname) } catch { return false }
}

/**
 * Prepare a GitHub release body for the update-notes dialog's tiny markdown
 * renderer. HTML — especially pasted `<img>` tags — must not surface as
 * literal text; markdown syntax is left intact for the dialog to render.
 */
export function sanitizeReleaseNotesBody(md: string): string {
  let s = md.replace(/<!--[\s\S]*?-->/g, '')
  s = s.replace(/<img\b[^>]*>/gi, '')
  // Drop remaining tags, keep inner text (`<a href=…>label</a>` → `label`).
  s = s.replace(/<\/?[a-zA-Z][\w:-]*\b[^>]*>/g, '')
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
  return s.trim()
}

/**
 * A whole-line markdown image with an allowlisted https URL, or null.
 * Relative paths and non-GitHub hosts stay out of the dialog (same gate as
 * install screenshots).
 */
export function releaseNotesHttpsImage(line: string): { alt: string; src: string } | null {
  const match = /^!\[([^\]]*)\]\(\s*(?:<(https:\/\/[^>]+)>|(https:\/\/[^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)$/u
    .exec(line.trim())
  if (match === null) return null
  const src = safeScreenshot(match[2] ?? match[3] ?? '')
  if (src === null) return null
  return { alt: match[1] ?? '', src }
}

/**
 * Keep only https URLs on allowlisted image hosts; SVG dropped (logos/badges).
 *
 * `onReject` is opt-in, because whether a refusal deserves a word depends on
 * where the list came from: a README contributes mostly badges, logos and
 * third-party hosts, where refusing IS the intended outcome. A curated
 * catalog list is different — every URL in it is declared intent — so
 * `pluginScreenshotCandidates` is the caller that reports (see there).
 */
export function safeScreenshots(
  urls: unknown,
  options: { onReject?: (rejection: ScreenshotRejection) => void; anyHost?: boolean } = {},
): string[] {
  if (!Array.isArray(urls)) return []
  const { onReject, anyHost } = options
  const safe: string[] = []
  for (const value of urls) {
    const gate = gateScreenshot(value, anyHost === true)
    if (!gate.ok) {
      onReject?.({ value, reason: gate.reason })
      continue
    }
    if (!safe.includes(gate.src)) safe.push(gate.src)
    if (safe.length >= MAX_SCREENSHOTS) break
  }
  return safe
}

const PREVIEW_WORDS = /(?:preview|screen[ -]?shots?|shots?|demo|showcase|gallery|theme|skin|appearance|效果|预览|截图|演示|展示|界面|主题|皮肤)/iu
const FULL_PREVIEW_WORDS = /(?:full|overview|home|main|conversation|chat|workspace|dashboard|完整|主页|首页|全景|主界面)/iu
const PARTIAL_PREVIEW_WORDS = /(?:settings?|panel|dialog|modal|picker|menu|controls?|fragment|crop|detail|配置|设置|面板|弹窗|局部|细节)/iu
const NON_PREVIEW_WORDS = /(?:badge|shield|logo|icon|avatar|sponsor|donat|fund|qr(?:code)?|wechat|qq(?:group)?|npm|build|coverage|license|status|button|favicon|徽章|图标|头像|赞助|捐赠|二维码|微信|交流群)/iu

interface ReadmeImageParts {
  src: string
  alt: string
  title: string
  width: number | null
  height: number | null
}

/** A quoted or unquoted HTML attribute; README HTML is data, never rendered. */
function htmlAttribute(html: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'iu').exec(html)
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? ''
}

function numericDimension(raw: string): number | null {
  if (!/^\d+(?:\.\d+)?$/u.test(raw.trim())) return null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : null
}

/** Resolve one README image path to the canonical GitHub-hosted URL. */
function resolveReadmeImage(raw: string, owner: string, repo: string, base: string): string | null {
  const src = raw.trim().replace(/^<|>$/g, '')
  if (src === '' || src.startsWith('data:')) return null
  let absolute: string
  if (/^https?:\/\//iu.test(src)) {
    absolute = src
  } else if (src.startsWith('/')) {
    absolute = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD${src}`
  } else {
    try { absolute = new URL(src, base).href } catch { return null }
  }
  return safeScreenshot(absolute)
}

/** Score evidence available without downloading the image itself. */
function readmeSemanticScore(
  image: ReadmeImageParts,
  heading: string,
  nearby: string,
  order: number,
  offset: number,
): number {
  const label = `${image.alt} ${image.title}`
  const path = (() => {
    try {
      const parsed = new URL(image.src)
      // Do not count owner/repository names as image evidence: practically
      // every entry here contains "theme" or "skin" in its repo name.
      if (parsed.hostname === 'raw.githubusercontent.com') {
        return '/' + parsed.pathname.split('/').slice(4).join('/')
      }
      return parsed.pathname
    } catch { return image.src }
  })()
  let score = 20 + Math.max(0, 8 - order)
  if (PREVIEW_WORDS.test(label)) score += 55
  if (PREVIEW_WORDS.test(path)) score += 40
  if (PREVIEW_WORDS.test(heading)) score += 32
  if (PREVIEW_WORDS.test(nearby)) score += 12
  if (FULL_PREVIEW_WORDS.test(`${label} ${path}`)) score += 35
  if (PARTIAL_PREVIEW_WORDS.test(`${label} ${path}`)) score -= 30
  if (NON_PREVIEW_WORDS.test(label)) score -= 140
  if (NON_PREVIEW_WORDS.test(path)) score -= 120
  if (NON_PREVIEW_WORDS.test(heading)) score -= 55
  if (NON_PREVIEW_WORDS.test(nearby)) score -= 18
  // A title-block image with no screenshot evidence is usually branding.
  if (offset < 500 && !PREVIEW_WORDS.test(`${label} ${path} ${heading}`)) score -= 20
  if (image.width !== null && image.height !== null) {
    score += previewDimensionScore(image.width, image.height) ?? -500
  } else if ((image.width ?? image.height ?? Number.POSITIVE_INFINITY) < 240) {
    score -= 100
  }
  return score
}

/**
 * Ranked README image candidates for use when the catalog has no curated
 * screenshots. Ranking uses the image label/path, nearest heading, nearby
 * prose, declared dimensions and document position. This prevents a title
 * logo or a row of tiny badges from consuming the six-candidate limit before
 * a later Screenshots section is reached.
 */
export function extractReadmeImageCandidates(
  markdown: string,
  owner: string,
  repo: string,
  subpath: string | null,
): ScreenshotCandidate[] {
  const base = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${subpath === null ? '' : subpath + '/'}`
  const headings = [...markdown.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gmu)]
    .map(match => ({ offset: match.index, text: match[1] ?? '' }))
  const found = new Map<string, ScreenshotCandidate>()
  let headingIndex = -1
  let order = 0
  // Markdown and HTML image forms stay in one pass, preserving position.
  const imagePattern = /!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?\s*\)|<img\b([^>]*?)\/?\s*>/gimu
  for (const match of markdown.matchAll(imagePattern)) {
    while (headingIndex + 1 < headings.length && headings[headingIndex + 1]!.offset < match.index) headingIndex += 1
    const html = match[7] ?? ''
    const rawSrc = match[2] ?? match[3] ?? htmlAttribute(html, 'src')
    const src = resolveReadmeImage(rawSrc, owner, repo, base)
    if (src === null) continue
    const image: ReadmeImageParts = {
      src,
      alt: match[1] ?? htmlAttribute(html, 'alt'),
      title: match[4] ?? match[5] ?? match[6] ?? htmlAttribute(html, 'title'),
      width: numericDimension(htmlAttribute(html, 'width')),
      height: numericDimension(htmlAttribute(html, 'height')),
    }
    const heading = headings[headingIndex]?.text ?? ''
    const nearby = markdown.slice(Math.max(0, match.index - 100), Math.min(markdown.length, match.index + match[0].length + 100))
    const candidate: ScreenshotCandidate = {
      src,
      semanticScore: readmeSemanticScore(image, heading, nearby, order, match.index),
      order,
      curated: false,
    }
    const previous = found.get(src)
    if (previous === undefined || candidate.semanticScore > previous.semanticScore) found.set(src, candidate)
    order += 1
  }
  return [...found.values()]
    .filter(candidate => candidate.semanticScore >= 20)
    .sort((a, b) => b.semanticScore - a.semanticScore || a.order - b.order)
    .slice(0, MAX_SCREENSHOTS)
}

/** Ranked README image URLs; retained as the simple public extraction API. */
export function extractReadmeImages(markdown: string, owner: string, repo: string, subpath: string | null): string[] {
  return extractReadmeImageCandidates(markdown, owner, repo, subpath).map(candidate => candidate.src)
}

/**
 * Score dimensions from a 240px-high, no-upscale probe.
 *
 * A theme preview should resemble a complete desktop surface: landscape,
 * neither a narrow crop nor a panoramic strip, and large enough to inspect.
 * Small square logos and portrait fragments intentionally return null.
 */
export function previewDimensionScore(width: number, height: number): number | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  const ratio = width / height
  const area = width * height
  if (width < 280 || height < 150 || area < 48_000 || ratio < 1.05 || ratio > 3.2) return null
  let score = Math.min(28, Math.round(area / 4_000))
  if (ratio >= 1.35 && ratio <= 2.05) score += 48
  else if (ratio >= 1.18 && ratio <= 2.4) score += 28
  else score += 8
  if (width >= 320 && height >= 180) score += 14
  return score
}

/** Combine README semantics with measured geometry and return the best set. */
export function rankThemeScreenshots(
  candidates: ScreenshotCandidate[],
  measurements: ScreenshotMeasurement[],
): string[] {
  const bySrc = new Map(measurements.map(item => [item.src, item]))
  return candidates.flatMap(candidate => {
    const measured = bySrc.get(candidate.src)
    if (measured === undefined) return []
    const dimensionScore = previewDimensionScore(measured.width, measured.height)
    return dimensionScore === null ? [] : [{ candidate, score: candidate.semanticScore + dimensionScore }]
  }).sort((a, b) => b.score - a.score || a.candidate.order - b.candidate.order)
    .slice(0, MAX_SCREENSHOTS)
    .map(item => item.candidate.src)
}

const readmeShotsCache = new Map<string, Promise<ScreenshotCandidate[]>>()

/**
 * Declared screenshots the market refuses, reported once per catalog entry.
 *
 * A curated entry is the publisher's declaration, and the registry gate that
 * accepts it (`scripts/validate-registry.mjs`, E12) allows any https URL on
 * the four GitHub hosts, while this client additionally refuses `.svg`. An
 * entry can therefore pass CI with a screenshot the market then drops, and
 * until this existed nothing said so: the card rendered fewer previews, or —
 * when every declared shot was refused — the client quietly fell back to
 * scraping the README. Keyed by entry plus the refused values, so a re-render,
 * a dialog and a theme card report one line between them, and cleared with the
 * README cache at each accepted catalog generation.
 */
const refusedCuratedScreenshots = new Set<string>()

function warnRefusedCuratedScreenshots(plugin: RegistryPlugin, rejections: ScreenshotRejection[]): void {
  const details = [...new Set(rejections.map(({ value, reason }) => `${reason}: ${String(value)}`))]
  const key = `${plugin.url}\n${details.join('\n')}`
  if (refusedCuratedScreenshots.has(key)) return
  refusedCuratedScreenshots.add(key)
  console.warn(
    `[dsh-market] catalog entry "${plugin.name}" declares ${details.length} screenshot(s) the market will not load — ${details.join('; ')}`,
  )
}

/** Clear README-derived media and refusal reporting at the boundary of an accepted catalog generation. */
export function resetScreenshotsCache(): void {
  readmeShotsCache.clear()
  refusedCuratedScreenshots.clear()
}

/**
 * Screenshot candidates for a plugin: the registry's curated list when
 * present, otherwise lazily extracted and semantically ranked from README.
 */
export function pluginScreenshotCandidates(plugin: RegistryPlugin): Promise<ScreenshotCandidate[]> {
  const refused: ScreenshotRejection[] = []
  const curated = safeScreenshots(plugin.screenshots, { anyHost: plugin.source !== undefined, onReject: rejection => { refused.push(rejection) } })
  if (refused.length > 0) warnRefusedCuratedScreenshots(plugin, refused)
  if (curated.length > 0) {
    return Promise.resolve(curated.map((src, order) => ({ src, order, semanticScore: 1_000 - order, curated: true })))
  }
  // README images come from GitHub: nothing to ask when the organization
  // allows no outside contact, or the entry is not a GitHub repository.
  if (!orgPolicy().externalImages) return Promise.resolve([])
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\/tree\/[^/]+\/(.+?))?\/?$/.exec(plugin.url)
  if (m === null) return Promise.resolve([])
  const [, owner, repo, subpath = null] = m
  const cacheKey = plugin.url
  const cached = readmeShotsCache.get(cacheKey)
  if (cached !== undefined) return cached
  const fetchReadme = async (path: string | null): Promise<string | null> => {
    const url = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${path === null ? '' : path + '/'}README.md`
    for (const candidate of githubRouteCandidates('raw', url)) {
      const controller = new AbortController()
      const timer = setTimeout(() => { controller.abort() }, 6000)
      try {
        const res = await fetch(candidate.url, { signal: controller.signal })
        if (!res.ok) continue
        const body = await res.text()
        const contentType = res.headers.get('content-type')?.toLowerCase() ?? ''
        // A public proxy's branded error document is not a README even when
        // it carries HTTP 200. Validate before remembering the route.
        if (contentType.includes('text/html') || /^\s*(?:<!doctype\s+html|<html[\s>])/iu.test(body)) continue
        rememberGithubRoute('raw', candidate.proxy)
        return body
      } catch {
        // Transport failure is exactly what the next candidate is for.
      } finally {
        clearTimeout(timer)
      }
    }
    return null
  }
  const task = (async () => {
    // Monorepo subpath entries prefer their own README, falling back to the
    // repo root; shots in the subpath README resolve against its directory.
    const sub = subpath === null ? null : await fetchReadme(subpath)
    if (sub !== null) return extractReadmeImageCandidates(sub, owner!, repo!, subpath)
    const root = await fetchReadme(null)
    return root === null ? [] : extractReadmeImageCandidates(root, owner!, repo!, null)
  })().catch(() => [] as ScreenshotCandidate[])
  readmeShotsCache.set(cacheKey, task)
  return task
}

/** Screenshot URLs for dialogs; theme covers use the richer candidate API. */
export async function pluginScreenshots(plugin: RegistryPlugin): Promise<string[]> {
  return (await pluginScreenshotCandidates(plugin)).map(candidate => candidate.src)
}

/**
 * The human-readable part of a failed command's output.
 *
 * pnpm's ndjson reporter writes one JSON object per progress tick, and a
 * large `github:` download emits thousands of them. When a failure matches
 * none of the known signatures there is no diagnosis to show, so the UI
 * falls back to the tail of stdout/stderr — which for exactly that case is
 * 600 characters of `{"name":"pnpm:fetching-progress","downloaded":…}`.
 * The user is handed machine noise at the one moment they need a sentence
 * (#148, and the same shape behind #161).
 *
 * Progress objects are dropped; anything else — including JSON carrying a
 * real message — is kept, because an unrecognized failure is precisely when
 * throwing information away is most expensive.
 */
export function humanOutput(raw: string): string {
  const lines = raw.split(/\r?\n/)
  const kept: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (!trimmed.startsWith('{')) { kept.push(line); continue }
    try {
      const parsed = JSON.parse(trimmed) as { name?: unknown; err?: unknown; message?: unknown }
      const name = typeof parsed.name === 'string' ? parsed.name : ''
      // Keep anything that carries a diagnosis, drop pure progress chatter.
      if (parsed.err !== undefined || typeof parsed.message === 'string') { kept.push(line); continue }
      if (name.startsWith('pnpm:')) continue
      kept.push(line)
    } catch {
      kept.push(line)
    }
  }
  return kept.join('\n').trim()
}

/**
 * One failed operation's sentence for the user: the market's own when the
 * route sent one, otherwise the tail of pnpm's own output.
 *
 * The tail is for the stack, not for our sentences (#848). A route's message
 * is one bilingual sentence — Chinese first, then English — so keeping the
 * last 600 characters of it kept the English and threw the Chinese away, which
 * is the half a Chinese reader needs, and it cut the classifier's
 * `unused-patch` sentence through the middle of its actionable clause. Every
 * route sentence is bounded by construction; pnpm's output is not.
 */
export function failureText(
  body: { error?: unknown; stderr?: unknown; stdout?: unknown; exitCode?: unknown },
  options: { tail?: number; fallback?: string } = {},
): string {
  const { tail = 600, fallback = '' } = options
  const field = (value: unknown): string => typeof value === 'string'
    ? value
    : value && typeof (value as { text?: unknown }).text === 'string'
      ? (value as { text: string }).text
      : value == null ? '' : JSON.stringify(value)
  const own = field(body.error)
  if (own !== '') return own
  const machine = humanOutput([field(body.stderr), field(body.stdout)].filter(Boolean).join('\n'))
  if (machine !== '') return machine.slice(-tail)
  const exit = field(body.exitCode)
  return exit === '' ? fallback : `exit ${exit}`
}

/** CJK ideographs — enough to tell a Chinese half from a Latin one. */
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/gu

/** Count CJK code points in a string. */
function cjkCount(text: string): number {
  return text.match(CJK_RE)?.length ?? 0
}

/**
 * Pick one language from a `中文 / English` (or reverse) pair. Ambiguous
 * strings stay unchanged. Callers that prepend `t(…)` must localize the
 * server half first, then concatenate — this function does not strip UI chrome.
 */
function pickBilingualPair(text: string, lang: 'zh' | 'en'): string {
  const sep = ' / '
  const parts = text.split(sep)
  if (parts.length < 2) return text

  // Prefer the split with the largest CJK contrast when the text has more
  // than one ` / ` (English prose can contain the same separator).
  let bestLeft = parts[0]
  let bestRight = parts.slice(1).join(sep)
  let bestScore = Math.abs(cjkCount(bestLeft) - cjkCount(bestRight))
  for (let i = 1; i < parts.length - 1; i++) {
    const left = parts.slice(0, i + 1).join(sep)
    const right = parts.slice(i + 1).join(sep)
    const score = Math.abs(cjkCount(left) - cjkCount(right))
    if (score > bestScore) {
      bestScore = score
      bestLeft = left
      bestRight = right
    }
  }
  if (bestScore === 0) return text
  const zhPart = cjkCount(bestLeft) > cjkCount(bestRight) ? bestLeft : bestRight
  const enPart = cjkCount(bestLeft) > cjkCount(bestRight) ? bestRight : bestLeft
  return lang === 'zh' ? zhPart : enPart
}

/**
 * Pick the locale half of a server bilingual string (`中文 / English` or
 * `English / 中文`). Multiline input is handled line by line. Ambiguous
 * strings are returned unchanged.
 */
export function localizeBilingual(text: string, lang: 'zh' | 'en'): string {
  if (text.includes('\n')) {
    return text.split('\n').map(line => localizeBilingual(line, lang)).join('\n')
  }
  return pickBilingualPair(text, lang)
}

/**
 * Localize each bilingual reason and join for display. Reasons are separate
 * diagnoses; do not rejoin them with ` / `, which is the bilingual separator.
 */
export function localizeBilingualList(parts: string[], lang: 'zh' | 'en'): string {
  const sep = lang === 'zh' ? '；' : '; '
  return parts.map(part => localizeBilingual(part, lang)).filter(part => part !== '').join(sep)
}

/**
 * The plugin's own name, for display.
 *
 * The catalog's `name` is an IDENTITY, and for the 104 entries that live in
 * a repository holding several plugins it is a compound one:
 * `dsh-web#packages/dsh-web-all`. Shown verbatim it puts a repository
 * path in front of a user who did not ask about repositories — and worse, it
 * disagrees with the market's own installed list, which reads names out of
 * the profile manifest and calls the same plugin `dsh-web-all`. The same
 * thing had two names either side of the Install button.
 *
 * A card answers two questions: who made it, and what is it called. The
 * author is drawn beside their avatar as one unit, so the title is free to
 * be just the plugin. Duplicate titles across authors are fine — the byline
 * is what separates them — which is why this does not try to keep the
 * repository as a qualifier.
 *
 * The repository name IS the plugin name in the ordinary case, because a
 * repository holding one plugin is named after it. Only the compound form
 * needs unpicking. Prefer its mapped npm package when available: a generic
 * directory such as `plugin` is not the product name. For a source-only entry,
 * use the repository name when its directory leaf is empty or generic.
 *
 * Not a substitute for the identity: every key, lookup and install still
 * uses `name` unchanged.
 */
export function pluginName(name: string, npm?: string | null): string {
  const hash = name.indexOf('#')
  if (hash === -1) return name
  if (typeof npm === 'string' && npm.trim() !== '') return npm.trim()
  const sub = name.slice(hash + 1)
  const leaf = sub.slice(sub.lastIndexOf('/') + 1)
  return leaf === '' || /^(?:dsh|plugin)$/i.test(leaf) ? name.slice(0, hash) : leaf
}

/**
 * The catalog package name used for the local block list (#657).
 *
 * Prefer the npm package when the catalog carries one. Fall back to the
 * repository name for entries that have not published one yet.
 */
export function blockPackageName(plugin: Pick<RegistryPlugin, 'name' | 'npm'>): string {
  return typeof plugin.npm === 'string' && plugin.npm !== '' ? plugin.npm : plugin.name
}

/**
 * Names that count as one blocked plugin (#657).
 *
 * A linked checkout can be installed under a package name the catalog does
 * not use. The installed name comes first so a new block is stored as the
 * name Update all already filters on; the catalog name stays in the list so
 * a block made from either side still matches the other.
 */
export function blockAliases(plugin: Pick<RegistryPlugin, 'name' | 'npm'>, installedName?: string | null): string[] {
  const catalogName = blockPackageName(plugin)
  if (typeof installedName === 'string' && installedName !== '' && installedName !== catalogName) {
    return [installedName, catalogName]
  }
  return [catalogName]
}

/**
 * Compact display for a count that can run into the tens of thousands
 * (npm downloads, star counts): "11.9k" instead of "11862". Reported —
 * the raw number made the card byline visibly cramped once downloads was
 * added alongside stars.
 *
 * Below 1000 the exact number is shown; a small count is exactly the case
 * where the precision matters and abbreviating it buys nothing.
 */
export function formatCount(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return String(n)
  // 3742.4k reads as noise; past a million, count in millions.
  if (n >= 999_950) {
    const m = Math.round(n / 100_000) / 10
    return `${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`
  }
  const k = Math.round(n / 100) / 10
  return `${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`
}

export { findCatalogEntryForLocal, resolveCatalogRestore } from '../catalog-local-match.ts'
export type { CatalogRestoreReason } from '../catalog-local-match.ts'

/** Catalog row for an installed dependency — strict for local link:/file: specs. */
export function catalogEntryForInstalled(
  plugins: RegistryPlugin[],
  name: string,
  spec: string,
  repoIdentities: readonly string[] = [],
  repoHints: readonly string[] = [],
): RegistryPlugin | undefined {
  if (/^(?:link|file):/i.test(spec)) {
    return findCatalogEntryForLocal(plugins, name, repoIdentities, repoHints) ?? undefined
  }
  const archive = uniqueReleaseEntry(plugins, spec)
  if (archive !== undefined && !sameSourceConflict(archive, spec, repoIdentities)) return archive
  return entryForDep(plugins, name, spec, repoIdentities, repoHints)
}

/**
 * When the market installed or updated a package (#1142/#1121), as sent by
 * `/dsh-market/installed`. Both are ISO 8601 and both may be absent — the
 * absent one is a fact, not a zero.
 */
export interface InstallStamp {
  installedAt?: string
  updatedAt?: string
}

/** How the installed list is ordered. Its own set — see `installedSort`. */
export type InstalledSort = 'default' | 'name' | 'newest' | 'oldest'

/** The date a row shows, in the reader's own timezone; null when unknown. */
export function installedDateText(stamp: string | undefined): string | null {
  if (stamp === undefined) return null
  const at = new Date(stamp)
  if (Number.isNaN(at.getTime())) return null
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(at.getFullYear())}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

function installedAtMs(stamp: string | undefined): number | null {
  if (stamp === undefined) return null
  const at = Date.parse(stamp)
  return Number.isFinite(at) ? at : null
}

/**
 * Order two installed rows by the chosen field.
 *
 * `default` answers 0 on purpose: the list already has an order that means
 * something (a plugin that is off sinks below every one that is on, #745),
 * and the caller applies that first. This only decides what happens INSIDE
 * those groups.
 *
 * A row with no install time goes last in BOTH directions. "Sort by install
 * time" cannot place something whose time nobody recorded, and flipping the
 * arrow must not lift a guess above a fact — the whole point of showing `—`
 * is that the market says when it does not know.
 */
export function compareInstalledRows(
  sort: InstalledSort,
  a: { name: string; installedAt?: string },
  b: { name: string; installedAt?: string },
): number {
  if (sort === 'default') return 0
  if (sort === 'name') return a.name.localeCompare(b.name)
  const left = installedAtMs(a.installedAt)
  const right = installedAtMs(b.installedAt)
  if (left === null && right === null) return a.name.localeCompare(b.name)
  if (left === null) return 1
  if (right === null) return -1
  if (left === right) return a.name.localeCompare(b.name)
  return sort === 'newest' ? right - left : left - right
}

/**
 * Which column each card goes to, given the cards' measured heights in rank
 * order. All but the last few go to the column that is shortest so far, which
 * keeps the ranking reading top-down; the last few are tried in every
 * arrangement and the one whose columns end closest together wins, because
 * that is where a ragged bottom edge shows (at most 3^9 arrangements).
 * Incomplete measurements preserve the original ranked deal. Equally good
 * layouts favour the earlier ranks' shortest-column assignments, rather than
 * whichever mirrored/reordered arrangement the enumeration happened to visit.
 */
export function balanceColumns(
  heights: readonly number[],
  columns: number,
  gap = 10,
  initialDepths?: readonly number[],
): number[] {
  // No reliable heights (e.g. a hidden container or a layout-less DOM) means
  // there is no evidence that reordering the ranked columns will improve them.
  for (const measured of heights) {
    if (!Number.isFinite(measured) || measured <= 0) {
      return Array.from({ length: heights.length }, (_item, index) => index % columns)
    }
  }
  const tail = Math.min(heights.length, columns === 2 ? 12 : 9)
  const head = heights.length - tail
  const height = (index: number): number => (heights[index] ?? 0) + gap
  const depth = Array.from({ length: columns }, (_value, column) => {
    const start = initialDepths?.[column]
    return typeof start === 'number' && Number.isFinite(start) && start > 0 ? start : 0
  })
  const placeShortest = (index: number, depths: number[]): number => {
    let shortest = 0
    for (let column = 1; column < columns; column += 1) if (depths[column]! < depths[shortest]!) shortest = column
    depths[shortest]! += height(index)
    return shortest
  }
  const placed = Array.from({ length: head }, (_item, index) => placeShortest(index, depth))
  const greedyDepth = depth.slice()
  const greedy = Array.from({ length: tail }, (_item, slot) => placeShortest(head + slot, greedyDepth))
  let best = greedy
  let bestSpread = Math.max(...greedyDepth) - Math.min(...greedyDepth)
  // Compare the first differing rank against the greedy assignment. If
  // neither matches it (three columns), fall back to the lower column.
  const prefersRank = (picks: number[], current: number[]): boolean => {
    for (let slot = 0; slot < tail; slot += 1) {
      if (picks[slot] === current[slot]) continue
      if (picks[slot] === greedy[slot]) return true
      if (current[slot] === greedy[slot]) return false
      return picks[slot]! < current[slot]!
    }
    return false
  }
  for (let code = 0; code < columns ** tail; code += 1) {
    const trial = depth.slice()
    const picks: number[] = []
    for (let slot = 0, rest = code; slot < tail; slot += 1, rest = Math.floor(rest / columns)) {
      const column = rest % columns
      picks.push(column)
      trial[column]! += height(head + slot)
    }
    const spread = Math.max(...trial) - Math.min(...trial)
    if (spread < bestSpread - 1 || (spread === bestSpread && prefersRank(picks, best))) {
      bestSpread = spread
      best = picks
    }
  }
  return [...placed, ...best]
}

/** Masonry column count for a given content width. `maxColumns` caps Discover(3) vs Installed(2). */
export function masonryColumnCount(width: number, maxColumns: number, minColWidth = 290, minColumns = 1): number {
  if (!Number.isFinite(width) || width <= 0) return minColumns
  const fitted = Math.floor((width + 10) / minColWidth)
  return Math.min(maxColumns, Math.max(minColumns, fitted))
}

/** The same version the update action will request. */
export function offeredUpdateVersion(status: UpdateStatus): string | null {
  return status.compatibleVersion ?? status.eligibleVersion ?? status.latest ?? null
}

export function hostUpdateBlockedText(blocked: NonNullable<UpdateStatus['hostUpdateBlocked']>, t: Translate): string {
  return blocked.requirement === null
    ? t('hostUpdateBlockedUnknown').replace('{0}', blocked.version)
    : t('hostUpdateBlockedRequirement').replace('{0}', blocked.version).replace('{1}', blocked.requirement)
}

/** Whether the blocked update has a known safety-wait end for display. */
export function profileBlockedEndKnown(blocked: { readyAt: string | null }): boolean {
  return blocked.readyAt !== null && Number.isFinite(Date.parse(blocked.readyAt))
}

/**
 * The one plain sentence for "another release in this profile is still inside
 * the safety wait" (#1252): what to wait for, and until when. When no end can
 * be verified, explain the uncertainty instead of promising that waiting helps (#1363).
 * @param blocked - the blocker the server named.
 * @param t - the locale lookup; `{0}` package, `{1}` version, `{2}` time.
 * @param now - injectable for tests.
 */
export function profileBlockedText(
  blocked: { name: string; version: string; readyAt: string | null },
  t: (key: string) => string,
  now = new Date(),
): string {
  const ready = blocked.readyAt === null ? Number.NaN : Date.parse(blocked.readyAt)
  if (!Number.isFinite(ready)) {
    return t('profileBlockedNoteUnknown').replace('{0}', blocked.name).replace('{1}', blocked.version)
  }
  const at = new Date(ready)
  const time = new Intl.DateTimeFormat(undefined, {
    ...(at.toDateString() === now.toDateString() ? {} : { month: '2-digit', day: '2-digit' }),
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at)
  return t('profileBlockedNote').replace('{0}', blocked.name).replace('{1}', blocked.version).replace('{2}', time)
}

/** Whether a blocker still holds at `now`; an unknown end is believed until the server says otherwise. */
export function profileBlockStillHolds(blocked: { readyAt: string | null } | null | undefined, now = Date.now()): boolean {
  if (blocked === null || blocked === undefined) return false
  if (blocked.readyAt === null) return true
  const ready = Date.parse(blocked.readyAt)
  return !Number.isFinite(ready) || ready > now
}
