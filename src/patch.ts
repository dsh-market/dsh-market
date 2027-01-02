/**
 * Patch-layer plugin toggles — hot disable/enable through the profile's
 * user patch layer (cordis.patch.yml), the mechanism ported from
 * Noob-stupid/dsh-plugin-hub's plugin console.
 *
 * DSH composes a web profile from the bundle layers + the user patch layer
 * (`$DSH_HOME/profiles/<name>/cordis.patch.yml`), with per-key override
 * semantics: a patch row `- id: X` + `disabled: true` stops that loader
 * entry, and `disabled: false` force-enables one a lower layer disabled.
 * The profile's config-file watcher (HMR) re-composes within ~1s of the
 * save — no restart — and the loader re-applies the same file on every
 * boot, so the choice survives restarts through the official mechanism.
 *
 * The market ALSO keeps its own in-memory/state.json bookkeeping (hot-mount
 * shims have no bundle row to patch, and the client's disable list drives
 * the switches); this module is the durable, HMR-driven layer on top.
 *
 * Safety (borrowed from the plugin-hub implementation):
 * - writes are serialized so concurrent toggles cannot interleave a
 *   read-modify-write;
 * - an append is REFUSED when the patch file is not a valid entry list —
 *   a malformed file (e.g. a stray `[]` followed by items) is never made
 *   worse, the market reports it instead;
 * - host infrastructure rows (transport / hot-reload / storage / settings
 *   chains) are protected and refuse to toggle.
 */

import { randomUUID } from 'node:crypto'
import { accessSync, constants, lstatSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { logEvent } from './log.ts'
import { packageOfEntryName } from './entry-identity.ts'
import { parsePatchFile, parsePatchText } from './check.ts'
import { bundleOptOutRowIds, bundlePatchInsertedIds, declaredBundlePatchFiles, parsePatchRows } from './profile.ts'
import { NPM_NAME_RE } from './sources.ts'

/** The slice of the loader tree this module needs. */
export interface PatchHost {
  loader: {
    entries(): Iterable<{
      options?: { id?: string; name?: string; config?: { path?: string } }
    }>
  }
}

/**
 * Host infrastructure rows: disabling any of these breaks the very chain
 * the patch layer runs on (e.g. timer → HMR, webserver → the page itself),
 * so they refuse to toggle. Same list the plugin-hub console uses — the
 * target host is the same DSH.
 */
const PROTECTED_MODULE_PATTERNS = [
  /^cordis:/u,
  /^@deepseek-ai\/cordis-plugin-/u,
  /^@deepseek-ai\/dsh-host-/u,
  /^@deepseek-ai\/dsh-client-modules$/u,
  /^@deepseek-ai\/dsh-client-connection$/u,
  /^@deepseek-ai\/dsh-client-hmr$/u,
  /^@deepseek-ai\/dsh-client-runtime$/u,
  /^@deepseek-ai\/dsh-client-locale$/u,
  // The host's own client UI packages: `@deepseek-ai/dsh-web-app` mounts them
  // by name, so a disable row here turns the GUI itself off — and pnpm's
  // auto-install-peers puts them in the profile, which is what made them look
  // like plugins at all (#1367). Same tier as `dsh-client-locale` above.
  /^@deepseek-ai\/dsh-client-ui-/u,
  /^@deepseek-ai\/dsh-client-web/u,
  /^@deepseek-ai\/dsh-web-frontend$/u,
  /^@deepseek-ai\/dsh-web-app$/u,
  /^@deepseek-ai\/dsh-settings/u,
  /^@deepseek-ai\/dsh-credentials/u,
  /^@deepseek-ai\/dsh-session/u,
  /^@deepseek-ai\/dsh-storage/u,
  /^@deepseek-ai\/dsh-typert/u,
  /^@deepseek-ai\/dsh-api-remotes$/u,
  /^@deepseek-ai\/dsh-tools$/u,
  /^@deepseek-ai\/dsh-system-prompt$/u,
  /^@deepseek-ai\/dsh-agent/u,
  /^@deepseek-ai\/dsh-llm/u,
  /^@deepseek-ai\/dsh-persona$/u,
  /^@deepseek-ai\/dsh-scope$/u,
  /^@deepseek-ai\/dsh-launch-environment$/u,
  /^@deepseek-ai\/dsh-shell$/u,
  /^@deepseek-ai\/dsh-subprocess/u,
  /^@deepseek-ai\/dsh-fs/u,
  /^@deepseek-ai\/dsh-sandbox/u,
  /^@deepseek-ai\/dsh-jobs/u,
  /^@deepseek-ai\/dsh-skill/u,
  /^@deepseek-ai\/dsh-goal/u,
  /^@deepseek-ai\/dsh-workflow/u,
  // Only the abstract subagent seam and its two in-process backends are host
  // rows (`dsh-base` mounts all three). The `dsh-subagent-*` provider bundles
  // — `@deepseek-ai/dsh-subagent-codex` and `dsh-subagent-claude-code` are
  // official on-demand bundles — are ordinary plugins: a prefix pattern here
  // locked their switches as host infrastructure (#1469).
  /^@deepseek-ai\/dsh-subagent$/u,
  /^@deepseek-ai\/dsh-subagent-(?:fork|spawn)-in-process$/u,
  /^@deepseek-ai\/dsh-web$/u,
  /^@deepseek-ai\/dsh-workspace/u,
  /^@deepseek-ai\/dsh-user-approval$/u,
  /^@deepseek-ai\/dsh-user-questions$/u,
  /^@deepseek-ai\/dsh-commands$/u,
  /^@deepseek-ai\/dsh-hook/u,
  /^@deepseek-ai\/dsh-spill/u,
  /^@deepseek-ai\/dsh-guard/u,
  /^@deepseek-ai\/dsh-tool-call-timeout-policy$/u,
  /^@deepseek-ai\/dsh-repeat-tool-reminder$/u,
]

/** True when the module name sits on the host infrastructure chain. */
export function isProtectedModule(moduleName: string | undefined): boolean {
  return typeof moduleName === 'string' && PROTECTED_MODULE_PATTERNS.some(pattern => pattern.test(moduleName))
}

/**
 * Resolve the profile's user patch layer. Prefers the path the loader's
 * cordis:include entry actually read (authoritative under hosts that own
 * the profile directory, like DSH Desktop); falls back to the conventional
 * `<profile>/cordis.patch.yml`.
 */
export function findUserPatchPath(host: PatchHost, profileDir: string): string {
  for (const entry of host.loader.entries()) {
    const cfg = entry.options?.config
    if (entry.options?.name !== 'cordis:include' || cfg == null || typeof cfg.path !== 'string') continue
    if (!cfg.path.includes('cordis.yml')) continue
    let includePath = cfg.path
    if (includePath.startsWith('file://')) {
      try {
        includePath = fileURLToPath(includePath)
      } catch {
        // fileURLToPath rejects POSIX-style URLs on Windows; the scheme is
        // all we need to strip for the path to be usable.
        includePath = includePath.replace(/^file:\/\//u, '')
      }
    }
    return includePath.replace(/cordis\.yml$/u, 'cordis.patch.yml')
  }
  return join(profileDir, 'cordis.patch.yml')
}

/** What the user patch layer currently says about rows. */
export interface PatchState {
  /** Row ids the user patch disables (`disabled: true`). */
  disables: string[]
  /** Row ids the user patch force-enables (`disabled: false`). */
  forced: string[]
  /** Row ids the user patch inserts. */
  inserts: string[]
  /** The `name` a flag row carries, when it carries one. A row whose name
   * does not match the composed entry is skipped by the host, so its flag is
   * not a decision about anything (#1113). */
  names?: Record<string, string>
}

/** Row ids the market is allowed to write: plain unquoted YAML scalars. */
const ROW_ID_RE = /^[A-Za-z0-9_.-]+$/u

function nextPatchContentLine(lines: readonly string[], from: number): number {
  let index = from
  while (index < lines.length) {
    const line = (lines[index] ?? '').trim()
    if (line !== '' && !line.startsWith('#')) break
    index += 1
  }
  return index
}

/**
 * Line-wise scan of one patch file — the plugin-hub shapes. Deliberately
 * not a YAML parse: the file may hold structures the market's dialect
 * rejects, but a plain `- id: X` + `disabled: true|false` pair is enough
 * to know what the user patch layer says.
 */
/**
 * The value of a top-level key in a patch entry that starts after `start`.
 *
 * An entry runs until the next `- ` at column 0, and its keys sit at exactly
 * two spaces; anything deeper belongs to `config:` and says nothing about the
 * row itself. Reading only the line AFTER `- id:` missed `disabled: true`
 * whenever `name`, `inject` or a config block came first — the row then read
 * as enabled, so a plugin the user had switched off was reported "restart to
 * apply" forever, every boot (#1099).
 *
 * @returns the scalar as written (comments stripped), or null when the entry
 *   does not carry the key at all.
 */
function entryKeyValue(lines: readonly string[], start: number, key: string): string | null {
  return fieldValue(lines, start, 0, key)
}

/**
 * The value of one field inside a row that starts before `start`.
 *
 * The field sits two spaces deeper than the `- id:` marker that opens the row.
 * A top-level row is therefore written at two spaces and an inserted row — one
 * nested under `- insert:` — at six, because the row itself sits at four. The
 * block ends at the next line indented no deeper than the id; a comment at
 * that depth is not structural and does not end it.
 *
 * @param indent - the column of the row's own `- id:` marker.
 * @returns the scalar as written (comments stripped), or null when absent.
 */
function fieldValue(lines: readonly string[], start: number, indent: number, key: string): string | null {
  const fieldIndent = indent + 2
  const pattern = new RegExp(`^ {${String(fieldIndent)}}${key}:[ \\t]*(.*?)[ \\t]*$`, 'u')
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const body = line.trimStart()
    if (body === '') continue
    if (line.length - body.length < fieldIndent && !body.startsWith('#')) return null
    const match = pattern.exec(line)
    // A `#` starts a comment only after whitespace; `#` inside a bare scalar
    // is data, and YAML would keep it.
    if (match !== null) return (match[1] ?? '').replace(/[ \t]+#.*$/u, '').trim()
  }
  return null
}

/**
 * Whether a patch entry speaks for the row it names.
 *
 * The host skips an entry whose `name` is not the name that row's id composes
 * to — `applyPatches` in dsh-app-boot, `if (name && name !== target.name)`,
 * the same line in every published version. A row left behind by a package
 * rename therefore never takes effect, while anything that counts the flag
 * alone reports the plugin as off (#1113). Only a row that CARRIES a name is
 * compared, and only when the composed name is known: an id that is not in
 * the loader has nothing to compare against, and its flag stands.
 *
 * @param name - the `name` the entry carries, if any.
 * @param expected - the composed entry's own name, or null when unknown.
 */
function rowApplies(name: unknown, expected: string | null): boolean {
  if (typeof name !== 'string' || name === '') return true
  return expected === null || name === expected
}

/**
 * The name the loader composed for a row, or null when the id is not there.
 *
 * This is the comparison the host makes, against the composed entry's own
 * `name` — NOT `nameMatchesPackage()`, which judges package ownership and
 * treats a subpath name and a foreign package name the same way (#1113).
 */
export function composedRowName(host: PatchHost, rowId: string): string | null {
  const prefix = includePrefix(host)
  const profileId = prefix === '' ? rowId : prefix + rowId
  let directName: string | null = null
  for (const entry of host.loader.entries()) {
    const id = loaderEntryId(entry)
    const candidate = entry.options?.name
    if (id === profileId && candidate) return candidate
    if (id === rowId && candidate) directName = candidate
  }
  return directName
}

/**
 * Whether the user layer's flag for this row is a decision the host applies.
 *
 * @param state - the user patch state.
 * @param rowId - the row being asked about.
 * @param expected - the composed entry's name, or null when the id is not in
 *   the loader.
 */
export function rowFlagApplies(state: PatchState, rowId: string, expected: string | null): boolean {
  const carried = state.names?.[rowId]
  return carried === undefined || rowApplies(carried, expected)
}

export function readUserPatchState(patchPath: string, expectedNameFor?: (id: string) => string | null): PatchState {
  // The host composes the file in order, later entries override earlier ones,
  // so a row has one final flag: listing it as both disabled and forced showed
  // a plugin as off while the file had it on (#1099).
  const flags = new Map<string, 'true' | 'false'>()
  const names = new Map<string, string>()
  const inserts: string[] = []
  let text = ''
  try {
    text = readPatchText(patchPath)
  } catch { /* no patch file — empty state */ }
  const lines = text.split(/\r?\n/u)
  let inInsert = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (/^- insert:\s*$/u.test(line)) {
      inInsert = true
      continue
    }
    if (/^- /u.test(line)) inInsert = false
    if (inInsert) {
      const insertRow = /^ {4}- id: ([A-Za-z0-9_.-]+)/u.exec(line)
      if (insertRow !== null) {
        const inserted = insertRow[1]!
        inserts.push(inserted)
        // An inserted row's own fields sit at six spaces, and the include
        // composition applies `disabled` from either indent. Stopping at the id
        // left every inserted row out of the flag map, so the market showed a
        // plugin as on — with a toggle that could not be answered — while the
        // loader had the row off.
        const insertFlag = fieldValue(lines, index + 1, 4, 'disabled')
        if (insertFlag === 'true' || insertFlag === 'false') flags.set(inserted, insertFlag)
        const insertNamed = fieldValue(lines, index + 1, 4, 'name')
        const insertName = insertNamed === null ? null : insertNamed.replace(/^(['"])(.*)\1$/u, '$2')
        if (insertName !== null && insertName !== '') names.set(inserted, insertName)
        else names.delete(inserted)
      }
      continue
    }
    const disableRow = /^- id: (?:([A-Za-z0-9_.-]+)|'([A-Za-z0-9_.-]+)'|"([A-Za-z0-9_.-]+)")[ \t]*$/u.exec(line)
    if (disableRow === null) continue
    const id = (disableRow[1] ?? disableRow[2] ?? disableRow[3])!
    const value = entryKeyValue(lines, index + 1, 'disabled')
    if (value !== 'true' && value !== 'false') continue
    // A row that names a module is only applied by the host when that name is
    // the one the row's id composes to; the flag stays here so the caller can
    // make that comparison (#1113).
    const named = entryKeyValue(lines, index + 1, 'name')
    const unwrapped = named === null ? null : named.replace(/^(['"])(.*)\1$/u, '$2')
    if (expectedNameFor !== undefined && !rowApplies(unwrapped, expectedNameFor(id))) continue
    flags.set(id, value)
    if (unwrapped !== null && unwrapped !== '') names.set(id, unwrapped)
    else names.delete(id)
  }
  const withFlag = (flag: 'true' | 'false'): string[] => [...flags.keys()].filter(id => flags.get(id) === flag)
  return {
    disables: withFlag('true'),
    forced: withFlag('false'),
    inserts,
    ...(names.size > 0 ? { names: Object.fromEntries(names) } : {}),
  }
}

/**
 * User-authored insert rows that still load `packageName` (or one of its
 * exported subpaths). This evidence deliberately stays separate from the
 * package's own bundle declaration: uninstall may clean market-owned rows,
 * but it must never rewrite an insert the user owns.
 *
 * A missing patch is the ordinary empty-profile shape. `null` means the
 * existing file could not be read as DSH's patch dialect; callers must treat
 * that as indeterminate and refuse the destructive step.
 */
export function userPatchPackageReferences(patchPath: string, packageName: string): string[] | null {
  let source: string
  try {
    source = readFileSync(patchPath, 'utf8')
  } catch (error) {
    const code = error !== null && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
    if (code === 'ENOENT') return []
    return null
  }

  // Use the same schema as profile composition, including !!js scalars. A
  // line scanner cannot distinguish flow-style entries or nested loader
  // groups from arbitrary config keys in a hand-written user patch.
  const rows = parsePatchText(source)
  if (rows === null) return null
  const insertedNames = new Set<string>()
  const visiting = new Set<unknown[]>()
  const visited = new Set<unknown[]>()
  const collect = (entries: unknown[]): boolean => {
    if (visited.has(entries)) return true
    if (visiting.has(entries)) return false
    visiting.add(entries)
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        visiting.delete(entries)
        return false
      }
      const row = entry as Record<string, unknown>
      if ('name' in row && typeof row.name !== 'string') {
        visiting.delete(entries)
        return false
      }
      if (typeof row.name === 'string') insertedNames.add(row.name)
      // Only group rows treat an array-valued config as child loader rows.
      // Other plugins may use arrays of `{ name: ... }` as ordinary options,
      // and those must not become false package references.
      if (row.group === true && Array.isArray(row.config)) {
        if (!collect(row.config)) {
          visiting.delete(entries)
          return false
        }
      }
    }
    visiting.delete(entries)
    visited.add(entries)
    return true
  }
  for (const patch of rows) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return null
    const patchRow = patch as Record<string, unknown>
    if (!('insert' in patchRow)) continue
    if (!Array.isArray(patchRow.insert) || !collect(patchRow.insert)) return null
  }
  return [...insertedNames].filter(
    reference => reference === packageName || reference.startsWith(`${packageName}/`),
  )
}

/**
 * A loader entry's id as a string, or '' when it has none.
 *
 * `EntryOptions.id` is a TypeScript interface, not a runtime check: an
 * unquoted `- id: 1` in `cordis.patch.yml` is parsed by YAML as the NUMBER 1,
 * the host's loader accepts it, and every `.split(':')` on it then throws —
 * `/dsh-market/installed` answered 400 with an empty body and the UI showed
 * "no community plugins installed" (#1071). The market's own regex parser
 * only ever produces strings, so this is reachable only through the loader.
 *
 * Numbers are stringified rather than dropped: `id: 1` names the same entry
 * the user wrote, and the market's own row comparisons are string-keyed.
 *
 * @param entry - a host loader entry.
 * @returns the id as a string, '' when absent or not a string/number.
 */
export function loaderEntryId(entry: { options?: { id?: unknown } } | null | undefined): string {
  return normalizeRowId(entry?.options?.id)
}

function normalizeRowId(id: unknown): string {
  if (typeof id === 'string') return id
  if (typeof id === 'number' && Number.isFinite(id)) return String(id)
  return ''
}

/** The include entry's id prefix (loader entry ids look like `include:X`). */
function includePrefix(host: PatchHost): string {
  for (const entry of host.loader.entries()) {
    if (entry.options?.name === 'cordis:include' && typeof entry.options.id === 'string') {
      return `${entry.options.id}:`
    }
  }
  return ''
}

/**
 * The user-patch row ids one installed package owns: its bundle patch's
 * insert rows, plus the loader entries currently carrying its name.
 * Empty for client-only packages (no bundle rows) — the market's own
 * state.json mechanism covers those, and there is nothing to patch.
 * Market-owned namespaces (hot-mount `mkt-*`, shim `client-*`) are
 * excluded: their rows live in the market's own include subtree, and a
 * permanent patch row targeting them would be a boot-time orphan.
 */
export function rowIdsForPackage(host: PatchHost, profileDirectory: string, packageName: string): string[] {
  const ids = new Set<string>()
  const packageDir = join(profileDirectory, 'node_modules', packageName)
  // ONLY the rows this package inserts (#147). A bundle patch also carries
  // rows that merely reconfigure OTHER plugins — dsh-vision-router tunes the
  // official `attachment-local` row — and writing `disabled: true` onto
  // those took down attachments and the DeepSeek model along with it.
  try {
    for (const id of bundlePatchInsertedIds(packageDir)) ids.add(id)
  } catch { /* package not installed — loader side may still know it */ }
  // The conventional location too: a package may ship cordis.patch.yml at
  // its root without declaring dsh.bundle.patch (the loader probes it too).
  // Same parser, deliberately: this used to be a second hand-rolled scan
  // that closed the insert block only on `id:` lines, so `- disable:` with
  // nested ids under it claimed the neighbour's rows — #147 all over again
  // on the path #147 did not touch.
  try {
    for (const id of parsePatchRows(readFileSync(join(packageDir, 'cordis.patch.yml'), 'utf8')).insertedIds) {
      ids.add(id)
    }
  } catch { /* no conventional patch — nothing more to add */ }
  const prefix = includePrefix(host)
  for (const entry of host.loader.entries()) {
    if (entry.options?.name !== packageName) continue
    let id = loaderEntryId(entry)
    if (id === '') continue
    if (prefix !== '' && id.startsWith(prefix)) id = id.slice(prefix.length)
    if (/^(?:mkt-|client-)/u.test(id)) continue
    ids.add(id)
  }
  return [...ids]
}

/**
 * Top-level patch rows that DISABLE another plugin: a row carrying both an
 * `id` and `disabled: true`. Rows nested under an `insert:` block are separate
 * array elements shaped `{ insert: [...] }`, so anything here is by definition
 * a sibling row targeting a plugin this package does not own.
 */
function foreignDisableIds(rows: unknown[]): string[] {
  const ids: string[] = []
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const record = row as Record<string, unknown>
    const id = record.id
    if (typeof id === 'string' && record.disabled === true && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * Top-level patch rows that add an `inject:` requirement to another plugin.
 *
 * Same shape rule as foreignDisableIds: anything at the top level with an id
 * is a statement about a plugin this package does not own. An `inject` there
 * makes that foreign row depend on a service — usually one this bundle
 * provides — so switching this package off while leaving its patch in the
 * stack strands the row: #938's billion-context adds
 * `inject: [biliBasicCompactionPolicy]` to the four official agent presets,
 * and a row-level disable left them unable to activate.
 */
function foreignInjectIds(rows: unknown[]): string[] {
  const ids: string[] = []
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const record = row as Record<string, unknown>
    const id = record.id
    if (typeof id === 'string' && record.inject !== undefined && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * The ids of OTHER plugins a package's bundle patch rewires — top-level rows
 * that either `disabled: true` a plugin it does not own, or add an `inject:`
 * requirement to one.
 *
 * Both are the marker of a bundle whose toggle-off can brick the boot while
 * its patch keeps applying (#224, #938):
 *  - dsh-postgres-backends disables session-persistence-jsonl, so once the
 *    market also disables the postgres backends nothing provides
 *    sessionPersistence;
 *  - billion-context adds `inject: [biliBasicCompactionPolicy]` to the four
 *    official agent presets, so disabling only its own row leaves the presets
 *    waiting for a service that no longer exists — every preset disappears.
 *
 * A bundle that merely RECONFIGURES a neighbour is deliberately NOT counted:
 * the e2e fixture-cross tweaks dshm-fixture-b's config, and #147 requires
 * disabling it to leave that neighbour live — dropping such a bundle from the
 * stack broke its re-enable. Config-only side effects stay on the normal #147
 * path. Removing the bundle still neutralizes any config side effects it
 * carries, since its whole patch stops applying.
 *
 * Reads both patch sources like rowIdsForPackage — the declared
 * dsh.bundle.patch (one file or a LIST of them, #792) and the conventional
 * root cordis.patch.yml — so either form is detected, and every declared file
 * is attributed.
 */
export function carrierRowIds(profileDirectory: string, packageName: string): string[] {
  const packageDir = join(profileDirectory, 'node_modules', packageName)
  const rows = new Set<string>()
  const collectFromFile = (patchPath: string): void => {
    const parsed = parsePatchFile(patchPath)
    if (parsed === null) return
    for (const id of foreignDisableIds(parsed)) rows.add(id)
    for (const id of foreignInjectIds(parsed)) rows.add(id)
  }
  for (const file of declaredBundlePatchFiles(packageDir)) collectFromFile(file)
  collectFromFile(join(packageDir, 'cordis.patch.yml'))
  return [...rows]
}

/**
 * The ids a package's bundle patch touches WITHOUT inserting them itself.
 *
 * `insert:` rows are the package's own — that split is what `rowIdsForPackage`
 * relies on (#147: a bundle patch also carries rows that merely reconfigure
 * other plugins, and writing `disabled: true` onto those took down the
 * neighbour). Every other row is a statement about a DIFFERENT plugin.
 *
 * It answers one question for the toggle route (#696 B): may this bundle leave
 * `dsh.profile.bundles` when the user turns it off? Leaving takes its whole
 * patch with it, which is exactly right when the patch speaks only for itself
 * and wrong when it configures a neighbour — the shape #147 and the
 * fixture-cross e2e exist to protect, where the neighbour must keep running
 * and the bundle must keep re-enabling.
 *
 * Reads both patch sources like carrierRowIds: the declared
 * `dsh.bundle.patch` (one file or a LIST, #792) and the conventional root
 * cordis.patch.yml. Ownership is judged per file, because a package may ship
 * both and only the file's own `insert:` block says which ids it brings in.
 */
export function foreignRowIds(profileDirectory: string, packageName: string): string[] {
  const packageDir = join(profileDirectory, 'node_modules', packageName)
  const foreign = new Set<string>()
  const collect = (text: string): void => {
    const rows = parsePatchText(text)
    if (rows === null) return
    const own = new Set(parsePatchRows(text).insertedIds)
    for (const row of rows) {
      if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
      const id = (row as { id?: unknown }).id
      if (typeof id === 'string' && id !== '' && !own.has(id)) foreign.add(id)
    }
  }
  const readPatch = (patchPath: string): void => {
    try {
      collect(readFileSync(patchPath, 'utf8'))
    } catch { /* no such patch — nothing attributed to it */ }
  }
  for (const file of declaredBundlePatchFiles(packageDir)) readPatch(file)
  readPatch(join(packageDir, 'cordis.patch.yml'))
  return [...foreign]
}

/**
 * Per-package patch-layer flags for the installed list: names whose rows the
 * user patch layer disables / force-enables. These cover toggles made
 * OUTSIDE the market (hand-edited cordis.patch.yml, dsh-web-plugin-manager,
 * the dsh CLI), which the market's own state.json never sees.
 */
export function packagePatchFlags(
  host: PatchHost,
  profileDirectory: string,
  names: readonly string[],
  state: PatchState,
): { disabled: string[]; forced: string[] } {
  const disabled: string[] = []
  const forced: string[] = []
  if (state.disables.length === 0 && state.forced.length === 0) return { disabled, forced }
  const disabledIds = new Set(state.disables)
  const forcedIds = new Set(state.forced)
  for (const name of names) {
    const rows = rowIdsForPackage(host, profileDirectory, name)
    if (!rows.some(id => disabledIds.has(id) || forcedIds.has(id))) continue
    // Rows the package's own layer already ships off say nothing about what
    // the user decided (#876): `dsh-mnemon` ships four strategy rows as
    // opt-in, its user patch layer repeats one of them, and the package was
    // reported as 「已停用 / 重启后保持关闭」 while it was running. Only the
    // user's decisions ABOVE the bundle's own default count.
    const optOut = new Set(bundleOptOutRowIds(join(profileDirectory, 'node_modules', name)))
    const decidedByUser = (id: string): boolean => !optOut.has(id)
    // A row that names a module other than this id's does nothing in the
    // host, so it is not a decision about this package (#1113): the shape a
    // package rename leaves behind.
    const applies = (id: string): boolean => rowFlagApplies(state, id, composedRowName(host, id))
    // A package counts as off only when nothing of it is left running: a
    // multi-component plugin with some components switched off is still on
    // (#1150). One disabled row used to flip the whole package, which kept
    // it out of 「全部更新」.
    // Rows that name another module do not count either way (#1113).
    const decidedRows = rows.filter(id => decidedByUser(id) && applies(id))
    if (decidedRows.length > 0 && decidedRows.every(id => disabledIds.has(id))) disabled.push(name)
    if (rows.some(id => decidedByUser(id) && applies(id) && forcedIds.has(id))) forced.push(name)
  }
  return { disabled, forced }
}

/** Serialize patch-file writes: concurrent toggles must not interleave. */
let writeQueue: Promise<unknown> = Promise.resolve()
function queuedWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(fn, fn)
  writeQueue = run.then(() => undefined, () => undefined)
  return run
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

const MARKET_ROW_MARKER = '# dsh-market'
const COMPONENT_MODULE_RE = /^@?[A-Za-z0-9_.~-]+(?:\/[A-Za-z0-9_.~-]+)*$/u

/** Named switch rows can point at an export inside their owning package
 * (#1242). Keep the full module identity for the host's exact-name match;
 * cleanup may own the package, but not a similarly prefixed package. */
function isNamedSwitchModule(name: string, owner: string | null): boolean {
  const packageName = NPM_NAME_RE.test(name) ? name : packageOfEntryName(name)
  return COMPONENT_MODULE_RE.test(name) && packageName !== null && NPM_NAME_RE.test(packageName)
    && (owner === null || name === owner || packageName === owner)
}

function moduleNameLine(name: string): string {
  return `  name: '${name}' ${MARKET_ROW_MARKER}`
}

function rowBlock(rowId: string, disabled: boolean, name: string | null = null): string {
  const block = `- id: ${rowId}\n  disabled: ${disabled ? 'true' : 'false'}\n`
  return name === null ? block : block + moduleNameLine(name) + '\n'
}

/**
 * Rewrite standalone id/flag rows while preserving the surrounding file.
 * Also accept the module name market adds to its own rows (#1196). Any
 * other key makes the entry a user configuration to preserve (#821).
 */
function rewriteRowBlocks(
  text: string,
  rowId: string,
  disabled: 'true' | 'false' | 'any',
  replace: (block: string, name: string | null) => string,
  expected: string | null = null,
  owner: string | null = expected,
  componentsOnly = false,
): string {
  const id = escapeRegExp(rowId)
  const idLine = new RegExp(`^- id: (?:${id}|'${id}'|"${id}")[ \t]*$`, 'u')
  const lines = text.match(/[^\n]*(?:\n|$)/gu)?.filter(Boolean) ?? []
  const offsets: number[] = [0]
  for (const line of lines) offsets.push(offsets[offsets.length - 1]! + line.length)
  let result = '', copied = 0
  for (let index = 0; index < lines.length; index += 1) {
    if (!idLine.test(lines[index]!.replace(/\r?\n$/u, ''))) continue
    const flagIndex = nextPatchContentLine(lines, index + 1)
    const flag = /^ {2}disabled: (true|false)(?:[ \t]+# dsh-market package-switch (\S+))?[ \t]*(?:\r?\n)?$/u.exec(lines[flagIndex] ?? '')
    if (flag === null || (disabled !== 'any' && flag[1] !== disabled)) continue
    const componentOwner = flag[2]
    if (componentsOnly && componentOwner === undefined) continue
    if (componentOwner !== undefined && componentOwner !== owner) continue
    let lastKey = flagIndex
    let name: string | null = null
    let following = nextPatchContentLine(lines, lastKey + 1)
    const marker = /^ {2}name: (['"])([^'"]+)\1[ \t]+# dsh-market[ \t]*(?:\r?\n)?$/u.exec(lines[following] ?? '')
    if (marker !== null) {
      name = marker[2]!
      const validName = componentOwner === undefined
        ? isNamedSwitchModule(name, owner) : COMPONENT_MODULE_RE.test(name)
      if (!validName || !rowApplies(name, expected)) continue
      lastKey = following
      following = nextPatchContentLine(lines, lastKey + 1)
    }
    if (/^[ \t]/u.test(lines[following] ?? '')) continue
    const start = offsets[index]!, end = offsets[lastKey + 1]!
    result += text.slice(copied, start) + replace(text.slice(start, end), name)
    copied = end
    index = lastKey
  }
  return result + text.slice(copied)
}

interface ComponentSwitchPatch {
  before: string
  resumed: string
  rows: ReadonlyMap<string, string | null>
  suspended: boolean
  customized: boolean
  keepOff: ReadonlySet<string>
  ownOff: ReadonlySet<string>
  legacyAllOff: boolean
}

function componentChoices(text: string, rows: ReadonlyMap<string, string | null>): Map<string, boolean | 'expression'> | null {
  const parsed = parsePatchText(withPlaceholderRestored(text))
  if (parsed === null) return null
  const choices = new Map<string, boolean | 'expression'>()
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue
    const insert = (item as { insert?: unknown }).insert
    for (const row of Array.isArray(insert) ? insert as unknown[] : [item]) {
      if (row === null || typeof row !== 'object') continue
      const { id, name, disabled } = row as { id?: unknown; name?: unknown; disabled?: unknown }
      const rowId = normalizeRowId(id)
      if (!rows.has(rowId) || !rowApplies(name, rows.get(rowId) ?? null)) continue
      if (typeof disabled === 'boolean') choices.set(rowId, disabled)
      else if (disabled !== null && typeof disabled === 'object' && '__jsExpr' in disabled) choices.set(rowId, 'expression')
    }
  }
  return choices
}

/**
 * View the user's component choices without the temporary package-wide
 * disable overrides. A named override the official page changed to false
 * is a new choice, so only the still-disabled market overrides are removed.
 */
export function readComponentSwitchPatch(
  patchPath: string,
  packageName: string,
  rows: ReadonlyMap<string, string | null>,
  bundleDecides: ReadonlySet<string>,
): ComponentSwitchPatch | null {
  let before = ''
  try {
    before = readPatchText(patchPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
  }
  let resumed = before
  for (const [id, expected] of rows) {
    resumed = rewriteRowBlocks(resumed, id, 'true', () => '', expected, packageName, true)
  }
  const choices = componentChoices(resumed, rows)
  if (choices === null) return null
  const keepOff = new Set<string>()
  const ownOff = new Set<string>()
  for (const id of rows.keys()) {
    const choice = choices.get(id)
    if (choice === true) ownOff.add(id)
    if (choice === true || choice === 'expression' || (choice !== false && bundleDecides.has(id))) keepOff.add(id)
  }
  const customized = [...choices].some(([id, choice]) => choice !== true || !bundleDecides.has(id))
  const suspended = before !== resumed
  // Only the old switch's standalone flags are ambiguous. If any exact
  // user row still holds a component off without them, preserve that choice.
  let legacyAllOff = false
  if (!suspended && ownOff.size === rows.size) {
    let legacyCleared = resumed
    for (const [id, expected] of rows) {
      legacyCleared = rewriteRowBlocks(legacyCleared, id, 'true', () => '', expected, packageName)
    }
    const remaining = componentChoices(legacyCleared, rows)
    legacyAllOff = remaining !== null && ![...remaining.values()].includes(true)
  }
  return { before, resumed, rows, suspended, customized, keepOff, ownOff, legacyAllOff }
}

interface ComponentPatchChange {
  before: string | null
  after: string
}

type PatchWrite = { ok: boolean; reason: string | null }

const PATCH_CHANGED = { ok: false, reason: '组件配置刚刚发生变化。请检查设置后重试 / The component settings changed. Check them and retry.' }

function readComponentPatchFile(patchPath: string): string | null {
  try {
    return readFileSync(patchPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  }
}

/** Preserve the original YAML even when the write fails partway through. */
function replaceComponentPatch(patchPath: string, expected: string | null, contents: string | null): PatchWrite {
  let temporary: string | undefined
  try {
    if (readComponentPatchFile(patchPath) !== expected) return PATCH_CHANGED
    const existing = lstatSync(patchPath, { throwIfNoEntry: false })
    const target = existing === undefined ? patchPath : realpathSync(patchPath)
    if (existing !== undefined) accessSync(target, constants.W_OK)
    if (contents === null) {
      // Only a regular file created by this switch can be removed on rollback.
      if (existing?.isFile() !== true) return PATCH_CHANGED
      unlinkSync(patchPath)
    } else {
      temporary = target + '.dsh-market-' + randomUUID()
      const mode = existing === undefined ? 0o666 : statSync(target).mode & 0o777
      writeFileSync(temporary, contents, { flag: 'wx', mode })
      if (readComponentPatchFile(patchPath) !== expected
        || (existing !== undefined && realpathSync(patchPath) !== target)) return PATCH_CHANGED
      renameSync(temporary, target)
      temporary = undefined
    }
    return { ok: true, reason: null }
  } catch (error) {
    return patchWriteError(error)
  } finally {
    if (temporary !== undefined) {
      try { unlinkSync(temporary) } catch { /* retain the original write result */ }
    }
  }
}

/** Roll back only an unchanged file this switch wrote. */
export function rollbackComponentSwitchPatch(patchPath: string, change: ComponentPatchChange): PatchWrite {
  return replaceComponentPatch(patchPath, change.after, change.before)
}

/** Only the switch's own overrides are written or removed. Keep the user's
 * component flags and accompanying configuration in the file verbatim. */
export function writeComponentSwitchPatch(
  patchPath: string,
  packageName: string,
  patch: ComponentSwitchPatch,
  enabled: boolean,
  checkActive?: () => void,
): Promise<PatchWrite & { change?: ComponentPatchChange }> {
  return queuedWrite(async () => {
    checkActive?.()
    return commitComponentSwitchPatch(patchPath, packageName, patch, enabled)
  })
}

/** The OFF transaction calls this while holding the host profile lock. */
export function commitComponentSwitchPatch(
  patchPath: string,
  packageName: string,
  patch: ComponentSwitchPatch,
  enabled: boolean,
): PatchWrite & { change?: ComponentPatchChange } {
  let latest: string | null
  try {
    latest = readComponentPatchFile(patchPath)
  } catch {
    return { ok: false, reason: '无法读取组件配置 / could not read the component settings' }
  }
  if (withoutPatchBom(latest ?? '') !== patch.before) return PATCH_CHANGED
  let change: ComponentPatchChange | undefined
  const publish = (file: string, content: string): PatchWrite => {
    if (latest === content) return { ok: true, reason: null }
    const result = replaceComponentPatch(file, latest, content)
    if (result.ok) change = { before: latest, after: content }
    return result
  }
  if (enabled) {
    return patch.suspended
      ? publish(patchPath, withPlaceholderRestored(patch.resumed))
      : { ok: true, reason: null }
  }
  const overrides: string[] = []
  const alreadyOff = patch.ownOff.size === patch.rows.size
  for (const [id, name] of patch.rows) {
    // A carrier can still affect other packages when all its entries are
    // off. Record the package-level switch without changing that flag.
    if (patch.ownOff.has(id) && (!alreadyOff || overrides.length > 0)) continue
    if (!ROW_ID_RE.test(id)) {
      return { ok: false, reason: '组件编号无法写入。请在官方插件页停用 / A component ID could not be saved. Turn it off on the DSH Plugins page.' }
    }
    const marker = MARKET_ROW_MARKER + ' package-switch ' + packageName
    const qualifiedName = name !== null && COMPONENT_MODULE_RE.test(name) ? moduleNameLine(name) + '\n' : ''
    overrides.push('- id: ' + id + '\n  disabled: true ' + marker + '\n' + qualifiedName)
  }
  const result = appendPatchEntry(patchPath, overrides.join(''), patch.resumed, publish)
  return change === undefined ? result : { ...result, change }
}

/**
 * What the patch file finally says about one row: the flag of its last
 * `- id: X` entry that carries one, rows with more keys included. Later
 * entries override earlier ones.
 */
/**
 * The row's own flag as the HOST will compose it, from a real YAML parse.
 *
 * The line scanner is deliberately conservative, so it is blind to spellings
 * it was not written for — flow style `- { id: x, disabled: true }`, `disabled`
 * above `id`, `True`, a comment on the id line (#1112). The host parses the
 * file and applies entries in order, the last one winning, so this is both the
 * reading the user means and the one that decides.
 *
 * @returns 'true'/'false' from the last entry naming the row, or null when the
 *   text cannot be read as DSH's patch dialect — the caller then keeps the line
 *   scanner's answer rather than guessing.
 */
function composedRowFlag(text: string, rowId: string, expected: string | null = null): 'true' | 'false' | null {
  let rows: unknown[] | null
  try {
    rows = parsePatchText(text)
  } catch {
    return null
  }
  if (rows === null) return null
  let flag: 'true' | 'false' | null = null
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const entry = row as { id?: unknown; disabled?: unknown; name?: unknown }
    if (normalizeRowId(entry.id) !== rowId) continue
    // A row naming another module never reaches this id's entry (#1113).
    if (!rowApplies(entry.name, expected)) continue
    // An `!!js` expression arrives as a function (or a tag object): it decides
    // by itself, and flattening it here would freeze one host's answer.
    if (entry.disabled === true) flag = 'true'
    else if (entry.disabled === false) flag = 'false'
  }
  return flag
}

function lastRowFlag(text: string, rowId: string, expected: string | null = null): 'true' | 'false' | null {
  const id = escapeRegExp(rowId)
  const idLine = new RegExp(`^- id: (?:${id}|'${id}'|"${id}")\\s*$`, 'u')
  const lines = text.split(/\r?\n/u)
  let flag: 'true' | 'false' | null = null
  for (let index = 0; index < lines.length; index += 1) {
    if (!idLine.test(lines[index] ?? '')) continue
    const named = entryKeyValue(lines, index + 1, 'name')
    const name = named === null ? null : named.replace(/^(['"])(.*)\1$/u, '$2')
    if (!rowApplies(name, expected)) continue
    const value = entryKeyValue(lines, index + 1, 'disabled')
    if (value === 'true' || value === 'false') flag = value
  }
  return flag
}

/**
 * Append one top-level patch entry, refusing when the file is not a valid
 * entry list. The refusal is the point: a malformed patch layer (the
 * `[]` + items mistake, or any broken YAML) must never be made worse —
 * the market reports it and keeps its own live/state.json toggle instead.
 */
/**
 * Write the patch file, or say in the user's words why it could not be
 * written (kettly1260's family of reports, and #582's read-only case): a bare
 * `EACCES: permission denied, open '…'` reaching the UI tells a user nothing
 * they can act on, while the plugin's actual state has already changed.
 */
/**
 * The user patch as text, without a leading UTF-8 BOM.
 *
 * Windows Notepad saves UTF-8 with one, and `readFileSync` keeps it. js-yaml
 * and the host strip it, so the host saw the first row while every
 * `^`-anchored scan here missed it: a first `- id:` read as absent, and a
 * first `[]` was not recognised as the placeholder, so a toggle appended
 * after it and wrote a second top-level node. The market's own writes drop
 * the BOM from then on. Throws like `readFileSync` when the file is missing.
 */
function withoutPatchBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

function readPatchText(patchPath: string): string {
  return withoutPatchBom(readFileSync(patchPath, 'utf8'))
}

function writePatchFile(patchPath: string, contents: string): PatchWrite {
  try {
    writeFileSync(patchPath, contents)
    return { ok: true, reason: null }
  } catch (error) {
    return patchWriteError(error)
  }
}

function patchWriteError(error: unknown): PatchWrite {
  const code = error !== null && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : ''
  const readOnly = code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
  const detail = readOnly
    ? '文件不可写。解除只读或检查权限后重试'
    : code === 'ENOSPC'
      ? '磁盘空间不足。腾出空间后重试'
      : error instanceof Error ? error.message : String(error)
  return {
    ok: false,
    reason: '补丁层文件写不进去：' + detail + ' / the patch file could not be written: ' + (readOnly ? 'it is read-only. Check permissions and retry.' : code === 'ENOSPC' ? 'free up disk space and retry.' : detail),
  }
}

function appendPatchEntry(patchPath: string, block: string, text: string, publish = writePatchFile): PatchWrite {
  const core = text.trim()
  if (core === '') {
    return publish(patchPath, block)
  }
  // The dsh profile template ships an empty `[]` placeholder (a valid
  // empty list). Appending after it would create TWO top-level elements in
  // one document — the exact YAML error a hand-edit runs into. Comment the
  // placeholder out (keeping the template header) and append the entry.
  const withoutComments = text.replace(/^[ \t]*#.*$/gmu, '').trim()
  // Comments only (the user dropped the placeholder): append after them.
  if (withoutComments === '') {
    const next = text.endsWith('\n') ? text : `${text}\n`
    return publish(patchPath, `${next}${block}`)
  }
  if (withoutComments === '[]' || withoutComments === '[ ]') {
    const commented = text.replace(/^[ \t]*\[[ \t]*\][ \t]*(?:#.*)?(?:\r?\n|$)/mu, '# []\n')
    const next = commented.endsWith('\n') ? commented : `${commented}\n`
    return publish(patchPath, `${next}${block}`)
  }
  // A top-level flow LIST (other than the placeholder above) cannot be
  // appended to: `- id: X` after `[1, 2]` would create two top-level
  // elements in one document. Block items whose VALUE is flow style (e.g.
  // `- config: [1, 2]`) are fine — their last line starts with `- `.
  const lastContentLine = text.split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
    .pop() ?? ''
  if (/^[[{]/u.test(lastContentLine)) {
    return {
      ok: false,
      reason: '补丁层以顶层流式结构结尾,不支持自动追加;请先整理为条目列表 / the patch layer ends in a top-level flow structure; refusing to append — tidy the file into an entry list first',
    }
  }
  // The dsh entry-list dialect decides: anything that does not parse as a
  // top-level array is left untouched (appending would deepen the break).
  if (parsePatchText(text) === null) {
    return {
      ok: false,
      reason: '补丁层不是合法的条目数组,已拒绝追加以免破坏;请先修正 YAML / the patch layer is not a valid entry list; refused to append — fix the YAML first',
    }
  }
  const next = text.endsWith('\n') ? text : `${text}\n`
  return publish(patchPath, `${next}${block}`)
}

/**
 * Disable one row: `- id: X` + `disabled: true` (idempotent).
 *
 * A force-enable block already there is flipped in place rather than
 * followed by a second block (#821): the pair cancelled out by order alone,
 * and an uninstall that cleared one of them left the other behind to switch
 * a later reinstall off. Duplicates an older version left are folded into
 * the one block at the same time.
 */
export function disableRow(
  patchPath: string,
  rowId: string,
  options: { expectedName?: string | null; recordModuleName?: boolean; packageName?: string; checkActive?: () => void } = {},
): Promise<{ ok: boolean; reason: string | null }> {
  const expected = options.expectedName ?? null
  const name = options.recordModuleName === true && expected !== null
    && isNamedSwitchModule(expected, options.packageName ?? expected) ? expected : null
  return queuedWrite(async () => {
    options.checkActive?.()
    if (!ROW_ID_RE.test(rowId)) {
      return { ok: false, reason: `行 id 含特殊字符,不支持写入补丁层 / row id ${rowId} cannot be written to the patch layer` }
    }
    const text = (() => {
      try { return readPatchText(patchPath) } catch { return '' }
    })()
    let kept = false
    const next = rewriteRowBlocks(text, rowId, 'any', (block, recordedName) => {
      if (kept) return ''
      kept = true
      const flipped = block.replace(/^ {2}disabled: false(?=[ \t]*(?:\r?\n|$))/mu, '  disabled: true')
      if (recordedName !== null || name === null) return flipped
      const eol = block.includes('\r\n') ? '\r\n' : '\n'
      return (flipped.endsWith('\n') ? flipped : flipped + eol) + moduleNameLine(name) + eol
    }, expected, options.packageName ?? expected)
    if (next !== text) {
      // A longer entry for the row further down still has the last word.
      const result = lastRowFlag(next, rowId, expected) === 'true'
        ? writePatchFile(patchPath, next)
        : appendPatchEntry(patchPath, rowBlock(rowId, true, name), next)
      if (!result.ok) return result
      logEvent('info', 'patch', `disabled row ${rowId} in ${patchPath}`)
      return { ok: true, reason: null }
    }
    // A row whose `name` is not this entry's owns nothing here: counting it
    // as already-disabled would answer "off" and change nothing, leaving the
    // plugin running (#1113).
    const state = readUserPatchState(patchPath, id => id === rowId ? expected ?? options.packageName ?? null : null)
    if (state.disables.includes(rowId)) return { ok: true, reason: null }
    const result = appendPatchEntry(patchPath, rowBlock(rowId, true, name), text)
    if (result.ok) logEvent('info', 'patch', `disabled row ${rowId} in ${patchPath}`)
    return result
  })
}

/**
 * Plan only package-wide switches for a preset without writing the user patch.
 * The bundle membership change is derived from the saved and current disable
 * lists by presets.ts. Preserve component choices and unrelated configuration.
 */
export function planPresetSwitchPatch(
  text: string,
  packageName: string,
  rows: ReadonlyMap<string, string>,
  enabled: boolean,
): { ok: true; text: string } | { ok: false; reason: string } {
  if (rows.size === 0) return { ok: true, text }
  const original = withoutPatchBom(text)
  let resumed = original
  for (const [id, name] of rows) {
    if (!ROW_ID_RE.test(id) || !isNamedSwitchModule(name, packageName) || isProtectedModule(name)) {
      return { ok: false, reason: 'unsupported package switch row / 不支持的插件开关条目' }
    }
    resumed = rewriteRowBlocks(resumed, id, 'true', () => '', name, packageName, true)
  }
  const choices = componentChoices(resumed, rows)
  if (choices === null) return { ok: false, reason: 'invalid user patch / 用户补丁格式无效' }
  // A package that is absent from the stack and recorded disabled may have
  // been switched off by a version that wrote unmarked standalone flags.
  // Remove those only when every owned row was off, and only if no explicit
  // longer user entry still holds a row off (same legacy gate as live switch).
  if (enabled && resumed === original && [...rows.keys()].every(id => choices!.get(id) === true)) {
    let legacyCleared = resumed
    for (const [id, name] of rows) {
      legacyCleared = rewriteRowBlocks(legacyCleared, id, 'true', () => '', name, packageName)
    }
    const remaining = componentChoices(legacyCleared, rows)
    if (remaining !== null && ![...remaining.values()].includes(true)) resumed = legacyCleared
  }
  if (enabled) {
    const remaining = componentChoices(resumed, rows)
    if (remaining === null || [...rows.keys()].every(id => remaining.get(id) === true)) {
      return { ok: false, reason: 'all components are explicitly disabled; enable them on the Plugins page first / 所有组件已明确停用，请先在插件页启用' }
    }
    return { ok: true, text: resumed === original ? text : withPlaceholderRestored(resumed) }
  }
  const marker = MARKET_ROW_MARKER + ' package-switch ' + packageName
  let planned = resumed
  // Off is represented in both durable layers. The marker lets a subsequent
  // preset restore the component's own flags without changing its defaults.
  for (const [id, name] of rows) {
    if (choices.get(id) === true) continue
    const block = '- id: ' + id + '\n  disabled: true ' + marker + '\n' + moduleNameLine(name) + '\n'
    const result = appendPatchEntry('', block, planned, (_path, contents) => {
      planned = contents
      return { ok: true, reason: null }
    })
    if (!result.ok) return { ok: false, reason: result.reason ?? 'invalid user patch' }
  }
  return { ok: true, text: planned === original ? text : withPlaceholderRestored(planned) }
}

/** Publish the exact offline plan, using the regular switch's checked,
 * permission-preserving atomic writer. */
export function publishPresetSwitchPatch(path: string, before: string | null, after: string): PatchWrite {
  return replaceComponentPatch(path, before, after)
}

/**
 * Whether the user patch already carries an applicable entry for `rowId` whose
 * effective disabled state in this file is not `true` or an expression (#1370).
 *
 * Distinct from `composedRowFlag`: an active config entry (`- id: X / name: X
 * / config: ...` with no `disabled` key) has `composedRowFlag === null`, the
 * same return value as "row absent from this file". Appending `- id: X /
 * disabled: false` after it creates a duplicate `- id` entry without `name`,
 * hijacking `dsh-config-editor`'s `findLastIndex` and marking the row as a
 * user force-enable in `readUserPatchState().forced`.
 */
function hasUnblockedRowEntry(text: string, rowId: string, expected: string | null): boolean {
  const parsed = parsePatchText(text)
  if (parsed === null) return false
  let present = false
  let lastDisabled: boolean | 'expression' | undefined
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue
    const insert = (item as { insert?: unknown }).insert
    for (const row of Array.isArray(insert) ? insert as unknown[] : [item]) {
      if (row === null || typeof row !== 'object') continue
      const { id, name, disabled } = row as { id?: unknown; name?: unknown; disabled?: unknown }
      if (normalizeRowId(id) !== rowId || !rowApplies(name, expected)) continue
      present = true
      if (typeof disabled === 'boolean') lastDisabled = disabled
      else if (disabled !== null && typeof disabled === 'object' && '__jsExpr' in disabled) lastDisabled = 'expression'
    }
  }
  return present && lastDisabled !== true && lastDisabled !== 'expression'
}

/** Enable one row: remove its `disabled: true` blocks; force-enable with
 * `disabled: false` when a lower layer (bundle/home patch) holds it down, or
 * when a longer entry of the row still says `disabled: true` (#1099): that
 * entry is never cut up (#821), so it can only be overridden from below.
 *
 * `cleanOnly` is that cleanup and nothing else: remove a block the market
 * itself left on a row, never write a new one (#1110). An opt-in row of a
 * bundle and a row whose `disabled` is an expression are off by design, and
 * appending `disabled: false` above them force-opens a row that should stay
 * closed — the host composes later entries last, so the append wins. */
export function enableRow(
  patchPath: string,
  rowId: string,
  options: { cleanOnly?: boolean; expectedName?: string | null; packageName?: string; checkActive?: () => void } = {},
): Promise<{ ok: boolean; reason: string | null; removedMarketName?: string }> {
  const cleanOnly = options.cleanOnly === true
  const expected = options.expectedName ?? null
  return queuedWrite(async () => {
    options.checkActive?.()
    if (!ROW_ID_RE.test(rowId)) {
      return { ok: false, reason: `行 id 含特殊字符,不支持写入补丁层 / row id ${rowId} cannot be written to the patch layer` }
    }
    const state = readUserPatchState(patchPath, id => id === rowId ? expected ?? options.packageName ?? null : null)
    const text = (() => {
      try { return readPatchText(patchPath) } catch { return '' }
    })()
    let removedMarketName: string | undefined
    const next = rewriteRowBlocks(text, rowId, 'true', (_block, name) => {
      if (name !== null) removedMarketName = name
      return ''
    }, expected, options.packageName ?? expected)
    if (next !== text) {
      // A longer entry for the row may still have the last word — and so may a
      // spelling the line scanner cannot see (#1112). Ask the parser the host
      // uses; when the file is not readable as its dialect, fall back to the
      // scanner.
      const target = expected ?? removedMarketName ?? options.packageName ?? null
      const stillOff = composedRowFlag(next, rowId, target) ?? lastRowFlag(next, rowId, target)
      const written = !cleanOnly && stillOff === 'true'
        ? appendPatchEntry(patchPath, rowBlock(rowId, false, removedMarketName ?? null), next)
        : writePatchFile(patchPath, withPlaceholderRestored(next))
      if (!written.ok) return written
      logEvent('info', 'patch', `${cleanOnly ? 'cleared the block on' : 'enabled'} row ${rowId} in ${patchPath}`)
      return removedMarketName === undefined
        ? { ok: true, reason: null }
        : { ok: true, reason: null, removedMarketName }
    }
    // Nothing of the market's own to clean: the row's default stands.
    if (cleanOnly) return { ok: true, reason: null }
    if (state.forced.includes(rowId)) return { ok: true, reason: null }
    const target = expected ?? options.packageName ?? null
    if (hasUnblockedRowEntry(text, rowId, target)) return { ok: true, reason: null }
    const result = appendPatchEntry(patchPath, rowBlock(rowId, false), text)
    if (result.ok) logEvent('info', 'patch', `force-enabled row ${rowId} in ${patchPath}`)
    return result
  })
}

/**
 * Put the empty-list placeholder back when nothing else is left.
 *
 * Appending the first row comments the template's `[]` out (see
 * appendPatchEntry), so removing the LAST row leaves a file of pure
 * comments. That is not a top-level array, and dsh refuses to boot the
 * profile at all — "must be a top-level YAML array of loader patch
 * entries". Disable a plugin, enable it again, and the profile is bricked.
 */
function withPlaceholderRestored(text: string): string {
  if (text.replace(/^[ \t]*#.*$/gmu, '').trim() !== '') return text
  const uncommented = text.replace(/^[ \t]*#[ \t]*\[[ \t]*\][ \t]*(?:\r?\n|$)/mu, '[]\n')
  if (uncommented !== text) return uncommented
  // No commented placeholder to revive (hand-written file): add one.
  return text === '' || text.endsWith('\n') ? `${text}[]\n` : `${text}\n[]\n`
}

/** Remove every disable/force block the market (or the user) wrote for a
 * row — the uninstall cleanup, so a removed plugin leaves no orphan rows. */
export function removeRowBlocks(patchPath: string, rowIds: readonly string[], packageName: string | null = null): { ok: boolean; reason: string | null } {
  let text = ''
  try {
    text = readPatchText(patchPath)
  } catch { return { ok: true, reason: null } } // no file, nothing to remove
  let next = text
  for (const rowId of rowIds) next = rewriteRowBlocks(next, rowId, 'any', () => '', null, packageName)
  if (next === text) return { ok: true, reason: null }
  const written = writePatchFile(patchPath, withPlaceholderRestored(next))
  if (written.ok) logEvent('info', 'patch', `removed patch rows for ${rowIds.join(', ')}`)
  return written
}
