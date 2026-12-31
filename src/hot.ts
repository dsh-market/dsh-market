/**
 * Restart-free installs: mount a freshly installed plugin into the running
 * composition through a market-owned Include subtree.
 *
 * Durable state stays with the profile's `dsh.profile.bundles` (reconciled by
 * the dsh CLI at install time), so the next boot loads the plugin through the
 * normal bundle layer. The subtree here exists only for the current process:
 * its input files live under `<profile>/.dsh-market/` and are wiped on every
 * boot, so a crash can never leave a file that collides with the bundle layer
 * (inserting an id the bundle layer also inserts is a hard boot failure).
 * `state.json` in the same directory is the market's own durable state
 * (disable list + custom groups) and deliberately survives the wipe.
 *
 * The Include subclass suppresses `write()` — the loader otherwise persists
 * tree changes back to the file it read (see dsh's agent-presets PresetTree
 * for the in-tree precedent).
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isUpdateCheckIntervalHours, type UpdateCheckIntervalHours } from './update-notification-settings.ts'
import type { FiberState } from '@deepseek-ai/cordis'
import { asChannel, type Channel } from './channels.ts'
import { asRegion, normalizeGithubProxy, type Region } from './regions.ts'
import { findDshInstallDir } from './dsh-install.ts'
import { logEvent } from './log.ts'
import { MAX_USER_CATALOGS, validUserCatalog, type UserCatalog } from './catalogs.ts'
import { bundlePatchTargets, declaredBundlePatchFiles, entryArtifactExists } from './profile.ts'

interface HotRow {
  id: string
  name: string
}

interface PluginHandle {
  await(): Promise<unknown>
  dispose(): Promise<unknown> | void
}

/** One structured record delivered to a host logger exporter (cordis `Message`). */
interface HostLogMessage {
  name?: unknown
  type?: unknown
  args?: unknown
}

/**
 * Sink shape accepted by cordis' `LoggerService.exporter`.
 *
 * `levels` is not optional decoration: the service skips a record before it
 * ever reaches `export` when
 * `(levels[name] ?? levels.default ?? logger.level ?? 1) < record.level`.
 * The default threshold is `1`, and `warn` is level `2` — a sink that leaves
 * `levels` out never sees a single warning.
 */
interface HostLogSink {
  levels?: Record<string, number>
  export(message: HostLogMessage): void
}

interface HotContext {
  plugin(plugin: unknown, config: unknown): PluginHandle
  logger?: {
    info?(message: string): void
    warn(message: string): void
    /**
     * Optional structured sink: cordis' `LoggerService.exporter` hands over
     * every record the process logs and returns a disposer. Absent on hosts
     * whose logger is a bare object, and on test doubles.
     */
    exporter?(sink: HostLogSink): unknown
  }
}

/**
 * Profile-scoped resolution for hot-mount imports: turn a bare package name into
 * the absolute `file://` entry URL of the package just installed into
 * `profileDir`.
 *
 * Include-tree rows reach `Include.import` as BARE names (`name:
 * '@scope/pkg'`), and the base class resolves them against the LOADER's own
 * location — the host closure
 * (`closures/<fp>/node_modules/…/cordis-plugin-loader`), whose parent walk
 * can never reach `home/profiles/<profile>/node_modules/`. Under a host whose
 * loader sits in an immutable dependency closure, EVERY market hot mount dies
 * with `Cannot find module '<pkg>' from '…/cordis-plugin-loader/…'` and falls
 * back to "restart required", blaming the plugin for what is a resolution
 * anchor problem.
 *
 * Resolving the module at import time, against the profile it was actually
 * installed into, is anchor-independent: `require.resolve` walks
 * `profileDir/node_modules` natively, so the tree hands the loader a
 * `file://` URL needing no further resolution. Non-bare specifiers (relative
 * paths, `file://`, `cordis:` builtins) and names that do not resolve under
 * the profile pass through unchanged, preserving base-class semantics for
 * every shape this fix does not own.
 *
 * The fallback keeps the name bare rather than synthesising a URL: a package
 * whose entry cannot be located via `require.resolve` (no `main`/exports —
 * the market's own `entryArtifactExists` heuristic covers those shapes before
 * an install is accepted) is not something this resolver should guess about.
 * Client-only shims never reach this function: their import returns a no-op
 * host module before attempting package resolution.
 */
export function resolveProfileEntry(profileDir: string, name: string): string {
  if (!name || name.startsWith('.') || name.startsWith('cordis:') || name.startsWith('file://')) return name
  const packageDir = join(profileDir, 'node_modules', ...name.split('/'))
  try {
    return pathToFileURL(createRequire(join(profileDir, 'package.json')).resolve(name)).href
  } catch {
    // require.resolve needs a resolvable package entry; the market's install
    // validation accepts a broader artifact set (exports objects, index.js).
    // Fall back to the index.js artifact so a valid mount is not refused over
    // resolver strictness — and keep the bare name when no checkable entry
    // exists, letting the loader produce its own (accurate) error.
    if (entryArtifactExists(packageDir)) {
      return pathToFileURL(join(packageDir, 'index.js')).href
    }
    return name
  }
}

// Row names and ids may contain apostrophes; YAML single-quoted scalars double them.
function yamlSingleQuoted(value: string): string {
  return value.replace(/'/g, "''")
}

const HOT_DIR = '.dsh-market'

/**
 * Ceiling for one hot-mount activation, env-overridable like the install
 * timeout in dsh-cli.ts. An activation that exceeds it is treated as wedged
 * (typically a plugin pending on a service nothing provides) and falls back
 * to restart activation.
 */
const HOT_MOUNT_TIMEOUT_MS = Number(process.env.DSH_MARKET_HOT_MOUNT_TIMEOUT_MS) || 10000

let hotTreeClass: unknown | null | undefined

// Cordis declares FiberState as a const enum, so the installed host exposes its numeric values.
const FAILED_FIBER_STATE: FiberState.FAILED = 3

/**
 * Whether a loader entry's fiber is alive (not failed, disposed, or unloading).
 *
 * `cordis-plugin-loader` keeps the disposed or failed `Fiber` instance on
 * `entry.fiber` instead of clearing it to `undefined` (`uid` becomes `null`
 * and `state` becomes FAILED=3 / DISPOSED=4 / UNLOADING=5). Checking only
 * `entry.fiber !== undefined` treated stopped and failed entries as live
 * (#1317). Test fakes and older loaders that omit `state`/`uid` (`fiber: {}`)
 * still count as live.
 */
export function isLiveFiber(fiber: unknown): boolean {
  if (fiber === null || typeof fiber !== 'object') return false
  const candidate = fiber as { uid?: number | null; state?: number }
  if (candidate.uid === null) return false
  if (typeof candidate.state === 'number' && candidate.state >= FAILED_FIBER_STATE) return false
  return true
}

/** The parts of a loader entry used for reporting activation and unmounting. */
interface HotEntry {
  readonly id?: string
  readonly fiber?: { readonly state: number }
  update(options: { disabled: boolean }, create: boolean, force: boolean): Promise<unknown>
}
interface HotEntryTree {
  entries(): Iterable<HotEntry>
}

/** Live hot-mount trees by input file URL, so an unmount can reach the entries. */
const hotTrees = new Map<string, HotEntryTree>()
/** Package name -> the input file URL of its live hot mount. */
const hotTreeOf = new Map<string, string>()

/**
 * The Include subclass, built once per process; null when the loader's include
 * plugin is not importable (older harness) — callers fall back to restart.
 */
/**
 * Packages whose host import is replaced by a no-op shim. Client-only plugins
 * (`dsh.client` without `dsh.bundle`) have no importable host half, but
 * client-modules only serves bundles for packages with a live loader entry —
 * the shim fiber exists purely to satisfy that registration.
 */
const shimNames = new Set<string>()

async function loadHotTreeClass(): Promise<unknown | null> {
  if (hotTreeClass !== undefined) return hotTreeClass
  try {
    // Computed specifier: the include plugin ships with the harness (vendored,
    // unpublished), so it resolves at runtime through the profile fallback but
    // is not typecheckable as a dependency.
    const specifier = '@deepseek-ai/cordis-plugin-include'
    const mod = (await import(specifier)) as {
      Include?: new (...args: never[]) => {
        write(): void
        import(name: string, getOuterStack?: () => string[]): unknown
      }
    }
    const Include = mod.Include
    if (Include === undefined) throw new Error('no Include export')
    class MarketHotTree extends Include {
      private readonly profileDir: string
      constructor(...args: never[]) {
        super(...args)
        const path = (args[1] as { path: string }).path
        this.profileDir = dirname(dirname(fileURLToPath(path)))
        hotTrees.set(path, this as unknown as HotEntryTree)
      }
      /** Runtime-only mount list; the bundle layer owns persistence. */
      override write(): void {}
      override import(name: string, getOuterStack?: () => string[]): unknown {
        if (shimNames.has(name)) return { name, apply: () => {} }
        return super.import(resolveProfileEntry(this.profileDir, name), getOuterStack)
      }
    }
    hotTreeClass = MarketHotTree
  } catch {
    hotTreeClass = null
  }
  return hotTreeClass
}

/** The `dsh` declaration block of an installed package, or null when unreadable. */
function readPkgDsh(profileDir: string, packageName: string): { client?: unknown; bundle?: unknown } | null {
  try {
    const manifest = JSON.parse(
      readFileSync(join(profileDir, 'node_modules', packageName, 'package.json'), 'utf8'),
    ) as { dsh?: { client?: unknown; bundle?: unknown } }
    return manifest.dsh ?? {}
  } catch {
    return null
  }
}

/**
 * Insert rows of a plugin's bundle patch, or null when the patch contains
 * anything beyond plain `id`/`name` insert rows (config blocks, disables,
 * expressions) — those compositions fall back to restart activation.
 */
export function parseSimplePatch(patchText: string): HotRow[] | null {
  const scan = scanPatch(patchText)
  return scan.blocker === null ? scan.rows : null
}

/**
 * Which shape stopped `parseSimplePatch` — the CAUSE, not just "not plain".
 *
 * `parseSimplePatch` collapses five different inputs into one `null`: a
 * `config` block, a `disabled`/`enabled` switch row, any other key (`inject`,
 * a nested mapping), a row whose `name` never arrives, and a patch with no
 * insert rows at all. Every caller that had to explain the refusal threw all
 * five into one sentence written for the first, and told users their patch
 * "contains config/expression rows" when it merely switched a row off
 * (#1102). Naming the shape is the difference between a sentence the reader
 * can act on and one they cannot (#813, AGENTS.md: 说不出来就别用一句话把
 * 空缺填上).
 */
export type PatchBlocker = 'config' | 'disabled' | 'incomplete' | 'empty' | 'other'

export interface PatchScan {
  /** Insert rows read before the scan stopped; empty when it did not. */
  rows: HotRow[]
  /** null when the patch IS a plain insert list (`rows` is then non-empty). */
  blocker: PatchBlocker | null
  /** The key that stopped the scan, when there is one to name. */
  key?: string
  /**
   * For a `disabled`/`enabled` row, whether the patch leaves that row off.
   * Undefined when the value is not a literal (`!!js …`): the scan cannot
   * evaluate an expression, and guessing "switched off" there is how
   * `disabled: false` came to read as "that row stays off" (#1382).
   */
  off?: boolean
}

/** Whether a literal `disabled`/`enabled` value leaves the row off. */
function switchLeavesOff(key: string, value: string | undefined): boolean | undefined {
  const literal = /^\s*(['"]?)(true|false)\1\s*$/.exec(value ?? '')
  if (literal === null) return undefined
  return key === 'enabled' ? literal[2] === 'false' : literal[2] === 'true'
}

export function scanPatch(patchText: string): PatchScan {
  const rows: HotRow[] = []
  let pending: string | null = null
  // A patch row at column 0 targets an EXISTING entry (the long-standing way
  // to disable one); only rows indented inside `- insert:` bring a plugin in.
  // Tracked so the walk can say which of the two it met instead of calling
  // every top-level row "a config block" (#1102, dsh-mnemon's shipped patch).
  let topLevelRow = false
  // Split on CRLF too. `#.*$` cannot strip a comment that ends in \r —
  // JS treats \r as a line terminator, so `.` will not cross it and `$`
  // only anchors at the very end — leaving the comment text in place,
  // matching none of the row shapes, and failing the whole patch. Any
  // plugin whose patch was authored on Windows then reads as
  // "contains config/expression rows" and can never hot-mount.
  for (const raw of patchText.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trimEnd()
    if (line.trim() === '') continue
    if (/^-\s+insert:\s*$/.test(line)) continue
    if (/^-\s+id:\s*\S+\s*$/.test(line)) {
      topLevelRow = true
      continue
    }
    const id = /^\s+-\s+id:\s*(\S+)\s*$/.exec(line)
    if (id !== null) {
      // A second id before the first got its name: the row was cut short.
      if (pending !== null) return { rows, blocker: 'incomplete' }
      pending = id[1]
      continue
    }
    const name = /^\s+name:\s*['"]?([^'"\s]+)['"]?\s*$/.exec(line)
    if (name !== null && pending !== null) {
      rows.push({ id: pending, name: name[1] })
      pending = null
      continue
    }
    const leaf = /^\s*(?:-\s+)?([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line)
    const key = leaf?.[1]
    // A row at column 0 overrides an existing entry, so every field an insert
    // row may carry is legal here — `name` included. An override row has no
    // `pending` for the shape above to fill, so its own `name` line fell into
    // the leaf fallback and was reported as "a row beyond plain inserts (name)"
    // — while the `disabled`/`config` line right below it was the real cause.
    // And because the scan stops at the first body line it cannot read, the
    // sentence flipped when a plugin reordered those two fields (#1382).
    if (key === 'name' && topLevelRow) continue
    if (key === 'config') return { rows, blocker: 'config', key }
    if (key === 'disabled' || key === 'enabled') {
      return { rows, blocker: 'disabled', key, off: switchLeavesOff(key, leaf?.[2]) }
    }
    return { rows, blocker: 'other', key }
  }
  if (pending !== null) return { rows, blocker: 'incomplete' }
  // A top-level row whose body never arrived: still not an insert list, and
  // saying so keeps `parseSimplePatch` from mounting the inserts around it
  // while silently dropping the entry it patched.
  if (topLevelRow) return { rows, blocker: 'other', key: 'id' }
  if (rows.length === 0) return { rows, blocker: 'empty' }
  return { rows, blocker: null }
}

/**
 * One sentence for a refusal that is only about the patch's shape, naming the
 * cause and what happens next. Shared by the hot mount and the activation
 * verdict so the two cannot drift apart on the same fact again.
 */
export function patchBlockerReason(blocker: PatchBlocker, key?: string, off?: boolean): string {
  switch (blocker) {
    case 'config':
      return 'bundle patch 里有 config 块,热挂载只重放纯 insert 行;重启后由 bundle 层按原样加载 / the bundle patch has a config block; hot-mount replays plain insert rows only — a restart loads the bundle as written'
    case 'disabled':
      // #1382: the off sentence is only true when the value says off. A row
      // the patch explicitly keeps on (`disabled: false`, `enabled: true`)
      // was told the opposite of what it does; an expression cannot be read
      // at all, so there the sentence stays silent about on/off.
      if (off === false) {
        return '这个包的 patch 用开关字段(disabled/enabled)把这一行打开着,热挂载不重放开关行;重启后由 bundle 层按原样加载,这一行是开着的 / the patch keeps this row switched on through a switch field; hot-mount does not replay switch rows — a restart loads the bundle as written, with that row on'
      }
      if (off === undefined) {
        return '这个包的 patch 带开关字段(disabled/enabled),热挂载不重放开关行;重启后由 bundle 层按原样加载 / the patch carries a switch field; hot-mount does not replay switch rows — a restart loads the bundle as written'
      }
      return '这个包有一行被关掉了(disabled),热挂载不重放开关行;重启后按原样加载,那一行仍然是关的 / one of its rows is switched off (disabled); hot-mount does not replay switch rows — a restart loads the bundle as written and that row stays off'
    case 'incomplete':
      return 'bundle patch 里有一行 id 没有配 name,市场读不懂这一行;重启后由 bundle 层按原样加载,仍不生效就修这个包的 patch / a row has an id but no name, so the market cannot read it — a restart loads the bundle as written; fix the package patch if it still does not work'
    case 'empty':
      return 'bundle patch 里没有 insert 行,热挂载没有可重放的内容;重启后由 bundle 层生效 / the bundle patch has no insert rows, so there is nothing to replay — it activates on restart'
    default:
      return `bundle patch 里有 insert 之外的行(${key ?? '未识别的键'}),热挂载只重放纯 insert;重启后由 bundle 层按原样加载 / the bundle patch has a row beyond plain inserts (${key ?? 'an unrecognised key'}); hot-mount replays plain inserts only — a restart loads the bundle as written`
  }
}

/**
 * Wipe leftover hot-mount inputs; call once when the market host starts.
 * `state.json` (disable choices + groups) deliberately survives.
 */
export function cleanHotDir(profileDir: string): void {
  const dir = join(profileDir, HOT_DIR)
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    if (/^hot-\d+\.yml$/.test(name)) rmSync(join(dir, name), { force: true })
  }
}

function stateFile(profileDir: string): string {
  return join(profileDir, HOT_DIR, 'state.json')
}

/** Absolute path to the profile's persisted market state file. */
export function marketStatePath(profileDir: string): string {
  return stateFile(profileDir)
}

/** Persisted market state: the generic disable list plus custom groups. */
export interface MarketState {
  /** Plugins the user switched off; replayed at every boot. */
  disabled: Set<string>
  /** User-defined plugin groups: group name → member package names. */
  groups: Record<string, string[]>
  /** Display order of group names; "ungrouped" is implicit and never listed. */
  groupOrder: string[]
  /**
   * The user's own one-line note per installed plugin (#347).
   *
   * A catalog description answers "what is this", written by its author for
   * strangers and often in a language the reader did not pick. It cannot
   * answer "why did I install this" — which is the question someone with
   * forty plugins is actually asking. So a note REPLACES the description on
   * that row, and the original stays one click away.
   *
   * Local state like the disable list and the groups beside it: never sent
   * anywhere, and carried by a backup because it is part of how this profile
   * is set up.
   *
   * Optional on the way IN: several callers build a state object from the
   * few fields they own and hand it to writeMarketState. Requiring this one
   * would make every such call a silent way to erase every note — the exact
   * shape of #339, where a partial snapshot dropped a field nobody was
   * thinking about. Omitting it means "leave them alone" instead.
   */
  notes?: Record<string, string>
  /**
   * The release channel the user PICKED, absent until they pick one.
   *
   * Absent is not the same as 'stable': with no choice on record the channel
   * is derived from the running build, so installing a prerelease by hand
   * puts you on the beta channel without a second step. Once chosen, the
   * choice is the answer — including "stable" while a beta is running, which
   * is how someone gets back off the channel.
   */
  channel?: Channel
  /**
   * The download region in force, absent until something has decided one.
   *
   * Absent means "nobody has decided yet", which is what triggers the
   * one-time network probe. Once a value is here — whether the probe wrote
   * it or the user picked it — no further probing happens, so the market
   * does not silently change routes between runs.
   */
  region?: Region
  /**
   * Whether `region` was chosen by the probe rather than by the user.
   *
   * Only drives a one-time notice explaining why the market picked what it
   * picked. A user who never learns a route was chosen for them has no way
   * to know the setting exists, and no reason to look for it when something
   * downloads oddly.
   */
  regionAuto?: boolean
  /**
   * Catalog entry URLs the user bookmarked for later install (#414).
   * Keys are registry `url` strings, not package names — favorites are a
   * pre-install list, unlike groups/notes which target installed packages.
   */
  favorites?: string[]
  /**
   * Extra catalogs the user added in the settings card: a URL or an absolute
   * file path each, nothing secret. Optional on the way in like `favorites`
   * (omitted means "the caller has nothing to say"); an explicit empty list
   * is how the last one is removed. Ignored while the policy sets
   * `userCatalogs: false`.
   */
  userCatalogs?: UserCatalog[]
  /**
   * Package names the user hid from Discover and Themes (#657).
   *
   * Local, per-profile, reversible. The Hidden tab lists the same names so
   * the choice can be undone. Independent of `disabled` (the plugin can keep
   * running) and of the session-only update ignore (that one dies on restart).
   * A stored name may be the installed package name or the catalog package
   * name; the client treats both as one plugin when it can match them.
   *
   * Optional on the way in, like `notes` / `favorites`: several callers
   * build a state object from the few fields they own, and requiring this
   * one would make every such call a silent way to erase the list (#339).
   */
  blocked?: string[]
  /**
   * Installed package names the user asked not to be reminded about (#728).
   *
   * This is not {@link blocked}. Hiding a plugin takes it off Discover.
   * This list leaves the plugin where it is, and leaves the update itself
   * on the installed row. It only stops the reminder: the badge, the
   * "update all" count, the sort-to-top, and the reminder bar. A new
   * version is still listed, and the row's own Update button still works.
   *
   * Optional on the way in, for the same reason as `blocked` (#339).
   * An empty array is how the last name is removed.
   */
  updateExempt?: string[]
  /** Background update checks run only after an explicit opt-in. */
  backgroundUpdateChecks?: boolean
  /** Polling cadence; absent or invalid legacy values use the six-hour default. */
  backgroundUpdateIntervalHours?: UpdateCheckIntervalHours
  /** User-supplied HTTPS prefix used when the built-in GitHub routes fail. */
  githubProxy?: string
  /**
   * Whether the market also opens from its own row in the sidebar (#846).
   *
   * Off unless the user turned it on: the sidebar's global rows are the
   * host's own pages, and installing plugins is occasional, so a row nobody
   * asked for would be a permanent fixture for an occasional task. The page
   * entries are the defaults, and the last-door rule (#1015) — enforced by
   * the route — is what keeps turning this off from leaving the market
   * unreachable.
   *
   * Omission preserves, an explicit value wins — the githubProxy contract,
   * because turning it off has to be expressible.
   */
  sidebarEntry?: boolean
  /**
   * Whether the market still lists its own page in Settings (#1015).
   *
   * Absent means "not chosen": hidden wherever the Plugins page tab or the
   * sidebar row is a way in, shown where it is the only one (a host before
   * 0.2.1). Both answers are stored, like `sidebarEntry`, so turning it on
   * keeps it on.
   */
  settingsSection?: boolean
  /**
   * Whether the market still adds its tab to the host's Plugins page
   * (#1015). Absent means shown, on the same contract as
   * {@link settingsSection}.
   *
   * A host that never declares the slot has no tab to hide; the saved
   * answer is kept for the hosts that do.
   */
  pluginsTab?: boolean
  /**
   * Packages the market removed from the profile's own declarations because
   * the build on disk can no longer compose (#663).
   *
   * The case this exists for: an update blocked by open files leaves the
   * target directory incomplete, `keepLockedBuild` cannot keep the previous
   * build, and the profile goes on declaring a package whose `package.json`
   * is missing. The next start dies in composition — on Desktop the window
   * never opens — and the only way out was uninstalling the plugin by hand.
   * So the declaration is dropped instead (a rename or a delete of the
   * directory itself cannot be attempted: the same lock that stopped pnpm
   * refuses the market's move too), and this map is what keeps that from
   * being silent. The plugin disappears from the installed list; this is the
   * record saying why, and what spec to reinstall.
   *
   * Optional on the way in, like `notes`: several callers write a state
   * object built from the few fields they own, and requiring this one would
   * make every such call a way to erase every entry (#339's shape).
   */
  brokenPlugins?: Record<string, BrokenPlugin>

  /**
   * The operator's pinned build environment (issue #336) as saved from the
   * market's own settings card. Absent means "the composition says" — the
   * entry's `config.buildEnv`, or nothing at all. Present (non-empty) means
   * a saved editor state REPLACES the composition map, so clearing the
   * field on the card inherits the composition again rather than freezing
   * an earlier save. Read live into `config.buildEnv` by the routes; see
   * src/dsh-cli.ts spawnEnv for the precedence once it reaches a child.
   */
  buildEnv?: Record<string, string>

  /**
   * When this market installed or last updated each package (#1142/#1121).
   *
   * A row in the installed list has no time of its own. `node_modules/<pkg>`
   * mtime is not one (pnpm rewrites it on every install, so a batch all
   * shares one instant) and `.plugin-manager/logs/operation-*` is a log with
   * a retention policy, not a field. So the market writes its own stamps at
   * the two moments it knows: an install it ran, and an update that landed.
   *
   * Two consequences worth stating in the shape itself:
   * - A package installed anywhere else (the CLI, the host's plugins page) has
   *   no entry, and displaying a guessed one would be worse than displaying
   *   nothing: "按安装时间排" would then be an ordering of guesses.
   * - Keys carry no profile: the file is per profile already, and a copied
   *   profile inheriting another's timestamps would be inventing history.
   */
  installTimes?: Record<string, InstallTimes>
}

/** One package's market-recorded timestamps, both ISO 8601. */
export interface InstallTimes {
  /** When this market installed the package. Absent when it did not. */
  installedAt?: string
  /** When an update of it last landed. Absent when it never updated here. */
  updatedAt?: string
}

/** Why a package is no longer declared, and what to put back. */
export interface BrokenPlugin {
  /** The dependency spec it had before removal — the reinstall target. */
  spec: string
  /**
   * Machine-readable cause; the UI owns the wording. `locked`: pnpm reported
   * the open-file refusal. `cancelled`: the user cancelled while pnpm was
   * replacing the directory — the result is the same empty shell, but no cause
   * was observed, so the notice must not name one (#663).
   */
  reason: BrokenReason
  /** When the market removed the declaration (ISO 8601). */
  at: string
}

export type BrokenReason = 'incomplete-build-locked' | 'incomplete-build-cancelled' | 'declaration-removed'

const BROKEN_REASONS = new Set<string>(['incomplete-build-locked', 'incomplete-build-cancelled', 'declaration-removed'])

/** The on-disk shape of {@link MarketState.brokenPlugins}, sanitized. */
function brokenPluginsFromUnknown(value: unknown): Record<string, BrokenPlugin> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, BrokenPlugin> = {}
  for (const [name, raw] of Object.entries(value)) {
    if (name === '' || raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const record = raw as { spec?: unknown; reason?: unknown; at?: unknown }
    if (typeof record.reason !== 'string' || !BROKEN_REASONS.has(record.reason)) continue
    out[name] = {
      spec: typeof record.spec === 'string' ? record.spec.slice(0, MAX_NOTE) : '',
      reason: record.reason as BrokenReason,
      at: typeof record.at === 'string' ? record.at : '',
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Unique non-empty strings in `value`, order preserved. */
function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item === '' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

/** Upper bound on bookmarked catalog URLs kept in state.json (#414). */
export const MAX_FAVORITES = 500

/** Upper bound on blocked package names kept in state.json (#657). */
export const MAX_BLOCKED = 500

/** Upper bound on the persistent do-not-remind list (#728). */
export const MAX_UPDATE_EXEMPT = 500

/** npm package names are at most 214 characters. Longer values are not names. */
export const MAX_BLOCKED_NAME = 214

/** Catalog URLs the user may favorite; http(s) only, order preserved. */
function favoriteUrls(value: unknown): string[] {
  return uniqueStrings(value).filter(url => url.startsWith('http://') || url.startsWith('https://'))
}

/** Saved user catalogs: well-formed, de-duplicated, capped; stored state is untrusted. */
function userCatalogsFromUnknown(value: unknown): UserCatalog[] {
  if (!Array.isArray(value)) return []
  const out: UserCatalog[] = []
  for (const raw of value) {
    const entry = validUserCatalog(raw)
    if (entry !== null && !out.some(other => other.id === entry.id)) out.push(entry)
    if (out.length >= MAX_USER_CATALOGS) break
  }
  return out
}

/** Package names, non-empty, order preserved, capped. */
function cappedPackageNames(value: unknown, cap: number): string[] {
  const trimmed = Array.isArray(value)
    ? value.map(item => typeof item === 'string' ? item.slice(0, MAX_BLOCKED_NAME) : item)
    : value
  return uniqueStrings(trimmed).slice(0, cap)
}

/** Package names the user may block. */
function blockedNames(value: unknown): string[] {
  return cappedPackageNames(value, MAX_BLOCKED)
}

/** Package names the user may stop being reminded about. */
function updateExemptNames(value: unknown): string[] {
  return cappedPackageNames(value, MAX_UPDATE_EXEMPT)
}

/**
 * Upper bound on the install-time map (#1142). One entry per package the
 * market itself installed, and a profile with 500 of those is already an
 * outlier; the cap keeps state.json from growing with every plugin the user
 * ever tried and removed.
 */
export const MAX_INSTALL_TIMES = 500

/** An ISO 8601 timestamp, normalized; anything else is "not recorded". */
function installTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return undefined
  return new Date(at).toISOString()
}

/**
 * Sanitize the stored install-time map. A hand-edited file is not trusted:
 * a key that is not a name, a value that is not an object, and a stamp that
 * is not a timestamp are all dropped rather than carried into the UI, where
 * an unparseable date would sort as `NaN` and land in the middle of the list.
 *
 * The cap keeps the entries with the most recent activity, not the first
 * ones written: the map is a lookup for "when did I install this", and the
 * oldest 50 installs are exactly the ones nobody is asking about.
 */
function installTimesFromUnknown(value: unknown): Record<string, InstallTimes> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, InstallTimes> = {}
  for (const [name, raw] of Object.entries(value)) {
    if (name === '' || name.length > MAX_BLOCKED_NAME) continue
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const record = raw as { installedAt?: unknown; updatedAt?: unknown }
    const installedAt = installTimestamp(record.installedAt)
    const updatedAt = installTimestamp(record.updatedAt)
    // An entry with neither stamp says nothing; keeping it would list a row
    // that looks known and sorts nowhere.
    if (installedAt === undefined && updatedAt === undefined) continue
    out[name] = {
      ...(installedAt === undefined ? {} : { installedAt }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
    }
  }
  const names = Object.keys(out)
  if (names.length === 0) return undefined
  return trimInstallTimes(out)
}

/** Keep the cap, dropping the entries nobody is asking about (oldest first). */
function trimInstallTimes(map: Record<string, InstallTimes>): Record<string, InstallTimes> | undefined {
  const names = Object.keys(map)
  if (names.length === 0) return undefined
  if (names.length <= MAX_INSTALL_TIMES) return map
  const stamp = (entry: InstallTimes): number => Date.parse(entry.updatedAt ?? entry.installedAt ?? '')
  const recent = names.sort((a, b) => stamp(map[b]!) - stamp(map[a]!)).slice(0, MAX_INSTALL_TIMES)
  return Object.fromEntries(recent.map(name => [name, map[name]!]))
}

/** A POSIX-looking environment variable name: the name part of `KEY=value`. */
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Upper bound on one pinned env value, so state.json cannot balloon. */
const MAX_ENV_VALUE = 4096

/**
 * Environment variables that alter runtime code loading, shell startup, git
 * execution hooks, or package-manager configuration. Allowing arbitrary HTTP
 * callers (or persisted state.json) to inject these into spawned `pnpm` /
 * `dsh plugin` processes would turn the compiler-flag editor (#336) into
 * arbitrary code execution and a bypass of policy.json and build approvals.
 */
const BLOCKED_BUILD_ENV_KEYS = new Set([
  'PATH',
  'CI',
  // Node / Electron runtime hooks
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_ICU_DATA',
  'NODE_V8_COVERAGE',
  'ELECTRON_RUN_AS_NODE',
  // Shell startup / command-resolution hooks
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'SHELL',
  'SHELLOPTS',
  'PS4',
  'PROMPT_COMMAND',
  'IFS',
  'CDPATH',
  'FPATH',
  'COMSPEC',
  'PATHEXT',
  // Git / SSH command execution hooks
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_EXTERNAL_DIFF',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_PROXY_COMMAND',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_COUNT',
  // Linker / glibc / scripting runtime injection
  'GCONV_PATH',
  'LOCPATH',
  'HOSTALIASES',
  'RESOLV_HOST_CONF',
  'PERL5OPT',
  'PERL5LIB',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'RUBYOPT',
  'RUBYLIB',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
])

const BLOCKED_BUILD_ENV_PREFIXES = [
  'LD_',
  'DYLD_',
  'NPM_CONFIG_',
  'PNPM_CONFIG_',
  'COREPACK_',
  'YARN_',
  'GIT_CONFIG_KEY_',
  'GIT_CONFIG_VALUE_',
  'BASH_FUNC_',
]

/** Whether `key` is blocked from user-supplied buildEnv overrides (case-insensitive). */
export function isBlockedBuildEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (BLOCKED_BUILD_ENV_KEYS.has(upper)) return true
  return BLOCKED_BUILD_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))
}

/**
 * Sanitize an untrusted build-env map (state.json, or the card route's body)
 * into the shape spawnEnv can merge.
 *
 * An empty map and a non-object both read as undefined: clearing the card
 * must inherit the composition, and a blank line in state.json must not
 * disable every pinned variable. Execution-affecting variables (PATH, CI,
 * NODE_OPTIONS, LD_*, DYLD_*, BASH_ENV, NPM_CONFIG_*, PNPM_CONFIG_*,
 * GIT_SSH_COMMAND, etc.) are dropped case-insensitively here and again in
 * spawnEnv as defense in depth.
 */
export function buildEnvFromUnknown(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (!ENV_KEY_RE.test(key)) continue
    if (isBlockedBuildEnvKey(key)) continue
    if (typeof raw !== 'string') continue
    const entry = raw.trim()
    if (entry === '') continue
    out[key] = entry.slice(0, MAX_ENV_VALUE)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Read the whole market state. Legacy `disabledSkins` (the pre-#60
 * theme-only key) still loads; every new write uses the generic `disabled`
 * key (#60).
 */
/** A note is a label, not a document: one line, bounded so state.json cannot
 * grow without limit from a paste. */
export const MAX_NOTE = 200

function emptyMarketState(): MarketState {
  return { disabled: new Set(), groups: {}, groupOrder: [], notes: {}, favorites: [], blocked: [], updateExempt: [] }
}

/** Boot can continue with defaults, but a writer must never persist that fallback. */
export function readMarketState(profileDir: string, onUnavailable?: 'throw' | (() => void)): MarketState {
  const state = tryReadMarketState(profileDir)
  if (state !== undefined) return state
  if (onUnavailable === 'throw') {
    throw new Error('无法读取 state.json。请检查文件权限或占用情况后重试。 / Could not read state.json. Check file access and retry.')
  }
  onUnavailable?.()
  return emptyMarketState()
}

/** Missing and malformed files still mean empty (#418). An I/O failure means unknown. */
function tryReadMarketState(profileDir: string): MarketState | undefined {
  const file = stateFile(profileDir)
  let source: string
  try {
    source = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      // A dangling link or an entry that reappeared is not a new profile.
      try {
        if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return emptyMarketState()
      } catch { /* could not confirm absence */ }
    }
    logEvent('warn', 'state', `market state could not be read (${error instanceof Error ? error.message : String(error)})`)
    return undefined
  }
  try {
    const state = JSON.parse(source) as {
      disabled?: unknown
      disabledSkins?: unknown
      groups?: unknown
      groupOrder?: unknown
      channel?: unknown
      region?: unknown
      regionAuto?: unknown
      githubProxy?: unknown
      buildEnv?: unknown
      notes?: unknown
      favorites?: unknown
      userCatalogs?: unknown
      blocked?: unknown
      updateExempt?: unknown
      backgroundUpdateChecks?: unknown
      backgroundUpdateIntervalHours?: unknown
      brokenPlugins?: unknown
      sidebarEntry?: unknown
      settingsSection?: unknown
      pluginsTab?: unknown
      installTimes?: unknown
    }
    const disabled = uniqueStrings(state.disabled !== undefined ? state.disabled : state.disabledSkins)
    const groups: Record<string, string[]> = {}
    if (state.groups !== null && typeof state.groups === 'object' && !Array.isArray(state.groups)) {
      for (const [name, members] of Object.entries(state.groups)) {
        groups[name] = uniqueStrings(members)
      }
    }
    const notes: Record<string, string> = {}
    if (state.notes !== null && typeof state.notes === 'object' && !Array.isArray(state.notes)) {
      for (const [name, text] of Object.entries(state.notes)) {
        // Empty is the same as absent: clearing a note must not leave a row
        // claiming to carry one.
        if (typeof text === 'string' && text.trim() !== '') notes[name] = text.slice(0, MAX_NOTE)
      }
    }
    const githubProxy = normalizeGithubProxy(state.githubProxy)
    const userCatalogs = userCatalogsFromUnknown(state.userCatalogs)
    const brokenPlugins = brokenPluginsFromUnknown(state.brokenPlugins)
    const installTimes = installTimesFromUnknown(state.installTimes)
    // The order and the map are two halves of one fact, and a state file can
    // carry them out of step (#964): the UI then lists a group the routes
    // cannot find, so "assign to" and even "delete" answer group-not-found
    // forever. Normalize on read — a name with no group disappears from the
    // order, and a group with no order entry gets one appended — so the two
    // cannot disagree however the file got that way.
    const groupOrder = uniqueStrings(state.groupOrder).filter(name => groups[name] !== undefined)
    for (const name of Object.keys(groups)) {
      if (!groupOrder.includes(name)) groupOrder.push(name)
    }
    return {
      disabled: new Set(disabled),
      groups,
      notes,
      groupOrder,
      channel: asChannel(state.channel) ?? undefined,
      region: asRegion(state.region) ?? undefined,
      // Only meaningful beside a region, and only when true: a stray flag
      // with no region would promise a notice about a choice nobody made.
      regionAuto: state.regionAuto === true && asRegion(state.region) !== null ? true : undefined,
      favorites: favoriteUrls(state.favorites),
      blocked: blockedNames(state.blocked),
      updateExempt: updateExemptNames(state.updateExempt),
      ...(typeof state.backgroundUpdateChecks === 'boolean' ? { backgroundUpdateChecks: state.backgroundUpdateChecks } : {}),
      ...(isUpdateCheckIntervalHours(state.backgroundUpdateIntervalHours) ? { backgroundUpdateIntervalHours: state.backgroundUpdateIntervalHours } : {}),
      ...(githubProxy === null ? {} : { githubProxy }),
      ...(userCatalogs.length === 0 ? {} : { userCatalogs }),
      ...(brokenPlugins === undefined ? {} : { brokenPlugins }),
      ...(installTimes === undefined ? {} : { installTimes }),
      // true AND false are both preserved: on a host with no settings page
      // this switch is the market's only entry, so "the user turned it off"
      // must be distinguishable from "nobody has chosen yet" (#846).
      ...(typeof state.sidebarEntry === 'boolean' ? { sidebarEntry: state.sidebarEntry } : {}),
      ...(typeof state.settingsSection === 'boolean' ? { settingsSection: state.settingsSection } : {}),
      ...(state.pluginsTab === false ? { pluginsTab: false } : {}),
      buildEnv: buildEnvFromUnknown(state.buildEnv),
    }
  } catch (error) {
    // An unreadable state file is the profile's whole market state gone: every
    // disable, group, favourite and exemption in it. Say so — silently coming
    // back empty reads to the user as "my disabled plugins all switched
    // themselves on", with nothing anywhere connecting the two (#582's
    // narrowest surviving point). Writing it back afterwards replaces the
    // damaged file, so the log is the only trace there will be.
    logEvent('warn', 'state', `market state could not be read (${error instanceof Error ? error.message : String(error)}) — starting from an empty state`)
    return emptyMarketState()
  }
}

/**
 * Publish a file so that a reader never sees it half-written.
 *
 * The state file carries every choice the user made about their plugins, and
 * it is written on each switch: a process killed or a disk that fills up
 * mid-write used to leave truncated JSON behind, which reads as an empty
 * state — all of it gone, silently. A rename is atomic within one filesystem,
 * so readers see either the old file or the new one.
 *
 * A symlinked state file is followed rather than replaced (#582): the write
 * lands on the link's target, so a user who keeps their profile state
 * somewhere else keeps it there.
 */
function publishFile(path: string, contents: string): void {
  const target = (() => {
    try { return realpathSync(path) } catch { return path }
  })()
  const temporary = `${target}.new`
  writeFileSync(temporary, contents)
  try {
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

/**
 * Persist the whole market state.
 *
 * Every field a caller does not carry forward is taken from disk rather than
 * dropped. Several callers legitimately know about only one part of the
 * state — `writeMarketState(dir, { disabled, groups, groupOrder })` appears
 * at five call sites in routes.ts — and before #435 that shape silently
 * erased whatever else the user had chosen:
 *
 * - `channel` and `region` had no fallback at all, so toggling any plugin
 *   threw away the user's update channel and download region. Both are
 *   deliberate choices made through the settings card, and neither has a
 *   "clear it" path: once picked they only ever move to another value. So
 *   an absent one always means "the caller has nothing to say", never
 *   "the user unchose it".
 * `notes` keeps its original rule — an explicit object wins, including an
 * empty one, because deleting the last note has to be expressible. What made
 * #435 lose notes was not this function but a caller: the note route wrote
 * through a fresh read while the long-lived `marketState` in routes.ts still
 * carried `notes: {}` from boot, and the next write from that object put the
 * empty one back. The fix for that belongs at the call site, where the two
 * copies are, not here — see the note route.
 *
 * Reading before writing costs one small JSON parse on an operation that is
 * already doing filesystem work, and it is what makes "this function writes
 * the whole document" safe for callers that only hold part of it.
 */
export function writeMarketState(profileDir: string, state: MarketState): void {
  writeState(profileDir, state, false)
}

/**
 * `ownStamps` is true only for the three stamp functions below. Every other
 * writer holds a whole-state object that may be minutes old (the routes keep
 * one from boot and save it whole, #435), so a stamp it carries is a stale
 * copy: letting it through put the install date of the last install back to
 * what boot saw.
 */
function writeState(profileDir: string, state: MarketState, ownStamps: boolean): void {
  mkdirSync(join(profileDir, HOT_DIR), { recursive: true, mode: 0o700 })
  // A failed timestamp update must not turn a completed install into a failure.
  const onDisk = ownStamps ? tryReadMarketState(profileDir) : readMarketState(profileDir, 'throw')
  if (onDisk === undefined) return
  // `?? {}` only for the type: MarketState declares notes optional, while
  // readMarketState always returns an object.
  const notes = state.notes ?? onDisk.notes ?? {}
  const channel = state.channel ?? onDisk.channel
  const region = state.region ?? onDisk.region
  // Unlike channel and region, regionAuto has an explicit clear path: a
  // manual region choice owns this field and sets it to undefined. Preserve
  // the disk value only when the caller omitted the property entirely.
  const regionAuto = Object.prototype.hasOwnProperty.call(state, 'regionAuto')
    ? state.regionAuto
    : onDisk.regionAuto
  const favorites = state.favorites ?? onDisk.favorites ?? []
  const userCatalogs = state.userCatalogs ?? onDisk.userCatalogs ?? []
  const blocked = state.blocked ?? onDisk.blocked ?? []
  const updateExempt = state.updateExempt ?? onDisk.updateExempt ?? []
  const backgroundUpdateChecks = state.backgroundUpdateChecks ?? onDisk.backgroundUpdateChecks
  const backgroundUpdateIntervalHours = state.backgroundUpdateIntervalHours ?? onDisk.backgroundUpdateIntervalHours
  // This field does have a clear action ("restore automatic"). As with
  // regionAuto, omission preserves while an explicit undefined removes it.
  const githubProxy = Object.prototype.hasOwnProperty.call(state, 'githubProxy')
    ? state.githubProxy
    : onDisk.githubProxy
  const buildEnv = Object.prototype.hasOwnProperty.call(state, 'buildEnv')
    ? state.buildEnv
    : onDisk.buildEnv
  const broken = Object.prototype.hasOwnProperty.call(state, 'brokenPlugins')
    ? state.brokenPlugins
    : onDisk.brokenPlugins
  // Only the stamp functions replace the map (an empty one, after the last
  // uninstall, included); every other writer leaves what is on disk alone.
  const installTimes = ownStamps ? state.installTimes : onDisk.installTimes
  const sidebarEntry = Object.prototype.hasOwnProperty.call(state, 'sidebarEntry')
    ? state.sidebarEntry
    : onDisk.sidebarEntry
  // Shown is the default, so only `false` needs writing. An omitted field
  // still falls back to disk: partial callers must not erase the choice.
  const settingsSection = Object.prototype.hasOwnProperty.call(state, 'settingsSection')
    ? state.settingsSection
    : onDisk.settingsSection
  const pluginsTab = Object.prototype.hasOwnProperty.call(state, 'pluginsTab')
    ? state.pluginsTab
    : onDisk.pluginsTab
  publishFile(stateFile(profileDir), JSON.stringify({
    disabled: [...state.disabled],
    groups: state.groups,
    groupOrder: state.groupOrder,
    ...(favorites.length > 0 ? { favorites } : {}),
    ...(userCatalogs.length > 0 ? { userCatalogs } : {}),
    ...(blocked.length > 0 ? { blocked } : {}),
    ...(updateExempt.length > 0 ? { updateExempt } : {}),
    ...(typeof backgroundUpdateChecks === 'boolean' ? { backgroundUpdateChecks } : {}),
    ...(isUpdateCheckIntervalHours(backgroundUpdateIntervalHours) ? { backgroundUpdateIntervalHours } : {}),
    ...(Object.keys(notes).length > 0 ? { notes } : {}),
    // Omitted while unchosen, so "never picked" survives a round trip and
    // keeps deriving from the running build — but only when disk has not
    // recorded a choice either.
    ...(channel === undefined ? {} : { channel }),
    // Same reasoning, different consequence: an absent region is what makes
    // the probe run, so writing a default here would mean it never does.
    ...(region === undefined ? {} : { region }),
    ...(regionAuto === true ? { regionAuto: true } : {}),
    ...(githubProxy === undefined ? {} : { githubProxy }),
    // Omission preserves, explicit undefined clears — the same contract as
    // githubProxy above, and the one a repaired plugin needs: the entry
    // exists only while the declaration is still missing.
    ...(broken === undefined ? {} : { brokenPlugins: broken }),
    // Omitted while empty, so a profile that never installed through the
    // market keeps a state file with no such key at all.
    ...(installTimes === undefined || Object.keys(installTimes).length === 0 ? {} : { installTimes }),
    // Written for both answers: on a host with no settings page this switch
    // is the market's only entry, so a deliberate OFF has to survive a reload
    // instead of being read back as "never chosen" (#846).
    ...(typeof sidebarEntry === 'boolean' ? { sidebarEntry } : {}),
    // Only the OFF is written; `true` means "the default", so re-enabling
    // clears the field rather than pinning today's default forever (#1015).
    ...(typeof settingsSection === 'boolean' ? { settingsSection } : {}),
    ...(pluginsTab === false ? { pluginsTab: false } : {}),
    ...(state.region === undefined ? {} : { region: state.region }),
    ...(state.regionAuto === true ? { regionAuto: true } : {}),
    // Omitted while not saved, so a card that was never touched keeps
    // inheriting the composition's buildEnv on every boot.
    ...(buildEnv === undefined ? {} : { buildEnv }),
  }))
}

/** Plugins the user switched off; skipped by the boot re-mount. */
export function readDisabled(profileDir: string): Set<string> {
  return readMarketState(profileDir).disabled
}

/** Persist just the disable list, preserving groups and order. */
export function writeDisabled(profileDir: string, disabled: Set<string>): void {
  const state = readMarketState(profileDir, 'throw')
  state.disabled = new Set(disabled)
  writeMarketState(profileDir, state)
}

/** @deprecated theme-specific alias — kept for pre-#60 callers. */
export function readDisabledThemes(profileDir: string): Set<string> {
  return readDisabled(profileDir)
}

/** @deprecated theme-specific alias — kept for pre-#60 callers. */
export function writeDisabledThemes(profileDir: string, disabled: Set<string>): void {
  writeDisabled(profileDir, disabled)
}

/**
 * The market installed these packages just now (#1142): both stamps are this
 * moment, because the first install is also the last change so far.
 */
export function recordInstalled(profileDir: string, names: readonly string[], at = new Date()): void {
  const stamp = at.toISOString()
  const state = tryReadMarketState(profileDir)
  if (state === undefined) return
  const map: Record<string, InstallTimes> = { ...state.installTimes }
  for (const name of names) {
    if (name === '') continue
    map[name] = { installedAt: stamp, updatedAt: stamp }
  }
  state.installTimes = trimInstallTimes(map)
  writeState(profileDir, state, true)
}

/**
 * An update of these packages landed: only the update stamp moves.
 *
 * A package with no entry keeps `installedAt` absent — the market never saw
 * it installed, and "when I first noticed it" is a different fact. Writing it
 * here would make the sort report a guessed install order as history.
 */
export function recordUpdated(profileDir: string, names: readonly string[], at = new Date()): void {
  const stamp = at.toISOString()
  const state = tryReadMarketState(profileDir)
  if (state === undefined) return
  const map: Record<string, InstallTimes> = { ...state.installTimes }
  for (const name of names) {
    if (name === '') continue
    map[name] = { ...map[name], updatedAt: stamp }
  }
  state.installTimes = trimInstallTimes(map)
  writeState(profileDir, state, true)
}

/** The package is gone: its stamps must not outlive it. */
export function forgetInstalled(profileDir: string, name: string): void {
  const state = tryReadMarketState(profileDir)
  if (state?.installTimes === undefined || state.installTimes[name] === undefined) return
  const map = { ...state.installTimes }
  delete map[name]
  state.installTimes = trimInstallTimes(map)
  writeState(profileDir, state, true)
}

/**
 * The plugin is declared and loadable again, so the record of the failure
 * that made the market drop its declaration is spent (#663, #1164, #1417).
 *
 * Reads fresh state from disk and passes `brokenPlugins` explicitly (even
 * when `undefined`) so `writeMarketState` clears the last entry rather than
 * preserving it from `onDisk`.
 *
 * @returns true when an entry for `name` existed and was removed.
 */
export function clearBrokenPluginState(profileDir: string, name: string): boolean {
  const fresh = readMarketState(profileDir)
  if (fresh.brokenPlugins?.[name] === undefined) return false
  const next = { ...fresh.brokenPlugins }
  delete next[name]
  const brokenPlugins = Object.keys(next).length > 0 ? next : undefined
  writeMarketState(profileDir, { ...fresh, brokenPlugins })
  return true
}

/**
 * Forget every hot mount. Called when the market's routes unload.
 *
 * The trees these tables point at hang off the market's own instance, so
 * they go down with it. The tables do not: they are module state, and a
 * module the host did not replace — its file did not change — is still
 * loaded when the next instance starts (src/self-reload.ts). Left as they
 * are, the new instance would believe a plugin is still mounted that its
 * predecessor took down: its shim would never be mounted again, and
 * "switch off" would dispose a handle that is already gone while the plugin,
 * brought back by the host's own composition, kept running.
 */
export function resetHotState(): void {
  hotHandles.clear()
  hotTrees.clear()
  hotTreeOf.clear()
  shimNames.clear()
}

/** Package names whose hot-mount trees are still attached and can be removed. */
export function listHotMounts(): string[] {
  return [...hotHandles.keys()]
}

function mountedFile(packageName: string, profileDir?: string): string | undefined {
  const file = hotTreeOf.get(packageName)
  if (file === undefined || profileDir === undefined) return file
  return dirname(fileURLToPath(file)) === join(profileDir, HOT_DIR) ? file : undefined
}

/** Report a failed child only when it belongs to this package's hot-mount tree. */
export function hotMountFailure(packageName: string, profileDir?: string): string | null {
  const file = mountedFile(packageName, profileDir)
  if (file === undefined) return null
  const tree = hotTrees.get(file)
  if (typeof tree?.entries !== 'function') return null
  const failed: string[] = []
  try {
    for (const entry of tree.entries()) {
      if (entry.fiber?.state === FAILED_FIBER_STATE && typeof entry.id === 'string') failed.push(entry.id)
    }
  } catch {
    // Older loaders can have an unreadable activation state.
    return null
  }
  if (failed.length === 0) return null
  const components = failed.join(', ')
  return `组件 ${components} 启动失败。请在诊断中查看原因。 / Components failed to start (${components}). Check Diagnostics for the error.`
}

/**
 * Whether the loader still holds a live child for a hot mount this process
 * made.
 *
 * The tables are the market's MEMORY of a mount; the tree's entries are what
 * the composition actually has. A host replay that recomposes the profile can
 * drop the market's include subtree, and the record then keeps claiming the
 * package is live: `hot=true` on every later read, and an adopt check that
 * believes it is already active (#1317). Asked on read, so the answer follows
 * the composition instead of freezing the moment of mounting.
 *
 * An unreadable tree keeps the previous answer: a mount this process cannot
 * inspect is not evidence that it went away.
 */
function hotMountStillLive(packageName: string, profileDir?: string): boolean {
  const file = mountedFile(packageName, profileDir)
  if (file === undefined) return false
  const tree = hotTrees.get(file)
  if (tree === undefined || typeof tree.entries !== 'function') return true
  try {
    for (const entry of tree.entries()) {
      if (isLiveFiber(entry.fiber)) return true
    }
  } catch {
    return true
  }
  // A tree with no live entry is a mount the loader no longer serves: either
  // the entries are gone or every fiber is stopped/failed.
  return false
}

/** Hot mounts the market can report as live. */
export function listLiveHotMounts(): string[] {
  return listHotMounts().filter(name => hotMountFailure(name) === null && hotMountStillLive(name))
}

let hotSequence = 0

const hotHandles = new Map<string, PluginHandle>()

/** Activation did not settle within HOT_MOUNT_TIMEOUT_MS. */
class ActivationTimeout extends Error {}

/** Disposal did not settle within HOT_MOUNT_TIMEOUT_MS (see `hotUnmount`). */
class DisposalTimeout extends Error {}

/**
 * Race an activation awaitable against the hot-mount ceiling. The handlers
 * stay attached to the original promise, so a late rejection after a timeout
 * can never surface as an unhandled rejection.
 */
function raceActivationTimeout<T>(awaitable: T | Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ActivationTimeout(`activation did not settle within ${HOT_MOUNT_TIMEOUT_MS / 1000}s — the plugin may be waiting on a service that never arrives`))
    }, HOT_MOUNT_TIMEOUT_MS)
    Promise.resolve(awaitable).then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

/** Cap on host log lines attached to one hot mount (#1197). */
const MOUNT_LOG_MAX = 5
const MOUNT_LOG_LINE_MAX = 200

/** Render one structured host record as a single log line. */
function mountLogLine(message: HostLogMessage): string {
  const parts: unknown[] = Array.isArray(message.args) ? message.args : [message.args]
  const text = parts
    .filter(part => part !== undefined && part !== null)
    .map(part => {
      if (typeof part === 'string') return part
      // Align with `Logger.format`: an Error records its stack (or message as
      // a fallback), never the empty object `JSON.stringify` yields. cordis'
      // `_method` hands the raw `args: [Error]` to exporters without
      // formatting, so this is what keeps `the host logged this while
      // mounting — name: Error: ...` readable in the exportable log.
      if (part instanceof Error) return part.stack || part.message
      try {
        return JSON.stringify(part) ?? String(part)
      } catch {
        return String(part)
      }
    })
    .join(' ')
  const name = typeof message.name === 'string' && message.name !== '' ? `${message.name}: ` : ''
  return `${name}${text}`.slice(0, MOUNT_LOG_LINE_MAX)
}

/**
 * Collect the host's warn/error records for the duration of one hot mount.
 *
 * `Fiber#await()` resolves normally when an entry is still waiting on a
 * service that never arrives (#1197): the mount reports live, and the only
 * trace of the problem is whatever the host logged while composing it.
 * Recording those lines next to the `live` event keeps that trace in the
 * exportable log without changing the verdict — the mount really did finish,
 * and "this entry was the one that complained" is not something the market can
 * prove yet.
 *
 * Attribution stays open on purpose: the exporter is process-wide, so these
 * lines read as "logged while mounting", not as this entry's own records.
 * Filtering on a name prefix would bake in a naming contract the host has not
 * promised.
 *
 * @param ctx - host context; the sink is skipped when there is no `exporter`.
 * @returns the collected lines plus a disposer that is safe to call twice.
 */
function watchMountLog(ctx: HotContext): { finish(): string[]; stop(): void } {
  const logger = ctx.logger
  const register = logger?.exporter
  if (logger === undefined || typeof register !== 'function') return { finish: () => [], stop: () => {} }
  const lines: string[] = []
  let disposable: unknown
  try {
    disposable = register.call(logger, {
      // Ask for every level and filter below: the sink exists to catch
      // warnings, and the service's own default threshold (`1`) drops them
      // before `export` is ever called.
      levels: { default: 3 },
      export(message: HostLogMessage) {
        if (lines.length >= MOUNT_LOG_MAX) return
        if (message?.type !== 'warn' && message?.type !== 'error') return
        lines.push(mountLogLine(message))
      },
    } satisfies HostLogSink)
  } catch {
    // A host whose exporter rejects this sink shape is not a mount failure.
    return { finish: () => [], stop: () => {} }
  }
  let stopped = false
  const stop = (): void => {
    if (stopped) return
    stopped = true
    try {
      if (typeof disposable === 'function') void (disposable as () => unknown)()
      else if (disposable !== null && typeof disposable === 'object' && 'dispose' in disposable) {
        void (disposable as { dispose(): unknown }).dispose()
      }
    } catch {
      // The mount result matters more than the sink teardown.
    }
  }
  return {
    finish: () => {
      stop()
      return lines.slice()
    },
    stop,
  }
}

/** Outcome of one hot-mount attempt; `reason` explains non-`ok` results. */
export interface HotMountResult {
  ok: boolean
  /** Bilingual reason shown to the user instead of a bare restart banner. */
  reason: string | null
  /** The tree is still attached so its running components can continue. */
  retained?: true
  /**
   * Set when nothing was attempted because this package can only come up on a
   * start — its patch holds more than plain inserts. That is a verdict about
   * the package, not a mount that crashed: the durable switch can still be
   * written, where a crash must not be persisted (#575, #1010).
   */
  deferred?: true
}

function mountResult(failure: string | null): HotMountResult {
  return failure === null ? { ok: true, reason: null } : { ok: false, reason: failure, retained: true }
}

/**
 * Dispose a plugin hot-mounted earlier in this session, removing it from the
 * running composition immediately.
 * @param packageName - package to unmount.
 * @returns true when a live hot mount was found and disposed.
 */
export async function hotUnmount(packageName: string): Promise<boolean> {
  const handle = hotHandles.get(packageName)
  if (handle === undefined) return false
  // Dropped from the table BEFORE the wait, so a teardown that never finishes
  // cannot keep this package registered: a later attempt starts from clean
  // state instead of reusing a handle already being disposed.
  hotHandles.delete(packageName)
  shimNames.delete(packageName)
  const treeKey = hotTreeOf.get(packageName)
  hotTreeOf.delete(packageName)
  const tree = treeKey === undefined ? undefined : hotTrees.get(treeKey)
  if (treeKey !== undefined) hotTrees.delete(treeKey)
  const disposal = Promise.resolve().then(async () => {
    // Switch the tree's entries off BEFORE disposing the tree (#1188).
    // Disposing the tree stops the plugins but leaves each entry still holding
    // its fiber, and the host's client-module registry keeps serving a package
    // to the page for as long as an entry names a live fiber: the browser half
    // of a plugin switched off here stayed on screen, across reloads, until
    // the host restarted. Updating the entry itself is the path the host's own
    // entries take when they are switched off, and the registry follows it.
    if (tree !== undefined) {
      for (const entry of [...tree.entries()]) {
        try { await entry.update({ disabled: true }, false, true) } catch { /* the dispose below still stops it */ }
      }
    }
    await handle.dispose()
  })
  // Same ceiling as mounting, and the same reason (#582, measured class of
  // report): a plugin whose teardown waits for something that never arrives
  // used to hold the toggle route open forever, and every later operation
  // queued behind the lock it never released — the UI simply stopped
  // answering until the host restarted. Handlers stay attached to the
  // original promise, so a late settlement is logged rather than surfacing
  // as an unhandled rejection.
  let answered = false
  void disposal.then(
    () => { if (answered) logEvent('info', 'hot-unmount', `${packageName}: teardown finished after the wait`) },
    (error: unknown) => {
      logEvent('warn', 'hot-unmount', `${packageName}: dispose failed${answered ? ' after the wait' : ''} — ${error instanceof Error ? error.message : String(error)}`)
    },
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      disposal,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new DisposalTimeout(`${packageName}: teardown did not settle within ${HOT_MOUNT_TIMEOUT_MS / 1000}s`)), HOT_MOUNT_TIMEOUT_MS)
      }),
    ])
    answered = true
    logEvent('info', 'hot-unmount', `${packageName}: removed live`)
    return true
  } catch (error) {
    answered = true
    if (error instanceof DisposalTimeout) {
      logEvent('warn', 'hot-unmount', `${packageName}: its teardown did not settle within ${HOT_MOUNT_TIMEOUT_MS / 1000}s, so it could not be confirmed stopped — it is off from the next start`)
    } else {
      logEvent('warn', 'hot-unmount', `${packageName}: dispose failed — ${error instanceof Error ? error.message : String(error)}`)
    }
    return false
  } finally { clearTimeout(timer) }
}

/**
 * Mount `packageName` (just installed into the profile) into the running
 * composition.
 * @param ctx - market host context; the subtree unwinds with the market's fiber.
 * @param profileDir - profile the package was installed into.
 * @param packageName - installed package to activate.
 * @param keepOff - component ids the user's profile keeps disabled.
 * @returns whether the plugin is live without a restart, plus the reason
 * when it is not (P0-2: the UI must distinguish "restart will fix it" from
 * "this package can never hot-mount").
 */
export async function hotMount(
  ctx: HotContext, profileDir: string, packageName: string, keepOff?: ReadonlySet<string>,
  disposed?: () => boolean,
): Promise<HotMountResult> {
  try {
    const previousFailure = hotMountFailure(packageName, profileDir)
    if (previousFailure !== null) return mountResult(previousFailure)
    const HotTree = await loadHotTreeClass()
    if (disposed?.()) return { ok: false, reason: null }
    if (HotTree === null) {
      return {
        ok: false,
        reason: '宿主不支持热挂载(include 插件不可导入),需重启 / the host cannot hot-mount (include plugin unavailable); restart required',
      }
    }
    // Where the patch lives is the PACKAGE's decision, declared as
    // `dsh.bundle.patch` — `aegis` keeps it in `./extensions/dsh/`. Reading
    // only the package root made a plugin whose patch is declared elsewhere
    // look like one with no bundle at all, and the user was told "no bundle
    // patch … nothing to hot-mount" for a package that plainly has one
    // (#646). The root file stays as the fallback: it is the long-standing
    // convention, and `profile.ts` resolves the declared field for everything
    // else, so the two now agree on where a patch is. #792: the declaration
    // may also be a LIST of files, which the host composes in order — read
    // every declared one and parse the concatenation, all or nothing: the
    // host throws on one missing overlay file and skips the entire bundle.
    const packageRoot = join(profileDir, 'node_modules', packageName)
    const declared = declaredBundlePatchFiles(packageRoot)
    const sources = declared.length > 0 ? declared : [join(packageRoot, 'cordis.patch.yml')]
    let texts: string[] | null = []
    for (const file of sources) {
      try {
        texts.push(readFileSync(file, 'utf8'))
      } catch {
        // All or nothing, same rule as readBundlePatchRows: one unreadable
        // file voids the whole declaration — the host drops the entire
        // bundle for one missing overlay file, so mounting the readable
        // remainder would show live what the next boot never loads.
        texts = null
        break
      }
    }
    let rows: HotRow[]
    let clientOnly = false
    if (texts !== null && texts.length > 0) {
      const scan = scanPatch(texts.join('\n'))
      if (scan.blocker !== null) {
        return {
          ok: false,
          deferred: true,
          reason: patchBlockerReason(scan.blocker, scan.key, scan.off),
        }
      }
      rows = keepOff === undefined ? scan.rows : scan.rows.filter(row => !keepOff.has(row.id))
      if (rows.length === 0) {
        // Every row this package inserts is in the user's keep-off set, so the
        // rows really are off — that sentence needs no value from the scan.
        return { ok: false, deferred: true, reason: patchBlockerReason('disabled', 'disabled', true) }
      }
    } else if (declared.length > 0) {
      // The declaration is VOID — one of its files cannot be read. The host
      // throws on a missing overlay file and skips the ENTIRE bundle, so no
      // part of this package can go live, now or after a restart.
      return {
        ok: false,
        reason: '声明的 patch 文件缺失或不可读,宿主会跳过整个 bundle,请修复或重装该包 / a declared patch file is unreadable; the host skips the whole bundle — fix or reinstall the package',
      }
    } else {
      // No host patch. Client-only packages (dsh.client, no dsh.bundle) never
      // get a loader entry — not even after a restart — so client-modules
      // would never serve their bundle. A shim entry under the package's name
      // is the whole activation.
      const dsh = readPkgDsh(profileDir, packageName)
      if (dsh === null || dsh.client === undefined || dsh.bundle !== undefined) {
        return {
          ok: false,
          reason: '该包无 bundle patch 且未声明 dsh.client,没有可热挂载的内容 / no bundle patch and no dsh.client surface — nothing to hot-mount',
        }
      }
      clientOnly = true
      rows = [{ id: `client-${packageName.replace(/[^A-Za-z0-9_.-]/g, '-')}`, name: packageName }]
    }
    // Recheck the patch even when a tree is already live, but retain its
    // handle. Registering another include here would orphan the original.
    if (mountedFile(packageName, profileDir) !== undefined) {
      if (hotMountStillLive(packageName, profileDir)) return mountResult(hotMountFailure(packageName, profileDir))
      // The record outlived the entries it describes (a host replay dropped
      // the include subtree). That is not "already mounted": tear the dead
      // tree down so the mount below installs a real one, instead of leaving
      // `hot=true` on a package nothing in the composition serves (#1317).
      await hotUnmount(packageName)
      if (disposed?.()) return { ok: false, reason: null }
    }
    if (clientOnly) shimNames.add(packageName)
    const dir = join(profileDir, HOT_DIR)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    hotSequence += 1
    const file = join(dir, `hot-${String(hotSequence)}.yml`)
    // Keep the package identity on loader entries: the host's client-module
    // registry uses it to find package.json and the browser bundle. Only the
    // import resolves against this profile, so closure-hosted loaders still
    // receive an absolute module URL without making it the plugin's name.
    const yml = rows
      .map(row => `- id: '${yamlSingleQuoted(`mkt-${row.id}`)}'\n  name: '${yamlSingleQuoted(row.name)}'\n`)
      .join('')
    writeFileSync(file, yml)
    const mountLog = watchMountLog(ctx)
    let handle: PluginHandle
    try {
      handle = ctx.plugin(HotTree, { path: pathToFileURL(file).href })
    } catch (error) {
      // `ctx.plugin()` bails out before creating anything when the fiber is no
      // longer active (a mount issued during teardown) or the plugin is
      // rejected. The sink is already registered by then, so release it here:
      // the outer catch reports the failure, it does not clean this up.
      mountLog.stop()
      throw error
    }
    try {
      await raceActivationTimeout(handle.await())
      // A replacement market can already own this name. Clean up only
      // this attempt's handle and file, before it reaches the shared maps.
      if (disposed?.()) throw new Error('market disposed during shim activation')
    } catch (error) {
      mountLog.stop()
      // A failed or wedged mount must leave NOTHING behind: the disposed
      // subtree stops retrying the import, and the input file is removed so
      // it cannot be re-imported by a later boot or replay (a leftover file
      // re-throwing the same resolve error on every composition replay
      // produced unbounded error-log growth on a closure-hosted loader).
      try { Promise.resolve(handle.dispose()).catch(() => {}) } catch { /* best effort */ }
      try { rmSync(file, { force: true }) } catch { /* best effort */ }
      hotTrees.delete(pathToFileURL(file).href)
      if (error instanceof ActivationTimeout) {
        // A wedged activation would otherwise hold this request open forever:
        // the route's `finally { installing = false }` never runs, so every
        // later install/update/uninstall gets 409'd until a host restart.
        // Unwind the half-mounted subtree best-effort; disposal never blocks
        // the reply, and the caller falls back to restart activation.
      }
      throw error
    }
    hotHandles.set(packageName, handle)
    hotTreeOf.set(packageName, pathToFileURL(file).href)
    const failure = hotMountFailure(packageName, profileDir)
    const lines = mountLog.finish()
    if (failure === null) {
      ctx.logger?.info?.(`[dsh-market] hot-mounted ${packageName}`)
      logEvent('info', 'hot-mount', `${packageName}: live${shimNames.has(packageName) ? ' (client-only shim)' : ''}`)
    } else {
      ctx.logger?.warn(`[dsh-market] ${packageName}: ${failure}`)
      logEvent('warn', 'hot-mount', `${packageName}: ${failure}`)
    }
    // A mount that resolves while an entry is still waiting on a service is
    // "live" by the host's own verdict, so the verdict stands — but the lines
    // the host logged meanwhile are the only record of why the entry never
    // started serving (#1197).
    for (const line of lines) {
      logEvent('warn', 'hot-mount', `${packageName}: the host logged this while mounting — ${line}`)
    }
    return mountResult(failure)
  } catch (error) {
    if (disposed?.()) return { ok: false, reason: null }
    const message = error instanceof Error ? error.message : String(error)
    ctx.logger?.warn(`[dsh-market] hot mount of ${packageName} failed, restart required: ${message}`)
    logEvent('warn', 'hot-mount', `${packageName}: fell back to restart — ${message}`)
    return { ok: false, reason: `热挂载失败,重启后生效 — ${message} / hot-mount failed — restart required: ${message}` }
  }
}

/**
 * Mount every installed client-only package (`dsh.client` without
 * `dsh.bundle`) at market startup. The bundle reconcile skips these packages
 * entirely, so without the market's shim their client bundles are unreachable
 * in every boot — this is what makes them behave like normal plugins.
 * @returns names that were mounted.
 */
export async function mountClientOnlyDeps(
  ctx: HotContext,
  profileDir: string,
  /** The host's install directory; `undefined` finds it, `null` means "do not look". */
  hostDirectory?: string | null,
  /** Use the route's known disable list rather than risking a second, failed read. */
  boot?: { disabled: ReadonlySet<string>; disposed: () => boolean },
): Promise<string[]> {
  let deps: string[]
  let bundles: string[]
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { profile?: { bundles?: string[] } }
    }
    bundles = manifest.dsh?.profile?.bundles ?? []
    const bundleSet = new Set(bundles)
    deps = Object.keys(manifest.dependencies ?? {}).filter(name => !bundleSet.has(name))
  } catch {
    return []
  }
  const disabled = boot?.disabled ?? readDisabled(profileDir)
  const userManaged = readUserPatchControls(profileDir)
  const hostProvided = bundleLayerTargets(profileDir, bundles, hostDirectory)
  const mounted: string[] = []
  for (const name of deps) {
    if (boot?.disposed()) break
    if (hotHandles.has(name) || disabled.has(name)) continue
    // Packages the USER's patch layer already manages (insert or disable
    // rows in cordis.patch.yml, e.g. via dsh-web-plugin-manager) are theirs
    // to control — a shim here would override a user's "disabled" choice on
    // every restart (#58 by @vikna919).
    if (patchLayerManages(userManaged, name)) continue
    // A package the profile's bundle layer ALREADY mounts needs no shim: the
    // entry is live, under a row id only the bundle decides. Sheathing a
    // second fiber over it registers its services again, cordis refuses the
    // duplicate, and the market recorded the shim as live while the host
    // reported the entry as not activated (#1137).
    if (hostProvided.has(name)) {
      logEvent('info', 'boot',
        `${name}: already mounted by the profile's bundle layer, no client-only shim (#1137)`)
      continue
    }
    const dsh = readPkgDsh(profileDir, name)
    if (dsh === null || dsh.client === undefined || dsh.bundle !== undefined) continue
    if ((await hotMount(ctx, profileDir, name, undefined, boot?.disposed)).ok) mounted.push(name)
  }
  return mounted
}

/**
 * Package names the profile's OWN bundle layer already mounts.
 *
 * The shim predicate reads the profile manifest, so it can only see a package
 * as a dependency; it cannot see that an in-box bundle mounts the same package
 * under a row id of its own — `@deepseek-ai/dsh-web-app` ships
 * `- id: connection` / `name: '@deepseek-ai/dsh-client-connection'` (#1137).
 * Those packages also declare `dsh.client` and no `dsh.bundle`, so every
 * existing predicate says "shim it". Only the row NAMES link the two, and a
 * clean profile's bundles are the only place they are written down.
 *
 * A bundle whose declaration cannot be read contributes nothing, which keeps
 * today's behaviour (shim, possibly duplicated) rather than silently dropping
 * a client bundle that the bundle layer never mounts.
 */
export function bundleLayerTargets(
  profileDir: string,
  bundles: Iterable<string>,
  hostDirectory?: string | null,
): Set<string> {
  return new Set(bundleLayerTargetOwners(profileDir, bundles, hostDirectory).keys())
}

/**
 * The same answer with the NAME OF THE BUNDLE that mounts each package.
 *
 * The installed list needs the owner, not just the verdict: pnpm's
 * auto-install-peers writes a plugin's host peers into the profile as
 * dependencies (every plugin with a `@deepseek-ai/dsh-client-*` peer does
 * this), and the bundles the host ships mount those very packages under row
 * ids of their own (#1367). Such a package is provided by the bundle layer,
 * not installed by the user, so the market must not offer it a card with
 * 停用/卸载 — the profile does not decide whether it loads.
 *
 * First bundle wins for a shared target: the market only needs one honest
 * answer to "who provides this", and the boot mounts the first layer that
 * names it.
 */
export function bundleLayerTargetOwners(
  profileDir: string,
  bundles: Iterable<string>,
  hostDirectory?: string | null,
): Map<string, string> {
  const owners = new Map<string, string>()
  // Looked up lazily: a profile with no bundle the host provides never pays.
  let host: string | null | undefined = hostDirectory
  for (const bundle of bundles) {
    if (host === undefined) host = findDshInstallDir()
    for (const name of bundlePatchTargets(bundleDirectory(profileDir, host, bundle))) {
      if (!owners.has(name)) owners.set(name, bundle)
    }
  }
  return owners
}

/**
 * The packages a bundle DECLARES as its own dependency or peer, mapped to
 * that bundle.
 *
 * The sibling of `bundleLayerTargetOwners`, for the packages a bundle patch
 * never names: `@deepseek-ai/dsh-client-ui-dockkit` is a plain dependency of
 * `@deepseek-ai/dsh-web-app`, so no row mounts it and the owner map misses
 * it — the installed list then keeps a card that reads "installed, not
 * active" for a library the host needs (#1367). Ownership, not scope, is the
 * criterion either way: only the in-box bundles are ever passed here, so a
 * community plugin's own dependencies stay the user's business.
 *
 * First bundle wins, same as by-name ownership.
 */
export function bundleDeclaredDependencyOwners(
  profileDir: string,
  bundles: Iterable<string>,
  hostDirectory?: string | null,
): Map<string, string> {
  const owners = new Map<string, string>()
  // Looked up lazily: a profile with no bundle the host provides never pays.
  let host: string | null | undefined = hostDirectory
  for (const bundle of bundles) {
    if (host === undefined) host = findDshInstallDir()
    let manifest: {
      dependencies?: unknown
      optionalDependencies?: unknown
      peerDependencies?: unknown
    }
    try {
      manifest = JSON.parse(
        readFileSync(join(bundleDirectory(profileDir, host, bundle), 'package.json'), 'utf8'),
      ) as typeof manifest
    } catch {
      // Unreadable bundle: contributes nothing, which keeps the card rather
      // than hiding a package on a guess.
      continue
    }
    for (const field of [manifest.dependencies, manifest.optionalDependencies, manifest.peerDependencies]) {
      if (typeof field !== 'object' || field === null) continue
      for (const name of Object.keys(field as Record<string, unknown>)) {
        if (name === bundle || owners.has(name)) continue
        owners.set(name, bundle)
      }
    }
  }
  return owners
}

/**
 * Where the boot reads one bundle from (#1137).
 *
 * The official bundles — `@deepseek-ai/dsh-web-app` and its siblings — ship
 * inside the dsh installation, not in the profile: a plain `dsh web` profile's
 * `node_modules/@deepseek-ai/` holds only the few packages linked into it. The
 * boot (dsh-app-boot's resolveBundleDir) probes Node's search paths from the
 * installation first and the profile second, and so does this; looking only
 * in the profile made every in-box bundle read as empty, which is the one kind
 * of bundle whose rows mount other in-box packages.
 *
 * A host that cannot be read from here (null, or an archive plain Node cannot
 * open) leaves the profile path, which is what this always did.
 */
function bundleDirectory(profileDir: string, host: string | null, bundle: string): string {
  if (host !== null) {
    try {
      for (const searchPath of createRequire(join(host, 'package.json')).resolve.paths(bundle) ?? []) {
        const candidate = join(searchPath, bundle)
        if (existsSync(join(candidate, 'package.json'))) return candidate
      }
    } catch { /* an unreadable anchor says nothing: fall back to the profile */ }
  }
  return join(profileDir, 'node_modules', ...bundle.split('/'))
}

/**
 * Row ids and package names the user's own patch layer (cordis.patch.yml)
 * already contains. Line-wise scan on purpose: the file may hold structures
 * the market's strict patch parser rejects, but any mention of a row id or
 * package name is enough to know the user manages it (#58).
 */
export function readUserPatchControls(profileDir: string): { ids: Set<string>; names: Set<string> } {
  const ids = new Set<string>()
  const names = new Set<string>()
  try {
    const text = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const id = /^\s*-?\s*id:\s*['"]?([A-Za-z0-9._/@-]+)/.exec(line)
      if (id !== null) ids.add(id[1])
      const name = /^\s*name:\s*['"]?([^'"\s]+)/.exec(line)
      if (name !== null) names.add(name[1])
    }
  } catch { /* no user patch file — nothing is user-managed */ }
  return { ids, names }
}

/**
 * Whether the user patch layer manages `name` — matched by exact package
 * name or by the plugin-manager row-id convention (strip the leading @,
 * non-alphanumerics to '-', lowercase).
 */
export function patchLayerManages(controls: { ids: Set<string>; names: Set<string> }, name: string): boolean {
  const rowId = name.replace(/^@/, '').replace(/[^a-z0-9-]/gi, '-').toLowerCase()
  return controls.ids.has(rowId) || controls.names.has(name)
}


/**
 * Delete the market's own state directory.
 *
 * `cleanHotDir` wipes the ephemeral hot-mount inputs on every boot but
 * deliberately preserves `state.json` — the disable list and custom groups
 * are the user's durable choices. Uninstalling the market is the one moment
 * where removing them is the right thing, and only when the user asked.
 * @returns true when a directory was there to remove.
 */
export function purgeMarketState(profileDir: string): boolean {
  const dir = join(profileDir, HOT_DIR)
  try {
    rmSync(dir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}
