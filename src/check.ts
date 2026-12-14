/**
 * Profile composition diagnostics — issue #98 (phase 1): the check-only
 * "plugin loading layer and conflict view".
 *
 * Pure filesystem analysis of one dsh profile directory; no processes, no
 * network, no writes. It answers, for the profile the market is serving:
 *
 *  1. What is the actual bundle stack (dsh.profile.bundles order) and where
 *     does each layer come from (official in-box bundle vs community, the
 *     dependency spec, the resolved directory)?
 *  2. Which loader entry ids does the composed tree contain, and are any
 *     duplicated across layers (the "duplicate loader entry id" boot failure
 *     from #98)? Which rows does a later layer override?
 *  3. Does any installed plugin pull a DSH host core package
 *     (@deepseek-ai/dsh, @deepseek-ai/dsh-tools, @deepseek-ai/cordis, …) in
 *     as an ordinary dependency — the dsh-excel-chat failure mode where the
 *     plugin's copy gets hoisted to the profile root and shadows the host's
 *     version (tool calls die, minimal preset fails to mount)?
 *  4. Are there multiple versions of one core package in the lockfile, and
 *     do plugin peerDependencies ranges match the resolved core version?
 *  5. Do effective user/home patch entries reference npm package roots that
 *     are installed in the profile-visible node_modules ancestry?
 *
 * The composition step mirrors @deepseek-ai/dsh-app-boot's applyEntryPatches
 * (same js-yaml dialect incl. `!!js` scalars), so the rows reported here are
 * what actually mounts at boot.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { JSON_SCHEMA, Type, load } from 'js-yaml'
import { desktopApplicationRoots, findDshInstallDir } from './dsh-install.ts'
import { resolveDshHome } from './home-paths.ts'
import { hostNodeModulesRoot } from './install.ts'
import { INBOX_BUNDLES, readBundleRules, suggestOrder, validateOrder } from './order.ts'

// Electron's app.asar packages can be loadable by the host while invisible to
// filesystem probes made from a profile plugin. This is a property of the
// LAYOUT, not of any particular package: inside an archive every probe
// answers "absent" for every name, so the fallback keys on the layout, on
// whether the name is DeepSeek's (`@deepseek-ai/` — only they publish the
// host), and on nothing else.
//
// It used to be two fixed name lists — `dsh-experimental-agent-team-profile`
// as a bundle, `dsh-mcp-client` as a loader — and every name a Desktop build
// shipped that was not on them reproduced the same false "will fail to boot"
// (#676: two reporters, `dsh-experimental-agent-team-profile` AND
// `dsh-experimental-agent-team-web-profile`). A list of which bundles a host
// ships cannot be maintained from inside a market that cannot see the host.
function isPackagedDesktopInstall(dshInstallDir: string | null): boolean {
  return dshInstallDir !== null && /[/\\]app\.asar[/\\]/iu.test(dshInstallDir)
}

export { findDshInstallDir } from './dsh-install.ts'

/** js-yaml dialect for `!!js` scalars — identical to dsh-app-boot's entryListSchema. */
const jsExpr = new Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data: unknown): boolean => typeof data === 'string',
  construct: (data: unknown): unknown => ({ __jsExpr: String(data) }),
})
const entrySchema = JSON_SCHEMA.extend(jsExpr)

/** Boot-breaking or confirmed problems vs informational warnings. */
export interface CheckSummary {
  ok: boolean
  errors: string[]
  warnings: string[]
}

/** One layer of the bundle stack, in `dsh.profile.bundles` order. */
export interface BundleLayer {
  name: string
  /** Dependency spec from the profile package.json (npm range, git, link:…). */
  source: string
  /** 'official' = in-box dsh bundle; 'community' = everything else. */
  kind: 'official' | 'community'
  /** Resolved package directory; null when the package is not installed. */
  directory: string | null
  /** Absolute path of the layer's patch file; null when undeclared/missing. */
  patchPath: string | null
  /** Every declared patch file, in declaration order; `patchPath` is the first (#688). */
  patchPaths: string[]
  /**
   * An in-box bundle whose directory could not be located — a gap in what
   * this process can see, not a defect in the profile (#369). Distinct from
   * `error`, which asserts the profile will not boot.
   */
  unresolvedInbox?: boolean
  /**
   * A package the installation supplies that is not a bundle at all — no `dsh`
   * block in its manifest — named by a profile row. The boot skips such a row
   * (`skippedBundles`) and starts anyway, so this contributes no layer (#1402).
   * Distinct from `error`, which asserts the profile will not boot.
   */
  notABundle?: boolean
  /** Why this layer cannot load at boot (missing dir / no dsh.bundle / …). */
  error: string | null
  /** Loader entry ids this bundle's patch inserts. */
  entries: string[]
  /** The patch file exists but could not be parsed as the entry-list dialect. */
  parseError: string | null
  /** Author-declared ordering constraints (issue #98 phase 2), when present. */
  order?: {
    before?: string[]
    after?: string[]
    /** Violated rules for THIS bundle in the current stack order. */
    conflicts?: Array<{ name: string; reason: string }>
  }
}

/** One loader row of the composed tree, with the layer that introduced it. */
export interface LoaderRow {
  id: string
  /** Bundle package name, 'user-patch' (profile cordis.patch.yml) or 'home-patch'. */
  layer: string
  kind: 'insert' | 'patch'
  name?: string
}

/**
 * A directory in `node_modules` that no declaration accounts for and that
 * cannot be used either (#663).
 *
 * The shape this exists for: an update blocked by open files leaves the
 * target directory without its `package.json`, and the declaration that
 * pointed at it is gone (the market drops it so the next start can compose).
 * What remains is invisible — nothing in the profile references it, and
 * `pnpm install` will not repair an empty shell ("Already up to date", #663)
 * — so a user who goes looking finds an empty directory and no explanation.
 */
export interface ResidualDirectory {
  /** Package name when it can be read, else the directory's own name. */
  name: string
  /** Path relative to the profile, for the diagnostics listing. */
  path: string
  kind: 'incomplete-package' | 'tmp-directory' | 'empty-directory'
  /**
   * The profile still declares it. Then this is not junk: composition will
   * try to load it, and the bundle layers above already report why it fails.
   */
  declared: boolean
}

/** An id present in more than one composed row — the #98 duplicate-id boot failure. */
export interface DuplicateId {
  id: string
  /** Every layer that inserts/defines this id. */
  layers: string[]
  count: number
}

/** A non-insert patch row that merged into an existing entry (later layer wins). */
export interface OverrideRow {
  id: string
  layer: string
  /** Layers that introduced the targeted entry earlier in the stack. */
  overriddenLayers: string[]
}

/** A patch row that matched nothing at boot (dsh warns and skips it). */
export interface OrphanRow {
  id: string
  layer: string
  reason: string
}

/** Directional verdict for one confirmed peer mismatch (issue #201 diagnostics). */
export interface PeerRisk {
  plugin: string
  peer: string
  range: string
  resolved: string
  direction: 'belowMin' | 'aboveMax'
}

export interface PeerWarning {
  plugin: string
  peer: string
  range: string
  resolved: string
  reason: 'aboveMax' | 'optional'
}

/** classifyPeer result: risk / warning / none — none means informational. */
export type PeerVerdict =
  | { kind: 'risk'; risk: PeerRisk }
  | { kind: 'warning'; warning: PeerWarning }
  | { kind: 'none' }

/** A plugin peerDependencies range vs the resolved version. */
export interface PeerMismatch {
  plugin: string
  name: string
  range: string
  resolved: string | null
  /** False = confirmed incompatible; null = could not be evaluated. */
  satisfied: boolean | null
  /**
   * The declaring plugin marked this peer `optional` in
   * `peerDependenciesMeta`. Carried so the summary can hold the same line
   * `classifyPeer` already does: an optional peer that does not match is
   * the plugin saying "I work without this", not a broken install (#275).
   */
  optional?: boolean
  /**
   * The directional verdict, attached by `/dsh-market/check` for rows that
   * did not match. It is computed on the server because the client cannot
   * read `peerDependenciesMeta` off disk, and the tiering would otherwise
   * have to be guessed from the range string (#201).
   */
  verdict?: PeerVerdict
}

/**
 * Loader entries sharing one NAME across DIFFERENT layers — the Loader
 * registers plugins by name, so a later layer's row with the same name
 * shadows the earlier one at runtime. Same-layer rows sharing a name are
 * routine (a bundle defining several entries under one name) and are never
 * reported here. Unlike duplicate ids (report.duplicates), which fail the
 * boot outright, shadowing names only decide which entry wins at runtime.
 */
export interface DuplicateName {
  name: string
  /** Every layer that inserts/defines a row with this name. */
  layers: string[]
  count: number
}

/** Distinct resolved versions of one core package found in the lockfile. */
export interface MultiVersion {
  name: string
  versions: string[]
  /** Version hoisted at the profile root, when present. */
  hoisted: string | null
}

/** The full check report for one profile. */
export interface CheckReport {
  profile: string
  scannedAt: number
  bundles: BundleLayer[]
  rows: LoaderRow[]
  duplicates: DuplicateId[]
  duplicateNames: DuplicateName[]
  overrides: OverrideRow[]
  orphans: OrphanRow[]
  peerMismatches: PeerMismatch[]
  multiVersion: MultiVersion[]
  /** Before/after rule conflicts in the CURRENT bundle order (issue #98 phase 2). */
  orderConflicts: Array<{ name: string; reason: string }>
  /** LOOT-style auto-fix: a community order satisfying every declared rule. */
  suggestedOrder: { ok: true; order: string[] } | { ok: false; cycle: string[] } | null
  /**
   * Leftover directories: incomplete packages and pnpm temp directories.
   * Reported structurally rather than as warnings — same reasoning as
   * `duplicateNames` above: a leftover that nothing references harms nothing
   * today, and a warning on every profile that ever had an interrupted
   * install would train people to ignore the list.
   */
  residuals: ResidualDirectory[]
  summary: CheckSummary
}

export interface CheckOptions {
  /** DSH host install dir; auto-detected from the CLI entry or Desktop resources when omitted. */
  dshInstallDir?: string
  /** Harness home for the home-level patch layer; defaults to $DSH_HOME or ~/.dsh. */
  homeDir?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Parse entry-list source with the DSH dialect; null when it is not a list. */
export function parsePatchText(text: string): unknown[] | null {
  try {
    const value = load(text, { schema: entrySchema })
    return Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** Parse one entry-list patch file with the DSH dialect; null when unreadable. */
export function parsePatchFile(path: string): unknown[] | null {
  try {
    return parsePatchText(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** Whether `name` goes through the Loader's bare-module resolver. */
function isBareLoaderSpecifier(name: string): boolean {
  return !name.startsWith('.')
    && !name.startsWith('#')
    && !isAbsolute(name)
    && !/^[a-z][a-z\d+.-]*:/i.test(name)
}

/** Npm package root owning one bare Loader specifier. */
function packageRoot(specifier: string): string | null {
  const parts = specifier.split('/')
  const segments = specifier.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1)
  if (segments.length !== (specifier.startsWith('@') ? 2 : 1)) return null
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..'
    || segment.includes('%') || segment.includes('\\'))) return null
  if (specifier.startsWith('@') && (segments[0]?.length ?? 0) <= 1) return null
  return segments.join('/')
}

/**
 * Package-root presence from the Loader-visible profile ancestry only.
 * An explicit walk avoids CommonJS global lookup directories that
 * `createRequire(...).resolve.paths()` appends but Node ESM does not search.
 */
function profilePackageInstalled(profileDirectory: string, name: string): boolean {
  try {
    const profile = JSON.parse(readFileSync(join(profileDirectory, 'package.json'), 'utf8')) as unknown
    if (isRecord(profile) && profile.name === name
      && profile.exports !== undefined && profile.exports !== null) return true
  } catch { /* not a self-referencing profile package */ }
  let directory = resolve(profileDirectory)
  while (true) {
    const packageDirectory = join(directory, 'node_modules', name)
    // Node stops at the nearest matching package directory. A partial install
    // there shadows any healthy parent copy and must not be accepted.
    try {
      if (statSync(packageDirectory).isDirectory()) {
        return existsSync(join(packageDirectory, 'package.json'))
      }
    } catch { /* keep walking */ }
    const parent = dirname(directory)
    if (parent === directory) return false
    directory = parent
  }
}

/** Every id in one patch row's insert list, recursively (group configs included). */
function collectInsertIds(rows: unknown[]): string[] {
  const ids: string[] = []
  const walk = (value: unknown): void => {
    if (!Array.isArray(value)) return
    for (const entry of value) {
      if (!isRecord(entry) || typeof entry.id !== 'string') continue
      ids.push(entry.id)
      if (Array.isArray(entry.config)) walk(entry.config)
    }
  }
  for (const patch of rows) {
    if (!isRecord(patch) || !Array.isArray(patch.insert)) continue
    walk(patch.insert)
  }
  return ids
}

/** DSH host core packages: what the dsh installation ships under @deepseek-ai. */
export function corePackageNames(dshInstallDir: string | null): Set<string> {
  const names = new Set<string>([
    // Curated fallback seed (used when the install dir cannot be located).
    '@deepseek-ai/dsh',
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@deepseek-ai/dsh-headless',
    '@deepseek-ai/dsh-acp-app',
    '@deepseek-ai/dsh-sdk-app',
    '@deepseek-ai/dsh-app-boot',
    '@deepseek-ai/dsh-home-paths',
    '@deepseek-ai/dsh-launch-environment',
    '@deepseek-ai/dsh-cmdline',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-attachment',
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-agent-loop',
    '@deepseek-ai/dsh-session',
    '@deepseek-ai/dsh-subagent',
    '@deepseek-ai/cordis',
    '@deepseek-ai/cordis-plugin-loader',
    '@deepseek-ai/cordis-plugin-include',
    '@deepseek-ai/cordis-plugin-hmr',
    '@deepseek-ai/cordis-plugin-timer',
    '@deepseek-ai/cordis-plugin-group',
  ])
  if (dshInstallDir === null) return names
  try {
    // The install's own node_modules is the authoritative host-core inventory:
    // everything under @deepseek-ai whose bare name starts with dsh or cordis,
    // plus the app package itself.
    //
    // `dshHostInfo()` answers either a PACKAGE directory (the CLI layout
    // `<prefix>/node_modules/@deepseek-ai/dsh`, and the #778 nested form
    // `<resources>/app.asar/dsh/node_modules/@deepseek-ai/dsh`) or a flat
    // Desktop deployment root — never a constant "installation root".
    // Splicing `node_modules` onto whichever arrived only happened to work
    // for the flat shape. For a package directory the splice landed two
    // levels deep and readdirSync threw, so the curated seed silently stood
    // in for the real inventory — and when the host package carries its own
    // nested `@deepseek-ai` scope (pnpm isolated trees), it read that
    // truncated subset instead (#676: every package the real inventory has
    // and the answer lacked became a fresh "will fail to boot").
    // hostNodeModulesRoot() already derives the shared root from both shapes.
    for (const entry of readdirSync(join(hostNodeModulesRoot(dshInstallDir), '@deepseek-ai'), { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (/^(?:dsh|cordis)/.test(entry.name)) names.add(`@deepseek-ai/${entry.name}`)
    }
  } catch { /* install node_modules unreadable — the curated seed stands */ }
  try {
    const manifest = JSON.parse(readFileSync(join(dshInstallDir, 'package.json'), 'utf8')) as { name?: unknown }
    if (typeof manifest.name === 'string') names.add(manifest.name)
  } catch { /* not a package dir */ }
  return names
}

/** Version of `name` as physically resolved at `base`/node_modules, or null. */
function readNodeModulesVersion(base: string, name: string): string | null {
  try {
    const manifest = JSON.parse(
      readFileSync(join(base, 'node_modules', name, 'package.json'), 'utf8'),
    ) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : null
  } catch {
    return null
  }
}

/**
 * Resolve one package's directory the way the dsh boot does
 * (dsh-app-boot's resolveBundleDir): probe Node's own node_modules search
 * paths from the installation anchor first, then the profile directory.
 * Node resolution walks upward, so this also finds pnpm's workspace-root
 * hoisting (`<profiles>/node_modules/…` when the profile lives under
 * `<profiles>/<name>`) and mirrors the Loader's package search roots.
 */
function resolvePackageDir(
  anchorPackageJson: string,
  name: string,
  ignoredPackageDirectory?: string,
): string | null {
  let paths: string[] = []
  try {
    paths = createRequire(anchorPackageJson).resolve.paths(name) ?? []
  } catch {
    return null
  }
  const ignored = ignoredPackageDirectory === undefined
    ? null
    : resolve(ignoredPackageDirectory)
  for (const searchPath of paths) {
    const candidate = join(searchPath, name)
    if (ignored !== null) {
      const resolvedCandidate = resolve(candidate)
      const matchesIgnored = process.platform === 'win32'
        ? resolvedCandidate.toLowerCase() === ignored.toLowerCase()
        : resolvedCandidate === ignored
      if (matchesIgnored) continue
    }
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return null
}

/**
 * Version of `name` visible to the profile's dependency tree: the profile's
 * own node_modules first, then the workspace root (pnpm hoists shared deps
 * there when the profile is a workspace member — the dsh layout keeps
 * `<profiles>/node_modules` as the shared store for all profiles).
 */
function readProfileVisibleVersion(profileDirectory: string, name: string): string | null {
  const direct = readNodeModulesVersion(profileDirectory, name)
  if (direct !== null) return direct
  const workspaceRoot = dirname(profileDirectory)
  if (workspaceRoot === profileDirectory) return null
  return readNodeModulesVersion(workspaceRoot, name)
}

/** Top-level installed package names (incl. scoped), excluding pnpm internals. */
function installedPackageNames(profileDir: string): string[] {
  const names: string[] = []
  // Windows `link:` installs are junctions; Dirent.isDirectory() is false for
  // them on some Node versions, so treat symlinks as packages too (B2).
  const isPkgDir = (entry: { isDirectory(): boolean; isSymbolicLink(): boolean }): boolean =>
    entry.isDirectory() || entry.isSymbolicLink()
  let root: string[]
  try {
    root = readdirSync(join(profileDir, 'node_modules'), { withFileTypes: true })
      .filter(entry => isPkgDir(entry) && entry.name !== '.bin' && entry.name !== '.pnpm' && entry.name !== '.dsh-plugin-backups')
      .map(entry => entry.name)
  } catch {
    return names
  }
  for (const name of root) {
    if (!name.startsWith('@')) {
      names.push(name)
      continue
    }
    try {
      for (const scoped of readdirSync(join(profileDir, 'node_modules', name), { withFileTypes: true })) {
        if (isPkgDir(scoped)) names.push(`${name}/${scoped.name}`)
      }
    } catch { /* empty scope dir */ }
  }
  return names
}

// --- semver helpers (small subset sufficient for peer range checks) ---

interface Semver {
  major: number
  minor: number
  patch: number
  pre: string[]
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseSemver(value: string): Semver | null {
  const m = SEMVER_RE.exec(value.trim())
  if (m === null) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] === undefined ? [] : m[4].split('.'),
  }
}

/**
 * Rewrite a comparator whose target is a PARTIAL version into the full
 * comparators node-semver desugars it to. Anything else comes back as is.
 *
 * The `@deepseek-ai/dsh-*` peers of a whole family of connector plugins are
 * written this way (`>=0.1.5 <0.3`, `>=0.1.7-rc <2`, `>=0.2.0-rc.0 <0.3`).
 * Read as unknown, they left the activation gate standing aside: measured
 * against the host's own evaluator over 699 live catalog manifests, those
 * were the last 7 of 2796 (package, runtime) pairs where the host refuses a
 * plugin and the market still promised a restart would apply it.
 *
 * Zero-filling the target is right for `>=` and wrong for the rest. A partial
 * names a whole release line, so node-semver (`replaceXRange`, `replaceTilde`,
 * `replaceCaret`) moves the bound to the edge of that line:
 *
 *   `<0.3`  → `<0.3.0-0`            `<=0.3` → `<0.4.0-0`
 *   `>0.3`  → `>=0.4.0`             `>1`    → `>=2.0.0`
 *   `~1`    → `>=1.0.0 <2.0.0-0`    `^0`    → `>=0.0.0 <1.0.0-0`
 *   `^0.0`  → `>=0.0.0 <0.1.0-0`
 *
 * Comparing against the raw partial string instead ordered `9.1.0` above
 * `10` and `0.10.0` below `0.3`, character by character.
 *
 * A BARE partial (`1.2`) has no operator and is an x-range in semver
 * (`>=1.2.0 <1.3.0`), so it stays as is and parses as unknown below rather
 * than being mistaken for the exact version `1.2.0`.
 */
export function expandPartialComparator(part: string, includePrerelease: boolean): string[] {
  const m = /^(\^|~|>=|<=|>|<)(\d+)(?:\.(\d+))?$/u.exec(part.trim())
  if (m === null) return [part]
  const op = m[1]
  const major = Number(m[2])
  const minor = m[3] === undefined ? null : Number(m[3])
  // node-semver lowers a desugared floor to `-0` under includePrerelease, so
  // `>=0.3` admits `0.3.0-rc.1` there. Ceilings always carry `-0`.
  const z = includePrerelease ? '-0' : ''
  const floor = `${String(major)}.${String(minor ?? 0)}.0`
  const nextLine = minor === null ? `${String(major + 1)}.0.0` : `${String(major)}.${String(minor + 1)}.0`
  switch (op) {
    case '>=':
      return [`>=${floor}${z}`]
    case '>':
      return [`>=${nextLine}${z}`]
    case '<':
      return [`<${exclusiveUpperBound(floor)}`]
    case '<=':
      return [`<${exclusiveUpperBound(nextLine)}`]
    case '~':
      return [`>=${floor}${z}`, `<${exclusiveUpperBound(nextLine)}`]
    default: {
      // `^`: the next major, except inside 0.x where the minor is breaking.
      const ceiling = major > 0 || minor === null ? `${String(major + 1)}.0.0` : `0.${String(minor + 1)}.0`
      return [`>=${floor}${z}`, `<${exclusiveUpperBound(ceiling)}`]
    }
  }
}

function comparePre(a: string[], b: string[]): number {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return y === undefined ? 0 : -1 // a has fewer parts → a < b
    if (y === undefined) return 1
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return Number(x) - Number(y) || 0
    if (xn) return -1 // numeric identifiers sort before alphanumeric
    if (yn) return 1
    return x < y ? -1 : 1
  }
  return 0
}

/** Compare two semver strings: negative | zero | positive (prerelease < release of same base). */
/** Whether a string is a well-formed semver `compareSemver` can order. */
export function isSemver(value: string): boolean {
  return parseSemver(value) !== null
}

export function compareSemver(a: string, b: string): number {
  const av = parseSemver(a)
  const bv = parseSemver(b)
  if (av === null || bv === null) return a < b ? -1 : a > b ? 1 : 0
  if (av.major !== bv.major) return av.major - bv.major || 0
  if (av.minor !== bv.minor) return av.minor - bv.minor || 0
  if (av.patch !== bv.patch) return av.patch - bv.patch || 0
  if (av.pre.length === 0 && bv.pre.length === 0) return 0
  if (av.pre.length === 0) return 1 // release > prerelease
  if (bv.pre.length === 0) return -1
  return comparePre(av.pre, bv.pre)
}

function gte(a: Semver, b: Semver): boolean {
  const cmp = compareSemver(`${a.major}.${a.minor}.${a.patch}${a.pre.length > 0 ? `-${a.pre.join('.')}` : ''}`, `${b.major}.${b.minor}.${b.patch}${b.pre.length > 0 ? `-${b.pre.join('.')}` : ''}`)
  return cmp >= 0
}

/** String form of a parsed Semver (the boundary objects carry no prerelease). */
function semverStr(v: Semver): string {
  return `${v.major}.${v.minor}.${v.patch}${v.pre.length > 0 ? `-${v.pre.join('.')}` : ''}`
}

/**
 * The exclusive ceiling `^` / `~` compares against, in node-semver's own
 * notation: `0.2.0` becomes `0.2.0-0`, never the bare release.
 *
 * `^0.1.1-rc.2` and `~0.1.7` both expand to a ceiling of `0.2.0`, and npm's
 * ceiling is exclusive. Comparing against the bare release made the test
 * `0.2.0 > 0.2.0-rc.2` true — the ceiling outranks the prerelease of its own
 * base version — so `0.2.0-rc.2` slipped under every `^0.1.x` range. That is
 * the host line every plugin on the 0.1 release train declares, judged by the
 * 0.2 host it is being installed onto: the market answered "compatible" for
 * releases the dsh gate (node-semver, `evaluatePluginCompatibility`) refuses.
 *
 * node-semver writes the ceiling as `<0.2.0-0`, which sorts below every
 * prerelease of `0.2.0` and still excludes the release itself. `compatibility.
 * ts` has always built its bounds this way (`nextBound`); this is the
 * comparator catching up with it.
 */
function exclusiveUpperBound(release: string): string {
  return `${release}-0`
}

/**
 * Minimal range matcher for the peer-range check: `*`, exact (with or without =),
 * ^, ~, >=, >, <=, <, whitespace-separated pairs, and `||` alternatives. Anything else
 * returns null (unknown — reported, not asserted).
 *
 * Prerelease handling follows npm's semver rule, evaluated at the comparator
 * SET level (one `||` alternative is one set): a version carrying a
 * prerelease tag only satisfies a set when at least one comparator in that
 * set shares the version's [major, minor, patch] tuple AND carries a
 * prerelease of its own; then every comparator is checked normally. So
 * `^0.1.0` never matches `0.2.0-rc.1` (nor `0.1.0-rc.5`), while
 * `>=1.2.3-rc.1 <2.0.0` does match `1.2.3-rc.2` (issue #98 analysis).
 * Discovery can opt into npm's `includePrerelease` behaviour because every
 * published DSH host line is itself prerelease; diagnostics retain the npm
 * default unless a caller explicitly asks for that wider admission.
 *
 * `includePrerelease` widens ADMISSION only — which prereleases may be
 * considered at all. It does not move a `^` / `~` ceiling, so a cross-minor
 * host line stays outside a range that declared the previous minor, exactly
 * as node-semver decides it (see {@link exclusiveUpperBound}).
 */
export function satisfiesRange(
  version: string,
  range: string,
  options: { includePrerelease?: boolean } = {},
): boolean | null {
  const v = parseSemver(version)
  if (v === null) return null
  const versionHasPre = v.pre.length > 0

  // Mirror pnpm's peer-dependency publish transform. Unlike ordinary
  // dependency specs, a workspace token may sit inside a larger peer range.
  // Operator-only (or bare) tokens receive the linked sibling's version;
  // explicit versions only lose the protocol prefix. Unsupported alias/path
  // forms become an unknown range below rather than a definite mismatch.
  const workspaceSemver = /workspace:([\^~*]|>=|>|<=|<)?((\d+|[xX*])(\.(\d+|[xX*])){0,2})?/
  let normalizedRange = range
  if (range.includes('workspace:')) {
    const match = workspaceSemver.exec(range)
    if (match === null) {
      normalizedRange = range.replace('workspace:', '')
    } else if (match[2] !== undefined) {
      normalizedRange = range.replace('workspace:', '')
    } else {
      const operator = match[1] === '*' ? '' : (match[1] ?? '')
      normalizedRange = range.replace(workspaceSemver, `${operator}${semverStr(v)}`)
    }
  }

  const single = (part: string): boolean | null => {
    const p = part.trim()
    if (p === '' || p === '*' || p === 'x' || p === 'X') return true
    const m = /^(\^|~|>=|<=|>|<|=)?(.*)$/.exec(p)
    const op = m?.[1] === '=' ? '' : (m?.[1] ?? '')
    const target = (m?.[2] ?? '').trim()
    const tv = parseSemver(target)
    if (tv === null) return null
    const major = tv.major
    const minor = tv.minor
    const patch = tv.patch
    switch (op) {
      case '':
        return compareSemver(version, target) === 0
      case '>=':
        return gte(v, tv)
      case '<=':
        return gte(tv, v)
      case '>':
        return compareSemver(version, target) > 0
      case '<':
        return compareSemver(version, target) < 0
      case '^': {
        // npm caret semantics: >= given, strictly < the next breaking bump.
        const bound = major > 0
          ? `${major + 1}.0.0`
          : minor > 0
            ? `0.${minor + 1}.0`
            : `0.0.${patch + 1}`
        return gte(v, tv) && compareSemver(exclusiveUpperBound(bound), version) > 0
      }
      case '~': {
        // npm tilde semantics: >= given, strictly < the next minor.
        return gte(v, tv) && compareSemver(exclusiveUpperBound(`${major}.${minor + 1}.0`), version) > 0
      }
      default:
        return null
    }
  }

  /** Parse one comparator part into op + target; null when unknown. */
  const comparator = (part: string): { op: string; target: string } | null => {
    const p = part.trim()
    if (p === '' || p === '*' || p === 'x' || p === 'X') return { op: '', target: '' }
    const m = /^(\^|~|>=|<=|>|<|=)?(.*)$/.exec(p)
    if (m === null) return null
    const op = m[1] === '=' ? '' : (m[1] ?? '')
    const target = (m[2] ?? '').trim()
    // Enforce this function's documented unknown-range contract before the
    // prerelease admission gate. Otherwise an unknown protocol such as
    // `workspace:^` or `catalog:default` is misreported as a definite false
    // whenever the resolved version happens to carry a prerelease tag.
    if (parseSemver(target) === null) return null
    return { op, target }
  }

  /** Evaluate ONE comparator set (a `||` alternative) as a conjunction. */
  const evaluateSet = (set: string): boolean | null => {
    const parts = set.trim().split(/\s+/).filter(part => part !== '')
      .flatMap(part => expandPartialComparator(part, options.includePrerelease === true))
    if (parts.length === 0) return true
    const parsed = parts.map(part => comparator(part))
    if (parsed.some(part => part === null)) return null
    if (versionHasPre && options.includePrerelease !== true) {
      // npm gate (set-level): the set admits prerelease versions only when a
      // comparator pins the SAME base tuple with a prerelease of its own.
      const admitted = parsed.some((part) => {
        if (part?.target === '') return false
        const tv = parseSemver(part?.target ?? '')
        return tv !== null && tv.pre.length > 0
          && v.major === tv.major && v.minor === tv.minor && v.patch === tv.patch
      })
      if (!admitted) return false
    }
    const results = parsed.map(part => single(part?.op !== undefined ? `${part.op}${part.target}` : ''))
    if (results.some(r => r === null)) return null
    return results.every(r => r === true)
  }

  if (normalizedRange.includes('||')) {
    const outcomes = normalizedRange.split('||').map(part => evaluateSet(part))
    if (outcomes.some(out => out === true)) return true
    if (outcomes.some(out => out === null)) return null
    return false
  }
  return evaluateSet(normalizedRange)
}

// --- composition (mirrors dsh-app-boot applyEntryPatches) ---

interface EntryNode {
  id: string
  name?: string
  layer?: string
  group?: boolean
  config?: unknown
  disabled?: unknown
}

/** Flatten a tree of entries (group configs included) into row records. */
function flattenEntries(nodes: EntryNode[]): LoaderRow[] {
  const rows: LoaderRow[] = []
  const walk = (list: EntryNode[], inheritedLayer?: string): void => {
    for (const node of list) {
      // Nested group configs come straight from the parsed patch and do not
      // carry the synthetic layer metadata attached to their parent insert.
      const layer = typeof node.layer === 'string' ? node.layer : inheritedLayer
      if (layer === undefined) continue
      rows.push({ id: node.id, layer, kind: 'insert', name: node.name })
      if (node.group === true && Array.isArray(node.config)) {
        walk(node.config as EntryNode[], layer)
      }
    }
  }
  walk(nodes)
  return rows
}

type DisabledState = 'active' | 'disabled' | 'conditional'

interface ResolvableLoaderRow extends LoaderRow {
  activation: 'required' | 'conditional'
}

/** Literal values use Loader Boolean semantics; `!!js` stays indeterminate. */
function disabledState(value: unknown): DisabledState {
  if (isRecord(value) && typeof value.__jsExpr === 'string') return 'conditional'
  return Boolean(value) ? 'disabled' : 'active'
}

function combineDisabled(parent: DisabledState, own: DisabledState): DisabledState {
  if (parent === 'disabled' || own === 'disabled') return 'disabled'
  if (parent === 'conditional' || own === 'conditional') return 'conditional'
  return 'active'
}

/**
 * Rows whose specifiers the Loader can attempt to import. Group rows are
 * always imported even when disabled (their disabled state gates children),
 * while expression-gated non-group rows are retained as conditional.
 */
function resolvableEntries(nodes: EntryNode[]): ResolvableLoaderRow[] {
  const rows: ResolvableLoaderRow[] = []
  const walk = (
    list: EntryNode[],
    inheritedLayer?: string,
    parentDisabled: DisabledState = 'active',
  ): void => {
    for (const node of list) {
      const layer = typeof node.layer === 'string' ? node.layer : inheritedLayer
      if (layer === undefined) continue
      const descendantsDisabled = combineDisabled(parentDisabled, disabledState(node.disabled))
      const activation = node.group === true ? 'required' : descendantsDisabled
      if (activation !== 'disabled') {
        rows.push({
          id: node.id,
          layer,
          kind: 'insert',
          name: node.name,
          activation: activation === 'conditional' ? 'conditional' : 'required',
        })
      }
      if (node.group === true && Array.isArray(node.config)) {
        walk(node.config as EntryNode[], layer, descendantsDisabled)
      }
    }
  }
  walk(nodes)
  return rows
}

export interface LayerInput {
  label: string
  kind: 'bundle' | 'user' | 'home'
  patches: unknown[]
  parseError: string | null
}

interface Composed {
  rows: LoaderRow[]
  resolvableRows: ResolvableLoaderRow[]
  duplicates: DuplicateId[]
  overrides: OverrideRow[]
  orphans: OrphanRow[]
}

/**
 * Apply the layer stack over an empty root exactly like the dsh boot include.
 * Exported so the trial-start validation (src/trial.ts) can replay the
 * composition with a candidate bundle order BEFORE anything is written.
 */
export function composeLayers(layers: LayerInput[]): Composed {
  const tree: EntryNode[] = []
  const orphans: OrphanRow[] = []
  const overrides: OverrideRow[] = []
  /**
   * The boot's entryMap, mirrored incrementally: the LAST row registered for
   * an id (top-level or nested group member) is the patch target, and later
   * inserts overwrite the map entry — exactly dsh-app-boot's applyEntryPatches
   * buildMap. Keeping the map instead of re-walking the tree pins the
   * duplicate-id resolution to the boot's behavior (issue #98 analysis:
   * explicit composition boundaries).
   */
  const entryMap = new Map<string, EntryNode>()
  const buildMap = (nodes: EntryNode[]): void => {
    for (const node of nodes) {
      if (node.id !== '') entryMap.set(node.id, node)
      if (node.group === true && Array.isArray(node.config)) buildMap(node.config as EntryNode[])
    }
  }
  for (const layer of layers) {
    for (const patch of layer.patches) {
      if (!isRecord(patch)) continue
      const { id, insert, name, ...overridesOf } = patch
      // Boot boundary: `insert` and `id` are truthiness-checked, so a falsy
      // `insert` (null/''/0) falls through to the patch path and an empty id
      // makes an insert a plain top-level append (applyEntryPatches).
      const hasId = typeof id === 'string' ? id !== '' : Boolean(id)
      const lookupKey = hasId ? String(id) : ''
      if (insert) {
        if (!Array.isArray(insert)) {
          orphans.push({ id: lookupKey === '' ? '(anonymous)' : lookupKey, layer: layer.label, reason: 'insert is not an array' })
          continue
        }
        const nodes = (insert as unknown[]).filter(isRecord).map((entry): EntryNode | null => {
          if (typeof entry.id !== 'string') return null
          return {
            id: entry.id,
            name: typeof entry.name === 'string' ? entry.name : undefined,
            layer: layer.label,
            group: entry.group === true,
            config: Array.isArray(entry.config) ? entry.config : undefined,
            disabled: entry.disabled,
          }
        }).filter((n): n is EntryNode => n !== null)
        if (hasId) {
          const target = entryMap.get(lookupKey)
          if (target === undefined) {
            orphans.push({ id: lookupKey, layer: layer.label, reason: 'insert target not found' })
            continue
          }
          if (target.group !== true) {
            orphans.push({ id: lookupKey, layer: layer.label, reason: 'insert target is not a group' })
            continue
          }
          // Boot boundary: a group with a non-array config is fixed up to an
          // empty array before the append (applyEntryPatches does the same).
          if (!Array.isArray(target.config)) target.config = []
          target.config = [...(target.config as unknown[]), ...nodes]
        } else {
          tree.push(...nodes)
        }
        buildMap(nodes)
        continue
      }
      if (!hasId) {
        orphans.push({ id: '(anonymous)', layer: layer.label, reason: 'id required for non-insert patch' })
        continue
      }
      const target = entryMap.get(lookupKey)
      if (target === undefined) {
        orphans.push({ id: lookupKey, layer: layer.label, reason: 'patch target not found' })
        continue
      }
      // Boot boundary: the name guard is truthiness-based — an empty-string
      // name on the patch row does not trigger the mismatch skip.
      if (name && name !== target.name) {
        orphans.push({ id: lookupKey, layer: layer.label, reason: `name mismatch (expected ${String(target.name)}, got ${String(name)})` })
        continue
      }
      const priorLayers: string[] = []
      for (const node of flattenEntries(tree)) {
        if (node.id === lookupKey && !priorLayers.includes(node.layer)) priorLayers.push(node.layer)
      }
      if (priorLayers.some(prior => prior !== layer.label)) {
        overrides.push({ id: lookupKey, layer: layer.label, overriddenLayers: priorLayers.filter(prior => prior !== layer.label) })
      }
      for (const [key, value] of Object.entries(overridesOf)) {
        if (key === 'id') continue
        ;(target as unknown as Record<string, unknown>)[key] = value
      }
    }
  }
  const rows = flattenEntries(tree)
  const resolvableRows = resolvableEntries(tree)
  const byId = new Map<string, string[]>()
  for (const row of rows) {
    const layers = byId.get(row.id) ?? []
    if (!layers.includes(row.layer)) layers.push(row.layer)
    byId.set(row.id, layers)
  }
  const duplicates: DuplicateId[] = []
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.id, (counts.get(row.id) ?? 0) + 1)
  for (const [id, count] of counts) {
    if (count < 2) continue
    duplicates.push({ id, layers: byId.get(id) ?? [], count })
  }
  duplicates.sort((a, b) => a.id.localeCompare(b.id))
  return { rows, resolvableRows, duplicates, overrides, orphans }
}

/**
 * Whether two rows sharing one loader id still stop the boot (#853).
 *
 * It depends on the loader, and the loader changed: up to
 * `cordis-plugin-loader@1.0.3` `EntryGroup.update` threw
 * `duplicate loader entry id` for a config array holding one id twice
 * (measured against the published packages — 1.0.3 has the throw, 1.0.4 and
 * 1.0.5 do not). From 1.0.4 the same array is folded into a Map keyed by id,
 * so the LATER row wins and the earlier one is silently dropped.
 *
 * The market's rule was written against the old loader (#122: two bundles on
 * one id really did refuse to start), and it is right on one. On a new one it
 * is not a boot failure but a silent override — which is worth SAYING and not
 * worth refusing every operation over. The reported shape is a package's own
 * patch row plus a user-patch row on the same id: fatal forever meant every
 * update of every plugin rolled back.
 *
 * An empty answer from the PROFILE lockfile is not "unknown" on the official
 * Desktop: that host embeds the loader in `app.asar` and provides it to every
 * profile, so no profile can ever name it (#943). Reading that as an old
 * loader made the gate fatal for every update on 0.2.1-rc.2 — the exact report
 * #853's fix was supposed to close. The host installation is asked before the
 * evidence is treated as missing; only when both are silent does the
 * conservative answer stand.
 */
export function duplicateEntryIdsAreFatal(profileDirectory: string, dshInstallDir?: string | null): boolean {
  const versions = lockfileCoreVersions(profileDirectory).get('@deepseek-ai/cordis-plugin-loader') ?? []
  if (versions.length > 0) {
    const newest = versions.reduce((a, b) => (compareSemver(a, b) >= 0 ? a : b))
    return compareSemver(newest, '1.0.4') < 0
  }
  const install = dshInstallDir === undefined ? findDshInstallDir() : dshInstallDir
  const host = install === null ? null : hostLoaderVersion(install)
  if (host === null) return true
  return compareSemver(host, '1.0.4') < 0
}

/**
 * The loader version the host actually runs, given its install directory.
 *
 * `hostNodeModulesRoot()` answers "where a HOISTED install puts node_modules":
 * right for the desktop's app.asar tree and an npm flat install, wrong for a
 * global CLI whose dependencies stay nested inside the package (#1092). There
 * the shared root holds only `dsh` itself, the probe answers null, this
 * function returned `true`, and EVERY update in that layout was rolled back
 * over a duplicate id the running loader only warns about. Node's own
 * resolution from the install anchor covers all three layouts.
 */
function hostLoaderVersion(install: string): string | null {
  const hoisted = readNodeModulesVersion(dirname(hostNodeModulesRoot(install)), '@deepseek-ai/cordis-plugin-loader')
  if (hoisted !== null) return hoisted
  try {
    const resolved = createRequire(join(install, 'package.json'))
      .resolve('@deepseek-ai/cordis-plugin-loader/package.json')
    // Only a copy INSIDE the install tree is the host's own. Node's resolution
    // walks upwards, and an unrelated ancestor's node_modules (a profile
    // checked out inside some project, say) is not evidence about the host.
    // A hoisted install resolves above the tree and is already answered by the
    // probe above.
    // realpath both sides: on macOS the temp directory resolves through a
    // symlink (`/var` -> `/private/var`), and a plain prefix compare would
    // read the host's OWN file as outside the tree.
    if (!realpathSync(resolved).startsWith(`${realpathSync(install)}${sep}`)) return null
    const manifest = JSON.parse(readFileSync(resolved, 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : null
  } catch {
    // Inside app.asar Node's resolver is blind — the hoisted probe above is
    // the answer there, and a genuine miss still fails closed.
    return null
  }
}

/** Distinct versions of `@deepseek-ai/{dsh,cordis}*` packages in the lockfile. */
function lockfileCoreVersions(profileDir: string): Map<string, string[]> {
  const found = new Map<string, Set<string>>()
  let text: string
  try {
    text = readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
  } catch {
    return new Map()
  }
  for (const m of text.matchAll(/(@deepseek-ai\/(?:dsh|cordis)[^@\s'"]*?)@([0-9][^\s:'"()]*)/g)) {
    const name = m[1] ?? ''
    // pnpm v9 peer-resolution keys carry a suffix: `name@1.0.0(peer@x)`. The
    // version capture stops at the `(` — and at `)` too, so the peer
    // reference INSIDE the suffix (`name@1.0.0(@deepseek-ai/dsh-base@4.0.1)`)
    // never yields a fake `4.0.1)` version that would invent a phantom
    // multi-version report on a healthy profile (issue #98 analysis).
    const version = m[2] ?? ''
    // Registry resolutions only: skip link:/git forms and anything that is
    // not a well-formed semver (parseSemver double-checks the capture).
    if (parseSemver(version) === null) continue
    const versions = found.get(name) ?? new Set<string>()
    versions.add(version)
    found.set(name, versions)
  }
  const out = new Map<string, string[]>()
  for (const [name, versions] of found) out.set(name, [...versions].sort(compareSemver))
  return out
}

/**
 * Build the bundle layer stack for a profile under a GIVEN bundle order —
 * the manifest order for analyzeProfile, or a candidate order for trial
 * validation (src/trial.ts). Bundle resolution mirrors the boot exactly:
 * the dsh installation anchor first (in-box bundles always come from the
 * running dsh, never a profile-local copy), then Node's module search from
 * the profile directory (covers community bundles and pnpm workspace-root
 * hoisting). A single code path keeps the check report and the trial
 * validation from ever disagreeing about what a bundle is or where it lives.
 */
export function buildBundleLayers(
  profileDirectory: string,
  bundleNames: string[],
  specs: Record<string, string>,
  dshInstallDir: string | null,
): { bundles: BundleLayer[]; layers: LayerInput[] } {
  const bundles: BundleLayer[] = bundleNames.map((name) => {
    const officialScope = name.startsWith('@deepseek-ai/')
    const hostProvided = INBOX_BUNDLES.has(name)
      || (isPackagedDesktopInstall(dshInstallDir) && officialScope)
    // The real loader gives the DSH installation first refusal for in-box
    // bundles. Desktop keeps that installation private from plugins, so a
    // DIRECT profile-local copy with the same official name is only a stale
    // shadow, never evidence for the layer the running host loaded (#371).
    // Keep walking the profile anchor's parent search paths: Desktop heals an
    // authoritative host fallback at <profiles>/node_modules.
    //
    // The same holds for ANY official-scope bundle while the installation is
    // out of sight, not only the ones INBOX_BUNDLES names (#1281): pnpm lays
    // `@deepseek-ai/dsh-mcp-client` into the profile as a community plugin's
    // peer, and that npm copy carries no `dsh.bundle.patch`, because the one
    // the host loads comes from the installation. Judging the copy declared
    // the profile unbootable and rolled back every install and update.
    const ignoredProfilePackage = dshInstallDir === null && (hostProvided || officialScope)
      ? join(profileDirectory, 'node_modules', name)
      : undefined
    const anchors: Array<{ anchor: string | null; ignoredPackageDirectory?: string }> = [
      { anchor: dshInstallDir !== null ? join(dshInstallDir, 'package.json') : null },
      {
        anchor: join(profileDirectory, 'package.json'),
        ignoredPackageDirectory: ignoredProfilePackage,
      },
    ]
    let directory: string | null = null
    for (const { anchor, ignoredPackageDirectory } of anchors) {
      if (anchor === null) continue
      directory = resolvePackageDir(anchor, name, ignoredPackageDirectory)
      if (directory !== null) break
    }
    const layer: BundleLayer = {
      name,
      source: specs[name] ?? '(not a direct dependency)',
      kind: hostProvided ? 'official' : 'community',
      directory,
      patchPath: null,
      patchPaths: [],
      error: null,
      entries: [],
      parseError: null,
    }
    if (directory === null) {
      // An in-box bundle is supplied by the dsh INSTALLATION, not by the
      // profile — that is what makes it in-box. So failing to find one says
      // we could not locate the installation, not that the profile is
      // broken: unusual or older hosts can still hide the in-box installation
      // from both the CLI-entry and packaged-Desktop discovery anchors.
      //
      // Calling that "will fail to boot" turned a working composition into a
      // fatal verdict and rolled back a good update (#369) — while `dsh
      // --dump-config` on the same profile exited 0. Unknown has to read as
      // unknown; the profile's own bundles are still judged normally.
      //
      // The same holds for an official bundle (#676). Two independent reasons
      // one can be absent from every probe and still be supplied by the
      // running host:
      //
      //   - the installation is out of sight entirely — `dshHostInfo` found
      //     no anchor at all, which is what a packaged Desktop looks like
      //     from in here (#553, and the reporter who could not produce a
      //     `dsh --dump-config` because there is no `dsh` on PATH at all);
      //   - we have an anchor but it is an ARCHIVE, where a filesystem probe
      //     answers "absent" for every name, including the host's own.
      //
      // `hostProvided` is the second case; the first is the check below. Both
      // are gaps in what this process can see, not defects in the profile, so
      // both read as unknown. Community bundles are untouched by this: they
      // resolve through the profile's own node_modules ancestry, which this
      // process CAN probe, so a missing one stays fatal.
      if (hostProvided || (officialScope && dshInstallDir === null)) {
        layer.error = null
        layer.unresolvedInbox = true
        return layer
      }
      layer.error = 'bundle package is not installed — the profile will fail to boot'
      return layer
    }
    let bundleManifest: { dsh?: { bundle?: { patch?: unknown; order?: unknown } } }
    try {
      bundleManifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as typeof bundleManifest
    } catch {
      layer.error = 'bundle package.json is unreadable'
      return layer
    }
    // A bundle may declare ONE patch file or a LIST of them: dsh 0.1.7's own
    // `@deepseek-ai/dsh-web-app` ships five (a base patch plus four presets),
    // and the official headless template includes that bundle — so requiring
    // a string reported "the profile will fail to boot" for the DEFAULT
    // layout, while `dsh --dump-config` composed it fine (#676).
    const declared = bundleManifest.dsh?.bundle?.patch
    const declaredList = typeof declared === 'string'
      ? [declared]
      : Array.isArray(declared) ? declared.filter((item): item is string => typeof item === 'string') : []
    // A manifest with no `dsh` block at all is not a bundle — it is a component
    // of the installation that a profile row happens to name.
    // `@deepseek-ai/dsh-desktop-host` is the private Node-mode host process the
    // Desktop shell spawns, and shipped Desktop profiles can list it beside the
    // real bundles (#1402). The boot reaches the same conclusion and moves on:
    // loadProfileDirectory throws "declares no dsh.bundle" for this manifest,
    // catches its own throw PER BUNDLE, and reports it as a skipped bundle —
    // the profile still starts. Turning that skip into "the profile will fail
    // to boot" rolled back every install and update on such a profile, blaming
    // whichever plugin the user was updating.
    //
    // Only names from the installation's own scope qualify, and only when `dsh`
    // is absent entirely: a manifest that HAS `dsh` but no patch claims to be a
    // bundle without saying how, which is a statement about the plugin, not a
    // host component, and stays an error below.
    if (bundleManifest.dsh === undefined && officialScope) {
      layer.notABundle = true
      return layer
    }
    if (declaredList.length === 0) {
      layer.error = 'bundle declares no dsh.bundle.patch — the profile will fail to boot'
      return layer
    }
    const missing = declaredList.find(relative => !existsSync(join(directory, relative)))
    if (missing !== undefined) {
      layer.error = `declared patch ${missing} is missing — the profile will fail to boot`
      return layer
    }
    // The first declared file is the layer's patch for reporting; every one
    // of them contributes entries, because the composer applies them all.
    layer.patchPath = join(directory, declaredList[0]!)
    layer.patchPaths = declaredList.map(relative => join(directory, relative))
    const parsed = declaredList.map(relative => parsePatchFile(join(directory, relative)))
    if (parsed.some(patches => patches === null)) {
      layer.parseError = 'patch file is not a valid entry list'
      return layer
    }
    layer.entries = parsed.flatMap(patches => collectInsertIds(patches!))
    const order = bundleManifest.dsh?.bundle?.order
    if (order !== null && typeof order === 'object' && !Array.isArray(order)) {
      const listOf = (value: unknown): string[] | undefined => Array.isArray(value)
        ? value.filter((item): item is string => typeof item === 'string')
        : undefined
      const after = listOf((order as Record<string, unknown>).after)
      const before = listOf((order as Record<string, unknown>).before)
      if (after !== undefined || before !== undefined) {
        layer.order = { ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) }
      }
    }
    return layer
  })
  const layers: LayerInput[] = bundles.map((bundle) => ({
    label: bundle.name,
    kind: 'bundle' as const,
    // EVERY declared file, not the first: the composer applies them all, and
    // a composition built from one file would miss the preset rows — so a
    // duplicate id or an orphan in a second file was invisible here (#688).
    patches: bundle.parseError === null
      ? bundle.patchPaths.flatMap(path => parsePatchFile(path) ?? [])
      : [],
    parseError: bundle.parseError,
  }))
  return { bundles, layers }
}

/**
 * The installation's own bundle layer, when the installation package declares
 * one — the Desktop shell's `cordis.patch.yml`.
 *
 * The Desktop launcher applies that file by hand rather than through the
 * profile's `dsh.profile.bundles`, and splices it in directly behind the
 * `@deepseek-ai/dsh-web-app` layer. Composing without it made every user-patch
 * or home-patch row aimed at a row the shell inserts — `desktop-shell`,
 * `desktop-notifications`, `desktop-terminal`, `desktop-pnpm`, … — read as an
 * orphan ("patch target not found") although the running host resolves it. It
 * is not noise: those rows are the shell's own settings persistence, so a user
 * who believes the warning and deletes them loses the window mode and every
 * notification preference.
 *
 * WHERE that package root is is not where `dshInstallDir` points; see
 * {@link desktopApplicationRoots} for the candidates and why. A plain CLI
 * install is unaffected: `@deepseek-ai/dsh` declares no bundle patch, and
 * neither does any ancestor of a global install, so this returns null and the
 * composer sees exactly the layers it saw before.
 *
 * A candidate is accepted only when it is actually an installation — it must
 * ship the in-box `@deepseek-ai/dsh-web-app` bundle this overlay is spliced
 * behind (see the check below). A declared patch alone is not evidence: any
 * project may declare one.
 *
 * @param dshInstall - install directory the analysis located, or null.
 * @returns the overlay layer, or null when this installation declares none.
 */
function installOverlayLayer(
  dshInstall: string | null,
  profileDirectory: string,
  declaredBundles: readonly string[],
): LayerInput | null {
  for (const directory of desktopApplicationRoots(dshInstall)) {
    // A DSH installation ships the in-box web bundle, and the launcher splices
    // this very overlay directly behind that bundle's layer — where it is
    // absent, the launcher applies no overlay either, so composing one here
    // would describe a composition nobody runs (#749 review).
    const layer = overlayFromDirectory(directory, manifest =>
      readNodeModulesVersion(directory, '@deepseek-ai/dsh-web-app') !== null)
    if (layer !== null) return layer
  }
  // The official Desktop shell plugin's own patch (#807). On a build that packs
  // the whole runtime into one app.asar, no application-root candidate declares
  // it: the asar's root is `@deepseek-ai/dsh-desktop` and the nested
  // `app.asar/dsh` is `@deepseek-ai/dsh-desktop-runtime`, neither with a
  // `dsh.bundle.patch`, while the file that really supplies the shell's rows
  // (`desktop-shell`, `desktop-notifications`, …) is this package's own
  // `cordis.patch.yml`. Without it every user-patch row aimed at a shell row is
  // reported as an orphan, and a user who believes the warning deletes rows
  // that carry the window material and the notification preferences.
  //
  // Bounded by identity, not by location: the candidate must BE that package,
  // resolved from the profile's own module search, and must declare a patch.
  // A profile that lists it in `dsh.profile.bundles` gets it as an ordinary
  // bundle layer instead — composing both would add every row twice.
  if (!declaredBundles.includes(DESKTOP_SHELL_PLUGIN)) {
    const directory = resolvePackageDir(join(profileDirectory, 'package.json'), DESKTOP_SHELL_PLUGIN)
    if (directory !== null) {
      return overlayFromDirectory(directory, manifest => manifest.name === DESKTOP_SHELL_PLUGIN)
    }
  }
  return null
}

/** The official Desktop shell plugin, whose patch the launcher applies by hand (#807). */
const DESKTOP_SHELL_PLUGIN = 'dsh-plugin-desktop'

/**
 * The overlay one candidate directory declares, or null when it declares none.
 *
 * `accept` is the caller's bound on what may stand in for the installation;
 * resolution and parsing are shared, because a second parsing path would be a
 * second set of answers about the same file.
 */
function overlayFromDirectory(
  directory: string,
  accept: (manifest: { name?: unknown }) => boolean,
): LayerInput | null {
  let manifest: { name?: unknown; dsh?: { bundle?: { patch?: unknown } } }
  try {
    manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as typeof manifest
  } catch {
    return null
  }
  const declared = manifest.dsh?.bundle?.patch
  const declaredList = typeof declared === 'string'
    ? [declared]
    : Array.isArray(declared)
      ? declared.filter((relative): relative is string => typeof relative === 'string')
      : []
  // A bundle patch alone does not make a directory an installation: ANY package
  // can declare one — this repository does, and so does every plugin repo.
  // Without the caller's bound the ancestor walk accepted the nearest such
  // project above the install directory and composed its rows as if they were
  // the installation's own, which invents rows and can mask a real orphan
  // warning (#749 review).
  if (declaredList.length === 0 || !accept(manifest)) return null
  const label = typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : 'install-overlay'
  const paths = declaredList.map(relative => join(directory, relative))
  if (paths.some(path => !existsSync(path))) {
    return { label, kind: 'bundle', patches: [], parseError: 'declared patch is missing' }
  }
  const parsed = paths.map(path => parsePatchFile(path))
  if (parsed.some(patches => patches === null)) {
    return { label, kind: 'bundle', patches: [], parseError: 'patch file is not a valid entry list' }
  }
  return { label, kind: 'bundle', patches: parsed.flatMap(patches => patches), parseError: null }
}

/**
 * Which directories in `node_modules` are leftovers (#663).
 *
 * Two shapes, and both need to be VISIBLE rather than cleaned: a directory
 * without a readable `package.json` (what a lock-blocked update leaves), and
 * pnpm's `<name>_tmp_<pid>_<n>` staging directory (what an interrupted one
 * leaves). Neither can be removed from in here in the case that produces
 * them — the plugin's own process holds the directory open, so the rename
 * and delete that would clear it are the operations that were just refused.
 * Telling the user what is on disk, and which of it is merely junk, is the
 * part this process can do.
 *
 * Bounded on purpose. The top level is scanned in full (that is where the
 * profile's own packages live), plus one level inside the virtual store:
 * pnpm stages a package's update in the `node_modules` beside it, so that is
 * where a dependency's temp directory appears. It does NOT recurse through
 * the whole virtual store: on a large Windows profile that is thousands of
 * directories for a page the user opens by hand, and the store's OWN temp
 * directories are already reclaimed by `cleanOrphanedStoreTmp`.
 */
export function findResidualDirectories(
  profileDirectory: string,
  declared: ReadonlySet<string>,
): ResidualDirectory[] {
  const out: ResidualDirectory[] = []
  // pnpm's staging name, from its own rename: `<name>_tmp_<pid>_<n>`.
  const tmpShape = /^(.+)_tmp_\d+_\w+$/

  // `scope` is '@x/' when `directory` is a scope root: the name a package
  // is declared under is the FULL name, so the exemption and the report both
  // need it (#1261).
  const consider = (directory: string, entry: string, relative: string, scope = ''): void => {
    // pnpm's own bookkeeping lives in here beside the packages: `.pnpm` (the
    // virtual store), `.bin`, `.modules.yaml`, `.ignored`. None of them is a
    // package, so none of them is a broken one.
    if (entry.startsWith('.')) return
    let stats: ReturnType<typeof lstatSync>
    try {
      stats = lstatSync(join(directory, entry))
    } catch {
      return
    }
    // A symlink is how pnpm links every installed package to its store
    // entry. A DANGLING one is a different failure (and `#708` cleans the
    // market's own); counting healthy links as leftovers would flag every
    // profile in existence.
    if (!stats.isDirectory()) return
    const tmp = tmpShape.exec(entry)
    if (tmp !== null) {
      out.push({ name: scope + tmp[1]!, path: join(relative, entry), kind: 'tmp-directory', declared: declared.has(scope + tmp[1]!) })
      return
    }
    // A scope root (`@x`) never has a package.json of its own: it only holds
    // packages. Judge each child by the same rules, and never report the
    // root while a valid package may live in it — in a hoisted layout those
    // are in-use plugins and their dependencies (#1261).
    if (scope === '' && entry.startsWith('@')) {
      let children: string[]
      try {
        children = readdirSync(join(directory, entry))
      } catch {
        return
      }
      if (children.length === 0) {
        out.push({ name: entry, path: join(relative, entry), kind: 'empty-directory', declared: false })
        return
      }
      for (const child of children) consider(join(directory, entry), child, join(relative, entry), `${entry}/`)
      return
    }
    const fullName = scope + entry
    if (declared.has(fullName)) return
    let readable = false
    try {
      JSON.parse(readFileSync(join(directory, entry, 'package.json'), 'utf8'))
      readable = true
    } catch { /* missing or unparseable — that is the finding */ }
    if (!readable) out.push({ name: fullName, path: join(relative, entry), kind: 'incomplete-package', declared: false })
  }

  const nodeModules = join(profileDirectory, 'node_modules')
  try {
    for (const entry of readdirSync(nodeModules)) consider(nodeModules, entry, 'node_modules')
  } catch { /* no node_modules: nothing to report */ }

  const pnpmDirectory = join(nodeModules, '.pnpm')
  let pnpmEntries: string[] = []
  try {
    pnpmEntries = readdirSync(pnpmDirectory)
  } catch { /* no virtual store */ }
  for (const entry of pnpmEntries) {
    const nested = join(pnpmDirectory, entry, 'node_modules')
    const relative = join('node_modules', '.pnpm', entry, 'node_modules')
    try {
      for (const name of readdirSync(nested)) consider(nested, name, relative)
    } catch { /* unreadable nested node_modules */ }
  }

  out.sort((left, right) => left.path.localeCompare(right.path))
  return out
}

/**
 * Analyze one profile directory (issue #98, phase 1). Pure function of the
 * directory contents — safe to call on every market open.
 */
export function analyzeProfile(profileDirectory: string, options: CheckOptions = {}): CheckReport {
  const dshInstall = options.dshInstallDir ?? findDshInstallDir()
  const home = resolveDshHome(options.homeDir)
  const core = corePackageNames(dshInstall)

  // --- 1. bundle stack ---
  const manifest = (() => {
    try {
      return JSON.parse(readFileSync(join(profileDirectory, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>
        dsh?: { profile?: { bundles?: unknown } }
      }
    } catch {
      return null
    }
  })()
  const bundleNames = Array.isArray(manifest?.dsh?.profile?.bundles)
    ? manifest.dsh.profile.bundles.filter((name): name is string => typeof name === 'string')
    : []
  const specs = manifest?.dependencies ?? {}
  // Declared = what the profile asks to load. A leftover directory under one
  // of these names is a boot problem (the bundle layers above judge it), and
  // an undeclared one is junk the user can clear — the distinction is the
  // whole point of the listing (#663).
  const declaredNames = new Set([...Object.keys(specs), ...bundleNames])
  const built = buildBundleLayers(profileDirectory, bundleNames, specs, dshInstall)
  const bundles = built.bundles
  const bundleLayers = built.layers
  // The installation's own overlay rides directly behind the bundle the
  // Desktop launcher keys off, exactly where the launcher splices it — see
  // installOverlayLayer.
  const installOverlay = installOverlayLayer(dshInstall, profileDirectory, bundleNames)
  if (installOverlay !== null) {
    const overlayAfter = bundleLayers.findIndex(layer => layer.label === '@deepseek-ai/dsh-web-app')
    if (overlayAfter < 0) bundleLayers.push(installOverlay)
    else bundleLayers.splice(overlayAfter + 1, 0, installOverlay)
  }

  // --- 2. composed loader rows / duplicates / overrides / orphans ---
  const layers: LayerInput[] = [...bundleLayers]
  const userPatchPath = join(profileDirectory, 'cordis.patch.yml')
  if (existsSync(userPatchPath)) {
    const patches = parsePatchFile(userPatchPath)
    layers.push({ label: 'user-patch', kind: 'user', patches: patches ?? [], parseError: patches === null ? 'patch file is not a valid entry list' : null })
  }
  const homePatchPath = join(home, 'cordis.patch.yml')
  if (existsSync(homePatchPath)) {
    const patches = parsePatchFile(homePatchPath)
    layers.push({ label: 'home-patch', kind: 'home', patches: patches ?? [], parseError: patches === null ? 'patch file is not a valid entry list' : null })
  }
  const composed = composeLayers(layers)

  // --- 3. peer dependency mismatches (every declared peer, core or not) ---
  // NOTE (issue #98 division of labor): the core-package-as-ordinary-
  // dependency check (coreDeps / shadowing) belongs to @yzke's manifest PR;
  // PR-A keeps only the peer-resolution check here.
  const peerMismatches: PeerMismatch[] = []
  const seenDeps = new Set<string>()
  for (const plugin of installedPackageNames(profileDirectory)) {
    let pkg: {
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: unknown }>
    }
    try {
      pkg = JSON.parse(readFileSync(join(profileDirectory, 'node_modules', plugin, 'package.json'), 'utf8')) as typeof pkg
    } catch {
      continue
    }
    const pluginDir = join(profileDirectory, 'node_modules', plugin)
    const map = pkg.peerDependencies
    if (map === null || typeof map !== 'object') continue
    for (const [name, spec] of Object.entries(map)) {
      if (typeof spec !== 'string') continue
      const key = `${plugin}\u0000${name}\u0000peer`
      if (seenDeps.has(key)) continue
      seenDeps.add(key)
      // A HOST-PLANE peer never takes its version from the shared workspace
      // root: `<profiles>/node_modules` is shared by every profile, and on a
      // machine that also runs a second DSH installation — a global npm CLI
      // beside the Desktop app — that tree is the OTHER installation's
      // closure. Reading a host version from it reported a healthy install as
      // "introduced host-compatibility risks … vs 0.1.5-rc.2" and offered a
      // rollback, while the running host was 0.1.7-rc.2 (#726). What the
      // plugin itself resolves still counts (a nested copy, a profile-local
      // one), and the located installation is asked as `host` below; with
      // neither, the version is unknown rather than wrong — the rule #676
      // settled for bundles. Non-host peers keep the hoisted fallback.
      const hostPlane = name.startsWith('@deepseek-ai/')
      const hoisted = hostPlane
        ? readNodeModulesVersion(profileDirectory, name)
        : readProfileVisibleVersion(profileDirectory, name)
      const nested = readNodeModulesVersion(pluginDir, name)
      // The located installation is asked as `host` here — and `dshInstall` is
      // the PACKAGE directory `dshHostInfo()` answers (the CLI layout
      // `<prefix>/node_modules/@deepseek-ai/dsh`, and the #778 nested form
      // `<resources>/app.asar/dsh/node_modules/@deepseek-ai/dsh`), or a flat
      // Desktop deployment root. `readNodeModulesVersion` takes a package root
      // and appends `node_modules` itself, so passing a package directory read
      // `<package>/node_modules/<name>`: absent in most layouts, which silently
      // left the located installation unasked while the comment above promises
      // it is asked; and where the host package carries its own nested
      // `@deepseek-ai` scope (pnpm isolated trees) it answered from that
      // truncated subset instead — the opposite of the "unknown rather than
      // wrong" this rule promises. `hostNodeModulesRoot()` derives the shared
      // root from both shapes (#804's fix, same arithmetic).
      const host = dshInstall !== null
        ? readNodeModulesVersion(dirname(hostNodeModulesRoot(dshInstall)), name)
        : null
      // Node resolves a plugin's peer from its OWN node_modules first
      // (nested), then the profile tree (hoisted), then the host install.
      const resolved = nested ?? hoisted ?? host
      // Peer checks cover EVERY declared peer, not just host core packages:
      // plugin-to-plugin peer mismatches break runtime registration just as
      // hard (issue #98 optimization round).
      // #1000: the same prerelease admission the discovery and verify checks
      // already use. A peer range written for the host line (`>=0.2.0-rc.0
      // <0.3.0`) can only ever be satisfied by a prerelease host version, and
      // npm's default rule refuses it unless a comparator pins the exact
      // [major, minor, patch] tuple — so a healthy profile carried the same
      // six permanent warnings, with no way to clear them but pinning exact
      // rc versions. The flag widens admission only; `^`/`~` ceilings still
      // apply (exclusiveUpperBound), so a cross-minor host line stays out.
      const satisfied = resolved !== null ? satisfiesRange(resolved, spec, { includePrerelease: true }) : null
      const optional = pkg.peerDependenciesMeta?.[name]?.optional === true
      peerMismatches.push({
        plugin, name, range: spec, resolved,
        satisfied: satisfied === null ? null : satisfied,
        ...(optional ? { optional: true } : {}),
      })
    }
  }

  // --- 4. multi-version core packages from the lockfile ---
  const multiVersion: MultiVersion[] = []
  for (const [name, versions] of lockfileCoreVersions(profileDirectory)) {
    if (versions.length < 2) continue
    multiVersion.push({ name, versions, hoisted: readProfileVisibleVersion(profileDirectory, name) })
  }
  multiVersion.sort((a, b) => a.name.localeCompare(b.name))

  // --- summary ---
  const errors: string[] = []
  const warnings: string[] = []
  for (const bundle of bundles) {
    if (bundle.error !== null) errors.push(`bundle ${bundle.name}: ${bundle.error}`)
    if (bundle.parseError !== null) errors.push(`bundle ${bundle.name}: ${bundle.parseError}`)
    if (bundle.notABundle === true) {
      warnings.push(`bundle ${bundle.name}: not a bundle layer — the package carries no dsh section, so the boot skips this row and the profile still starts (#1402)`)
    }
  }
  for (const layer of layers) {
    if (layer.parseError !== null && layer.kind !== 'bundle') errors.push(`${layer.label}: ${layer.parseError}`)
  }
  // User and home patches can insert packages independently of a bundle.
  // Only check rows that survived composition: an insert targeting a missing
  // group is skipped by the boot and therefore cannot cause module loading to
  // fail. Normalize package subpaths to their npm root and check the profile's
  // node_modules ancestry; exact exports/subpath validation and relative,
  // absolute, URL, builtin, package-import (#), or cordis: specifiers are
  // outside this check.
  const userLayerLabels = new Set(
    layers
      .filter(layer => layer.kind === 'user' || layer.kind === 'home')
      .map(layer => layer.label),
  )
  const candidates = new Map<string, { row: ResolvableLoaderRow, packageName: string }>()
  for (const row of composed.resolvableRows) {
    if (row.kind !== 'insert' || !userLayerLabels.has(row.layer)) continue
    if (row.name === undefined || row.name === '') {
      const message = `${row.layer}: loader entry ${JSON.stringify(row.id)} has no module name`
      if (row.activation === 'required') errors.push(`${message} — the profile will fail to boot`)
      else warnings.push(`${message} — boot will fail if its disabled expression enables the entry`)
      continue
    }
    if (!isBareLoaderSpecifier(row.name)) continue
    if (isBuiltin(row.name)) continue
    const packageName = packageRoot(row.name)
    if (packageName === null) {
      const message = `${row.layer}: loader specifier ${JSON.stringify(row.name)} is not a valid bare package name`
      if (row.activation === 'required') errors.push(`${message} — the profile will fail to boot`)
      else warnings.push(`${message} — boot will fail if its disabled expression enables the entry`)
      continue
    }
    const key = `${row.layer}\u0000${packageName}`
    const previous = candidates.get(key)
    if (previous === undefined || previous.row.activation === 'conditional' && row.activation === 'required') {
      candidates.set(key, { row, packageName })
    }
  }
  for (const { row, packageName } of candidates.values()) {
    if (profilePackageInstalled(profileDirectory, packageName)) continue
    // Official Electron keeps built-in packages beside app.asar, not inside
    // the writable profile. The loader can resolve them from this anchor.
    if (dshInstall !== null && core.has(packageName)
      && resolvePackageDir(join(dshInstall, 'package.json'), packageName) !== null) continue
    // Same rule as the bundle stack above: inside an archive the probe is
    // blind for EVERY `@deepseek-ai/` name, so the verdict depends on the
    // name being DeepSeek's and not on whether it appears on a list of the
    // ones we happen to have seen. `dsh-mcp-client` was that list's only
    // entry, and the next host-shipped loader would have been a fresh fatal
    // error (#676).
    if (isPackagedDesktopInstall(dshInstall) && packageName.startsWith('@deepseek-ai/')) {
      warnings.push(`${row.layer}: bundled Desktop loader ${packageName} could not be independently resolved from app.asar`)
      continue
    }
    const message = `${row.layer}: loader package ${packageName} is not installed in the profile`
    if (row.activation === 'required') errors.push(`${message} — the profile will fail to boot`)
    else warnings.push(`${message} — boot will fail if its disabled expression enables the entry`)
  }
  // Rows on one id: a boot failure on an old loader, a silent override on a
  // new one (see duplicateEntryIdsAreFatal). Refusing an operation over the
  // second shape rolled back every update for the reporter's profile.
  const duplicateFatal = duplicateEntryIdsAreFatal(profileDirectory, dshInstall)
  for (const dup of composed.duplicates) {
    if (duplicateFatal) {
      errors.push(`duplicate loader entry id ${JSON.stringify(dup.id)} (${dup.count} rows: ${dup.layers.join(', ')})`)
      continue
    }
    warnings.push(`${dup.layers.join(' 与 ')}：同一个条目 id ${JSON.stringify(dup.id)} 各有 ${String(dup.count)} 行，当前宿主会让后一层覆盖前一层，启动不受影响，但前面那行会静默失效——删除其中一行即可消除歧义 / the layers ${dup.layers.join(' and ')} each declare entry id ${JSON.stringify(dup.id)} (${String(dup.count)} rows); this host lets the LATER row win, so the boot is fine but the earlier row is silently dropped — remove one of them to make the intent unambiguous`)
  }
  for (const orphan of composed.orphans) {
    warnings.push(`${orphan.layer}: ${orphan.id} — ${orphan.reason}`)
  }
  for (const mismatch of peerMismatches) {
    // Only CONFIRMED incompatibilities warn. Un-evaluable peers (sat=null —
    // the peer is supplied by the host, an optional accelerator, or simply
    // absent) stay in the peerMismatches list for the UI but are not noise
    // in the summary (issue #98 optimization round).
    // ...and an OPTIONAL peer is not a confirmed incompatibility either.
    // classifyPeer already downgrades those to non-risk (compatibility.ts),
    // and the summary disagreeing with it meant a plugin that declares "I
    // work without this" still produced a scary warning line — including
    // for the market's own optional peer, on every profile that installs us
    // (#275 by @tjxjxjx).
    if (mismatch.satisfied === false && mismatch.optional !== true) {
      warnings.push(`${mismatch.plugin} peer range ${mismatch.name}@${mismatch.range} does not match resolved ${String(mismatch.resolved)}`)
    }
  }
  for (const mv of multiVersion) {
    const line = `${mv.name}: ${mv.versions.join(' / ')}${mv.hoisted !== null ? ` (hoisted ${mv.hoisted})` : ''}`
    if (core.has(mv.name)) errors.push(`multiple versions of core package — ${line}`)
    else warnings.push(`multiple versions of ${line}`)
  }
  // Current-order before/after rule conflicts (issue #98 phase 2): these are
  // informative for the ordering UI; the author-declared rule breaking the
  // CURRENT stack is worth a warning but not a boot failure. Conflicts are
  // exposed both at the report top level and per bundle (order.conflicts) so
  // the ordering panel can render them next to the bundle rows.
  const orderConflicts = validateOrder(bundleNames, readBundleRules(profileDirectory))
  for (const conflict of orderConflicts) {
    warnings.push(`${conflict.name}: ${conflict.reason}`)
  }
  for (const bundle of bundles) {
    const own = orderConflicts.filter(conflict => conflict.name === bundle.name)
    if (own.length > 0) bundle.order = { ...bundle.order, conflicts: own }
  }
  // LOOT-style auto-fix: suggest a minimal-change order satisfying every
  // declared before/after rule. No rules → no suggestion (nothing to fix);
  // with rules the suggestion keeps unconstrained bundles in their current
  // relative order (issue #125 review — never silently rewrites a hand-picked
  // order into an arbitrary canonical one).
  const suggestedOrder = suggestOrder(bundleNames, readBundleRules(profileDirectory))
  if (suggestedOrder === null) {
    // No declared rules — nothing to suggest and nothing to warn about.
  } else if (!suggestedOrder.ok) {
    warnings.push(`ordering constraints contain a cycle: ${suggestedOrder.cycle.join(' -> ')} — no compliant order exists / 排序约束存在循环依赖，无法得出合规顺序`)
  } else {
    // Only warn when the CURRENT order actually breaks a declared rule. A
    // hand-picked order that satisfies every rule but merely differs from the
    // suggestion is valid — flagging it would be a false alert on a healthy
    // profile (issue #98 analysis).
    if (orderConflicts.length > 0) {
      warnings.push('current bundle order violates declared rules — a better order is suggested / 当前 bundle 顺序违反声明规则，已给出更优顺序')
    }
  }

  // Duplicate loader NAMES: the Loader registers plugins by name, so two rows
  // with the same name in DIFFERENT layers shadow each other at runtime (the
  // later layer wins). Rows sharing a name within ONE layer are routine — a
  // single bundle may define several entries under the same name — and are
  // skipped entirely: a same-layer "duplicate name" is a false positive, not
  // a conflict. The hard conflict is duplicate loader entry ids
  // (report.duplicates), which fail the boot outright and are unchanged.
  const nameCounts = new Map<string, string[]>()
  for (const row of composed.rows) {
    if (row.name === undefined) continue
    const layers = nameCounts.get(row.name) ?? []
    if (!layers.includes(row.layer)) layers.push(row.layer)
    nameCounts.set(row.name, layers)
  }
  const duplicateNames: DuplicateName[] = []
  for (const [name, layers] of nameCounts) {
    // Only cross-layer collisions are real shadowing candidates: all rows
    // with this name living in one layer is a normal multi-entry bundle.
    if (layers.length < 2) continue
    const count = composed.rows.filter(row => row.name === name).length
    duplicateNames.push({ name, layers, count })
    // Deliberately NOT pushed into summary.warnings: the report carries the
    // shadowing rows structurally (duplicateNames, rendered by the
    // diagnostics panel), and the cost of a false positive — a healthy
    // profile flagged with a warning — outweighs a false negative here.
  }
  duplicateNames.sort((a, b) => a.name.localeCompare(b.name))

  return {
    profile: profileDirectory,
    scannedAt: Date.now(),
    bundles,
    rows: composed.rows,
    duplicates: composed.duplicates,
    duplicateNames,
    overrides: composed.overrides,
    orphans: composed.orphans,
    peerMismatches,
    multiVersion,
    orderConflicts,
    suggestedOrder,
    residuals: findResidualDirectories(profileDirectory, declaredNames),
    summary: {
      ok: errors.length === 0,
      errors,
      warnings,
    },
  }
}
