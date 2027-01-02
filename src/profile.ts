/**
 * Profile filesystem reads — everything the market learns from a dsh
 * profile directory (manifest, lockfile, installed package trees). Pure
 * functions of the directory contents; no processes, no network.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { JSON_SCHEMA, load } from 'js-yaml'
import { writeFileAtomicSync } from './atomic-write.ts'
import { findDshInstallDir } from './dsh-install.ts'
import { resolveDshHome } from './home-paths.ts'
import { catalogRepoKey, githubRemoteIdentities, githubRepoIdentities, githubRepoIdentity, hostedRepoKey, isGenerationLink, isGitHostedSpec, lookupRepoFromUrl, parseGitHubRemote, repoOfTarget } from './sources.ts'

/**
 * Whether a profile name follows DSH's own directory-name contract.
 *
 * Keep this aligned with `@deepseek-ai/dsh-app-boot`'s
 * `resolveProfileDir`: dots, spaces, and Unicode are ordinary name
 * characters; only empty, traversal-shaped, launcher-owned, or
 * separator-bearing names are refused.
 */
export function isDshProfileName(profile: string): boolean {
  return profile !== ''
    && profile !== '.'
    && profile !== '..'
    && profile !== 'node_modules'
    && !profile.includes('/')
    && !profile.includes('\\')
    && !profile.includes('\0')
}

/**
 * Resolve a profile name to its directory under DSH_HOME (default ~/.dsh).
 * An explicit directory is used by hosts, such as DSH Desktop, that own the
 * active profile location rather than deriving it from process environment.
 */
export function profileDir(profile: string, explicitDir?: string): string {
  if (explicitDir !== undefined) return explicitDir
  if (!isDshProfileName(profile)) throw new Error(`dsh-market: invalid profile name ${JSON.stringify(profile)}`)
  return join(resolveDshHome(), 'profiles', profile)
}

/**
 * The in-box bundles dsh's profile templates install themselves. Community
 * plugins may legitimately publish under the official scope (#28), so a
 * whole-scope filter would make them invisible and fail install validation.
 * (Diagnosis and fix proposed in #28 by @Lograthmic.)
 */
export const INBOX_BUNDLES = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-headless',
  '@deepseek-ai/dsh-acp-app',
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-sdk-preset',
  '@deepseek-ai/dsh-sdk-minimal',
  '@deepseek-ai/dsh-cua-mcp',
])

/**
 * DSH Desktop's own built-in plugins live in the profile as local `link:` /
 * `file:` dependencies into the app's resources. They ship with the desktop
 * app, not with the user's plugin list, and the market cannot update, disable
 * or uninstall them (#1761).
 *
 * Match exact package names, never a `dsh-tauri-*` prefix: real community
 * plugins such as `dsh-tauri-monitor` and `dsh-tauri-turnrewind` share that
 * prefix. Requiring a local spec also keeps a same-named package installed
 * from npm or GitHub visible.
 */
const DESKTOP_BUILTIN_PLUGINS = new Set([
  'dsh-tauri',
  'dsh-tauri-archive',
  'dsh-tauri-bundle',
  'dsh-tauri-config',
  'dsh-tauri-extension',
  'dsh-tauri-model',
  'dsh-tauri-notification',
  'dsh-tauri-remote',
  'dsh-tauri-ui',
])

export function isDesktopBuiltinPlugin(name: string, spec: string | undefined): boolean {
  return DESKTOP_BUILTIN_PLUGINS.has(name)
    && spec !== undefined
    && /^(?:link|file):/i.test(spec)
}

/** Community dependencies of the profile (in-box bundles filtered out). */
export function readInstalled(profile: string, explicitDir?: string): Record<string, string> {
  return readInstalledAndBundles(profile, explicitDir).installed
}

/**
 * Community dependencies and `dsh.profile.bundles` parsed from one read of the
 * profile manifest (#1463).
 */
export function readInstalledAndBundles(
  profile: string,
  explicitDir?: string,
): { installed: Record<string, string>; bundles: string[] } {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir(profile, explicitDir), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { profile?: { bundles?: unknown } }
    }
    const installed: Record<string, string> = {}
    for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
      if (!INBOX_BUNDLES.has(name) && !isDesktopBuiltinPlugin(name, spec)) installed[name] = spec
    }
    const rawBundles = manifest.dsh?.profile?.bundles
    const bundles = Array.isArray(rawBundles) ? rawBundles.filter((name): name is string => typeof name === 'string') : []
    return { installed, bundles }
  } catch {
    return { installed: {}, bundles: [] }
  }
}

/**
 * Packages this profile's desktop host manages as generations (#874).
 *
 * DSH Desktop materialises such a plugin under
 * `profiles/.generations/live/<name>+<version>+<hash>` and points the profile
 * at it with a `link:` in `pnpm.overrides`, while `dependencies` keeps the
 * plain version. Before IT runs pnpm, the host's own installer suspends that
 * projection — the names leave `dependencies` / `overrides` for the duration
 * of the run — and the profile's pnpm-lock.yaml therefore NEVER records them.
 * That is by design, so a lockfile with no entry for the package is not
 * evidence about its exact source, and reading it as if it were turned a
 * completed rollback into "automatic rollback is unavailable" with advice the
 * user cannot carry out (#874).
 *
 * Two declarations are accepted because either can stand alone: the
 * generation link itself (in `dependencies` or in `pnpm.overrides`), and the
 * host's own projection list (`dsh.desktop.generationProjection.plugins`).
 */
export function generationManagedNames(profile: string, explicitDir?: string): Set<string> {
  const names = new Set<string>()
  const collect = (specs: Record<string, unknown> | undefined): void => {
    for (const [name, spec] of Object.entries(specs ?? {})) {
      if (typeof spec === 'string' && isGenerationLink(spec)) names.add(name)
    }
  }
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir(profile, explicitDir), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, unknown>
      peerDependencies?: Record<string, unknown>
      pnpm?: { overrides?: Record<string, unknown> }
      dsh?: { desktop?: { generationProjection?: { plugins?: unknown } } }
    }
    collect(manifest.dependencies)
    collect(manifest.peerDependencies)
    collect(manifest.pnpm?.overrides)
    const plugins = manifest.dsh?.desktop?.generationProjection?.plugins
    if (Array.isArray(plugins)) {
      for (const entry of plugins) if (typeof entry === 'string') names.add(entry)
    }
  } catch {
    // No readable manifest is no generation state: callers use this only to
    // widen what a lockfile may prove, never to narrow it.
  }
  return names
}

/**
 * RAW dependency map of the profile manifest — including the in-box bundles
 * readInstalled() filters out. This is the rollback snapshot (#65): restoring
 * a filtered view would delete @deepseek-ai/dsh-base and friends.
 */
export function readManifestDeps(profile: string, explicitDir?: string): Record<string, string> {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir(profile, explicitDir), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    return { ...manifest.dependencies }
  } catch {
    return {}
  }
}

/**
 * For each installed package, the OTHER installed package that declares it —
 * as a dependency, an optional dependency, or a peer dependency — in its own
 * manifest.
 *
 * pnpm's auto-install-peers writes a plugin's peers into the profile manifest
 * as direct dependencies, so a native binding a plugin needs shows up in the
 * installed list looking exactly like a plugin the user chose (#634). What
 * separates them is that somebody else asked for it. Optional dependencies
 * count for the same reason (#941): a platform-specific binary a plugin lists
 * under `optionalDependencies` is payload, not a plugin the user chose, even
 * when pnpm installed that package and the card rendered.
 *
 * Ownership is decided by the first owner in sorted order, so the answer does
 * not depend on the manifest's key order. A package that declares itself is
 * ignored, and so is a cycle's other half once one owner is chosen.
 */
export function readDependencyOwners(
  profile: string,
  names: readonly string[],
  explicitDir?: string,
): Record<string, string> {
  const installed = new Set(names)
  const owners: Record<string, string> = {}
  // Who may be an OWNER is not the same question as who gets a card (#892).
  // pnpm hoists a transitive dependency's directory to `node_modules/<name>`
  // as well, so `ws` — a dependency of a plugin, never a profile dependency —
  // is where `bufferutil` and `utf-8-validate` are declared. Scanning only the
  // profile's own entries could therefore never answer "who asked for these",
  // and the two native peers stayed on the list as plugins nobody chose.
  for (const owner of topLevelPackageNames(profile, names, explicitDir)) {
    const manifest = readInstalledManifest(profile, owner, explicitDir)
    if (typeof manifest !== 'object' || manifest === null) continue
    const declared = manifest as {
      dependencies?: unknown
      optionalDependencies?: unknown
      peerDependencies?: unknown
    }
    for (const field of [declared.dependencies, declared.optionalDependencies, declared.peerDependencies]) {
      if (typeof field !== 'object' || field === null) continue
      for (const dependency of Object.keys(field as Record<string, unknown>)) {
        if (dependency === owner || !installed.has(dependency)) continue
        owners[dependency] ??= owner
      }
    }
  }
  return owners
}

/**
 * Every package that could be an owner, sorted: the profile's own entries
 * plus every package sitting at the profile's top level.
 *
 * The manifest's keys are the floor, not the ceiling — a missing or
 * unreadable `node_modules` leaves the answer exactly as it was before the
 * top level was scanned, so this can only ever find MORE owners.
 *
 * One manifest read per top-level package, measured at ~30 ms for 300
 * packages on a warm cache, once per `/installed` request — which already
 * reads a manifest, a patch file and an entry artifact for every card.
 */
function topLevelPackageNames(
  profile: string,
  names: readonly string[],
  explicitDir?: string,
): string[] {
  const found = new Set(names)
  const root = join(profileDir(profile, explicitDir), 'node_modules')
  let entries: string[] = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
      // A scope directory is named `@scope`, so the leading `@` belongs here;
      // the package's own namespace is added below.
      .filter(dirent => dirent.isDirectory() && /^@?[A-Za-z0-9._~-]+$/.test(dirent.name))
      .map(dirent => dirent.name)
  } catch {
    return [...found].sort()
  }
  for (const entry of entries) {
    if (!entry.startsWith('@')) {
      found.add(entry)
      continue
    }
    // A scope directory holds the packages themselves.
    try {
      for (const inner of readdirSync(join(root, entry), { withFileTypes: true })) {
        if (inner.isDirectory() && /^[A-Za-z0-9._~-]+$/.test(inner.name)) found.add(`${entry}/${inner.name}`)
      }
    } catch { /* unreadable scope — its packages simply cannot own anything */ }
  }
  return [...found].sort()
}

/** Exact rollback state owned by one profile package operation. */
export interface ProfileManifestSnapshot {
  dependencies: Record<string, string>
  profileBundles: { present: false } | { present: true; value: unknown }
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Read dependencies and the exact `dsh.profile.bundles` field before a package operation. */
export function readProfileManifestSnapshot(profile: string, explicitDir?: string): ProfileManifestSnapshot {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir(profile, explicitDir), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { profile?: unknown }
    }
    const profileManifest = objectRecord(manifest.dsh?.profile)
    const present = profileManifest !== undefined && Object.hasOwn(profileManifest, 'bundles')
    return {
      dependencies: { ...manifest.dependencies },
      profileBundles: present
        ? { present: true, value: structuredClone(profileManifest.bundles) }
        : { present: false },
    }
  } catch {
    return { dependencies: {}, profileBundles: { present: false } }
  }
}

/**
 * Packages a package operation took out of `dsh.profile.bundles` while they are
 * STILL declared in `dependencies` (#720).
 *
 * That combination is the quiet one. A package that is gone from both was
 * uninstalled; a package in both is composed. A package that is still installed
 * but no longer in the bundle list stays on disk, stays declared, and simply
 * stops loading — the only trace is a boot warning about a dangling patch row
 * (`patch: entry "better-sidebar" not found`), often days later.
 *
 * Pure and read-only on purpose. It does not put anything back: the bundle list
 * is also how the official plugin page switches a package off (#696), so
 * restoring "what was there before" would undo a deliberate removal. It only
 * names what changed, so the next occurrence arrives with evidence — which
 * operation, which package — instead of a user noticing the symptom later.
 *
 * Packages the operation itself touched (`except`) are excluded: removing one
 * from the list is part of what that operation does.
 */
export function bundlesDroppedFromProfile(
  before: ProfileManifestSnapshot,
  profile: string,
  explicitDir: string | undefined,
  except: ReadonlySet<string> = new Set(),
): string[] {
  if (!before.profileBundles.present) return []
  const now = readProfileManifestSnapshot(profile, explicitDir)
  const stillListed = new Set(now.profileBundles.present ? bundleNames(now.profileBundles.value) : [])
  return bundleNames(before.profileBundles.value).filter(name =>
    !stillListed.has(name)
    && !except.has(name)
    && !INBOX_BUNDLES.has(name)
    && now.dependencies[name] !== undefined,
  )
}

/** String package names carried by one valid bundle-list value. */
function bundleNames(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : []
}

/**
 * Restore the profile manifest fields a package operation may mutate:
 * `dependencies` and `dsh.profile.bundles`. pnpm and `dsh plugin add` can
 * write both before a later fetch or build-script failure (#65, #69, #339),
 * leaving either an unresolvable dependency or a bundle the next boot cannot
 * activate. Every unrelated manifest field remains untouched. The lockfile is
 * left as-is; pnpm reconciles it from the manifest on the next run.
 *
 * The write is atomic because rollback runs after another operation already
 * failed; a partial repair must not turn a valid profile into invalid JSON.
 * @returns names whose entries were dropped or reverted, empty when nothing changed.
 */
export function restoreProfileManifest(
  profile: string,
  snapshot: ProfileManifestSnapshot,
  explicitDir?: string,
): string[] {
  const file = join(profileDir(profile, explicitDir), 'package.json')
  let manifest: {
    dependencies?: Record<string, string>
    dsh?: unknown
  }
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8')) as typeof manifest
  } catch {
    return []
  }
  const current = manifest.dependencies ?? {}
  const touched = new Set<string>()
  for (const name of Object.keys(current)) {
    if (current[name] !== snapshot.dependencies[name]) touched.add(name)
  }
  for (const name of Object.keys(snapshot.dependencies)) {
    if (current[name] !== snapshot.dependencies[name]) touched.add(name)
  }

  const currentDsh = objectRecord(manifest.dsh)
  const currentProfile = objectRecord(currentDsh?.profile)
  const currentBundles = currentProfile !== undefined && Object.hasOwn(currentProfile, 'bundles')
    ? { present: true as const, value: currentProfile.bundles }
    : { present: false as const }
  const bundlesChanged = currentBundles.present !== snapshot.profileBundles.present
    || (currentBundles.present && snapshot.profileBundles.present
      && !isDeepStrictEqual(currentBundles.value, snapshot.profileBundles.value))
  if (bundlesChanged) {
    const currentNames = new Set(currentBundles.present ? bundleNames(currentBundles.value) : [])
    const snapshotNames = new Set(snapshot.profileBundles.present ? bundleNames(snapshot.profileBundles.value) : [])
    let namedBundleChange = false
    for (const name of currentNames) {
      if (!snapshotNames.has(name)) {
        touched.add(name)
        namedBundleChange = true
      }
    }
    for (const name of snapshotNames) {
      if (!currentNames.has(name)) {
        touched.add(name)
        namedBundleChange = true
      }
    }
    // Presence, order, duplicates, or a malformed non-array value can differ
    // without changing the set of package names. Still report that rollback.
    if (!namedBundleChange) touched.add('dsh.profile.bundles')
  }
  if (touched.size === 0) return []
  manifest.dependencies = { ...snapshot.dependencies }
  if (snapshot.profileBundles.present) {
    const dsh = currentDsh ?? {}
    const profileManifest = currentProfile ?? {}
    manifest.dsh = dsh
    dsh.profile = profileManifest
    profileManifest.bundles = structuredClone(snapshot.profileBundles.value)
  } else if (currentProfile !== undefined) {
    delete currentProfile.bundles
  }
  writeManifestAtomic(file, manifest)
  return [...touched]
}

/**
 * Declare one dependency at an exact value, leaving every other manifest field
 * alone.
 *
 * Needed for the duration of a package operation that has to be identifiable
 * afterwards. DSH's desktop plugin manager names the package a run installed by
 * diffing the manifest before and after pnpm; an operation whose specifier is
 * byte-identical before and after leaves that diff empty, and its fallback only
 * recognises a `name@…` spec — so a floating git re-resolve, which is sent as
 * the bare remote URL, matches neither and fails as `ambiguous-install` after
 * pnpm has already re-resolved and built the new commit.
 *
 * Declaring the package at the commit already on disk gives the diff exactly
 * one entry, and pnpm writes the floating specifier back as it re-resolves, so
 * the durable declaration is unchanged.
 *
 * The write is atomic, because it runs immediately before a package operation
 * that may itself fail.
 * @returns true when the declaration was written.
 */
export function declareProfileDependency(
  profile: string,
  name: string,
  value: string,
  explicitDir?: string,
): boolean {
  const file = join(profileDir(profile, explicitDir), 'package.json')
  let manifest: { dependencies?: Record<string, string> }
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8')) as typeof manifest
  } catch {
    return false
  }
  if (manifest.dependencies?.[name] === value) return false
  manifest.dependencies = { ...manifest.dependencies, [name]: value }
  writeManifestAtomic(file, manifest)
  return true
}

/**
 * Remove a package from BOTH manifest lists — dependencies and
 * dsh.profile.bundles. The uninstall counterpart of restoreProfileManifest:
 * pnpm can fail a remove after deleting node_modules but before saving
 * package.json (the #65 write-order's mirror image — a file locked mid-
 * unlink aborts the run), leaving the manifest pointing at a package that
 * no longer exists on disk. The next boot then fails to activate the ghost
 * dependency. When disk truth says the package is gone, this finishes the
 * removal the CLI could not. Every other manifest field is untouched.
 *
 * Written atomically because it runs only after something already went wrong
 * mid-uninstall, so it is the worst place to leave a half-written manifest.
 * @returns true when either list still mentioned the package.
 */
export function dropFromManifest(profile: string, name: string, explicitDir?: string): boolean {
  const file = join(profileDir(profile, explicitDir), 'package.json')
  let manifest: { dependencies?: Record<string, string>; dsh?: { profile?: { bundles?: string[] } } }
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8')) as typeof manifest
  } catch {
    return false
  }
  let touched = false
  if (manifest.dependencies !== undefined && manifest.dependencies[name] !== undefined) {
    delete manifest.dependencies[name]
    touched = true
  }
  const bundles = manifest.dsh?.profile?.bundles
  if (Array.isArray(bundles) && bundles.includes(name)) {
    manifest.dsh!.profile!.bundles = bundles.filter(bundle => bundle !== name)
    touched = true
  }
  if (!touched) return false
  writeManifestAtomic(file, manifest)
  return true
}

/** The version actually present in the profile's node_modules, or null. */
export function readInstalledVersion(profile: string, name: string, explicitDir?: string): string | null {
  try {
    const manifest = JSON.parse(
      readFileSync(join(profileDir(profile, explicitDir), 'node_modules', name, 'package.json'), 'utf8'),
    ) as { version?: string }
    return manifest.version ?? null
  } catch {
    return null
  }
}

/**
 * The `name` in the package.json of the directory a dependency is installed
 * under, or null. DSH Desktop requires it to equal the dependency key (#694).
 */
export function readInstalledPackageName(profile: string, name: string, explicitDir?: string): string | null {
  try {
    const manifest = JSON.parse(
      readFileSync(join(profileDir(profile, explicitDir), 'node_modules', name, 'package.json'), 'utf8'),
    ) as { name?: unknown }
    return typeof manifest.name === 'string' ? manifest.name : null
  } catch {
    return null
  }
}

/** The installed package manifest, or null when absent or malformed. */
export function readInstalledManifest(profile: string, name: string, explicitDir?: string): unknown | null {
  try {
    return JSON.parse(
      readFileSync(join(profileDir(profile, explicitDir), 'node_modules', name, 'package.json'), 'utf8'),
    ) as unknown
  } catch {
    return null
  }
}

/**
 * Whether a package or one of its direct dependencies (including
 * optionalDependencies) ships a native addon.
 *
 * The question behind it: can unloading this plugin actually free its files?
 * For ordinary JavaScript, yes — and on POSIX it does not even matter,
 * because replacing an open file leaves the old inode to whoever holds it.
 * For a native addon it is no on both counts: Node has no dlclose, so once a
 * `.node` is loaded the process holds it until it exits. On Windows that
 * turns "uninstall, then install again" into an EPERM on the rename, which
 * is what @yandidan1 hit with node-hid (#441) — and no amount of disabling,
 * unmounting or uninstalling from inside the running process can fix it.
 *
 * Deliberately a cheap structural check rather than a scan. Walking a
 * dependency's tree for `*.node` means recursing through packages that can
 * be tens of thousands of files, on the uninstall path, to answer a question
 * three `existsSync` calls answer for every native module built or shipped
 * the conventional way: node-gyp's `build/Release`, prebuild's `prebuilds/`,
 * and the `binding.gyp` that names the addon in the first place.
 *
 * Direct `dependencies` and `optionalDependencies` are included because
 * that is where these live: the plugin is JavaScript and the addon is a
 * package it depends on, hoisted to the profile root beside it.
 * optionalDependencies is the same kind of direct declaration —
 * SinglePlayer ships node-hid there (#441), and asking only `dependencies`
 * treated that uninstall as ordinary JavaScript.
 * @param profile - profile name.
 * @param name - the installed package to ask about.
 * @param explicitDir - resolved profile directory, when the caller has it.
 * @returns true when a native addon is present in the package or a direct (optional) dependency.
 */
export function holdsNativeAddon(profile: string, name: string, explicitDir?: string): boolean {
  const modules = join(profileDir(profile, explicitDir), 'node_modules')
  const shipsAddon = (packageName: string): boolean => {
    const dir = join(modules, packageName)
    return existsSync(join(dir, 'build', 'Release'))
      || existsSync(join(dir, 'prebuilds'))
      || existsSync(join(dir, 'binding.gyp'))
  }
  if (shipsAddon(name)) return true
  const manifest = readInstalledManifest(profile, name, explicitDir)
  if (manifest === null || typeof manifest !== 'object') return false
  const names: string[] = []
  for (const block of [
    (manifest as { dependencies?: unknown }).dependencies,
    (manifest as { optionalDependencies?: unknown }).optionalDependencies,
  ]) {
    if (block === null || typeof block !== 'object') continue
    for (const dependency of Object.keys(block as Record<string, unknown>)) {
      if (PACKAGE_NAME_RE.test(dependency)) names.push(dependency)
    }
  }
  return names.some(shipsAddon)
}

const PACKAGE_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i

function localSpecDirectory(root: string, spec: string): string | null {
  const match = /^(?:link|file):(.+)$/i.exec(spec)
  if (match === null) return null
  let path = match[1]!
  try { path = decodeURIComponent(path) } catch { /* keep the literal pnpm path */ }
  // file:// URLs are uncommon in profile manifests; reject them rather than
  // guessing across platforms. Normal pnpm link:/file: directory specs reach
  // this code as absolute or profile-relative filesystem paths.
  if (path.startsWith('//')) return null
  const candidate = isAbsolute(path) ? path : resolve(root, path)
  try {
    return statSync(candidate).isDirectory() ? realpathSync(candidate) : null
  } catch {
    return null
  }
}

function installedPackageDirectory(root: string, name: string): string | null {
  try {
    const candidate = join(root, 'node_modules', name)
    return statSync(candidate).isDirectory() ? realpathSync(candidate) : null
  } catch {
    return null
  }
}

function manifestAt(dir: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as unknown
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

function manifestRepository(manifest: Record<string, unknown> | null): { url: string; directory: string | null } | null {
  const repository = manifest?.repository
  if (typeof repository === 'string') return { url: repository, directory: null }
  if (typeof repository !== 'object' || repository === null) return null
  const value = repository as Record<string, unknown>
  if (typeof value.url !== 'string') return null
  return { url: value.url, directory: typeof value.directory === 'string' ? value.directory : null }
}

function gitConfigPath(marker: string, worktreeRoot: string): string | null {
  try {
    if (statSync(marker).isDirectory()) {
      const direct = join(marker, 'config')
      return existsSync(direct) ? direct : null
    }
    const pointer = /^gitdir:\s*(.+)$/im.exec(readFileSync(marker, 'utf8'))
    if (pointer === null) return null
    const gitDir = resolve(worktreeRoot, pointer[1]!.trim())
    const direct = join(gitDir, 'config')
    if (existsSync(direct)) return direct
    const commonDir = readFileSync(join(gitDir, 'commondir'), 'utf8').trim()
    const common = join(resolve(gitDir, commonDir), 'config')
    return existsSync(common) ? common : null
  } catch {
    return null
  }
}

function originFromConfig(file: string): string | null {
  try {
    let origin = false
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const section = /^\s*\[remote\s+"([^"]+)"\]\s*$/.exec(line)
      if (section !== null) {
        origin = section[1] === 'origin'
        continue
      }
      if (!origin) continue
      const url = /^\s*url\s*=\s*(.+?)\s*$/.exec(line)
      if (url !== null) return url[1]!
    }
  } catch { /* unreadable git metadata carries no identity */ }
  return null
}

function gitCheckout(start: string): { root: string; origin: string } | null {
  let current = start
  while (true) {
    const marker = join(current, '.git')
    if (existsSync(marker)) {
      const config = gitConfigPath(marker, current)
      const origin = config === null ? null : originFromConfig(config)
      return origin === null ? null : { root: current, origin }
    }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function checkoutSubpath(root: string, packageDir: string): string | null {
  const value = relative(root, packageDir).replaceAll('\\', '/')
  return value === '' || value === '.' || value.startsWith('../') ? null : value
}

/**
 * Strong repository identities for a locally linked dependency (#141).
 * Explicit github: specs already carry this evidence; only link:/file: need
 * filesystem discovery. This compatibility wrapper returns only declared
 * package.json identities; Git origins are exposed separately as hints.
 */
export function readInstalledRepoIdentities(
  profile: string,
  name: string,
  spec: string,
  explicitDir?: string,
): string[] {
  return readInstalledRepoEvidence(profile, name, spec, explicitDir).identities
}

export interface InstalledRepoEvidence {
  identities: string[]
  hints: string[]
}

/**
 * Discover declared repository identities and weaker local-origin hints. A
 * package.json repository declaration is authoritative; Git origin is only a
 * disambiguation hint because a checkout may legitimately point at a fork.
 *
 * Read for local AND registry specs, but never for a spec that already names
 * its own source (#544 by @QinYupan; boundary from @bulingbuling688 in #548).
 *
 * The bug: two same-named catalog entries and an ordinary npm install. The
 * manifest's `repository` — `git+https://github.com/MrmoLabs/dsh-mermaid.git`
 * — is the one fact that says WHICH of the two is installed, and it sits in
 * the same package.json for an npm install as for a local one. This returned
 * empty for anything not `link:`/`file:`, so the client fell back to name
 * matching, found two candidates, and matched NEITHER: the Discover card kept
 * offering Install on a plugin that was running.
 *
 * Why a `github:`/URL install must NOT be read the same way: its spec already
 * states the source, and the manifest can disagree with it. A fork installed
 * as `github:myfork/plugin` usually still declares the UPSTREAM repository,
 * because almost nobody edits that field when forking. Adding it as an
 * identity made the upstream's card read as installed — measured, and the
 * same mistake as #485: a weaker signal allowed to outvote a definite one.
 * The first version of this fix widened to every spec kind and had exactly
 * that hole.
 *
 * What stays local-only for the same reason it always was: the git-origin
 * hint (there is no checkout to read for a registry install) and the local
 * source directory walk.
 */
/**
 * Files whose stat changes can alter a `file:` / `link:` package's manifest or
 * Git-origin evidence without touching the profile manifest (#1463).
 */
export function localPackageWatchPaths(
  profile: string,
  name: string,
  spec: string,
  explicitDir?: string,
): string[] {
  if (!PACKAGE_NAME_RE.test(name) || !/^(?:link|file):/i.test(spec)) return []
  const root = profileDir(profile, explicitDir)
  const paths = new Set<string>([join(root, 'node_modules', name, 'package.json')])
  const sourceDir = localSpecDirectory(root, spec)
  const installedDir = installedPackageDirectory(root, name)
  if (installedDir !== null) paths.add(join(installedDir, 'package.json'))
  if (sourceDir !== null) paths.add(join(sourceDir, 'package.json'))
  const checkoutDir = sourceDir ?? (installedDir !== null && /^link:/i.test(spec) ? installedDir : null)
  if (checkoutDir !== null) {
    let current = checkoutDir
    while (true) {
      const marker = join(current, '.git')
      if (existsSync(marker)) {
        paths.add(marker)
        const config = gitConfigPath(marker, current)
        if (config !== null) paths.add(config)
        break
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return [...paths]
}

export function readInstalledRepoEvidence(
  profile: string,
  name: string,
  spec: string,
  explicitDir?: string,
): InstalledRepoEvidence {
  if (!PACKAGE_NAME_RE.test(name)) return { identities: [], hints: [] }
  const local = /^(?:link|file):/i.test(spec)
  // A spec that names its own source is the authority on it; see above. It
  // is also the ANSWER, not just the thing not to second-guess: deriving
  // nothing left a plugin installed from a URL — the shape a China-region
  // install produces, `https://<proxy>/https://codeload.github.com/o/r/
  // tar.gz/<sha>` — with no identity at all, so its catalog card never read
  // as installed (#432's symptom; its proposed mechanism, a `file:` spec
  // with a sibling url-<hash>.json, is not the layout the current dsh CLI
  // writes — measured, the spec keeps the https URL).
  //
  // The URL still must not be resolved through the package's OWN manifest:
  // a fork installed as `github:myfork/plugin` carries upstream's repository
  // field, and trusting it made upstream's card read as installed (#580).
  //
  // A Release asset URL names its source just as plainly, but it is not an
  // install TARGET this build will fetch from later, so it stays out of
  // repoOfTarget (that one answers "where will this come from"). Reading it
  // here keeps the display-only promise lookupRepoFromUrl makes: the identity
  // links an installed package to its catalog entry, and nothing in install,
  // rollback, duplicate detection, or build-script approval reads it.
  if (!local && (isGitHostedSpec(spec) || /^https?:/i.test(spec.trim()))) {
    const repo = repoOfTarget(spec)
    if (repo !== null) return { identities: [repo], hints: [] }
    const trimmed = spec.trim()
    // pnpm rewrites GitHub installs into `git+https://github.com/o/r.git#<sha>`
    // (or with `&path:/sub`). Keep `repoOfTarget` strict for update/rollback
    // target routing, while still recognizing the repo identity here so the
    // catalog card matches the installed package (#1474).
    const remote = isGitHostedSpec(trimmed) ? parseGitHubRemote(trimmed) : null
    if (remote !== null) {
      const hash = trimmed.indexOf('#')
      let subpath: string | null = null
      if (hash !== -1) {
        for (const part of trimmed.slice(hash + 1).split('&')) {
          const m = /^path:\/(.+)$/.exec(part)
          if (m !== null) { subpath = m[1]!; break }
        }
      }
      const identity = githubRepoIdentity(`https://github.com/${remote.repo}`, subpath)
      if (identity !== null) return { identities: [identity], hints: [] }
    }
    const release = lookupRepoFromUrl(trimmed)
    const key = release === null ? null : catalogRepoKey(release)
    return key === null ? { identities: [], hints: [] } : { identities: [key], hints: [] }
  }
  const root = profileDir(profile, explicitDir)
  const sourceDir = local ? localSpecDirectory(root, spec) : null
  const installedDir = installedPackageDirectory(root, name)
  const manifestDir = installedDir ?? sourceDir
  const manifest = manifestDir === null ? readInstalledManifest(profile, name, explicitDir) : manifestAt(manifestDir)
  const repository = manifestRepository(
    typeof manifest === 'object' && manifest !== null ? manifest as Record<string, unknown> : null,
  )
  const checkoutDir = sourceDir ?? (installedDir !== null && /^(?:link):/i.test(spec) ? installedDir : null)
  const checkout = checkoutDir === null ? null : gitCheckout(checkoutDir)

  if (repository !== null) {
    const identities = githubRepoIdentities(repository.url, repository.directory)
    if (identities.length > 0) return { identities, hints: [] }
  }

  if (checkout !== null) {
    return { identities: [], hints: githubRemoteIdentities(checkout.origin, checkoutSubpath(checkout.root, checkoutDir!)) }
  }

  // node_modules is intentionally not searched upward for .git: a copied
  // file: package may sit inside an unrelated profile checkout. Only the
  // explicit local source directory is valid Git-origin evidence.
  return { identities: [], hints: [] }
}

/**
 * Where each git host puts the commit in the archive tarball it serves.
 * Every capture is `1` host, `2` repo path, `3` commit.
 *
 * Measured on every major the market supports (9.15.4 / 10.34.5 / 11.8.0 /
 * 12.4.1): an install from github.com, gitlab.com or bitbucket.org resolves
 * to an archive of that host and writes NO `type: git` entry, which is why
 * `readGitResolutionCommit` cannot see any of them. The URL is not the same
 * on every major, which is what the GitLab pair below is about.
 *
 * The host comes out of the URL rather than being assumed from the shape,
 * so a self-hosted GitLab — which serves the same `/-/archive/` path — keys
 * under its own hostname instead of sharing gitlab.com's.
 */
const ARCHIVE_COMMIT_SHAPES: readonly RegExp[] = [
  // GitHub. Matched as a substring, not anchored, because a region proxy sits
  // in FRONT of the real URL: anchoring would only ever see the proxy's own
  // hostname, while the literal `codeload.github.com` here cannot be anything
  // but the repository's host.
  /(codeload\.github\.com)\/([^/\s]+\/[^/\s]+)\/tar\.gz\/([0-9a-f]{40}(?:[0-9a-f]{24})?)(?![0-9a-f])/g,
  // GitLab: `…/<group>/<repo>/-/archive/<sha>/<repo>-<sha>.tar.gz`, where the
  // group may itself be nested. The path excludes `:` so that a proxied URL
  // cannot be read as one long group path under the proxy's hostname — the
  // match then starts at the inner URL instead, which is the real host.
  /https?:\/\/([^/\s]+)\/([^:\s]+?)\/-\/archive\/([0-9a-f]{40}(?:[0-9a-f]{24})?)\//g,
  // Bitbucket: `…/<owner>/<repo>/get/<sha>.tar.gz`.
  /https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/get\/([0-9a-f]{40}(?:[0-9a-f]{24})?)\.tar\.gz/g,
  // GitLab as pnpm 9 and 10 fetch it — the REST API instead of the project
  // archive, with the repository percent-encoded into one path segment and
  // the commit in the query:
  // `…/api/v4/projects/<owner>%2F<repo>/repository/archive.tar.gz?sha=<sha>`.
  // Same repository, same commit, different URL; the decode below puts it
  // back under the same key as the 11/12 shape.
  /https?:\/\/([^/\s]+)\/api\/v4\/projects\/([^/\s?]+)\/repository\/archive[^\s?]*\?sha=([0-9a-f]{40}(?:[0-9a-f]{24})?)(?![0-9a-f])/g,
]

/**
 * The repository path a shape captured. Percent-decoded because pnpm 9/10
 * encode the whole `owner/repo` into one segment; the other shapes carry no
 * `%` at all, so decoding them is a no-op.
 */
function archivePath(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * Pinned commit per `host/owner/repo` from the archive tarball URLs in the
 * profile lockfile.
 *
 * Keyed by host, not by `owner/repo` alone: gitlab.com and bitbucket.org
 * hand out the same short owner/repo names GitHub does, and an unqualified
 * key would let one host's commit answer for a plugin installed from
 * another — reporting a rollback or an update check against a repository
 * the user never installed. `hostedRepoKey` builds the same key from a
 * spec, and is how callers should look one up.
 */
/** Parse archive-tarball commits from an already-read `pnpm-lock.yaml` (#1463). */
export function lockCommitsFromText(lock: string): Map<string, string> {
  const commits = new Map<string, string>()
  for (const shape of ARCHIVE_COMMIT_SHAPES) {
    for (const m of lock.matchAll(shape)) {
      // codeload is GitHub's download host, not a repository host of its
      // own: the identity of `codeload.github.com/o/r` is `github.com/o/r`.
      const host = m[1]!.toLowerCase() === 'codeload.github.com' ? 'github.com' : m[1]!.toLowerCase()
      commits.set(`${host}/${archivePath(m[2]!).toLowerCase()}`, m[3]!.toLowerCase())
    }
  }
  return commits
}

export function readLockCommits(profile: string, explicitDir?: string): Map<string, string> {
  try {
    return lockCommitsFromText(readFileSync(join(profileDir(profile, explicitDir), 'pnpm-lock.yaml'), 'utf8'))
  } catch { /* no lockfile — no git installs to report */ }
  return new Map()
}

/**
 * The repository key and commit an archive tarball URL names, or null for a
 * URL none of the supported hosts serves.
 *
 * The same shapes `readLockCommits` scans for, applied to one URL: a
 * `resolution:` block records the archive it fetched, and that URL is the
 * only place the commit appears in it.
 */
function archiveIdentityOf(url: string): { key: string, commit: string } | null {
  for (const shape of ARCHIVE_COMMIT_SHAPES) {
    // These patterns are global for `matchAll` above; `exec` advances
    // `lastIndex`, so both ends are reset rather than shared.
    shape.lastIndex = 0
    const m = shape.exec(url)
    shape.lastIndex = 0
    if (m === null) continue
    const host = m[1]!.toLowerCase() === 'codeload.github.com' ? 'github.com' : m[1]!.toLowerCase()
    return { key: `${host}/${archivePath(m[2]!).toLowerCase()}`, commit: m[3]!.toLowerCase() }
  }
  return null
}

/**
 * Commit recorded for a non-codeload git resolution (`type: git` in pnpm's
 * lockfile). Matched against the install spec so a Gitea/GitLab URL can
 * compare HEAD without mistaking a same-named npm package (#525).
 *
 * Two packages of one monorepo resolve from the SAME remote and differ only
 * by pnpm's `path:` selector, so the spec's subpath has to match too — and
 * when the spec names no subpath while several entries of that remote do,
 * there is no answer rather than the first sibling's commit (#632).
 *
 * A `type: git` block is not the only shape: every host the market supports
 * resolves its install to an archive of that host, whose resolution carries
 * `gitHosted: true`, the commit inside `tarball:` and the subpackage in
 * `path:` — no `commit:` and no `repo:` (#632, #637). Reading only the git
 * block left a monorepo subpackage with no identity of its own, so callers
 * fell back to `readLockCommits`, which keeps one slot per repository: with
 * any sibling still on an older commit, that sibling answered for every
 * subpackage, and an update that really happened was reported as STALE
 * (#1296).
 *
 * The key on both sides of the comparison is `hostedRepoKey`, the identity
 * the rest of the market already compares specs by (#851). This function
 * used to derive its own, and that second spelling lost every install pnpm
 * writes the shorthand back for: it demanded an `https?://` prefix or a
 * `.git` suffix, so `github:owner/repo` keyed to nothing at all, and it kept
 * the `.git` suffix, so the spec side `https://github.com/o/r` could never
 * equal the lockfile side pnpm writes as `git@github.com:o/r.git`. A floating
 * shorthand therefore had no commit, and with no commit the update route
 * refuses to roll back — the market reports "cannot confirm the commit before
 * the update" for a lockfile that states it plainly.
 */
/** Resolve one spec's git commit from an already-read `pnpm-lock.yaml` (#1463). */
export function gitResolutionCommitFromText(lock: string, spec: string): string | null {
  const want = hostedRepoKey(spec)
  if (want === null) return null
  const wantPath = gitSubpathSelector(spec)
  const matches: string[] = []
  for (const m of lock.matchAll(
    /resolution:\s*\{([^}]*)\}/g,
  )) {
    const body = m[1]!
    const commit = /\bcommit:\s*([0-9a-f]{40}(?:[0-9a-f]{24})?)\b/i.exec(body)
    const repo = /\brepo:\s*([^\s,}]+)/.exec(body)
    let recorded: string | null = null
    let fromArchive = false
    if (commit !== null && repo !== null) {
      if (hostedRepoKey(repo[1]!) === want) recorded = commit[1]!.toLowerCase()
    } else {
      const archive = archiveIdentityOf(/\btarball:\s*([^,}]+)/.exec(body)?.[1].trim() ?? '')
      if (archive !== null && archive.key === want) {
        recorded = archive.commit
        fromArchive = true
      }
    }
    if (recorded === null) continue
    const rawPath = /\bpath:\s*([^\s,}]+)/.exec(body)?.[1]
    const entryPath = rawPath === undefined ? null : rawPath.replace(/^\/+|\/+$/g, '').toLowerCase() || null
    if (wantPath !== null) {
      if (entryPath === wantPath) return recorded
      continue
    }
    // An archive entry is one subpackage, named by its `path:`. A spec that
    // names no subpath is that repository's root, not the sibling pnpm
    // happened to list last.
    if (fromArchive && entryPath !== null) continue
    matches.push(recorded)
  }
  // Exactly one entry for this remote is an identity; several are siblings
  // of one monorepo and none of them is THIS package's commit.
  return matches.length === 1 ? matches[0]! : null
}

export function readGitResolutionCommit(
  profile: string,
  spec: string,
  explicitDir?: string,
): string | null {
  if (hostedRepoKey(spec) === null) return null
  try {
    return gitResolutionCommitFromText(
      readFileSync(join(profileDir(profile, explicitDir), 'pnpm-lock.yaml'), 'utf8'),
      spec,
    )
  } catch { /* no lockfile */ }
  return null
}

/** The `path:` selector of a git spec, normalized for comparison. */
function gitSubpathSelector(spec: string): string | null {
  const hash = spec.indexOf('#')
  if (hash === -1) return null
  const selector = /(?:^|&)path:([^&]*)/.exec(spec.slice(hash + 1))?.[1]
  if (selector === undefined) return null
  const trimmed = selector.replace(/^\/+|\/+$/g, '').toLowerCase()
  return trimmed === '' ? null : trimmed
}

/** True when the installed package's manifest declares a dsh plugin surface. */
export function hasDshManifest(dir: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dsh?: unknown }
    return manifest.dsh !== undefined
  } catch {
    return false
  }
}

/**
 * True when the package's declared entry artifact actually exists — github
 * source checkouts of build-required plugins ship no lib/, and promoting one
 * into the bundle layer bricks the next boot (ERR_MODULE_NOT_FOUND kills the
 * whole profile, #18).
 */
export function entryArtifactExists(dir: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      main?: string
      exports?: Record<string, unknown> | string
    }
    const candidates: string[] = []
    if (typeof manifest.main === 'string') candidates.push(manifest.main)
    const rootExport = typeof manifest.exports === 'string'
      ? manifest.exports
      : (manifest.exports as Record<string, unknown> | undefined)?.['.']
    if (typeof rootExport === 'string') candidates.push(rootExport)
    else if (rootExport !== null && typeof rootExport === 'object') {
      for (const value of Object.values(rootExport)) if (typeof value === 'string') candidates.push(value)
    }
    if (candidates.length === 0) candidates.push('index.js')
    return candidates.some(rel => existsSync(join(dir, rel)))
  } catch {
    return false
  }
}

/**
 * Package names a bundle patch mounts — the `name:` rows of the package's
 * declared `dsh.bundle.patch` file. Line-wise on purpose: the strict
 * hot-mount parser rejects config/expression rows, but for "what does this
 * bundle bring in" any name row counts.
 */
export function bundlePatchTargets(dir: string): string[] {
  return readBundlePatchRows(dir).names
}

/**
 * Loader entry ids a bundle patch inserts. Cordis refuses to boot a tree
 * with a duplicate entry id ("duplicate loader entry id: storage", #122), so
 * these are what two bundles can collide on.
 */
export function bundlePatchEntryIds(dir: string): string[] {
  return readBundlePatchRows(dir).ids
}

/**
 * Loader entry ids the patch INSERTS — the rows the package owns, as opposed
 * to rows of OTHER plugins it merely configures (#147).
 *
 * A bundle patch has two kinds of entry:
 *
 *     - insert:                     ← rows this package brings into the tree
 *         - id: vision-router
 *           name: dsh-vision-router
 *     - id: attachment-local        ← someone else's row, only reconfigured
 *       config: { maxImageBytes: … }
 *
 * Treating both as "this package's rows" made disabling one plugin write
 * `disabled: true` onto the official rows it tuned — killing attachments and
 * the DeepSeek model with it.
 */
export function bundlePatchInsertedIds(dir: string): string[] {
  return readBundlePatchRows(dir).insertedIds
}

/**
 * Row ids a package's OWN patch layer ships switched OFF — its opt-in rows.
 *
 * A bundle may ship rows `disabled: true` on purpose, and say so in a comment
 * right there: dsh-mnemon's four `mnemon-strategy-*` rows are "opt-in" and
 * "stay off until selected". A user patch layer repeating that same
 * `disabled: true` therefore changes nothing about the package — but counting
 * it as "the user turned this off" put 「已停用 / 重启后保持关闭」 on a card
 * whose plugin was demonstrably running (#876). Layer order is the whole
 * reason: the bundle's own default is the floor, and the market has to ask
 * what the user did ABOVE it.
 *
 * Reads both patch sources like the other readers here — the declared
 * `dsh.bundle.patch` (one file, or an ordered LIST, #792) and the
 * conventional root cordis.patch.yml a package may ship instead.
 */
export function bundleOptOutRowIds(dir: string): string[] {
  return declaredPatchRowIds(dir, 'disabledIds')
}

/**
 * Row ids a package's own patch sources decide with an EXPRESSION rather
 * than a literal — `disabled: !!js …` (#1043). The bundle's default for
 * these rows is whatever the condition evaluates to on the host that
 * composes the profile, so no literal the market writes above the bundle
 * layer can stand in for the user: force-writing `disabled: false` switches
 * on a row the environment keeps off (a TUI row on a Desktop without the TUI
 * services), which then holds the package pending at activation and fails
 * the next install's check.
 *
 * Reads the same two patch sources as `bundleOptOutRowIds` above.
 */
export function bundleExpressionRowIds(dir: string): string[] {
  return declaredPatchRowIds(dir, 'expressionIds')
}

/** The `group: true` rows a package gates with an expression (#1305). */
export function bundleGroupGateRowIds(dir: string): string[] {
  return declaredPatchRowIds(dir, 'groupGateIds')
}

/**
 * Row ids a package's own patch sources declare for one role — the loop the
 * two readers above and below share.
 *
 * They read the same two sources: every declared `dsh.bundle.patch` (one file,
 * or an ordered list of them, #792) and the conventional root
 * `cordis.patch.yml` a package may ship instead. Keeping that loop in one place
 * is the point — `bundlePatchInsertedIds` above is declared-files-only, and a
 * copy of this scan that forgot the root file is exactly how the two sides of
 * one question drift apart.
 *
 * A source that cannot be read contributes nothing rather than throwing: this
 * answers "what does the package say it ships", and a file that is not there
 * says nothing. That is the tolerant half of the family by design — the strict
 * one (`readBundlePatchRows`) refuses the whole declaration, because the host
 * loads none of a patch it cannot read completely.
 */
function declaredPatchRowIds(dir: string, role: 'insertedIds' | 'disabledIds' | 'expressionIds' | 'groupGateIds'): string[] {
  const ids = new Set<string>()
  const read = (file: string): void => {
    try {
      for (const id of parsePatchRows(readFileSync(file, 'utf8'))[role]) ids.add(id)
    } catch { /* no such patch — nothing declared through it */ }
  }
  for (const file of declaredBundlePatchFiles(dir)) read(file)
  read(join(dir, 'cordis.patch.yml'))
  return [...ids]
}

/**
 * Row ids the installed copy of a package DECLARES it inserts (#1012).
 *
 * The evidence half of `rowIdsForPackage`: the same two patch sources (the
 * declared `dsh.bundle.patch`, one file or an ordered list, and the
 * conventional root `cordis.patch.yml`), insert rows only, and — unlike that
 * reader — no live loader rows.
 *
 * Live rows are exactly what this cannot use. A rename transaction asks the
 * question twice: of the old package just before it is removed (whose rows are
 * still live, but whose patch files are about to be the only copy left) and of
 * the new package right after its first install (which has never been booted,
 * so the loader has never heard of it). Only the package's own declaration can
 * answer for both.
 *
 * That is the same question, and the same parser, as `renamePredecessor` asks
 * on the install path — an install never boots the package either, so it
 * compares declarations too and the two refusals agree on what "one plugin"
 * means (#1012). Where they differ is the root `cordis.patch.yml`: see
 * `declaredPatchRowIds` for why this reader covers it and that gate's
 * declared-only reader does not.
 */
export function shippedInsertedRowIds(dir: string): string[] {
  return declaredPatchRowIds(dir, 'insertedIds')
}

/**
 * Rows of one patch file. Exported because a package may ship its patch at
 * the conventional path INSTEAD of declaring `dsh.bundle.patch`, and the
 * patch layer has to read that one by the same rules — a second hand-rolled
 * scan drifted from this one and re-introduced #147 on that path (it closed
 * the insert block only on `id:` lines, so `- disable:` followed by nested
 * ids claimed the neighbour's rows).
 *
 * Line-wise on purpose: the strict hot-mount parser rejects config/expression
 * rows, but for "what does this bundle bring in" any row counts. `insertedIds`
 * is the subset under an `insert:` key (#147) — and "under `insert:`" is not
 * the same as "deeper than it", because a row's `config:` carries its payload
 * (#841). `expressionIds` (#1043) is the subset whose `disabled` is decided
 * by an expression rather than a literal — a row the market must never
 * answer with a literal of its own, because the host re-evaluates the
 * condition on every compose and no user-layer value can stand in for it.
 */
export function parsePatchRows(text: string): { names: string[]; ids: string[]; insertedIds: string[]; disabledIds: string[]; expressionIds: string[]; groupGateIds: string[] } {
  const names: string[] = []
  const ids: string[] = []
  const insertedIds: string[] = []
  const disabledIds: string[] = []
  const expressionIds: string[] = []
  const groupGateIds: string[] = []
  {
    // CRLF too, for consistency with the hot-mount parser, which a
    // Windows-authored patch genuinely broke. Here it changes no outcome
    // today — every row pattern below is `^`-anchored and a comment line
    // always starts with `#`, so an unstripped comment matches nothing —
    // and it is deliberately NOT covered by a spec, because a test that
    // passes with or without the change tests nothing.
    const rows: { line: string; trimmed: string; indent: number }[] = []
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, '')
      if (line.trim() === '') continue
      rows.push({ line, trimmed: line.trim(), indent: line.length - line.trimStart().length })
    }
    // `insert:` opens a nested list; every id below it, at deeper
    // indentation, is a row this package brings in. A row at or above the
    // `insert:` indentation closes the block — those target OTHER plugins.
    let insertIndent: number | null = null
    // Indent of a `config:` key whose value is payload, not more rows.
    // Everything deeper than it — and a `- ` at its own column, a sequence
    // YAML lets sit unindented under its key — is data, and its `id:` keys live in another
    // namespace (#841): a preset row writes `config.plugins[].id` for the
    // entries it will instantiate, so two bundles that instantiate the same
    // official plugins read as two bundles inserting the same entry ids —
    // and the market uninstalled the newcomer over a clash the host does
    // not have.
    let payloadIndent: number | null = null
    const isDash = (index: number): boolean => /^-(?:\s|$)/u.test(rows[index].trimmed)
    /**
     * Column where a line's key text starts: its indent plus any `- ` marker.
     * A row's keys share this column whether written on the marker line or
     * below it, however many spaces follow the `-`.
     */
    const keyCol = (index: number): number => {
      // A bare `-` puts the row's keys on the lines below it.
      if (rows[index].trimmed === '-') {
        const next = rows[index + 1]
        return next !== undefined && next.indent > rows[index].indent ? next.indent : rows[index].indent + 2
      }
      const dash = /^-\s+/u.exec(rows[index].trimmed)
      return rows[index].indent + (dash === null ? 0 : dash[0].length)
    }
    /** Index of the `- ` line that opens the row holding `from`, or -1. */
    const rowStart = (from: number): number => {
      const col = keyCol(from)
      for (let j = from; j >= 0; j--) {
        if (isDash(j) && keyCol(j) === col) return j
        // Shallower than the row's keys: left the row without finding its marker.
        if (rows[j].indent < col) return -1
      }
      return -1
    }
    /**
     * Whether the insert row holding the `config:` at `from` declares
     * `group: true`. YAML gives a mapping's keys no order, so this reads the
     * whole row — its own `- ` marker plus the key lines at the row's key
     * column — rather than only what happened to be written above.
     */
    const rowDeclaresGroup = (from: number): boolean => {
      const start = rowStart(from)
      if (start === -1) return false
      const markerIndent = rows[start].indent
      const col = keyCol(start)
      for (let j = start; j < rows.length; j++) {
        const row = rows[j]
        if (j > start && row.indent <= markerIndent) break
        // Only the row's own keys: a config body, or a list under another
        // key, is not at the key column or starts with its own `- `.
        if (j > start && (row.indent !== col || isDash(j))) continue
        if (/^\s*-?\s*group:\s*['"]?true['"]?\s*$/u.test(row.line)) return true
      }
      return false
    }
    /**
     * Whether the row holding the `id:` at `from` ALSO declares
     * `disabled: true` — an opt-in row, off unless the user turns it on.
     *
     * Same row span as rowDeclaresGroup, and for the same reason: the marker
     * line and the row's own keys at the key column, never a nested block.
     * `disabled` may be written before or after `id` (#876's bundle writes
     * `id`, then `name`, then `disabled`), so this reads the whole row.
     */
    const rowDeclaresDisabled = (from: number): boolean => {
      const start = rowStart(from)
      if (start === -1) return false
      const markerIndent = rows[start].indent
      const col = keyCol(start)
      for (let j = start; j < rows.length; j++) {
        const row = rows[j]
        if (j > start && row.indent <= markerIndent) break
        if (j > start && (row.indent !== col || isDash(j))) continue
        if (/^\s*-?\s*disabled:\s*true\s*$/u.test(row.line)) return true
      }
      return false
    }

    /**
     * Whether the row holding the `id:` at `from` declares `disabled` with
     * a value that is not the literal `true` or `false` — an expression such
     * as `disabled: !!js …`, or anything else the market cannot read (#1043).
     * The bundle's own default for such a row is decided by the host at
     * compose time, so a literal written above it never speaks for the user:
     * force-enabling it switches on a row the environment keeps off. A row
     * with NO `disabled` key is not decided at all and stays out — its
     * default is plain "on".
     *
     * Same row span as `rowDeclaresDisabled`, and for the same reason: the
     * marker line and the row's own keys at the key column, never a nested
     * block.
     */
    const rowDeclaresExpressionDisabled = (from: number): boolean => {
      const start = rowStart(from)
      if (start === -1) return false
      const markerIndent = rows[start].indent
      const col = keyCol(start)
      for (let j = start; j < rows.length; j++) {
        const row = rows[j]
        if (j > start && row.indent <= markerIndent) break
        if (j > start && (row.indent !== col || isDash(j))) continue
        const value = /^\s*-?\s*disabled:\s*(.*)$/u.exec(row.line)
        if (value !== null && !/^(?:true|false)\s*$/u.test(value[1])) return true
      }
      return false
    }

    /**
     * Whether the key at `keyIndent` holds a block sequence. YAML lets that
     * sequence sit at the key's own column (`config:` then `- id:` without
     * further indent), so a `- ` there is the value, not a sibling.
     */
    const valueIsList = (from: number, keyIndent: number): boolean => {
      const next = from + 1
      if (next >= rows.length || rows[next].indent < keyIndent) return false
      return isDash(next)
    }
    for (let i = 0; i < rows.length; i++) {
      const { line, trimmed, indent } = rows[i]
      // A `- ` at the payload key's own column is still that key's value.
      if (payloadIndent !== null && indent <= payloadIndent && !(indent === payloadIndent && isDash(i))) {
        payloadIndent = null
      }
      if (insertIndent !== null && indent <= insertIndent && !/^\s*-?\s*(id|name|config):/u.test(line)) {
        insertIndent = null
      }
      if (/^\s*-?\s*insert:\s*$/u.test(line)) {
        insertIndent = indent
        payloadIndent = null
        continue
      }
      // Exactly one block under a row carries loader rows: the `config:` of a
      // `group: true` row whose config is a LIST, because its children are
      // entries. That is the rule userPatchPackageReferences has always
      // applied to this same shape — a plain plugin may use a list of
      // `{ name: … }` as ordinary options, and those must stay payload. Any
      // other block-valued key (`config:`, `tags:`, …) holds data too, so the
      // block is skipped rather than counted.
      // Inside a payload, a nested key is more payload: it must not move the
      // payload's edge, or the payload ends early and its ids count.
      const blockKey = /^\s*-?\s*([A-Za-z_][\w.-]*):\s*$/u.exec(line)
      if (payloadIndent === null && insertIndent !== null && indent > insertIndent && blockKey !== null) {
        // The key's own column, not the line's: when the key sits on a `- `
        // line, the row's later keys share its column and are not payload.
        const col = keyCol(i)
        if (!(blockKey[1] === 'config' && rowDeclaresGroup(i) && valueIsList(i, col))) payloadIndent = col
        continue
      }
      const name = /^\s*-?\s*name:\s*['"]?([^'"\s]+)/.exec(line)
      if (name !== null && !names.includes(name[1])) names.push(name[1])
      const id = /^\s*-?\s*id:\s*['"]?([^'"\s]+)/.exec(line)
      if (id !== null) {
        if (!ids.includes(id[1])) ids.push(id[1])
        // A row that ships switched off is not evidence of anything the USER
        // decided (#876) — see bundleOptOutRowIds. Payload ids (#841) are not
        // rows and never land here.
        if (payloadIndent === null && rowDeclaresDisabled(i) && !disabledIds.includes(id[1])) disabledIds.push(id[1])
        // An expression-decided row is the third shape: neither opt-in nor
        // plain, and the market must not write over it (#1043).
        if (payloadIndent === null && rowDeclaresExpressionDisabled(i) && !expressionIds.includes(id[1])) expressionIds.push(id[1])
        // The parent of a package's components, gated by an expression: its
        // switch is the market's alone, because the plugins page toggles the
        // components under it, never the group itself (#1305).
        if (payloadIndent === null && rowDeclaresExpressionDisabled(i) && rowDeclaresGroup(i) && !groupGateIds.includes(id[1])) groupGateIds.push(id[1])
        // A top-level `- id:` row closes any open insert block: it is a
        // sibling of `- insert:`, not a member of it.
        if (insertIndent !== null && indent > insertIndent) {
          if (payloadIndent === null && !insertedIds.includes(id[1])) insertedIds.push(id[1])
        } else if (indent <= (insertIndent ?? -1)) {
          insertIndent = null
        }
      }
    }
  }
  return { names, ids, insertedIds, disabledIds, expressionIds, groupGateIds }
}

/**
 * Where a package's bundle patches live, according to the package itself.
 *
 * `dsh.bundle.patch` is the package's own declaration and the only place the
 * answer is written down. The host accepts a string (one file) or an ordered
 * array of files — official dsh-web-app ships five — and composes them in
 * order (`bundlePatchFiles` in dsh-app-boot). The market's read side hands
 * down no verdict, so an array contributes its string items in order and an
 * unreadable manifest or a declaration that is neither string nor array
 * answers none instead of throwing (#792) — the same tolerance check.ts's
 * `declaredList` applies to the boot check (#676). The path may name a
 * subdirectory (`aegis` declares `./extensions/dsh/cordis.patch.yml`), not
 * just the package root — callers that assumed the root file made a plugin
 * with a declared patch look like one with none (#646) — so the resolution
 * rule lives here, once.
 *
 * @param dir - the installed package directory.
 * @returns the declared patch files' paths in declaration order, empty when
 *   the manifest names none (or cannot be read).
 */
export function declaredBundlePatchFiles(dir: string): string[] {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dsh?: { bundle?: { patch?: unknown } }
    }
    const declared = manifest.dsh?.bundle?.patch
    let files: string[] = []
    if (typeof declared === 'string') {
      files = declared === '' ? [] : [declared]
    } else if (Array.isArray(declared)) {
      files = declared.filter((file): file is string => typeof file === 'string')
    }
    return files.map(file => join(dir, file))
  } catch {
    return []
  }
}

function readBundlePatchRows(dir: string): { names: string[]; ids: string[]; insertedIds: string[] } {
  try {
    const rows: { names: string[]; ids: string[]; insertedIds: string[] } = { names: [], ids: [], insertedIds: [] }
    for (const file of declaredBundlePatchFiles(dir)) {
      const parsed = parsePatchRows(readFileSync(file, 'utf8'))
      rows.names.push(...parsed.names)
      rows.ids.push(...parsed.ids)
      rows.insertedIds.push(...parsed.insertedIds)
    }
    return rows
  } catch {
    // All or nothing: one unreadable file voids the whole declaration. The
    // host's loadOverlayPatches throws on a missing overlay file and
    // loadProfileDirectory then skips the ENTIRE bundle — a partially
    // applied list would judge a package the host never loads.
    return { names: [], ids: [], insertedIds: [] }
  }
}

/** The profile manifest's `dsh.profile.bundles` — what the CLI reconciled. */
export function readProfileBundles(profileDirectory: string): string[] {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDirectory, 'package.json'), 'utf8')) as {
      dsh?: { profile?: { bundles?: unknown } }
    }
    const bundles = manifest.dsh?.profile?.bundles
    return Array.isArray(bundles) ? bundles.filter((name): name is string => typeof name === 'string') : []
  } catch {
    return []
  }
}

/**
 * Write the profile manifest atomically: a temp file in the same directory is
 * written first, then renamed over package.json, so a crash mid-toggle never
 * leaves a half-written manifest (the same guarantee order.ts's writer gives
 * the reorder path). The trailing newline + 2-space indent match how every
 * other writer in this repo serializes the manifest.
 */
function writeManifestAtomic(manifestPath: string, manifest: unknown): void {
  writeFileAtomicSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
}

/**
 * Drop one bundle from the profile manifest's `dsh.profile.bundles`, leaving
 * the package installed as a dependency. This is the carrier-bundle half of a
 * toggle-off (#224): a bundle whose patch reconfigures plugins it does NOT own
 * (dsh-postgres-backends disables session-persistence-jsonl and reroutes
 * storage-domain) keeps applying those side-effect rows on every boot while it
 * stays in the stack, and the #147 ownership rule deliberately never writes
 * them — so removing the bundle from the stack is the only thing that stops
 * them all at once. The package itself stays installed; enabling re-adds it.
 * @returns true when the bundle was present and removed.
 */
export function removeProfileBundle(profileDirectory: string, name: string): boolean {
  const manifestPath = join(profileDirectory, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    dsh?: { profile?: { bundles?: unknown } }
  }
  const bundles = manifest.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return false
  const next = bundles.filter((entry): entry is string => typeof entry !== 'string' || entry !== name)
  if (next.length === bundles.length) return false
  manifest.dsh ??= {}
  manifest.dsh.profile ??= {}
  manifest.dsh.profile.bundles = next
  writeManifestAtomic(manifestPath, manifest)
  return true
}

/** Undo one switch's removal without replacing other manifest fields or a
 * bundle order edited by another writer. The caller holds the profile lock. */
export function restoreRemovedProfileBundle(
  profileDirectory: string,
  name: string,
  before: ProfileManifestSnapshot,
): boolean {
  if (!before.profileBundles.present || !Array.isArray(before.profileBundles.value)) return false
  const previous: unknown[] = before.profileBundles.value
  const originalIndex = previous.indexOf(name)
  if (originalIndex === -1) return false
  const manifestPath = join(profileDirectory, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    dependencies?: Record<string, string>
    dsh?: { profile?: { bundles?: unknown } }
  }
  const profile = manifest.dsh?.profile
  const current: unknown = profile?.bundles
  if (profile === undefined || !Array.isArray(current) || current.includes(name)
    || manifest.dependencies?.[name] !== before.dependencies[name]) return false

  const remaining = previous.filter(entry => entry !== name)
  if (isDeepStrictEqual(current, remaining)) {
    profile.bundles = previous
  } else {
    // Nearby surviving entries keep the old position meaningful even
    // when someone has added, removed, or moved other bundles.
    if (previous.lastIndexOf(name) !== originalIndex) return false
    const earlier = new Set(previous.slice(0, originalIndex))
    const later = new Set(previous.slice(originalIndex + 1))
    const left = current.findLastIndex(entry => earlier.has(entry))
    const right = current.findIndex(entry => later.has(entry))
    if ((left === -1 && right === -1) || (right !== -1 && left >= right)) return false
    current.splice(right === -1 ? left + 1 : right, 0, name)
  }
  writeManifestAtomic(manifestPath, manifest)
  return true
}

/**
 * Re-add a bundle to `dsh.profile.bundles` after a carrier toggle-off (#224).
 * Idempotent: a bundle already present is left untouched. The name is appended
 * (the install flow appends too); the loader re-validates ordering on the next
 * composition, so a declared before/after rule surfaces there rather than here.
 * @returns true when the bundle was added, false when it was already present.
 */
export function addProfileBundle(profileDirectory: string, name: string): boolean {
  const manifestPath = join(profileDirectory, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    dsh?: { profile?: { bundles?: unknown } }
  }
  manifest.dsh ??= {}
  manifest.dsh.profile ??= {}
  const existing = manifest.dsh.profile.bundles
  const bundles = Array.isArray(existing) ? existing.filter((entry): entry is string => typeof entry === 'string') : []
  if (bundles.includes(name)) return false
  bundles.push(name)
  manifest.dsh.profile.bundles = bundles
  writeManifestAtomic(manifestPath, manifest)
  return true
}

/**
 * Loader entry ids a newly added package would collide on with bundles the
 * profile ALREADY loads (#122).
 *
 * Cordis hard-fails the whole tree on a duplicate id, so this is not a
 * cosmetic conflict: installing a TUI bundle into a web profile (both
 * declare `id: storage`) leaves DSH unable to start at all, with an error
 * naming neither plugin. Checked against the profile's own bundle list so a
 * package is never compared with itself.
 * @returns colliding ids mapped to the already-installed bundle that owns them.
 */
export function conflictingEntryIds(
  profileDirectory: string,
  candidate: string,
  installedBundles: readonly string[],
): { id: string; owner: string }[] {
  // INSERTED ids on both sides, not every id in the file. What bricks the
  // next boot is two entries created under one id; a row that merely
  // CONFIGURES another plugin's entry creates nothing, so counting it here
  // refuses a legitimate plugin outright — the same distinction #147 drew
  // for the disable path, which this guard was left out of.
  const mine = bundlePatchInsertedIds(join(profileDirectory, 'node_modules', candidate))
  if (mine.length === 0) return []
  const conflicts: { id: string; owner: string }[] = []
  for (const bundle of installedBundles) {
    if (bundle === candidate) continue
    const theirs = new Set(bundlePatchInsertedIds(join(profileDirectory, 'node_modules', bundle)))
    for (const id of mine) {
      if (theirs.has(id) && !conflicts.some(hit => hit.id === id)) conflicts.push({ id, owner: bundle })
    }
  }
  return conflicts
}

/**
 * Whether the loader has anything to load for this package: its own entry
 * artifact, or — for CARRIER bundles — patch rows naming other packages that
 * do have one.
 *
 * Carriers are why `entryArtifactExists` alone is the wrong test (#103):
 * `@linxin666/dsh-skins` ships skin assets plus a patch mounting
 * `@linxin666/dsh-client-ui-skin-center`, and declares no main/exports/
 * index.js of its own. Judged by its own entry it looks like the
 * source-only checkout the #18 guard removes — so the market both flagged it
 * broken AND uninstalled it right after installing.
 * @param profileDirectory - resolved profile directory (host-authoritative under Desktop).
 * @param name - installed package name.
 */
export function hasLoadableEntry(profileDirectory: string, name: string, hostDirectory?: string | null): boolean {
  const dir = join(profileDirectory, 'node_modules', name)
  if (entryArtifactExists(dir)) return true
  // A carrier is only sound when something it mounts is itself loadable.
  // Targets resolve hoisted (the dsh profile default), nested under the
  // carrier, or — #203 — one level up: pnpm hoists shared/in-box packages to
  // `<profiles>/node_modules` when the profile is a workspace member, the
  // same workspace-root fallback readProfileVisibleVersion (check.ts) already
  // uses. A carrier naming an in-box package (@deepseek-ai/dsh-mcp-client and
  // similar) resolves there and nowhere this function used to look, so pnpm
  // exiting 0 was immediately followed by the market removing what it had
  // just, correctly, installed.
  const workspaceRoot = dirname(profileDirectory)
  const targets = bundlePatchTargets(dir).filter(target => target !== name)
  // #1091: a pure patch carrier may mount its OWN subpaths rather than other
  // packages — `@wufeng0105/dsh-enhance/auto-approve/index.js`, `./ui/index.js`.
  // Every probe below treats a target as a package directory, so those became
  // `<dir>/auto-approve/index.js/package.json` and could never resolve: pnpm
  // installed a carrier that shipped complete, and validateAddedPlugins
  // reported it broken and removed it right afterwards. A target that lives
  // inside this package names a file, and that is all this check needs to see.
  if (targets.some(target => selfTargetExists(dir, name, target))) return true
  if (targets.some(target => entryArtifactExists(join(profileDirectory, 'node_modules', target))
    || entryArtifactExists(join(dir, 'node_modules', target))
    || entryArtifactExists(join(workspaceRoot, 'node_modules', target)))) return true
  // #906: the host's OWN packages live in its install tree, not in any
  // profile node_modules — `<install>/dsh/node_modules/...`, often inside
  // app.asar. A carrier whose patch mounts nothing but in-box packages
  // (@deepseek-ai/dsh-mcp-client and the like) therefore failed every root
  // above, was reported "broken", and — through validateAddedPlugins — was
  // uninstalled right after a successful install. `undefined` resolves the
  // install dir lazily (only carriers pay for it); `null` means "do not look".
  //
  // Inside app.asar the probe is blind for EVERY @deepseek-ai/ name (the
  // same measurement behind #676), so there identity decides instead of the
  // filesystem — the host publishes that scope, and our own composer loads
  // those packages from the archive at boot.
  const host = hostDirectory === undefined ? findDshInstallDir() : hostDirectory
  if (host === null || targets.length === 0) return false
  const packaged = /[/\\]app\.asar[/\\]/iu.test(host)
  return targets.some(target => packaged && target.startsWith('@deepseek-ai/')
    || packageResolvableFrom(join(host, 'package.json'), target))
}

/**
 * Whether a patch target names a file INSIDE the carrier itself (#1091).
 *
 * Two spellings are in use: the package's own name as a prefix
 * (`@scope/enhance/auto-approve/index.js`) and a relative path
 * (`./ui/index.js`). A relative path that climbs out of the package is
 * refused rather than followed — the point is a file this package ships.
 */
function selfTargetExists(dir: string, name: string, target: string): boolean {
  const relative = target.startsWith(`${name}/`)
    ? target.slice(name.length + 1)
    : target.startsWith('./') ? target.slice(2) : null
  if (relative === null || relative === '') return false
  if (relative.split('/').includes('..')) return false
  try {
    return statSync(join(dir, relative)).isFile()
  } catch {
    // Missing or unreadable: this target says nothing, and the package-dir
    // probes below still get their chance.
    return false
  }
}

/** Whether `target` resolves from the host's own dependency tree. */
function packageResolvableFrom(anchorPackageJson: string, target: string): boolean {
  try {
    const paths = createRequire(anchorPackageJson).resolve.paths(target) ?? []
    return paths.some(searchPath => existsSync(join(searchPath, target, 'package.json')))
  } catch {
    // An unreadable anchor says nothing about the target: treat as absent
    // rather than loadable, so the caller keeps its conservative answer.
    return false
  }
}

/** Plugin subdirectories (depth 2) of a collection checkout, as relative paths. */
export function pluginSubdirs(root: string): string[] {
  const found: string[] = []
  let level1: string[] = []
  try {
    level1 = readdirSync(root, { withFileTypes: true })
      .filter(dirent => dirent.isDirectory() && /^[A-Za-z0-9_.-]+$/.test(dirent.name) && dirent.name !== 'node_modules')
      .map(dirent => dirent.name)
  } catch {
    return found
  }
  for (const sub of level1) {
    if (hasDshManifest(join(root, sub))) {
      found.push(sub)
      continue
    }
    try {
      for (const inner of readdirSync(join(root, sub), { withFileTypes: true })) {
        if (!inner.isDirectory() || !/^[A-Za-z0-9_.-]+$/.test(inner.name) || inner.name === 'node_modules') continue
        if (hasDshManifest(join(root, sub, inner.name))) found.push(`${sub}/${inner.name}`)
      }
    } catch { /* unreadable level — skip */ }
    if (found.length >= 8) break
  }
  return found.slice(0, 8)
}

/**
 * Allow the given packages' build scripts in the profile's
 * pnpm-workspace.yaml `allowBuilds` block (the key dsh profiles use),
 * merging with existing entries and leaving the rest of the yaml intact.
 * (#6 by @qichuang321.)
 * @returns every package now allowed.
 */
/**
 * Quote a YAML block-mapping key when a plain scalar would be invalid.
 * Scoped npm names start with `@` — a reserved YAML indicator — so an
 * unquoted `@scope/pkg: true` entry breaks the whole pnpm-workspace.yaml
 * for every later pnpm run in the profile (and for the market itself).
 * Keys containing `: ` or ending with `:` are quoted for the same reason;
 * git keys like `name@git+https://…` keep their existing plain form.
 */
function quoteYamlKey(key: string): string {
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(key) || /:(\s|$)/.test(key)) {
    return `'${key.replace(/'/g, "''")}'`
  }
  return key
}

/** The allowBuilds block(s) of a pnpm-workspace.yaml, read into one map. */
function readAllowBuildsMap(yaml: string): {
  map: Record<string, string>
  blockRe: RegExp
  blockMatch: RegExpMatchArray | null
} {
  const blockRe = /allowBuilds:[ \t]*\r?\n((?:[ \t]+[^\r\n]*\r?\n?)*)/g
  const map: Record<string, string> = {}
  // Every block, not just the first: a profile already broken by the bug
  // above carries two, and merging them is what repairs it — dropping the
  // extra silently would also drop whatever approvals it held.
  const blockMatches = [...yaml.matchAll(blockRe)]
  const blockMatch = blockMatches[0] ?? null
  for (const match of blockMatches) {
    for (const line of match[1].split(/\r?\n/)) {
      // The key itself may contain colons: git-hosted deps are only matched
      // by a `name@git+https://…` key (#68). The anchored boolean tail makes
      // the split land on the LAST colon, never inside a `://` — and doubles
      // as the placeholder filter: pnpm's failed-install bug (#11535, seen
      // in our #56) writes a literal "set this to true or false" value,
      // which breaks every later approval until the entry is dropped.
      const m = /^[ \t]+(\S.*?)\s*:\s*(true|false)?\s*$/.exec(line)
      if (m === null || m[1] === '') continue
      // Entries this fix wrote may carry single/double quotes around the key
      // (reserved indicators like `@` cannot start a plain scalar); strip
      // them so the map key is the bare package name and a later rewrite
      // never nests quotes.
      let key = m[1]
      if (key.length >= 2
        && (key[0] === "'" && key[key.length - 1] === "'" || key[0] === '"' && key[key.length - 1] === '"')) {
        key = key.slice(1, -1)
      }
      map[key] = m[2] ?? 'true'
    }
  }
  return { map, blockRe, blockMatch }
}

/** Write `map` back as the file's single allowBuilds block, in its own line endings. */
function writeAllowBuildsMap(
  file: string,
  yaml: string,
  map: Record<string, string>,
  blockRe: RegExp,
  blockMatch: RegExpMatchArray | null,
): void {
  // Write back in the file's OWN line ending. Rewriting a CRLF workspace
  // file with LF would leave it mixed, which is the same class of mess this
  // fix exists to clean up.
  const eol = /\r\n/.test(yaml) ? '\r\n' : '\n'
  const block = Object.entries(map).map(([k, v]) => `  ${quoteYamlKey(k)}: ${v}`).join(eol)
  const blockText = `allowBuilds:${eol}${block}${eol}`
  let next: string
  if (blockMatch === null) {
    next = `${yaml.replace(/\r?\n?$/, eol)}${blockText}`
  } else {
    // The merged block replaces the first occurrence; any further ones are
    // the duplicates this bug created and are dropped — their entries are
    // already folded into `map` above, so nothing is lost.
    let seen = 0
    next = yaml.replace(blockRe, () => (seen++ === 0 ? blockText : ''))
  }
  writeFileSync(file, next)
}

/**
 * Allow the given packages' build scripts in the profile's
 * pnpm-workspace.yaml `allowBuilds` block (the key dsh profiles use),
 * merging with existing entries and leaving the rest of the yaml intact.
 * (#6 by @qichuang321.)
 * @returns every package now allowed.
 */
export function setAllowBuilds(profile: string, packages: string[], explicitDir?: string): string[] {
  const file = join(profileDir(profile, explicitDir), 'pnpm-workspace.yaml')
  let yaml = ''
  try { yaml = readFileSync(file, 'utf8') } catch { /* created below */ }
  // `\r?\n`, not `\n`: a CRLF pnpm-workspace.yaml (every Windows editor, and
  // git with core.autocrlf=true) put a `\r` between `allowBuilds:` and the
  // newline, so the old pattern never matched an EXISTING block and appended
  // a second one. Two top-level `allowBuilds:` keys is invalid YAML, and pnpm
  // then refuses every install in that profile — not just the one that
  // triggered it (#231 by @MichengAI).
  const { map, blockRe, blockMatch } = readAllowBuildsMap(yaml)
  // What may be written, and nothing else. The allowlist is not a host
  // trust boundary — every key here is derived from the profile's OWN
  // manifest or the curated catalog — it is what stops a caller writing
  // arbitrary text into a file pnpm parses, so each form is spelled out
  // exactly rather than loosened into "anything with a URL in it".
  //
  // A path segment must start with something other than a dot, which is how
  // `..` traversal would otherwise enter a shape that looks like a repo.
  const SEG = '[A-Za-z0-9_-][A-Za-z0-9_.-]*'
  const NAME = '[A-Za-z0-9@/_.-]+'
  const SHA = '[0-9a-f]{40}(?:[0-9a-f]{24})?'
  // A dependency pnpm resolved from a BRANCH keys its decision by the ref,
  // not by a commit: `name@https://codeload.github.com/o/r/tar.gz/refs/heads/main`
  // (#1034). The ref is path segments only — no `.`/`..`, no empty piece —
  // so it cannot walk out of the URL it is written into.
  const REF = `refs/(?:heads|tags)/${SEG}(?:/${SEG})*`
  // pnpm's exact monorepo key includes the selected directory; dropping it
  // makes approve-and-retry write only a bare name that git builds ignore.
  const DIR = '(?!\\.{1,2}(?:/|$))[A-Za-z0-9_.-]+'
  const SUBPATH = `path:/${DIR}(?:/${DIR})*`
  // The stable clone-URL key: github's (#68) and, since #637, every other
  // host's — pnpm keys a git dependency by the remote it would clone, whoever
  // serves it. Optionally pinned to a commit, which is the form pnpm 11.8.0
  // names for a plain remote. https only: the market installs from https
  // remotes, and an http key would authorize a source it never writes.
  //
  // The `.git` suffix is optional because pnpm keys the remote exactly as it
  // was spelled: measured on 12.4.1, a remote installed without `.git`
  // authorizes under `name@git+…/repo` and NOT under `…/repo.git`, so
  // requiring the suffix dropped a correctly derived key on its way out, and
  // appending it would have written one pnpm never reads.
  const GIT_KEY_RE = new RegExp(
    `^${NAME}@git\\+https://[A-Za-z0-9_.-]+(?::\\d{1,5})?/${SEG}(?:/${SEG})*(?:\\.git)?(?:#${SHA}(?:&${SUBPATH})?|#${SUBPATH})?$`,
  )
  // The commit-pinned download a host serves, which is what pnpm below 11.21
  // matches instead (#285): codeload for github, the project archive for
  // gitlab.com and bitbucket.org (#637). Each branch names its host and its
  // exact path shape.
  const ARCHIVE_KEY_RE = new RegExp(
    `^${NAME}@https://(?:`
    + `codeload\\.github\\.com/${SEG}/${SEG}/tar\\.gz/(?:${SHA}|${REF})`
    + `|bitbucket\\.org/${SEG}/${SEG}/get/(?:${SHA}|${REF})\\.tar\\.gz`
    + `|gitlab\\.com/${SEG}(?:/${SEG})+/-/archive/(?:${SHA}|${REF})/${SEG}-(?:${SHA}|${REF})\\.tar\\.gz`
    + `)(?:#${SUBPATH})?$`,
  )
  for (const pkg of packages) {
    if (/^[A-Za-z0-9@/_.-]+$/.test(pkg) || GIT_KEY_RE.test(pkg) || ARCHIVE_KEY_RE.test(pkg)) map[pkg] = 'true'
  }
  writeAllowBuildsMap(file, yaml, map, blockRe, blockMatch)
  return Object.keys(map)
}

/**
 * Remove the allowBuilds keys pnpm cannot parse as a version range, and say
 * which (#698).
 *
 * pnpm reads an allowBuilds key as `name@<version union>`, and on 10.26 to
 * the latest 10.x and on 11.0 to 11.5 a git or archive source there —
 * `name@git+https://…`, `name@https://codeload…` — is rejected as
 * "Invalid versions union … Use exact versions only". Not the one entry: the
 * whole workspace file, so EVERY later pnpm command in the profile fails,
 * including installs that have nothing to do with it. Measured on 9.15,
 * 10.0 through 10.29, 11.0 through 11.8, 11.21 and 12.4; 10.25 and below
 * ignore allowBuilds and 11.6 and above accept these keys.
 *
 * Those are exactly the keys the market writes for a git source (#68, #285,
 * #637), because the pnpm versions that need them to authorize anything
 * read them fine. On the versions in between, a bare name is what
 * authorizes a git dependency — measured on 10.29 — and it is kept.
 *
 * @returns the keys removed; empty when nothing matched, in which case the
 *   file is left untouched.
 */
export function dropUnparseableBuildKeys(profile: string, explicitDir?: string): string[] {
  const file = join(profileDir(profile, explicitDir), 'pnpm-workspace.yaml')
  let yaml: string
  try { yaml = readFileSync(file, 'utf8') } catch { return [] }
  const { map, blockRe, blockMatch } = readAllowBuildsMap(yaml)
  // A key is a source rather than a version when what follows the name's own
  // `@` starts a URL scheme. Scoped names begin with `@`, so the separator is
  // the first `@` after position 0.
  const removed = Object.keys(map).filter(key => {
    const at = key.indexOf('@', 1)
    return at > 0 && /^(?:git\+|https?:)/.test(key.slice(at + 1))
  })
  if (removed.length === 0) return []
  for (const key of removed) delete map[key]
  writeAllowBuildsMap(file, yaml, map, blockRe, blockMatch)
  return removed
}

/** One `minimumReleaseAgeExclude` entry, split into its name and its versions. */
interface ReleaseAgeExcludeRule {
  name: string
  /** The version union exactly as written, or null when the entry names no version. */
  selector: string | null
}

/**
 * Split `name@1.2.3 || 1.4.0` into its package name and selector.
 *
 * A scoped name begins with `@`, so the separator is the first `@` AFTER
 * position 0; an entry with no `@` at all excludes every version of that
 * name. Anything this cannot read exactly returns null, and the caller then
 * leaves the file alone rather than rewriting a line it misread.
 */
function splitReleaseAgeExclude(entry: string): ReleaseAgeExcludeRule | null {
  // The caller decodes the complete YAML scalar first. Stripping quotes or
  // whitespace here would reinterpret malformed input as a different rule.
  const text = entry
  const at = text.indexOf('@', text.startsWith('@') ? 1 : 0)
  if (at === -1) return isPackageName(text) ? { name: text, selector: null } : null
  const name = text.slice(0, at)
  const selector = text.slice(at + 1)
  // Only exact versions and their unions can be merged without interpreting
  // ranges, escapes or a line break inside a version as a wider exemption.
  const number = '(?:0|[1-9][0-9]*)'
  const prerelease = `(?:${number}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`
  const version = `${number}\\.${number}\\.${number}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?`
  if (!isPackageName(name) || !new RegExp(`^${version}(?:[ \\t]*\\|\\|[ \\t]*${version})*$`).test(selector)) return null
  return { name, selector }
}

/**
 * Whether a name read out of the file is a package name at all.
 *
 * The last line of defence (#820): a misread — a folded entry's unterminated
 * quote read as a name — used to be re-emitted with the quote doubled, and the
 * repair then ran once per operation, doubling the file each time until every
 * pnpm command in the profile failed on it. A name that is not a package name
 * is unreadable input, and unreadable input leaves the file alone.
 */
function isPackageName(name: string): boolean {
  return /^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+$/.test(name)
}

/**
 * The parsed `minimumReleaseAgeExclude` block of a profile workspace file.
 *
 * Both the #732 merge and the uninstall cleanup (#1093) rewrite this block, and
 * both must leave every shape they cannot read exactly alone: an unreadable
 * entry is skipped, never rewritten from a guess.
 */
interface ReleaseAgeBlock {
  file: string
  yaml: string
  blockRe: RegExp
  eol: string
  indent: string
  items: ReleaseAgeItem[]
}

/** One parsed block line. */
type ReleaseAgeItem =
  | { kind: 'comment'; line: string }
  | { kind: 'entry'; rule: ReleaseAgeExcludeRule; quoted: boolean; original: string; comment: string | null }

function readReleaseAgeBlock(file: string): ReleaseAgeBlock | null {
  let yaml: string
  try { yaml = readFileSync(file, 'utf8') } catch { return null }
  // Block form only: `minimumReleaseAgeExclude:` then INDENTED lines — `- <entry>`
  // entries, comment lines among them, and the continuations of a folded entry.
  // Two shapes used to end the block early, each truncating the entry cut by it:
  // a comment line inside the block (#816), and a folded entry — pnpm wrapping a
  // long `||` union across two lines — whose continuation is indented but does
  // not start with `-` (#820). The truncated first line is still a legal
  // single-line match, so nothing downstream noticed: its unterminated quote
  // read as a package name, and the repair rewrote the line it had misread, once
  // per run. The boundary now spans every indented line, so those shapes are
  // seen whole. Blank lines must not truncate a block either: otherwise an
  // unreadable continuation below one could escape validation before a write.
  const blockRe = /^minimumReleaseAgeExclude:[ \t]*\r?\n((?:(?:[ \t]+[^\r\n]*|[ \t]*#[^\r\n]*)\r?\n?|\r?\n)*)/m
  const block = blockRe.exec(yaml)
  if (block === null) return null
  const eol = /\r\n/.test(yaml) ? '\r\n' : '\n'
  const indentMatch = /^([ \t]+)-/m.exec(block[1])
  const indent = indentMatch === null ? '  ' : indentMatch[1]

  /**
   * The block in its original order. Comment lines are kept verbatim; an
   * entry keeps its trailing ` # …` comment, which YAML only recognises after
   * whitespace. A `#` anywhere else in an entry is not something this can
   * read exactly, so the file is left alone.
   */
  const items: ReleaseAgeItem[] = []
  const physical = block[1].split(/\r?\n/)
  if (physical[physical.length - 1] === '') physical.pop()
  for (let i = 0; i < physical.length; i++) {
    const line = physical[i]
    if (line.trim() === '' || /^[ \t]*#/.test(line)) {
      items.push({ kind: 'comment', line })
      continue
    }
    const m = /^([ ]+)-[ ]+(\S.*)$/.exec(line)
    if (m === null || m[1] !== indent || !/^[A-Za-z0-9._~@'"-]/.test(m[2])) return null
    const raw = [line]
    // Only uninterrupted, more-indented continuation lines are supported.
    // The YAML parser, rather than a string join, determines folding/escapes.
    while (i + 1 < physical.length) {
      const next = physical[i + 1]
      if (next.trim() === '' || /^[ \t]*#/.test(next)) break
      const spaces = /^ +/.exec(next)?.[0].length ?? 0
      if (spaces <= indent.length) break
      raw.push(next)
      i++
    }
    let value: unknown
    try {
      // Keep the pre-existing repair of single-line, unquoted scoped names
      // (#732). YAML itself forbids a plain scalar starting with `@`.
      value = m[2].startsWith('@') && raw.length === 1
        ? m[2].replace(/[ \t]+#.*$/, '').trimEnd()
        : load(raw.join('\n'), { schema: JSON_SCHEMA })
      if (Array.isArray(value) && value.length === 1) value = value[0]
    } catch { return null }
    if (typeof value !== 'string') return null
    const rule = splitReleaseAgeExclude(value)
    if (rule === null) return null
    const comment = /[ \t]+(#[^\r\n]*)$/.exec(raw[raw.length - 1])?.[1] ?? null
    items.push({ kind: 'entry', rule, quoted: /^['"]/.test(m[2]), original: raw.join(eol), comment })
  }

  return { file, yaml, blockRe, eol, indent, items }
}

/**
 * Make a profile's `minimumReleaseAgeExclude` readable again (#732).
 *
 * pnpm appends a second rule for a package that already has one, while its
 * `evaluateVersionPolicy` honours only the FIRST rule per package name — so
 * its own new entry is dead, the young version stays unexcluded, and every
 * later command in that profile fails lockfile verification with
 * ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION, including commands that have nothing
 * to do with that package.
 *
 * (#733 reported a separate, unexplained 80 GiB allocation abort on pnpm
 * 12.4.1 that its author first tied to the union spelling. Review on that
 * issue — and the reporter's own follow-up, which could no longer reproduce it
 * — settled that `name@a || b` is a documented pnpm form, that the validator's
 * "Use exact versions only" is about ranges and name patterns, and that the
 * abort is not this market's to fix. Do not "repair" a union into a bare name
 * on the strength of it: see below.)
 *
 * pnpm WRITES this key itself, and one of the forms it writes is what breaks a
 * profile (#732): pnpm 11.7.0 APPENDS a second rule for a package that already
 * has one, while its `evaluateVersionPolicy` honours only the FIRST rule per
 * package name. Its own new entry is therefore dead, the young version stays
 * unexcluded, and every later command in that profile fails lockfile
 * verification with ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION — installs, updates
 * and uninstalls alike, including ones that have nothing to do with that
 * package. Merging the same-name rules into one makes the file readable again.
 *
 * The merge keeps the UNION of the versions the file already lists
 * (`name@1.2.3 || 1.4.0`), which is a documented pnpm spelling. What this
 * deliberately does NOT do is collapse a version list to a bare package name:
 * a bare name exempts EVERY version of that package from the cooldown, which
 * is wider than what the file says, and the market pins exact versions
 * precisely so a fresh install cannot silently land on an older release
 * (#594). A form the file cannot be read exactly from is left alone.
 *
 * @returns the package names whose rules were merged; empty when the file
 *   needed no repair or could not be repaired, in which case it is left
 *   byte-for-byte as it was.
 */
/**
 * Remove one package's `minimumReleaseAgeExclude` rows (#1093).
 *
 * pnpm writes this key itself when it installs a version still inside the
 * fresh-release wait, and it writes one row for the package plus one per
 * platform subpackage. Uninstalling took the dependency out of the manifest
 * and the lockfile but left those rows behind, pinned to versions of a package
 * the profile no longer has. They are not only noise: they read as live policy
 * to anyone diagnosing a release-age refusal months later.
 *
 * Only rows naming this package are dropped. A platform subpackage
 * (`@typescript/typescript-darwin-arm64`) is a DIFFERENT package name, and
 * nothing in the file says which main package it belongs to — guessing would
 * delete policy that may still be in effect for something installed.
 *
 * With `keepVersion` (the update path) the rows that name that version are
 * kept and only the older ones go.
 *
 * @returns the entries removed, for the caller to log; empty when there is no
 *   such block, no such row, or the file cannot be read exactly (in which case
 *   it is left byte-for-byte as it was).
 */
export function dropReleaseAgeExcludes(profile: string, name: string, explicitDir?: string, keepVersion?: string): string[] {
  const block = readReleaseAgeBlock(join(profileDir(profile, explicitDir), 'pnpm-workspace.yaml'))
  if (block === null) return []
  const { file, yaml, blockRe, eol, items } = block
  const dropped: string[] = []
  const lines = items.flatMap(item => {
    if (item.kind === 'comment') return [item.line]
    if (item.rule.name !== name) return [item.original]
    // After an update (#1093) only rows that do not name the installed version
    // are stale. A row that names it stays whole — it may be the one pnpm just
    // wrote for this very update, which the next install's age check needs. A
    // union that also lists older versions stays too: it is kept or dropped as
    // written, never rewritten, so nothing here can loosen the gate. A bare
    // name already covers every version; that is a policy someone chose, not a
    // leftover.
    if (keepVersion !== undefined) {
      if (item.rule.selector === null) return [item.original]
      if (item.rule.selector.split('||').some(version => version.trim() === keepVersion)) return [item.original]
    }
    dropped.push(item.rule.selector === null ? item.rule.name : `${item.rule.name}@${item.rule.selector}`)
    return []
  })
  if (dropped.length === 0) return []
  // Nothing left but comments: the key itself goes. `minimumReleaseAgeExclude:`
  // with no rows is a null value, and pnpm rejects the file rather than
  // reading it as an empty list.
  const empty = lines.every(line => line.trim() === '' || /^\s*#/.test(line))
  const replacement = empty ? '' : `minimumReleaseAgeExclude:${eol}${lines.join(eol)}${eol}`
  writeFileSync(file, yaml.replace(blockRe, () => replacement))
  return dropped
}

export function mergeDuplicateReleaseAgeExcludes(profile: string, explicitDir?: string): string[] {
  const block = readReleaseAgeBlock(join(profileDir(profile, explicitDir), 'pnpm-workspace.yaml'))
  if (block === null) return []
  const { file, yaml, blockRe, eol, indent, items } = block
  const entries = items.flatMap(item => item.kind === 'entry' ? [item] : [])
  const byName = new Map<string, {
    selectors: Set<string>
    allVersions: boolean
    quoted: boolean
    count: number
  }>()
  const order: string[] = []
  for (const { rule, quoted } of entries) {
    let group = byName.get(rule.name)
    if (group === undefined) {
      group = { selectors: new Set(), allVersions: false, quoted: false, count: 0 }
      byName.set(rule.name, group)
      order.push(rule.name)
    }
    group.count += 1
    group.quoted = group.quoted || quoted
    if (rule.selector === null) group.allVersions = true
    else group.selectors.add(rule.selector)
  }
  /** The one line this package's entry is written as. */
  const produced = (name: string): string => {
    const group = byName.get(name)
    if (group === undefined) return ''
    // A bare name already covers every version, so it stays bare and nothing
    // is widened; one rule stays exactly as it was written, union included.
    // Several rules for one name are the #732 breakage — only the first is
    // ever read — so they become one, as the union of the versions the file
    // already lists.
    const text = group.allVersions ? name : `${name}@${[...group.selectors].join(' || ')}`
    // `@` cannot start a plain scalar in YAML, so a scoped name is written
    // quoted — the way pnpm itself writes one.
    const quoted = group.quoted || text.startsWith('@')
    return `${indent}- ${quoted ? `'${text.replaceAll("'", "''")}'` : text}`
  }
  const rewritten = order.filter(name => {
    const group = byName.get(name)
    if (group === undefined) return false
    return group.count > 1 || name.startsWith('@') && !group.quoted
  })
  if (rewritten.length === 0) return []
  // Each package's one line goes where its FIRST rule was. A later duplicate
  // is dropped, but a comment it carried stays, as a comment line in its place.
  const written = new Set<string>()
  const lines = items.flatMap(item => {
    if (item.kind === 'comment') return [item.line]
    // A valid single rule needs no repair, even when its scalar was folded or
    // used double quotes. Keep it verbatim when repairing another package.
    if (!rewritten.includes(item.rule.name)) return [item.original]
    const suffix = item.comment === null ? '' : ` ${item.comment}`
    if (written.has(item.rule.name)) return item.comment === null ? [] : [`${indent}${item.comment}`]
    written.add(item.rule.name)
    return [`${produced(item.rule.name)}${suffix}`]
  })
  const blockText = `minimumReleaseAgeExclude:${eol}${lines.join(eol)}${eol}`
  // A function replacement: `$&` and friends in a string replacement would
  // be read as capture references.
  writeFileSync(file, yaml.replace(blockRe, () => blockText))
  return rewritten
}
