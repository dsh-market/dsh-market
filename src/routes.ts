/**
 * HTTP routes bridging the browser market UI to the host. This layer only
 * parses requests, calls the service modules, and serializes responses —
 * process spawning lives in dsh-cli.ts, filesystem reads in profile.ts,
 * orchestration in install.ts / themes.ts / updates.ts.
 *
 * Security: the install route executes a shell command, so it accepts only
 * same-origin POSTs and only sources present in the curated registry.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { isDeepStrictEqual } from 'node:util'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { FiberState } from '@deepseek-ai/cordis'
import { load as loadYaml } from 'js-yaml'
import { packageFileFromRegistry } from './catalog-npm.ts'
import { aiRecommend, aiSearch, FindPluginError, resultFor, setUserPluginsReader, setUsesMyPlugins, usesMyPlugins } from './find-plugin.ts'
import { CatalogLoadError, forgetCatalog, loadRegistry, pluginCategories, type Registry, type RegistryPlugin } from './registry.ts'
import { decodeShareCode, encodeShareCode, MAX_SHARE_JSON_BYTES, ShareCodeError } from './share-code.ts'
import {
  catalogConfig, entryAllowed, MAX_USER_CATALOGS, parseCatalogInput, probeCatalog, setUserCatalogs, userCatalogId, type SourceInfo,
} from './catalogs.ts'
import { clientPolicy, getPolicy, pinnedVersion, type Policy } from './policy.ts'
import { registryFor, setNpmrcProfileDir } from './npmrc.ts'
import { BundleError, extractBundle, isInsideOfflineRoot, MAX_BUNDLE_BYTES, type ExtractedBundle } from './offline.ts'
import { settingsNamespaceState } from './settings.ts'
import {
  buildEnvFromUnknown, bundleDeclaredDependencyOwners, bundleLayerTargetOwners, cleanHotDir, clearBrokenPluginState, forgetInstalled, hotMount, hotMountFailure, hotUnmount, isLiveFiber, listHotMounts, listLiveHotMounts, marketStatePath, resetHotState,
  MAX_BLOCKED, MAX_BLOCKED_NAME, MAX_FAVORITES, MAX_NOTE, MAX_UPDATE_EXEMPT,
  mountClientOnlyDeps, purgeMarketState, readMarketState, recordInstalled, recordUpdated, writeMarketState,
  type BrokenReason, type MarketState,
} from './hot.ts'
import { createGroup, deleteGroup, moveGroup, removeFromGroups, renameGroup, setGroupMembers } from './groups.ts'
import { currentLauncherInstallAnchor, dshHostInfo, findDshInstallDir, hostBundledOptionalBundles } from './dsh-install.ts'
import { catalogReleaseManifest, deriveHostCompatibility, DiscoveryManifestIndex, findCompatibleVersion, githubCompatibilityRevision, manifestFacts, type HostCompatibility } from './discovery-compatibility.ts'
import { listHostVersions, previewInstalledAgainstHost } from './installed-host-preview.ts'
import { configurePersistentLog, exportLogs, logEvent, readPersistentLog } from './log.ts'
import { marketFetch } from './net.ts'
import { candidateInsertedIds, findRowIdConflicts, protectedRowIds } from './row-conflicts.ts'
import { catalogReleaseSourceOf, publishedReleaseUpdate, type CatalogReleaseSource } from './release-updates.ts'
import { diagnosePackageManifests } from './diagnostics.ts'
import { classifyDeclarationRemoval, DECLARATION_REMOVAL_COPY } from './declaration-removal.ts'
import {
  BOOT_ID, acceptsManagedAddTarget, cancelActive, probePnpm, progress, provisionPnpm, runDshPlugin, setBuildEnvSource,
  type InstallResult, type PluginCommandRuntime,
} from './dsh-cli.ts'
import { packageOfEntryName } from './entry-identity.ts'
import { PendingRowJournal, repairOrphanedRows } from './pending-rows.ts'
import {
  hasUnsettledPackageRun, loadHostProfileLock, PendingCheckoutLinks, withIdleProfile,
  type CheckoutRecoveryEntry, type CheckoutRecoveryStatus, type PendingCheckoutLink,
} from './pending-checkout-links.ts'
import { addProfileBundle, bundleExpressionRowIds, bundleGroupGateRowIds, bundleOptOutRowIds, bundlePatchInsertedIds, bundlesDroppedFromProfile, declareProfileDependency, dropFromManifest, dropReleaseAgeExcludes, generationManagedNames, gitResolutionCommitFromText, hasDshManifest, hasLoadableEntry, holdsNativeAddon, INBOX_BUNDLES, isDesktopBuiltinPlugin, isDshProfileName, localPackageWatchPaths, lockCommitsFromText, profileDir, readDependencyOwners, readGitResolutionCommit, readInstalled, readInstalledAndBundles, readInstalledManifest, readInstalledPackageName, readInstalledRepoEvidence, readInstalledVersion, readLockCommits, readManifestDeps, readProfileBundles, readProfileManifestSnapshot, removeProfileBundle, parsePatchRows, restoreProfileManifest, restoreRemovedProfileBundle, setAllowBuilds, shippedInsertedRowIds, type InstalledRepoEvidence, type ProfileManifestSnapshot } from './profile.ts'
import { assessCompatibilityFromReport, assessProfile, classifyPeer, introducedDuplicateNames, introducedRisks, type CompatibilityRisk } from './compatibility.ts'
import { runningAgentIds, type AgentsLookup } from './agents.ts'
import { DrainCoordinator, DrainNoop, DrainRefusal, type DrainExecutionResult, type DrainIntent, type DrainMutationGate } from './drain.ts'
import { DrainJournal } from './drain-journal.ts'
import { inProbe, runInProbe } from './probe-context.ts'
import { analyzeProfile, corePackageNames, isSemver, type CheckReport, type DuplicateName } from './check.ts'
import { applyBundleOrder, mergeOrder, readBundleRules, readBundleStack, validateOrder } from './order.ts'
import { applyPreset, deletePreset, listPresets, previewPreset, savePreset } from './presets.ts'
import { createProfileSnapshot, DEFAULT_MAX_SNAPSHOTS, deleteSnapshot, listSnapshots, restoreSnapshot } from './snapshot.ts'
import { readHostRecoveryView, restoreHostRecoveryBackup } from './host-recovery.ts'
import type { StartupRepairSnapshot } from './startup-repair-report.ts'
import { trialValidate } from './trial.ts'
import { catalogRepoKey, findCatalogEntryForLocal, findInstalledAlias, gitCommitOfTarget, githubCommitOfTarget, githubShortcut, githubTargetAtCommit, gitAllowBuildsKey, gitRefOfTarget, gitTargetAtCommit, gitUpdateTarget, hostedRepoKey, lookupRepoFromUrl, pinnedAllowBuildsKeys, installTargetFor, isGenerationLink, isLocalSpec, NPM_NAME_RE, parseSourceUrl, repoOfTarget, restoreBlockedByWorkspace, restoreTargetForLocal, sourceFallbackFor, workspaceProtocolDeps } from './sources.ts'
import { checkoutSourceExists, detachCheckoutLink, failureDetail, groupConflictsByOwner, installApplied, isHostPortCollision, isStaleUpdate, keepCheckoutDetached, parseIgnoredBuildEntries, parseIgnoredBuilds, parsePrepareKey, parsePrepareNotAllowed, pnpmBlockedByOpenFiles, pnpmNeverStarted, pnpmRefusedYoungRelease, recordedCheckoutLink, RELEASE_AGE_OVERRIDE, removeDanglingHostBridge, removeLeftoverProfileLink, restoreCheckoutLink, retargetCollections, updateApplied, validateAddedPlugins, withHoistRecovery, type DetachedCheckoutLink } from './install.ts'
import { classifyPnpmFailure } from './pnpm-compat.ts'
import { asChannel, CHANNELS, DIST_TAG, resolveChannel, type Channel } from './channels.ts'
import {
  activeRegion, asRegion, githubProxyByPolicy, githubProxyManaged, normalizeGithubProxy, REGIONS, routesFor, setActiveRegion,
  setCustomGithubProxy, type Region,
} from './regions.ts'
import { resolveRegion } from './region-probe.ts'
import { acceleratedTarget, resolveHeadCommit } from './accelerate.ts'
import { mismatchedWorkspaceRoot } from './github-install-target.ts'
import { sourceWebUrl, updateNotesFor } from './changelog.ts'
import { isCommitId } from './release-history.ts'
import { activeReleaseBlockers, headlineBlocker, releaseBlockedMessage } from './release-blockers.ts'
import { applyProfileBlockers, checkUpdates, isUpdatablePlugin, compareVersions, fetchNpmLatest, fetchRegistryLatest, invalidateUpdates, readVersionMaturity, resolveDesktopMatureUpdate, resolveGitRemoteHead, isUpgrade, latestPublishedRecently, setUpdateRegistry, versionOnChannel } from './updates.ts'
import { isExactReleaseVersion, isStableReleaseVersion } from './release-candidates.ts'
import { createUpdateNotificationMonitor, type UpdateNotificationInventory, type UpdateNotificationSnapshot } from './update-notifications.ts'
import { DEFAULT_UPDATE_CHECK_INTERVAL_HOURS, isUpdateCheckIntervalHours } from './update-notification-settings.ts'
import { createThemeManager, type LoaderEntry, ThemeActivationInterrupted } from './themes.ts'
import {
  DEFAULT_BODY_STALL_TIMEOUT_MS,
  LARGE_BODY_TOTAL_TIMEOUT_MS,
  RequestBodyTimeoutError,
  RequestBodyTooLargeError,
  readRawBody,
  refuseUnadmitted,
  sameOrigin,
  sendBodyTimeout,
  sendJson,
  type ReadBodyOptions,
} from './http.ts'
import { resolveDshHome } from './home-paths.ts'
import { asHmr, claimInstance, reloadSelf, selfReloadReply, type SelfReloadOutcome } from './self-reload.ts'
import {
  awaitSponsorsBudget,
  getSponsorsDiagnosticsStatus,
  recordSponsorClientFault,
  resolveLocalSponsors,
  SPONSORS_FIRST_PAINT_BUDGET_MS,
  startOpenRefreshIfNeeded,
  startSponsorsRefresh,
  toWireSponsors,
  waitForSponsorsUpdate,
  type OpenRefreshHandle,
} from './sponsors.ts'
import { readTelemetryState, sendOpened, setTelemetryEnabled, startHeartbeat, type HeartbeatOptions } from './telemetry.ts'
import { clearWebdavSecret, readWebdavSecret, webdavSecretFor, writeWebdavSecret } from './webdav-secret.ts'
import {
  clearLocalBackupConfig, LocalBackupError, readLocalBackupConfig, readLocalBackupState,
  readLocalFolderBackup, saveLocalBackupDir, writeLocalFolderBackup,
} from './local-backup.ts'
import { currentActionCardBridge, setActionCardBridge, type ActionCardBridge } from './action-cards.ts'
import { detectedDebugger, detectedSupervisor, restartAllowed, scheduleRestart, servingPort, trustedRestartRequest, trustedDownloadRequest, trustedLocalFolderRequest, trustedSelfUninstallRequest, selfUninstallReachableFrom, type RecoveryHandoffConfig, restartReachableFrom } from './restart.ts'
import type { RecoveryPlugin } from './recovery.ts'
import { activationAfterReplace, brokenClientBundles, bundlePatchIsEmpty, checkClientBundle, defaultHostRuntimeFacts, findUnservedConfigNamespaces, hasHostHalf, hostPeerGate, isDeclaredLibraryDsh, isFreeSearchExtensionDsh, newlyBrokenBundles, peerGateRemedy, verifyActivation } from './verify.ts'
import {
  carrierRowIds, commitComponentSwitchPatch, composedRowName, disableRow, enableRow, findUserPatchPath, foreignRowIds, isProtectedModule, loaderEntryId, packagePatchFlags, rowFlagApplies,
  readComponentSwitchPatch, readUserPatchState, removeRowBlocks, rollbackComponentSwitchPatch, rowIdsForPackage,
  userPatchPackageReferences, writeComponentSwitchPatch,
} from './patch.ts'
import {
  createProfileBackup, downloadWebdav, isNpmrcPath, MAX_BACKUP_BYTES, mergeRestoreManifest, pinRunningDeps, restoreProfileBackup, secretFileCount, unportableDeps, uploadWebdav, validatedBackup, WebdavUrlError,
  type ProfileBackup,
} from './backup.ts'
import {
  createGist, fitsGistLimit, GistError, gistErrorCode, parseGistId, readGist, resolveGistTokenSource, updateGist, verifyGistToken,
} from './gist.ts'
import { MAX_UPDATE_OPERATIONS_V1, UpdateOperationStoreV1, UPDATE_API_V1_SCHEMA } from './update-api-v1.ts'
import { declaredPredecessors, findCatalogRename, findGitToNpmMigration, findNpmTargetEntry, isRegistryRangeSpec, sameLoaderRows, type GitToNpmMigration, type NpmRenameMigration } from './source-migration.ts'

export type { LoaderEntry } from './themes.ts'
export type { UpdateStatus } from './updates.ts'

const DISCOVERY_RETRY_MS = 30_000

/** An exact published release, the only shape the gate can pin. */
const EXACT_RELEASE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/**
 * A dist-tag name: a word, never a version and never a range.
 *
 * `next`, `beta`, `canary` are tags a package publishes; `^0.3.0`, `*` and
 * `1.x` are ranges that name no release at all. Only the first shape is worth
 * asking the registry about (#1404).
 */
const DIST_TAG_NAME = /^[a-z][a-z0-9._-]*$/iu

/**
 * Resolve a dist-tag to the exact release it names.
 *
 * `GET /<pkg>/<tag>` answers with that tag's manifest, so this costs one small
 * request and no packument. A tag the package does not publish is a 404, and
 * every failure — 404, timeout, an answer without a usable version — collapses
 * to null: the caller then refuses the request rather than installing
 * `latest`, which is the whole point of #1436.
 *
 * The registry is the one `.npmrc` routes this package to, so a private scope
 * resolves on the registry its users actually install from.
 */
async function resolveDistTag(npmName: string, tag: string): Promise<string | null> {
  const registry = registryFor(npmName, routesFor(activeRegion()).npmRegistry)
  try {
    const response = await marketFetch(`${registry}/${encodeURIComponent(npmName)}/${encodeURIComponent(tag)}`, {
      signal: AbortSignal.timeout(8000),
      headers: { accept: 'application/json', 'user-agent': 'dsh-market' },
    })
    if (!response.ok) return null
    const body = (await response.json()) as { version?: unknown }
    const version = typeof body.version === 'string' ? body.version : null
    return version !== null && EXACT_RELEASE.test(version) ? version : null
  } catch {
    return null
  }
}

type DiscoveryVerdict = HostCompatibility & { retryAfterMs?: number; catalogChanged?: true }
type DiscoveryPlugin = RegistryPlugin & { compatibilityRevision?: string }
type DiscoveryCatalog = Omit<Registry, 'plugins'> & { plugins: DiscoveryPlugin[] }
const CATALOG_PAGE_SIZE = 256
const CATALOG_SNAPSHOT_TTL_MS = 10 * 60_000

/** These revisions describe the server's catalog, independently of what its source includes. */
const discoveryCatalogs = new WeakMap<Registry, {
  revisions: Map<string, { entry: RegistryPlugin; revision: string }>
  response: DiscoveryCatalog
}>()

function discoveryCatalog(registry: Registry) {
  const previous = discoveryCatalogs.get(registry)
  if (previous !== undefined) return previous
  const revisions = new Map<string, { entry: RegistryPlugin; revision: string }>()
  const plugins = registry.plugins.map((original): DiscoveryPlugin => {
    // Where a bundle's package file sits on this machine is the server's business, not the page's.
    const entry: RegistryPlugin = original.offlineTarball === undefined ? original : (({ offlineTarball: _path, ...rest }) => rest)(original)
    if ((entry.npm == null || entry.npm === '') && typeof entry.url === 'string' && parseSourceUrl(entry.url) !== null) {
      const revision = githubCompatibilityRevision(entry)
      revisions.set(entry.url, { entry, revision })
      return { ...entry, compatibilityRevision: revision }
    }
    if (!Object.hasOwn(entry, 'compatibilityRevision')) return entry
    const { compatibilityRevision: _sourceRevision, ...plugin } = entry as DiscoveryPlugin
    return plugin
  })
  const snapshot = { revisions, response: { ...registry, plugins } }
  discoveryCatalogs.set(registry, snapshot)
  return snapshot
}

function discoveryHints(
  value: unknown, requested: ReadonlySet<string>, validValue: (hint: unknown) => hint is string,
): Map<string, string> | null {
  if (value === undefined) return new Map()
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const hints = new Map<string, string>()
  for (const [key, hint] of Object.entries(value)) {
    if (!requested.has(key) || !validValue(hint)) return null
    hints.set(key, hint)
  }
  return hints
}

/**
 * Recognize the documented GitHub Release-download target shape. This does
 * not authorize a new URL: install trust remains catalog-bound in sources.ts,
 * while rollback only re-adds the exact direct URL already present in this
 * profile before the update. Keep it route-local and independent of any
 * unverified Desktop sidecar.
 */
function isGitHubReleaseTarballSpec(spec: string): boolean {
  try {
    const url = new URL(spec)
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return false
    const segments = url.pathname.split('/').filter(segment => segment !== '')
    return segments.length >= 6
      && segments[2] === 'releases'
      && (segments[3] === 'download' || (segments[3] === 'latest' && segments[4] === 'download'))
      && (url.pathname.endsWith('.tgz') || url.pathname.endsWith('.tar.gz'))
  } catch {
    return false
  }
}

/**
 * Format an unexpected route error for the persistent log. Plain operational
 * `Error` instances keep their exact message; JS runtime faults
 * (`ReferenceError`, `TypeError`, `RangeError`, `SyntaxError`) also record up
 * to three path-stripped stack frames so bug reports from `log.ndjson` point
 * to the throwing file and line without leaking local directory paths (#1418).
 */
export function routeErrorLogDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  if (
    !(error instanceof ReferenceError)
    && !(error instanceof TypeError)
    && !(error instanceof RangeError)
    && !(error instanceof SyntaxError)
  ) {
    return error.message
  }
  const frames: string[] = []
  for (const rawLine of (error.stack ?? '').split('\n').slice(1)) {
    if (frames.length >= 3) break
    const trimmed = rawLine.trim()
    const match = /^at (?:(.+?)\s+\((.+):(\d+):(\d+)\)|(.+):(\d+):(\d+))$/.exec(trimmed)
    if (!match) continue
    const fn = match[1]?.trim()
    const rawFile = (match[2] ?? match[5] ?? '').replace(/^file:\/\//, '').replace(/\\/g, '/')
    const file = basename(rawFile) || rawFile
    const line = match[3] ?? match[6]
    const col = match[4] ?? match[7]
    frames.push(fn ? `${fn} (${file}:${line}:${col})` : `${file}:${line}:${col}`)
  }
  const headline = `${error.name}: ${error.message}`
  return frames.length > 0 ? `${headline} [${frames.join(' <- ')}]` : headline
}

export interface WebServerService {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
  }): () => void
}

export interface MarketHost {
  webServer: WebServerService
  loader: { entries(): Iterable<LoaderEntry> }
  plugin(plugin: unknown, config: unknown): { await(): Promise<unknown>; dispose(): Promise<unknown> | void }
  on?(event: string, callback: (payload: unknown) => void): () => void
  /** Service lookup; the host context has it, test doubles may not. */
  get?(name: string): unknown
  logger?: { info?(message: string): void; warn(message: string): void }
}

/**
 * A host that owns activation for the whole composition.
 *
 * Some hosts watch the profile and replay it the moment the manifest lands
 * (measured against a bun-hmr watcher), which makes the market's own hot
 * mount a SECOND loader entry for an id the live composition already serves:
 * duplicate prefix routes, and a "restart required" verdict for a plugin that
 * is already up. Where the host publishes this bridge, the market asks it to
 * replay and reports what it answers, instead of mounting on its own.
 *
 * Optional by construction: absent on every host without the capability, and
 * named with `pluginActivation?` so a host that only knows `current` keeps
 * working unchanged.
 */
export interface HostPluginActivation {
  activate(): Promise<{ ok: true } | { ok: false; error: string }>
}

export interface MarketConfig {
  /** Profile the market installs into; matches the profile serving this UI. */
  profile: string
  /** Read the official Desktop profile's startup repair results. */
  startupRepair?: () => StartupRepairSnapshot
  /** Dismiss one exhausted update in this profile by its journal record ID. */
  dismissStartupRepair?: (name: string, repairId: string) => void
  /** Host-authoritative profile directory; ordinary DSH derives it from DSH_HOME. */
  profileDirectory?: string
  /** Installation-owned bundles live beside this host, outside the Desktop profile. */
  dshInstallDir?: string
  /**
   * Whether a DSH Desktop shell serves this process — the shell owns the
   * window and the process lifecycle, which is what the capability bits mean
   * by "desktop".
   *
   * Kept separate from `profileDirectory` on purpose: since #639 the dsh
   * launcher hands every profile its own directory, so an explicit directory
   * no longer tells a desktop shell apart from an ordinary `dsh` run.
   */
  desktopHost?: boolean
  /**
   * How long to wait for the host's own replay of a fresh install before
   * hot-mounting it (#814). A desktop shell that watches the profile replays
   * the composition itself, about two seconds after the manifest lands; one
   * that does not publish `pluginActivation` gives the market no way to ask,
   * and mounting first made the host's replay fail as a duplicate. Unset,
   * the wait follows the host's own profile watcher instead (#827).
   */
  hostReplayWaitMs?: number
  /** Detached self-restart is unsafe under systemd/launchd/pm2; operators can disable it (#14). */
  allowRestart?: boolean
  /** Which release channel the market offers ITSELF from; other plugins never follow it. */
  channel?: Channel
  /** Which mirrors every outbound request uses; undefined until decided. */
  region?: Region
  /** Snapshots retained per profile (issue #98); defaults to DEFAULT_MAX_SNAPSHOTS. */
  maxSnapshots?: number
  /**
   * Environment variables pinned for plugin build/install commands (issue
   * #336): the compiler (CC/CXX) or anything else a native build reads, for
   * hosts whose dsh process cannot inherit a shell environment. These may
   * override values the parent process inherited, but never the PATH or CI
   * the market computes for its children.
   */
  buildEnv?: Record<string, string>
  /**
   * Where `profile` came from, for the exported log (#744). Not used for any
   * decision: it exists because "why did the market think this was the web
   * profile" stalled an investigation for want of exactly this line.
   */
  origin?: {
    /** Which source named the profile. */
    profileSource: string
    /** The launcher's `profileContext` as the market saw it at start. */
    launcherAtStart: string
    /**
     * The same, read again now. Absent at start but present later means the
     * service arrived after the market mounted (timing); absent both times
     * means the market cannot see it at all (scope) — the two causes need
     * different fixes, and only a live read tells them apart.
     */
    launcherNow: () => string
  }
}

/**
 * The market's own version, read once from its installed package.json.
 *
 * The UI puts this in the page heading so a user's screenshot carries it:
 * most bug reports arrive as a photo of the screen, and without a version
 * in frame the first reply always has to ask which one it was.
 */
let cachedVersion: string | null = null

/**
 * Forget the version read from disk. Called when the routes unload: a module
 * the host did not replace (its file did not change) stays loaded across an
 * in-process reload (src/self-reload.ts), and the instance that comes next
 * must report the package.json that is on disk now, not the one it started
 * beside.
 */
export function forgetMarketVersion(): void {
  cachedVersion = null
}

/**
 * True only while this market is asking the host to swap in its own new build.
 *
 * The version a market reports must be the version of the CODE that is
 * running. Any other reason this instance unloads (a settings change makes
 * the host restart the entry) leaves the same code running, so the version
 * read at first use stays true even though a newer package.json is on disk —
 * forgetting it there would report the new version over the old code and
 * hide exactly the mismatch the page needs to see.
 */
let swappingSelf = false

export function marketVersion(): string {
  if (cachedVersion !== null) return cachedVersion
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }
    cachedVersion = manifest.version ?? 'unknown'
  } catch {
    cachedVersion = 'unknown'
  }
  return cachedVersion
}

/** The market's own package names, as they appear in a profile manifest. */
const SELF_NAMES = new Set(['dshmarket', 'dsh-market'])

/**
 * Rebuild a GitHub target for an update.
 *
 * A commit pin is dropped so pnpm resolves the repository again — that is the
 * whole point of asking for an update. One valid `path:` selector is kept
 * because it identifies the package inside a monorepo; pnpm permits both in
 * one fragment (`#main&path:/packages/plugin`).
 *
 * A BRANCH or tag is kept, which used to be the same case as a commit and
 * was not (#446 by @Dave-12138). `github:owner/repo#publish` names the line
 * of development the user installed from; dropping it silently moved them to
 * the default branch on the next update — a source change wearing the word
 * "update". A 40- or 64-character hex selector is a pin worth discarding, and
 * anything else is a choice worth preserving. A short hex string stays too:
 * it is indistinguishable from a branch named `abc1234`, and keeping a pin
 * by mistake only means the update is a no-op, while dropping a branch by
 * mistake reinstalls different code.
 */
function githubUpdateTarget(spec: string): string {
  const fragmentAt = spec.indexOf('#')
  if (fragmentAt === -1) return spec
  const repo = spec.slice(0, fragmentAt)
  let subpath: string | null = null
  let ref: string | null = null
  for (const selector of spec.slice(fragmentAt + 1).split('&')) {
    if (!selector.startsWith('path:/')) {
      // `semver:<range>` selects a release line, so it is preserved for the
      // same reason a branch is.
      const isCommitPin = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(selector)
      if (selector !== '' && !isCommitPin) {
        // Two refs in one fragment is not a shape pnpm produces; refuse to
        // guess which one the user meant and fall back to the bare repo.
        if (ref !== null) return repo
        ref = selector
      }
      continue
    }
    const candidate = selector.slice('path:/'.length)
    const valid = /^[A-Za-z0-9_./-]+$/.test(candidate)
      && !candidate.split('/').some(segment => segment === '' || segment === '.' || segment === '..')
    // Multiple path selectors are ambiguous; an invalid selector is never
    // forwarded to the package manager from a hand-edited profile.
    if (subpath !== null || !valid) return repo
    subpath = candidate
  }
  const selectors = [...(ref === null ? [] : [ref]), ...(subpath === null ? [] : [`path:/${subpath}`])]
  return selectors.length === 0 ? repo : `${repo}#${selectors.join('&')}`
}

/**
 * What an update of `spec` re-resolves, before any region acceleration:
 * `gitSpec` for a GitHub source in either spelling (the `github:` shortcut or
 * a legacy proxied codeload URL), `genericGitTarget` for any other git remote
 * (#525). Both are null for a source that is not git.
 */
function gitUpdateTargets(spec: string): { gitSpec: string | null; genericGitTarget: string | null } {
  const codeloadRepo = spec.startsWith('github:') ? null : repoOfTarget(spec)
  const gitSpec = spec.startsWith('github:')
    ? githubUpdateTarget(spec)
    : codeloadRepo === null ? null : `github:${codeloadRepo}`
  return { gitSpec, genericGitTarget: gitSpec === null ? gitUpdateTarget(spec) : null }
}

/**
 * Whether the update route may send this install's update as
 * `pnpm update <name>` on a host that takes the market's options: a floating
 * git source, whose update target is the specifier itself (#562). The
 * one-shot release-age retry (#39) covers only `add` and `remove`, so that
 * update fails on a young lockfile entry. "May": in an accelerated region (a
 * bare `github:owner/repo`) and for a deferred run (any `github:` source) the
 * route first pins the source to its head commit when it can resolve one, and
 * the pinned target goes out as an `add`.
 */
function mayUpdateGitInPlace(spec: string): boolean {
  const { gitSpec, genericGitTarget } = gitUpdateTargets(spec)
  return (genericGitTarget ?? gitSpec) === spec
}


/**
 * Whether an installed package declares a client part (`dsh.client`). Its UI
 * is injected into the page, so toggling it needs a browser refresh to show
 * the change — the install flow prompts the same way via the hot banner.
 */
function packageHasClientPart(profileDirectory: string, name: string): boolean {
  try {
    const manifest = JSON.parse(
      readFileSync(join(profileDirectory, 'node_modules', name, 'package.json'), 'utf8'),
    ) as { dsh?: { client?: unknown } }
    return manifest.dsh?.client !== undefined
  } catch {
    return false
  }
}

/**
 * Packages whose build scripts pnpm refused to run, from any of its three
 * reporting shapes: the structured ndjson event (pnpm 11), the human
 * "Ignored build scripts:" line, or the fetcher's git-prepare rejection —
 * which fires BEFORE the package lands in node_modules (#68). Undefined when
 * none, so the field can be spread straight into a JSON response.
 */
/**
 * Packages this process watched pnpm refuse to prepare, with the key pnpm
 * printed for each (#698).
 *
 * The approve route only allows names it can anchor to something the user
 * cannot type in freely: node_modules, the profile manifest, the curated
 * catalog. A transitive git dependency is in none of them — its install
 * failed before it landed, it is not a direct dependency, and the catalog
 * lists the plugin that depends on it, not it — so "Allow build scripts and
 * retry" answered `no installed packages given` and the user looped. What
 * pnpm said in THIS process is an anchor of the same kind: the client names
 * the package, and the key written is the one pnpm printed, never text from
 * the request.
 */
/** Whether an installed package's manifest declares a bundle. */
function declaresBundle(profileDirectory: string, name: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDirectory, 'node_modules', name, 'package.json'), 'utf8')) as { dsh?: { bundle?: unknown } }
    return manifest.dsh?.bundle !== undefined
  } catch {
    return false
  }
}

/**
 * The host's profile watcher (#827). While its entry is live, a change to
 * `dsh.profile.bundles` makes the host compose the new bundle itself, about
 * two seconds after the manifest settles — on a plain `dsh web` as much as on
 * a desktop shell. A market mount made before that replay is a second copy of
 * the same rows, and the replay then fails on the routes the copy holds.
 */
const PROFILE_HMR_ENTRY = '@deepseek-ai/dsh-hmr'
/** How long to wait for that replay before mounting: the same ceiling as #814. */
const PROFILE_HMR_REPLAY_WAIT_MS = 8000
const ACTIVE_FIBER_STATE: FiberState.ACTIVE = 2
const CHECKOUT_REPAIR_WAIT_MS = 30_000
const CHECKOUT_REPAIR_INTERVAL_MS = 1_000

type CheckoutRepairRound = {
  deadline: number
  inFlight: boolean
  reason: CheckoutRecoveryEntry['reason']
  records: PendingCheckoutLink[]
}

/**
 * The allowBuilds key pnpm itself printed when it refused a build, per package
 * name — from a prepare refusal that named one, or from an ignored-builds line
 * that named the dep path.
 *
 * This is the most authoritative answer to "which key will pnpm read": it
 * names the commit the PENDING install is actually fetching, which no spec
 * derived from the profile can answer during an update.
 */
const printedBuildKeys = new Map<string, string | null>()

// #784: pnpm's printed key is the most authoritative spelling of what the
// PENDING install needs allowlisted, and it used to live only in the map
// above — a DSH restart between the failure and the "allow build scripts"
// click dropped it, leaving the button to derive keys from the OLD installed
// pin and the retry to fail byte-identically. Persisted best-effort under the
// Harness home; every failure here degrades to the in-memory behavior.
//
// The path is resolved lazily (not at module load) so the home in force when
// the first failure is recorded is the one the file lands under. The load is
// also lazy — but every reader (blockedBuilds before it records, printedKeysFor
// before it answers) goes through printedBuildKeysFile() first, so a key from
// a previous process is on the map before this one either adds to or reads it.
// Stored keys never overwrite a fresher in-memory one, so the order of the
// two calls cannot resurrect a stale entry either way.
let printedBuildKeysHome: string | null = null
let printedBuildKeysFilePath: string | null = null
function printedBuildKeysFile(): string {
  const home = resolveDshHome()
  // Cached per home, not per process: the tests swap DSH_HOME per case, and
  // a restart handoff can change it under a long-lived process too.
  if (printedBuildKeysHome !== home) {
    printedBuildKeysHome = home
    printedBuildKeysFilePath = join(home, 'dsh-market', 'printed-build-keys.json')
    try {
      const stored = JSON.parse(readFileSync(printedBuildKeysFilePath, 'utf8')) as Record<string, unknown>
      for (const [storedName, storedKey] of Object.entries(stored)) {
        if (typeof storedKey === 'string' && !printedBuildKeys.has(storedName)) printedBuildKeys.set(storedName, storedKey)
      }
    } catch { /* absent or unreadable: start empty */ }
  }
  return printedBuildKeysFilePath!
}

function persistPrintedBuildKeys(): void {
  try {
    const file = printedBuildKeysFile()
    // Bounded: one entry per package name that ever failed a build here.
    while (printedBuildKeys.size > 500) {
      printedBuildKeys.delete(printedBuildKeys.keys().next().value as string)
    }
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(Object.fromEntries(printedBuildKeys), null, 2))
  } catch { /* best-effort: an unwritable home keeps the in-memory map */ }
}

function blockedBuilds(result: { ignoredBuilds?: unknown; stdout: string; stderr: string }): string[] | undefined {
  // Record pnpm's own dep path for every ignored build BEFORE deciding what to
  // report. Both returns below hand back BARE names, so a git plugin whose
  // build pnpm skipped would otherwise leave the approve-and-retry button with
  // nothing but the INSTALLED spec to derive a key from. During an update that
  // spec still carries the OLD pin, so the button re-wrote an entry the profile
  // already held while pnpm went on naming the new commit, and the banner came
  // back byte-identical.
  //
  // Only entries that name a source are worth recording: a registry dep's dep
  // path IS its bare name, which the bare entry already authorizes. The
  // persisted file is loaded FIRST (PR #822 review): a key recorded before
  // the load ran would otherwise be replaced by the older one in the file.
  printedBuildKeysFile()
  for (const entry of parseIgnoredBuildEntries(result.stdout, result.stderr)) {
    if (entry.key !== entry.name) printedBuildKeys.set(entry.name, entry.key)
  }
  persistPrintedBuildKeys()
  if (Array.isArray(result.ignoredBuilds) && result.ignoredBuilds.length > 0) return result.ignoredBuilds as string[]
  const list = parseIgnoredBuilds(result.stdout, result.stderr)
  if (list.length > 0) return list
  const pending = parsePrepareNotAllowed(result.stdout, result.stderr)
  if (pending === null) return undefined
  printedBuildKeys.set(pending, parsePrepareKey(result.stdout, result.stderr))
  persistPrintedBuildKeys()
  return [pending]
}

/**
 * Whether a FAILED run failed BECAUSE pnpm skipped a build script (#754).
 *
 * `blockedBuilds` answers a different question — "did pnpm skip anything" —
 * and pnpm reports skipped builds for transitive dependencies on almost any
 * run. So a failure with an unrelated cause (a peer-resolution refusal, a 404,
 * an OOM) still came back carrying the approve-and-retry banner, and pressing
 * it re-ran the same command to the same failure. The reporter's case is the
 * sharp end: the skipped package was a transitive `@types/*` that is not in
 * the profile and not in the catalog, so approval had nothing to approve and
 * the button answered `no installed packages given` — while the real cause
 * (`generation peer validation failed`) was buried under it.
 *
 * The classifier already decides this from pnpm's own output, so ask it rather
 * than pattern-matching a second time. `git-prepare-not-allowed` is the same
 * refusal for a git dependency, which is the other code the approval path can
 * clear.
 */
function failedOnBlockedBuilds(result: { exitCode: number | null; stdout: string; stderr: string; ignoredBuilds?: readonly string[] }): boolean {
  if (Array.isArray(result.ignoredBuilds) && result.ignoredBuilds.length > 0) return true
  const code = classifyPnpmFailure(`${result.stderr}\n${result.stdout}`, result.exitCode)?.code
  return code === 'ignored-builds' || code === 'git-prepare-not-allowed'
}

/**
 * The classifier's own sentence for a plain pnpm failure (#848).
 *
 * Both routes recognized failures only through the branches that DO something
 * with them — a held release, a blocked build, a broken entry, a rename — and
 * every other recognized failure had its message computed and then dropped on
 * the floor. The client's fallback is the tail of pnpm's own output, so an
 * expired `patchedDependencies` key (`ERR_PNPM_UNUSED_PATCH`) reached the user
 * as a truncated Node stack while the one actionable sentence — which pnpm
 * explained, in both languages, one call away — appeared only in the market's
 * log. The reporter's guess was that install was wired and update was not; both
 * routes were missing it, which is why this is a shared last resort rather than
 * a branch in one of them.
 *
 * Blocked builds are the exception: their UI is the approve-and-retry banner,
 * which names the action, and a second sentence beside that button says the
 * same thing in different words (#754).
 */
function pnpmFailureMessage(result: { exitCode: number | null; stdout: string; stderr: string }, profileDirectory: string): string | undefined {
  const failure = classifyPnpmFailure(`${result.stderr}\n${result.stdout}`, result.exitCode, { profileDirectory })
  if (failure === null) return undefined
  if (failure.code === 'ignored-builds' || failure.code === 'git-prepare-not-allowed') return undefined
  // Desktop release-age note is already the actionable sentence (#919). Do
  // not cover it with the classifier's "market already retried" claim —
  // install/uninstall fall through to stderr via failureText when error is
  // undefined.
  if (failure.code === 'release-age-violation'
    && /没有自动重试|no automatic retry happens here/.test(`${result.stderr}\n${result.stdout}`)) {
    return undefined
  }
  return failure.message
}

/**
 * Register the market's HTTP routes.
 * @param host - Acquired webServer + shell services.
 * @param config - Validated market configuration.
 * @returns Disposer removing every registered route and draining queued cache writes.
 */
export function mountMarketRoutes(
  host: MarketHost,
  config: MarketConfig,
  commandRuntime?: PluginCommandRuntime,
  agentsLookup?: AgentsLookup,
  hostActivation?: HostPluginActivation,
): () => Promise<void> {
  let disposed = false
  // Cordis marks a fiber's context inactive before or independently of our
  // dispose callback; reading `host.loader` or `host.logger` there throws
  // `cannot get required service "<name>" in inactive context` (#1360, #1491).
  const isInactiveContextError = (error: unknown): boolean =>
    error instanceof Error && /in inactive context/iu.test(error.message)
  const warnHost = (line: string): void => {
    if (inProbe() || disposed) return
    try { host.logger?.warn(line) } catch { /* host context already disposed */ }
  }
  const catalogSnapshots = new Map<string, { registry: DiscoveryCatalog; expiresAt: number }>()
  // An ordinary profile must resolve under DSH_HOME by the same rules as the
  // DSH CLI. A host-authoritative explicit directory (DSH Desktop) does not
  // derive a path from this display/profile name.
  if (config.profileDirectory === undefined && !isDshProfileName(config.profile)) {
    // Loud on the way out. This throw happens inside a cordis effect, which
    // swallows it: the routes silently never mount and EVERY /dsh-market/*
    // request answers 404 with nothing anywhere saying why — the market
    // simply looks broken (#260 by @realguan). The log line is the only
    // thing that turns that into something diagnosable, so it is written
    // before the throw rather than left to a handler that never runs.
    const message = `dsh-market: invalid profile name ${JSON.stringify(config.profile)}; the market's routes were not mounted and every /dsh-market/* request will answer 404. Use the same non-empty, non-traversal profile name accepted by DSH, or pass an explicit profile directory.`
    host.logger?.warn(`[dsh-market] ${message}`)
    logEvent('error', 'mount', message)
    throw new Error(message)
  }
  const activeProfileDir = profileDir(config.profile, config.profileDirectory)
  // AI search and /find-plugin read these only after the user allowed it.
  setUserPluginsReader(() => ({
    installed: Object.keys(readInstalled(config.profile, activeProfileDir)),
    favorites: readMarketState(activeProfileDir).favorites ?? [],
  }))
  // #987: a remove that died between deleting the package and clearing the
  // rows its bundle patch declares leaves an insert naming a missing module —
  // and DSH's boot is all-or-nothing, so that row can keep the host from
  // starting at all. The intent was journaled before the destructive step;
  // settle it now, against what the profile actually holds.
  try {
    const settled = repairOrphanedRows({ profile: config.profile, profileDirectory: activeProfileDir })
    if (settled.removed.length > 0) logEvent('info', 'uninstall', `cleared patch rows left by an interrupted uninstall: ${settled.removed.join(', ')}`)
    if (settled.failed.length > 0) logEvent('warn', 'uninstall', `patch rows from an interrupted uninstall could not be cleared, will retry: ${settled.failed.join(', ')}`)
  } catch (error) {
    logEvent('warn', 'uninstall', `could not settle interrupted uninstall rows — ${error instanceof Error ? error.message : String(error)}`)
  }
  const analyzeActiveProfile = () => analyzeProfile(activeProfileDir, {
    ...(config.dshInstallDir === undefined ? {} : { dshInstallDir: config.dshInstallDir }),
  })
  /**
   * The running installation's own anchor, in the shape `trialValidate` wants.
   *
   * The host hands the market this anchor (`profileContext.installAnchor`) and
   * the diagnostics panel has always analysed with it, while every trial
   * validation fell back to `findDshInstallDir()`'s filesystem probe. The two
   * were therefore judging the SAME composition from DIFFERENT inputs, and
   * disagreeing about it: the panel reported a plugin as fine while the update
   * route answered 422 for the identical bundle order (#781 review). On a host
   * whose own detection fails, the probe also resolves the official bundles out
   * of whatever profile tree it can reach, which is how an install/update gets
   * rolled back over a layer the running host never loaded.
   *
   * `undefined` keeps the old fallback behaviour, so this only ever adds
   * information.
   */
  const hostAnchorOption = config.dshInstallDir === undefined ? {} : { dshInstallDir: config.dshInstallDir }
  const persistentLogFile = join(activeProfileDir, '.dsh-market', 'log.ndjson')
  const discoveryManifests = new DiscoveryManifestIndex(
    join(activeProfileDir, '.dsh-market', 'discovery-compatibility-v1.json'),
  )
  const githubDiscoveryManifests = new DiscoveryManifestIndex(
    join(activeProfileDir, '.dsh-market', 'discovery-github-compatibility-v1.json'),
  )
  const releasePersistentLog = configurePersistentLog(persistentLogFile)
  let agentGuardUnavailableLogged = false
  /** Running-agent ids for the mutation gate; logs once when the host exposes no agents service. */
  const runningAgentsForGuard = (): string[] => {
    const service = agentsLookup?.()
    const ids = runningAgentIds(service)
    if (service === undefined && !agentGuardUnavailableLogged) {
      agentGuardUnavailableLogged = true
      logEvent('warn', 'agent-guard', 'host exposes no agents service — mutations are not guarded while agents run')
    }
    return ids
  }
  /** Whether the host exposes a usable agents service (readable in /status). */
  const agentsGuardAvailable = (): boolean => {
    const service = agentsLookup?.()
    if (service === undefined) return false
    try {
      return Array.isArray(service.list())
    } catch {
      return false
    }
  }
  // The profile's user patch layer (cordis.patch.yml): toggles are written
  // here so DSH's own HMR re-composes the tree (no restart) and the loader
  // re-applies the same choice on every boot (ported from dsh-plugin-hub).
  const userPatchPath = findUserPatchPath(host, activeProfileDir)
  const commands: PluginCommandRuntime = commandRuntime ?? { runPlugin: runDshPlugin, probePnpm, provisionPnpm, cancelActive }
  const checkoutLinks = new PendingCheckoutLinks(activeProfileDir)

  /**
   * Internal roles for one in-memory replay of a mutating route.
   *
   * `probe` runs the route's ordinary validation only, ending at the boundary
   * just before the first destructive step; it must not mutate anything.
   * `execute` runs that same route for real. The role lives on the replay
   * request object, so a public request can never claim either role.
   */
  type DrainCall =
    | { role: 'probe'; onIntent: (intent: DrainIntent) => void }
    | { role: 'execute'; expected: DrainIntent | null; onPhase?: (phase: 'verifying') => void }
  const drainCalls = new WeakMap<IncomingMessage, DrainCall>()
  const drainCallOf = (request: IncomingMessage): DrainCall | undefined => drainCalls.get(request)
  const drainPhaseOf = (request: IncomingMessage): ((phase: 'verifying') => void) | undefined => {
    const call = drainCallOf(request)
    return call?.role === 'execute' ? call.onPhase : undefined
  }

  const agentFromEvent = (payload: unknown): unknown => {
    if (payload === null || typeof payload !== 'object') return undefined
    return (payload as { agent?: unknown }).agent
  }
  const drainJournal = new DrainJournal(join(activeProfileDir, '.dsh-market', 'drain.ndjson'))
  const drainCoordinator = new DrainCoordinator({
    host: {
      list: () => {
        const service = agentsLookup?.()
        if (service === undefined) return null
        try {
          const listed = service.list()
          return Array.isArray(listed) ? listed : null
        } catch {
          return null
        }
      },
      onCreated: listener => host.on?.('agent/created', payload => {
        const agent = agentFromEvent(payload)
        if (agent !== undefined) listener(agent)
      }) ?? null,
      onDisposed: listener => host.on?.('agent/disposed', payload => {
        const agent = agentFromEvent(payload)
        if (agent !== undefined) listener(agent)
      }) ?? null,
      onStatus: listener => host.on?.('agent/status', payload => {
        const agent = agentFromEvent(payload)
        if (agent !== undefined) listener(agent, (payload as { status?: unknown }).status)
      }) ?? null,
    },
    journal: drainJournal,
    bootId: BOOT_ID,
    log: (level, event, detail) => logEvent(level, event, detail),
    abortMutation: reason => reason === 'dispose' && commands.cancelForDispose !== undefined
      ? commands.cancelForDispose()
      : commands.cancelActive(),
  })
  /**
   * Whether this host runs pnpm itself and so takes the market's own options
   * (`--config.*`, `--force`, `--no-frozen-lockfile`).
   *
   * The official Desktop bridge does not (#732): its in-process manager
   * accepts exactly `add <target>` or `remove <target>` and answers anything
   * else with exit 127. The market's recovery steps decorate commands with
   * those options, so on such a host they have to be left out or rewritten as
   * a bare exact target, instead of being sent and refused — which reported a
   * supported operation as unsupported and sent the reporter looking for a
   * broken profile.
   */
  const marketFlags = commands.acceptsMarketPnpmFlags !== false
  const supportsExactRollbackTarget = (target: string): boolean =>
    commands.supportsExactRollbackTarget?.(target) ?? acceptsManagedAddTarget(target)
  // Point every plugin build/install spawn at the configured build
  // environment (#336). Read LIVE from `config.buildEnv` because the settings
  // wiring mutates that object when the operator edits the section at runtime;
  // the reset below restores the empty default when the routes unmount.
  const previousBuildEnvSource = setBuildEnvSource(() => config.buildEnv ?? {})
  // Snapshot retention cap (issue #98 supplement): a finite positive number
  // from the market config wins; anything else falls back to the default.
  const maxSnapshots = typeof config.maxSnapshots === 'number' && Number.isFinite(config.maxSnapshots) && config.maxSnapshots >= 1
    ? Math.floor(config.maxSnapshots)
    : DEFAULT_MAX_SNAPSHOTS
  // Boot-time wipe: stale hot-mount inputs from a previous session must never
  // survive into a composition where the bundle layer already covers them.
  cleanHotDir(activeProfileDir)
  // The user's persisted choices: the generic disable list (legacy
  // disabledSkins loads transparently) plus custom groups. Every toggle,
  // group, install and uninstall mutates this shared state and persists it.
  let stateUnavailable = false
  const marketState = readMarketState(activeProfileDir, () => { stateUnavailable = true })
  // A later post-write refresh can also fail. Only a missed BOOT needs replay.
  let bootReplayDeferred = stateUnavailable
  let pendingBootDisables: Set<string> | undefined
  setCustomGithubProxy(marketState.githubProxy ?? null)
  setUserCatalogs(marketState.userCatalogs ?? [])
  // The profile's own .npmrc is the first place a private registry is named.
  setNpmrcProfileDir(activeProfileDir)
  const disabled = marketState.disabled
  /**
   * The saved answer to "which doors into the market are open" (#1015).
   *
   * The HOST decides which doors exist; this only combines the user's
   * preferences, because a request handler cannot see the browser's slots.
   * The Plugins page tab and the sidebar row default on; the settings page
   * entry defaults off (it is the old door, kept for hosts without the other
   * two — the browser shows it there anyway). "Every door closed" is still
   * expressible, and has to be refused before it reaches disk. A market with no entry can only be recovered by editing
   * state.json or removing the package, which the card must never cause.
   */
  const entryDoors = (state: MarketState = marketState): { settingsSection: boolean; pluginsTab: boolean; sidebarEntry: boolean } => ({
    settingsSection: state.settingsSection === true,
    pluginsTab: state.pluginsTab !== false,
    sidebarEntry: state.sidebarEntry !== false,
  })
  const closesEveryDoor = (doors: { settingsSection: boolean; pluginsTab: boolean; sidebarEntry: boolean }): boolean =>
    !doors.settingsSection && !doors.pluginsTab && !doors.sidebarEntry
  /**
   * Packages whose files were replaced while their host half was already
   * running, this process only.
   *
   * Replacing a package on disk does not unload the module Node has already
   * imported — measured against a real host in tests/web/update.e2e.ts, where
   * 2.0.0 is on disk and the process keeps answering as 1.0.0. The update
   * REPLY says so, but the installed listing recomputed activation from the
   * loader's inventory alone, and the loader still lists the name: so the
   * moment the page refreshed, a plugin serving its old build read as `live`
   * and the restart notice vanished.
   *
   * Deliberately not persisted. What it records is a fact about THIS
   * process, and a restart — the thing that resolves it — ends the process.
   */
  const replacedWhileLive = new Set<string>()
  const groups = marketState.groups
  const groupOrder = marketState.groupOrder
  // A choice made in a previous session outranks whatever the entry layer
  // composed, which is only ever a default.
  if (marketState.channel !== undefined) config.channel = marketState.channel
  const activeChannel = (): Channel => resolveChannel(config.channel, marketVersion())
  const selfBundledByHost = (): boolean => {
    const bundled = hostBundledOptionalBundles(dshHostInfo()?.directory ?? null)
    for (const name of SELF_NAMES) if (bundled.has(name)) return true
    return false
  }
  /**
   * Bundles supplied directly by the host installation (`availability:
   * 'installation'` from `pluginManager.listBundles()`, #1539). Even if an
   * older copy remains in the profile's `package.json` / `node_modules`, the
   * host runs its own copy and refuses removal (`not-removable`).
   */
  const hostProvidedBundles = async (): Promise<ReadonlyMap<string, { version: string | null }>> => {
    const provided = new Map<string, { version: string | null }>()
    if (typeof commandRuntime?.listHostBundles !== 'function') return provided
    try {
      const rows = await commandRuntime.listHostBundles()
      for (const row of rows) {
        if (row.availability !== 'installation') continue
        if (row.update !== undefined || row.updatable === true) continue
        const name = typeof row.name === 'string' ? row.name.trim() : ''
        if (name === '') continue
        const version = typeof row.version === 'string' && row.version.trim() !== ''
          ? row.version.trim()
          : SELF_NAMES.has(name) ? marketVersion() : null
        provided.set(name, { version })
      }
    } catch {
      // Best-effort host inventory read; fall back to profile state on failure.
    }
    return provided
  }
  // The card-saved build environment (issue #336) outranks the composition,
  // the same way a hand-picked channel does. `composedBuildEnv` is kept so
  // clearing the card can inherit the composition again without a restart;
  // spawnEnv re-reads `config.buildEnv` live on every spawn.
  const composedBuildEnv = config.buildEnv
  if (marketState.buildEnv !== undefined) config.buildEnv = marketState.buildEnv

  // The download region: which mirrors every outbound request uses.
  //
  // `global` until something decides otherwise, so nothing waits on the
  // network to start serving. A machine with no region on record gets one
  // probed in the background below; a machine that already has one is
  // routed immediately.
  if (marketState.region !== undefined) config.region = marketState.region
  let region: Region = config.region ?? 'global'
  let regionAuto = marketState.regionAuto === true
  const applyRegion = (next: Region): void => {
    region = next
    // The shared holder every reader consults, plus the one consumer that
    // must also DROP state on a change: update answers gathered from the
    // other registry are not this registry's answers.
    setActiveRegion(next)
    setUpdateRegistry(routesFor(next).npmRegistry)
  }
  applyRegion(region)
  // Probe only when NOTHING has decided a region — not the saved state, and
  // not the composition either. An operator who wrote `region:` into their
  // profile has answered the question the probe exists to ask, and measuring
  // over the top of that answer would quietly override a deliberate choice a
  // few seconds after boot.
  if (config.region === undefined && !stateUnavailable) {
    void resolveRegion(undefined).then(({ region: probed }) => {
      // A manual choice made while the probe was pending, or a replacement
      // mount created after this one was disposed, owns the region now.
      if (disposed || config.region !== undefined) return
      // Persisted as the decision, not re-probed each boot: a market that
      // silently changes routes between runs makes "it was fast yesterday"
      // impossible to investigate.
      persistMarketState({ region: probed, regionAuto: true })
      applyRegion(probed)
      regionAuto = true
      config.region = probed
      // The listing was fetched before the region was known.
      forgetCatalog()
      invalidateUpdates()
    }).catch(() => { /* an undecided region simply stays global */ })
  }
  const themes = createThemeManager(host, config.profile, disabled, activeProfileDir, name => {
    // A best-effort theme update can settle while its fiber is still up.
    if (disposed || !pendingBootDisables?.has(name)) return
    if (!loaderRowsOf(name).some(row => row.live)) pendingBootDisables.delete(name)
  }, () => disposed)

  const sendInterruptedSwitch = (response: ServerResponse): void => {
    sendJson(response, 503, {
      ok: false, failureCode: 'MARKET_UNLOADED',
      error: '插件市场已重新加载，请刷新后确认插件状态。 / The market reloaded. Refresh to check the plugin state.',
    })
  }

  function readStateForChange(): MarketState {
    const fresh = readMarketState(activeProfileDir, 'throw')
    if (stateUnavailable) refreshMarketState(fresh)
    return fresh
  }

  function persistMarketState(changes: Partial<MarketState>, fresh = readStateForChange()): void {
    // A boot-time fallback, or a setting whose write failed, must not leak
    // into the next change. Only publish the new choice after it reached disk.
    writeMarketState(activeProfileDir, { ...fresh, ...changes })
    Object.assign(marketState, changes)
    marketState.brokenPlugins = fresh.brokenPlugins
  }

  /**
   * Re-sync the live closure state from disk. Snapshot restore writes
   * state.json directly (it must, to survive the next boot), which would
   * leave this in-memory `disabled`/`groups`/`groupOrder` stale —
   * the next toggle/groups write would then overwrite the restored values.
   * The objects are mutated in place (clear + refill) so every captured
   * reference (themes manager, live handlers) sees the fresh state (issue
   * #98 review M2).
   */
  // Bumped whenever the market mutates state, profile files, or the cached
  // catalog so notification snapshots recompute even on coarse-mtime disks (#1463).
  let notificationLocalEpoch = 0
  const invalidateNotificationLocalState = (): void => { notificationLocalEpoch += 1 }

  /**
   * Sync the aliased in-memory `disabled`/`groups`/`groupOrder` collections
   * from disk without dropping other session state. Needed after a profile HMR
   * reload: the newly mounted fiber can read `state.json` before the disposed
   * fiber finishes post-uninstall cleanup on disk (#1491).
   */
  function syncDisabledAndGroupsFromDisk(fresh = readStateForChange()): MarketState {
    if (fresh.disabled !== disabled) {
      disabled.clear()
      for (const name of fresh.disabled) disabled.add(name)
    }
    if (fresh.groups !== groups) {
      for (const key of Object.keys(groups)) delete groups[key]
      Object.assign(groups, fresh.groups)
    }
    if (fresh.groupOrder !== groupOrder) {
      groupOrder.length = 0
      groupOrder.push(...fresh.groupOrder)
    }
    marketState.brokenPlugins = fresh.brokenPlugins
    return fresh
  }

  function refreshMarketState(fresh?: MarketState): void {
    invalidateNotificationLocalState()
    // A follow-up read can fail after the write succeeded. Keep the last
    // usable state and retry before relying on it for another mutation.
    const recovering = stateUnavailable
    stateUnavailable = false
    fresh ??= readMarketState(activeProfileDir, () => { stateUnavailable = true })
    if (stateUnavailable) return
    syncDisabledAndGroupsFromDisk(fresh)
    // The three above are aliased objects other closures hold, so they are
    // mutated in place. These three are read off `marketState` itself and
    // were not being refreshed at all — which is #435: a note written
    // through this route reached disk, but `marketState.notes` still held
    // the empty object from boot, and the next write from that object put
    // the empty one back. The note survived a page reload (disk was right)
    // and vanished later, which is exactly what the reporter described.
    marketState.notes = fresh.notes
    marketState.channel = fresh.channel
    marketState.region = fresh.region
    marketState.regionAuto = fresh.regionAuto
    marketState.favorites = fresh.favorites
    marketState.blocked = fresh.blocked
    // Same list as blocked: a name written here must survive the next
    // writer that saves `marketState` whole (#435, #728).
    marketState.updateExempt = fresh.updateExempt
    marketState.backgroundUpdateChecks = fresh.backgroundUpdateChecks
    marketState.backgroundUpdateIntervalHours = fresh.backgroundUpdateIntervalHours
    // Snapshot restore replaces the persisted choices, so its live scheduler
    // must follow too. An older snapshot has neither choice: off, six hours.
    updateNotifications.setEnabled(fresh.backgroundUpdateChecks === true)
    updateNotifications.setIntervalHours(fresh.backgroundUpdateIntervalHours ?? DEFAULT_UPDATE_CHECK_INTERVAL_HOURS)
    marketState.githubProxy = fresh.githubProxy
    marketState.userCatalogs = fresh.userCatalogs
    setUserCatalogs(fresh.userCatalogs ?? [])
    // A restore or an external writer can change these two too; a stale copy
    // here would put the old answer back on the next whole-state save (#435).
    marketState.settingsSection = fresh.settingsSection
    marketState.pluginsTab = fresh.pluginsTab
    marketState.sidebarEntry = fresh.sidebarEntry
    // Refreshed like the rest: a declaration this route dropped (#663) must
    // survive another writer's read-back, which is the whole point of this
    // list (#435).
    marketState.brokenPlugins = fresh.brokenPlugins
    // Same list, same reason: the build-env route writes this field, and a
    // writer whose field is not refreshed here reads back the boot-time value
    // on its next save (#435).
    marketState.buildEnv = fresh.buildEnv
    setCustomGithubProxy(fresh.githubProxy ?? null)
    if (recovering) {
      // Honour choices we missed at boot as soon as the file is available.
      if (fresh.channel !== undefined) config.channel = fresh.channel
      if (fresh.region !== undefined) {
        config.region = fresh.region
        applyRegion(fresh.region)
        regionAuto = fresh.regionAuto === true
      }
      config.buildEnv = fresh.buildEnv ?? composedBuildEnv
      if (bootReplayDeferred && !disposed) {
        bootReplayDeferred = false
        // The read may itself belong to a toggle. Run after that mutation,
        // without waiting on our own lane or replaying a newly disabled entry.
        pendingBootDisables = new Set(disabled)
        void withMutationQueued(replayBootDisables)
      }
    }
  }

  function ensureMarketState(): void {
    if (stateUnavailable) readStateForChange()
  }

  function enabledByProfile(name: string, flags: ReturnType<typeof packagePatchFlags>): boolean {
    return flags.forced.includes(name) && !flags.disabled.includes(name)
  }

  /**
   * Follow an enable made OUTSIDE the market (#696).
   *
   * The market keeps its own disable list in state.json, and the self-heal
   * guard below and the boot replay put any plugin on that list back down.
   * DSH's own Settings → Plugins page enables a row by flipping it to
   * `disabled: false` in the shared patch layer — it has never heard of
   * state.json — so its enable was silently undone within a second and again
   * on every boot, and the official switch looked broken.
   *
   * The patch layer is the one truth both managers share. A row explicitly
   * enabled there while no row of the same package is disabled can only be a
   * newer decision than the market's list (the market removes a name from
   * its list BEFORE writing its own enable row), so the list follows it.
   *
   * Scoped to THIS profile's layer, deliberately (#519). DSH also composes a
   * home-level layer, and a third-party manager that wrote its switches there
   * asked us to follow that too. We do not: the market writes the profile
   * layer and nothing else, so following a layer it cannot write would give
   * the user a switch that appears to work and silently reverts at the next
   * boot — worse than a boundary they can see. What a home-level decision
   * DOES get is a name in the log when the market overrides it (see
   * `noteHomeLayerConflict`), so nobody has to guess why a plugin came back
   * off.
   *
   * @returns true when the package was re-enabled elsewhere and has been
   *   dropped from the market's disable list.
   */
  function followOutsideEnable(name: string): boolean {
    const patch = readUserPatchState(userPatchPath, rowId => composedRowName(host, rowId))
    const flags = packagePatchFlags(host, activeProfileDir, [name], patch)
    if (!enabledByProfile(name, flags)) return false
    disabled.delete(name)
    writeMarketState(activeProfileDir, { disabled, groups, groupOrder })
    logEvent('info', 'toggle', `${name}: its rows were re-enabled outside the market (#696) — following that instead of switching it back off`)
    return true
  }

  /**
   * Say so when the market overrides an enable recorded in the HOME patch
   * layer (#519).
   *
   * The market keeps a plugin off from its own record; a decision in the
   * profile layer is followed instead (`followOutsideEnable`), but the home
   * layer is not read for it — see there for why. The cost of that boundary
   * is a plugin that turns off again on every boot while another manager's
   * layer says it should be on: a perfectly reasonable thing for a user to be
   * confused by, and its only explanation today was silence.
   */
  function noteHomeLayerConflict(name: string): void {
    const homePatchPath = join(resolveDshHome(), 'cordis.patch.yml')
    const home = readUserPatchState(homePatchPath)
    if (home.forced.length === 0) return
    const flags = packagePatchFlags(host, activeProfileDir, [name], home)
    if (!flags.forced.includes(name) || flags.disabled.includes(name)) return
    logEvent('warn', 'toggle',
      `${name}: kept off by this market's own record, while ${homePatchPath} enables it — that layer is not the one the market writes, so the market will not follow it. Move the row into this profile's cordis.patch.yml to make it stick (#519)`)
  }

  /**
   * Replay one switched-off package at boot, carrier-safe.
   *
   * The disable list only names a package, while a CARRIER bundle's patch
   * also rewires foreign rows: it disables stock rows or gives them an
   * `inject:` for a service the bundle's own gate entry provides. Disabling
   * every matching entry would stop that gate too (the gate entry's name is
   * `<pkg>/<row>`, so it matches the package), and the foreign rows would
   * wait forever for a service that no longer exists — every preset pending.
   *
   * While such a bundle still sits in dsh.profile.bundles (an interrupted or
   * older toggle can leave the list and the stack out of sync), reconcile it
   * the same way the live toggle route does: remove the whole bundle so its
   * entire patch stops applying on the next composition. Ordinary packages
   * keep the best-effort entry disable they always had.
   *
   * The bundle removal edits the manifest for the NEXT composition; the
   * current process already loaded the bundle, which is the same restart
   * contract a live carrier toggle already has.
   */
  async function replayDisabledPackage(name: string): Promise<void> {
    const carrierRows = carrierRowIds(activeProfileDir, name)
    if (carrierRows.length > 0
      && declaresBundle(activeProfileDir, name)
      && readProfileBundles(activeProfileDir).includes(name)) {
      removeProfileBundle(activeProfileDir, name)
      logEvent('info', 'boot',
        `${name}: carrier removed from dsh.profile.bundles during boot replay (carrier rows: ${carrierRows.join(', ')}) — restart to finish; its gate is not disabled`)
      return
    }
    if (await themes.setEntryDisabled(name, true)) logEvent('info', 'boot', `plugin kept off: ${name}`)
  }

  /**
   * The boot pass: shim-mount client-only packages, then put the persisted
   * disable list back down.
   *
   * It is started from the `ctx.inject(['webServer','loader'], …)` callback,
   * so it runs on that callback's context — and it keeps running after the
   * callback returns. The host re-provisions services while it boots, and
   * cordis refreshes EVERY fiber that injects a re-provided name: that
   * disposes this context and re-runs `apply` on a fresh one, while the work
   * started here is still going against the disposed copy. Reading
   * `host.loader` there throws `cannot get required service "loader" in
   * inactive context` — including from `includePrefix`, whose only job is to
   * strip a row-id prefix (#1277).
   *
   * Nothing awaits this pass, so the throw left as a rejection nobody
   * handled, and the host turned that into `fatal load failure`: on a profile
   * whose disable list was non-empty the app came up empty — no sessions, no
   * workspace, "settings could not be read, saving paused" — while the
   * profile on disk was untouched. The list is what decides whether the pass
   * runs at all, which is why an empty one never showed this.
   *
   * Catching here is not bookkeeping. The instance that replaced this one
   * reads the same state and replays the same list, so the stale pass has
   * nothing left to do — and if nothing replaced it, the next boot replays.
   * Whatever else a replay can throw, one package's boot work must never be
   * able to take the host down with it.
   */
  async function replayBootDisables(): Promise<void> {
    // Named in the log line, so a reader knows which step stopped rather than
    // being told "boot failed" and nothing else.
    let stage = 'mounting client-only shims'
    try {
      if (disposed) return
      const mounted = await mountClientOnlyDeps(host, activeProfileDir, undefined, { disabled, disposed: () => disposed })
      if (disposed) return
      if (mounted.length > 0) logEvent('info', 'boot', `client-only shims mounted: ${mounted.join(', ')}`)
      // Replay the persisted disable list: bundle-layer plugins the user
      // switched away from get live-disabled again (bundle trees are
      // in-memory, so the disable never persists on its own). Client-only
      // shims for disabled plugins were already skipped by mountClientOnlyDeps.
      for (const name of pendingBootDisables ?? [...disabled]) {
        if (disposed) return
        if (!disabled.has(name)) continue
        stage = `replaying ${name}`
        if (followOutsideEnable(name)) continue
        noteHomeLayerConflict(name)
        await replayDisabledPackage(name)
      }
    } catch (error) {
      logEvent('warn', 'boot',
        `boot replay stopped while ${stage}: ${error instanceof Error ? error.message : String(error)}. The disable list on disk is unchanged, so the next boot applies it again — and so does the market instance that replaces this one when the host rebuilt it mid-boot; a package this pass had not reached yet stays on until then (#1277)`)
    } finally {
      pendingBootDisables = undefined
    }
  }

  // Client-only packages (dsh.client without dsh.bundle) are invisible to the
  // bundle layer in every boot; the market shim-mounts them so their client
  // bundles are actually served.
  if (!bootReplayDeferred) void replayBootDisables()

  // Self-healing guard: dsh's own patch overlay can re-update entries during
  // activation and wipe the runtime disabled flag — whenever a fiber comes
  // up for a plugin the user switched off, put it back down.
  host.on?.('internal/plugin', (payload) => {
    const fiber = payload as { entry?: { options?: { name?: string } } }
    const name = fiber.entry?.options?.name
    if (name === undefined || !disabled.has(name) || followOutsideEnable(name)) return
    // A carrier is reconciled by removing its bundle for the next
    // composition, not by disabling its entries. Pushing a matching entry
    // back down here would stop the gate foreign rows inject and re-strand
    // them in the running process; let the restart finish the switch.
    if (carrierRowIds(activeProfileDir, name).length > 0 && declaresBundle(activeProfileDir, name)) return
    void themes.setEntryDisabled(name, true)
  })
  let installing = false
  let restarting = false
  // UI-state flags ONLY: mutual exclusion is enforced by withMutationLock
  // below (one promise chain every mutating route appends to), never by
  // these booleans — a promise-chain serialization cannot be raced by
  // interleaved awaits, and a second mutating request answers 409
  // immediately instead of queueing (issue #125 review).
  let writing = false
  /** Routes currently running a drain probe; `/status.busy` covers them. */
  let preflightActive = 0
  let mutationBusy = false
  let checkoutRepairTimer: ReturnType<typeof setTimeout> | undefined
  let checkoutRepairRound: CheckoutRepairRound | undefined
  let checkoutRecovery: CheckoutRecoveryStatus | undefined
  let checkoutHostLock: ReturnType<typeof loadHostProfileLock> | undefined
  let checkoutHostLockUnavailableLogged = false
  /** The shared mutation chain: every mutating operation appends to it. */
  let mutationChain: Promise<unknown> = Promise.resolve()

  /**
   * Append a lightweight state write to the mutation chain without answering
   * 409 when another operation is in flight. Favorites are catalog bookmarks
   * only — they must stay editable while an install runs (#414).
   */
  async function withMutationQueued<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = mutationChain.then(async () => fn())
    mutationChain = run.catch(() => undefined)
    return await run
  }

  /** Answer a drain gate that says the profile must not be touched. */
  const sendDrainGate = (response: ServerResponse, gate: DrainMutationGate): void => {
    if (gate.ok) return
    if (gate.reason === 'cancelled') {
      // The user's cancel wins even when the executor had already returned a
      // success; the client treats `cancelled` as a quiet reset.
      sendJson(response, 200, { ok: false, cancelled: true })
      return
    }
    if (gate.reason === 'market-unloaded') {
      sendJson(response, 503, {
        ok: false,
        failureCode: 'MARKET_UNLOADED',
        error: '市场正在卸载，这次没有改任何文件。 / The market is unloading; nothing was changed.',
      })
      return
    }
    sendJson(response, 409, {
      ok: false,
      failureCode: 'AGENT_BARRIER_LOST',
      ...(gate.ids.length === 0 ? {} : { runningAgents: gate.ids }),
      error: '有 Agent 在文件变更前恢复了活动，这次没有改任何文件。 / An Agent became active before the file change; nothing was changed.',
    })
  }

  /**
   * The executor's pre-command gate: called immediately before every
   * `runPlugin` in the three package routes, including retry and fallback
   * paths. A drain replay that cannot still hold every Agent answers here
   * instead of starting pnpm.
   */
  const assertDrainMutation = (request: IncomingMessage, response: ServerResponse): boolean => {
    if (drainCallOf(request)?.role !== 'execute') return true
    const gate = drainCoordinator.assertCanMutate()
    if (gate.ok) return true
    sendDrainGate(response, gate)
    return false
  }

  /**
   * Run a mutating operation under the shared mutation lock. `kind` selects
   * the UI busy flag (`install` = pnpm operation, `write` = direct profile
   * write) and the 409 message. The operation runs only after every earlier
   * mutation settled (promise chain); while one is in flight a second
   * mutating request answers 409 immediately — the UI polls /status for the
   * busy flag instead of queueing (issue #125 review).
   * @returns the operation's value, or null when the lock was busy (409 sent).
   */
  async function withMutationLock<T>(
    response: ServerResponse,
    kind: 'install' | 'write',
    fn: () => Promise<T> | T,
    request?: IncomingMessage,
  ): Promise<T | null> {
    const drainCall = request === undefined ? undefined : drainCallOf(request)
    // A probe runs the ordinary validation without touching the mutation
    // lane: it will not mutate, and the operator it is probing for has not
    // been accepted yet. It still reports `/status.busy`: a registry or Git
    // resolution can take seconds, and an idle-looking Host would let the
    // client declare the install dead and send a second request.
    if (drainCall?.role === 'probe') {
      preflightActive += 1
      try {
        return await fn()
      } finally {
        preflightActive -= 1
      }
    }
    const drainReserved = drainCoordinator.hasActive() && drainCall?.role !== 'execute'
    if (mutationBusy || drainReserved) {
      sendJson(response, 409, {
        // The long-standing lock response stays byte-identical for ordinary
        // contention; the drain reservation is the one callers can tell apart.
        ...(drainReserved ? { failureCode: 'OPERATION_BUSY' } : {}),
        // Another operation of OURS is running, not a failure: the queue waits
        // for it instead of re-showing "another operation is running" on every
        // retry (#1140). Additive — the fields above are unchanged.
        busy: true,
        error: kind === 'install' ? 'another install is already running' : 'another plugin operation is running',
      })
      return null
    }
    mutationBusy = true
    if (kind === 'install') installing = true
    else writing = true
    try {
      // FR-5: the lock is the serialization boundary, not the admission
      // barrier. Re-enumerate once more while holding it, before the executor
      // can start, so an Agent created without a delivered event is either
      // claimed now or stops the operation with no file change.
      if (drainCall?.role === 'execute') {
        const gate = drainCoordinator.assertCanMutate()
        if (!gate.ok) {
          sendDrainGate(response, gate)
          return null
        }
      }
      const run = mutationChain.then(async () => fn())
      mutationChain = run.catch(() => undefined)
      return await run
    } finally {
      invalidateNotificationLocalState()
      mutationBusy = false
      if (kind === 'install') installing = false
      else writing = false
    }
  }

  /** Dependency diff vs. a pre-operation snapshot (cancel aftermath). */
  function changedSince(before: Record<string, string>): { changed: string[]; partial: boolean } {
    const now = readInstalled(config.profile, activeProfileDir)
    const changed = new Set<string>()
    for (const [name, spec] of Object.entries(now)) if (before[name] !== spec) changed.add(name)
    for (const name of Object.keys(before)) if (now[name] === undefined) changed.add(name)
    return { changed: [...changed], partial: changed.size > 0 }
  }

  /**
   * Apply one enable/disable request: drive the live composition, then
   * persist the choice in state.json. Covers every mount form — hot mounts
   * and client-only shims go through hotUnmount/hotMount, bundle-layer
   * entries through setEntryDisabled. Enabling a THEME goes through the
   * caller's activateTheme instead so the Themes tab's exclusivity stays
   * intact.
   *
   * A FAILED ENABLE LEAVES EVERYTHING AS IT WAS (#575). The choice used to be
   * recorded before the mount was attempted and persisted whatever happened,
   * so enabling a plugin that crashes on import — deterministically, every
   * time — wrote "enabled" into state.json anyway. The next boot tried the
   * import again and died again; the reporter measured 24 restarts before
   * restoring the disable by hand. The toggle route's patch-layer gate
   * (@JINITAIMEI121 in #584) closed the same hole in cordis.patch.yml; this
   * closes it in the market's own store, which is the ONLY durable state a
   * client-only plugin has — that plugin kind has no bundle rows, so the
   * patch gate never runs for it.
   *
   * A failed DISABLE still persists, and that asymmetry is deliberate: the
   * user asked for OFF, and a failed unmount leaves the plugin live only for
   * this session. There the durable disable is the contract, not an error.
   */
  async function setPluginEnabled(
    name: string, enabled: boolean, keepOff?: ReadonlySet<string>, hostReplays = false, checkActive?: () => void,
  ): Promise<{ ok: boolean; reason?: string }> {
    const dir = activeProfileDir
    const wasDisabled = disabled.has(name)
    if (enabled) disabled.delete(name)
    else disabled.add(name)
    let ok: boolean
    let reason: string | undefined
    if (enabled) {
      // A live mount is already up: only the durable switch has to move.
      // `listLiveHotMounts()` — not `listHotMounts()` — so a record whose tree
      // the composition no longer holds falls through to the mount below
      // instead of answering "enabled" for a package nothing serves (#1317).
      if (!hostReplays && listLiveHotMounts().includes(name)) {
        ok = true
        reason = hotMountFailure(name, dir) ?? undefined
      } else if (carrierRowIds(dir, name).length > 0) {
        // A carrier replaces something: its patch disables stock rows and its
        // own rows stand in for them, with `disabled: !!js …` guards deciding
        // which of the two is live on THIS host. Driving those rows up in the
        // running process clears the guards and mounts the replacement beside
        // the stock row — a second copy of a module the host already holds
        // (`storage form 'domain' is already mounted`), which dsh answers by
        // exiting (#1175). Enabling is the mirror of the disable branch below
        // (#1010): the swap needs one composition, and a carrier switch is
        // already reported as "restart to apply" — so nothing is gained by
        // doing it live, and the host can die trying.
        ok = true
      } else if (!hostReplays && await themes.setEntryDisabled(name, false, false, false, keepOff)) {
        ok = true
      } else {
        // #758: the group toggle reaches this branch without the route-level
        // 409, so the gate must hold here too — mounting a plugin the host's
        // own boot gate would skip activates code the host refuses to load.
        // Client-only plugins never load in the host process, so the peer
        // cap cannot bite — gate only what has a host half (#758 review).
        const gate = hasHostHalf(config.profile, name, dir)
          ? hostPeerGate(dir, name, defaultHostRuntimeFacts(dir))
          : null
        if (gate !== null) {
          const remedy = peerGateRemedy(gate)
          ok = false
          reason = `${name} 新版要求宿主 ${gate.range},当前运行 ${gate.runtimeVersion},开了也不会生效;${remedy.zh} / ${name} needs host ${gate.range} but this host runs ${gate.runtimeVersion} — enabling it now would not take effect; ${remedy.en}`
        } else if (hostReplays) {
          // The watcher may coalesce a fast off/on into the original
          // composition. Resume any entries it still owns and never
          // create a second tree to race its replay.
          await themes.setEntryDisabled(name, false, false, false, keepOff)
          ok = true
        } else {
          const result = await hotMount(host, dir, name, keepOff)
          // A package that can only come up on a start (config rows, a
          // carrier's disables) was never tried, so there is no crash to
          // refuse to persist (#575). Failing the enable here left the
          // durable layers half-written: the stack entry re-added, the rows
          // it owns still disabled, and both the stock UI and the plugin's
          // replacement off at the next boot (#1010).
          ok = result.ok || result.deferred === true || result.retained === true
          reason = result.reason ?? undefined
          // Deliberately NOT clearing replacedWhileLive here (#685). This used
          // to say "a mount that succeeded imported the module as it is on
          // disk NOW", which is false exactly when the flag is set: it is only
          // set when the host half was LIVE at update time, i.e. this process
          // has already evaluated that module URL, and Node's ESM cache serves
          // any later import of the same URL — the profile layout is hoisted,
          // so an update rewrites the files in place and the URL never changes.
          // Off-and-on re-creates the fiber around the OLD module. Only a
          // restart ends the process that holds it, and the flag with it.
        }
      }
    } else {
      await disableLivePlugin(name, carrierRowIds(dir, name).length > 0, checkActive)
      checkActive?.()
      // The persisted flag applies on the next composition even if the
      // unmount did not finish in this process.
      ok = true
    }
    if (!ok && enabled) {
      // Put the in-memory view back before persisting: it is the same object
      // the route reports as `disabled`, so restoring it keeps the reply, the
      // store and the patch layer telling one story.
      if (wasDisabled) disabled.add(name)
      logEvent('warn', 'toggle', `${name}: enable failed; leaving it disabled rather than persisting a state that crashes at boot (#575)`)
    }
    writeMarketState(dir, { disabled, groups, groupOrder })
    return { ok, reason }
  }

  async function disableLivePlugin(name: string, carrier: boolean, checkActive?: () => void): Promise<void> {
    // The carrier and what it replaces must switch in one composition.
    if (!carrier && !await hotUnmount(name)) {
      checkActive?.()
      await themes.setEntryDisabled(name, true, false, false, undefined, checkActive)
    }
    pendingBootDisables?.delete(name)
  }

  type LayerSwitch = {
    ok: boolean
    reason: string | undefined
    patchRows: string[]
    patchWrite: { ok: boolean; reason: string | null } | null
    carrierRows: string[]
    isCarrier: boolean
    bundleSwitch: { ok: boolean; reason: string | null }
    unchanged?: true
    replayPending?: true
  }

  /** Commit a multi-component OFF before touching the running plugin.
   * Carriers leave the stack first so their foreign patch stops applying. */
  async function disableComponentLayers(
    name: string,
    choices: NonNullable<ReturnType<typeof readComponentSwitchPatch>>,
    stackToggle: boolean,
    result: LayerSwitch,
    keepLegacyPatch: boolean,
  ): Promise<LayerSwitch> {
    const commit = () => {
      let bundleBefore: ProfileManifestSnapshot | undefined
      let patchChange: ReturnType<typeof commitComponentSwitchPatch>['change']
      let stage: 'bundle' | 'patch' | 'state' = 'bundle'
      const removeFromStack = () => {
        if (!stackToggle) return
        stage = 'bundle'
        const before = readProfileManifestSnapshot(config.profile, activeProfileDir)
        if (removeProfileBundle(activeProfileDir, name)) bundleBefore = before
      }
      try {
        if (result.isCarrier) removeFromStack()
        if (!keepLegacyPatch) {
          stage = 'patch'
          const { ok, reason, change } = commitComponentSwitchPatch(userPatchPath, name, choices, false)
          result.patchWrite = { ok, reason }
          if (!ok) throw new Error(reason ?? 'could not write the component settings')
          patchChange = change
        }
        if (!result.isCarrier) removeFromStack()
        stage = 'state'
        writeMarketState(activeProfileDir, { disabled: new Set(disabled).add(name), groups, groupOrder })
        disabled.add(name)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        logEvent('warn', 'toggle', name + ': component disable stopped during ' + stage + ' — ' + detail)
        if (stage === 'bundle') {
          result.reason = '保存插件列表失败。请检查权限后重试 / Could not save the plugin list. Check permissions and retry.'
          result.bundleSwitch = { ok: false, reason: result.reason }
        } else if (stage === 'patch') {
          result.reason = result.patchWrite?.reason ?? '保存组件设置失败。请检查权限后重试 / Could not save component settings. Check permissions and retry.'
        } else {
          result.reason = '保存停用状态失败。请检查权限后重试 / Could not save the disabled state. Check permissions and retry.'
        }

        let restored = true
        if (bundleBefore !== undefined) {
          try {
            restored = restoreRemovedProfileBundle(activeProfileDir, name, bundleBefore)
          } catch (rollbackError) {
            restored = false
            logEvent('warn', 'toggle', name + ': bundle rollback failed — ' + String(rollbackError))
          }
          if (!restored) result.bundleSwitch = { ok: false, reason: '插件列表没能恢复 / The plugin list could not be restored.' }
        }
        if (patchChange !== undefined) {
          const rollback = rollbackComponentSwitchPatch(userPatchPath, patchChange)
          if (!rollback.ok) {
            restored = false
            result.patchWrite = rollback
            logEvent('warn', 'toggle', name + ': component settings rollback failed — ' + rollback.reason)
          }
        }
        if (!restored) {
          result.reason = '停用失败，配置没能恢复。请到官方插件页检查设置 / Disable failed and settings could not be restored. Check the DSH Plugins page.'
          logEvent('error', 'toggle', name + ': partial disable, check the plugin settings')
        }
        result.ok = false
        result.unchanged = true
      }
    }
    // The official manager uses this lock for its own patch and manifest
    // changes. Keep the synchronous disk commit and its rollback together.
    try {
      if (withIdleProfile(activeProfileDir, commit) === null) {
        const reason = '插件正在操作中。等操作结束后重试 / A plugin operation is in progress. Try again when it finishes.'
        return { ...result, ok: false, reason, unchanged: true }
      }
    } catch (error) {
      logEvent('warn', 'toggle', name + ': could not use the profile lock — ' + String(error))
      const reason = '未能保存停用。检查插件设置后重试 / Could not save this disable. Check the plugin settings and retry.'
      return { ...result, ok: false, reason, unchanged: true }
    }
    if (!result.ok) return result
    await disableLivePlugin(name, result.isCarrier)
    logEvent('info', 'toggle', name + ': off ok=true')
    return result
  }

  /**
   * Write the two durable layers for one plugin switch, after the live switch
   * has run: `dsh.profile.bundles` and the user patch rows (#696).
   *
   * One function because "both layers, or neither" is a property of switching
   * a plugin, not of which control did it. The group switch used to call
   * `setPluginEnabled` per member and stop there, so a member that had left
   * the stack could never come back from a group ("no loader entry matched",
   * every time), and a group "off" wrote no patch row — the official page and
   * the market disagreed again, one control over (@snmtg1008, #696).
   *
   * @param switchLive - perform the runtime switch; a failed ENABLE writes
   *   neither layer (#575).
   */
  async function switchPluginLayers(
    name: string,
    enabled: boolean,
    switchLive?: (keepOff?: ReadonlySet<string>) => Promise<{ ok: boolean; reason?: string }>,
    replayDeadline = Infinity,
  ): Promise<LayerSwitch> {
    const packageDir = join(activeProfileDir, 'node_modules', name)
    const optOutRows = new Set(bundleOptOutRowIds(packageDir))
    const expressionRows = new Set(bundleExpressionRowIds(packageDir))
    const wasDisabled = disabled.has(name)
    const componentRows = rowIdsForPackage(host, activeProfileDir, name)
    const installed = componentRows.length > 1 ? readInstalled(config.profile, activeProfileDir) : {}
    const componentNames = new Map<string, string | null>()
    for (const id of componentRows) {
      const expected = composedRowName(host, id)
      const owner = expected === null ? null : packageOfEntryName(expected) ?? expected
      // The id fallback for carried modules does not make a different
      // package's live entry ours (#1089).
      if (owner !== null && owner !== name && Object.hasOwn(installed, owner)) continue
      componentNames.set(id, expected)
    }
    const choices = componentNames.size > 1
      ? readComponentSwitchPatch(userPatchPath, name, componentNames, new Set([...optOutRows, ...expressionRows]))
      : null
    const carrierRows = carrierRowIds(activeProfileDir, name)
    const foreignRows = foreignRowIds(activeProfileDir, name)
    const isCarrier = carrierRows.length > 0
    // Both layers, or neither (#696 B). `dsh.profile.bundles` is the
    // package-level declaration the official plugins page's switch reads
    // and the loader composes; the patch rows above are the runtime
    // truth the market's own inference reads. Writing one and not the
    // other is the whole of that issue — the market said off while the
    // official page said on, and each layer was right about itself.
    //
    // Two shapes stay out of it. An IN-BOX bundle is not the market's to
    // drop from the stack (order.ts refuses to reorder them for the same
    // reason). A bundle whose patch names rows it does NOT insert speaks
    // for a neighbour as well, and leaving the stack would take that
    // neighbour's configuration with it — the shape #147 and the
    // fixture-cross e2e exist to prevent.
    const stackToggle = !INBOX_BUNDLES.has(name) && declaresBundle(activeProfileDir, name)
      && (isCarrier || foreignRows.length === 0)
    const allOff = choices !== null && choices.ownOff.size === componentNames.size
    // Old market builds stored only a state flag and unmarked, standalone
    // rows. Keep their ON path for that otherwise indistinguishable format.
    // A literal `disabled: true` on a `group: true` row the bundle gates with
    // an expression (as dsh-mnemon ships) is never the user's choice on the
    // plugins page, which toggles the components under the group and reports
    // the group's literal "saved but overridden". An older market wrote it when it switched the package off, so it
    // is residue to clean, and sending the user to the page that cannot help is
    // the dead end #1305 reported.
    const userPatchDisables = allOff ? readUserPatchState(userPatchPath).disables : []
    const gateHeldShut = bundleGroupGateRowIds(packageDir).some(rowId => userPatchDisables.includes(rowId))
    const userAllOff = allOff && !(wasDisabled && choices.legacyAllOff) && !gateHeldShut
    const initial: LayerSwitch = {
      ok: true, reason: undefined, patchRows: componentRows,
      patchWrite: null, carrierRows, isCarrier, bundleSwitch: { ok: true, reason: null },
    }
    if (userAllOff && enabled) {
      return {
        ...initial,
        ok: false,
        unchanged: true,
        reason: '所有组件都已关闭。请到官方插件页开启插件，再选择所需组件 / All components are off. Enable the plugin and turn on the components you want on the DSH Plugins page.',
      }
    }
    if (!enabled && componentNames.size > 1) {
      // An OFF request against an already-off package must not label the
      // user's own rows as an old market disable on a later ON.
      if (allOff && (!stackToggle || !isCarrier || !readProfileBundles(activeProfileDir).includes(name))) {
        return { ...initial, unchanged: true }
      }
      if (choices === null) {
        const reason = '组件设置读不到。请检查设置后重试 / Could not read component settings. Check them and retry.'
        return { ...initial, ok: false, reason, unchanged: true, patchWrite: { ok: false, reason } }
      }
      return disableComponentLayers(name, choices, stackToggle, initial, allOff && !userAllOff)
    }
    const componentPatch = choices !== null && (choices.suspended
      || (!wasDisabled && choices.customized && choices.keepOff.size > 0 && choices.keepOff.size < componentNames.size))
      ? choices : null
    const keepOff = enabled ? componentPatch?.keepOff : undefined
    const reBundle = enabled && !isCarrier && !readProfileBundles(activeProfileDir).includes(name)
    // A watched profile would compose a newly re-added bundle after the
    // market mount and run a second copy. Restore the user layer, then
    // observe that host's own replay of the selected components.
    const replayWaitMs = reBundle && stackToggle && componentPatch?.suspended === true && switchLive === undefined
      ? config.hostReplayWaitMs ?? (liveNames().has(PROFILE_HMR_ENTRY) ? PROFILE_HMR_REPLAY_WAIT_MS : 0)
      : 0
    // Capture module identity before switching the entry off.
    const namedRows = new Map<string, string>()
    if (!enabled) {
      for (const id of shippedInsertedRowIds(packageDir)) {
        const moduleName = composedRowName(host, id)
        if (moduleName === name || (isCarrier && moduleName !== null && packageOfEntryName(moduleName) === name)) {
          namedRows.set(id, moduleName)
        }
      }
    }
    const { ok: liveOk, reason: liveReason } = await (switchLive === undefined
      ? setPluginEnabled(name, enabled, keepOff, replayWaitMs > 0)
      : switchLive(keepOff))
    // A theme switch can outlive its market even while a patch write waits
    // in the shared queue. Check there and before continuing or rolling back.
    const checkActive = switchLive && (() => {
      if (disposed) throw new ThemeActivationInterrupted()
    })
    checkActive?.()
    let ok = liveOk
    let reason = liveReason
    // Durable patch-layer write (port of dsh-plugin-hub): the package's
    // bundle rows get 'disabled: true|false' in the user patch layer,
    // which DSH's HMR applies within ~1s AND the loader re-applies on
    // every boot. Client-only packages have no bundle rows — the
    // market's own state.json replay covers those.
    const patchRows = rowIdsForPackage(host, activeProfileDir, name)
    // Rows the package ships switched off are the bundle's own default, not
    // the user's decision (#876). Turning a package ON must not force those
    // opt-in rows open — `enableRow` answers a row with no `disabled` block
    // by appending `disabled: false`, and the user layer sits on top, so the
    // plugin's "stays off until selected" rows would come on silently as a
    // side effect of a bug fix. Skipped only while something else is left to
    // flip: a package whose rows are ALL opt-in rows still has to be
    // switchable.
    // Rows the bundle decides itself, by expression (`disabled: !!js …`),
    // are a third shape next to opt-in rows: the market can neither read
    // nor overrule the condition, so enabling the package must leave them
    // exactly as the bundle ships them (#1043).
    // Disable-carrier (#224): a bundle whose patch DISABLES a plugin it
    // does not own (dsh-postgres-backends disables session-persistence-jsonl).
    // Disabling only its inserted rows leaves that foreign disable applying
    // on every boot — the bundle stays in the stack — so drop it from
    // dsh.profile.bundles entirely, which stops its whole patch at once
    // (including any config side effects it carries). Enabling re-adds it.
    // A bundle that merely reconfigures a neighbour (config without
    // disabled) is NOT dropped: #147 requires disabling it to leave the
    // neighbour live, and the e2e fixture-cross re-enable breaks otherwise.
    // Enabling something the stack no longer carries (another manager
    // removed it, or this route did when it was last turned off) has to
    // put it back, or the rows flip, the switch reads on and nothing
    // composes it on the next boot. Unlike a carrier this does NOT force
    // a restart: the enable below still brings it up in this process.
    let stackChanged = false
    let bundleSwitch: { ok: boolean; reason: string | null } = { ok: true, reason: null }
    // A failed enable leaves the stack as it was, like the row layer below
    // (#575). The entry used to go back in regardless, while the rows stayed
    // disabled: a carrier then switched the stock rows off at the next boot
    // and its own rows were still off, which no restart repairs (#1010).
    if (stackToggle && (liveOk || !enabled)) {
      try {
        stackChanged = enabled
          ? addProfileBundle(activeProfileDir, name)
          : removeProfileBundle(activeProfileDir, name)
        logEvent('info', 'toggle', isCarrier
          ? `${name}: disable-carrier ${enabled ? 're-added to' : 'removed from'} dsh.profile.bundles (carrier rows: ${carrierRows.join(', ')})`
          : reBundle
            ? `${name}: re-added to dsh.profile.bundles, which nothing was composing (#696)`
            : `${name}: dsh.profile.bundles ${enabled ? 're-added' : 'removed'} so the official page's package switch agrees (#696)`)
      } catch (error) {
        bundleSwitch = { ok: false, reason: error instanceof Error ? error.message : String(error) }
        logEvent('warn', 'toggle', `${name}: dsh.profile.bundles switch failed — ${bundleSwitch.reason}`)
      }
    }
    let patchWrite: { ok: boolean; reason: string | null } | null = null
    // #575: a failed ENABLE must not flip the durable patch layer.
    // The hot-mount failure may be deterministic (a plugin that
    // crashes on import), and persisting "enabled" turns a transient
    // in-session error into a boot crash loop — the loader re-applies
    // the flipped rows on every start. The frontend already shows the
    // plugin as still disabled, and the next explicit enable retries
    // cleanly. Disables keep their unconditional write: a failed
    // unmount leaves the plugin live in-session, and the user asked
    // for it OFF — the durable disable is then the contract, not an
    // error.
    // An enable that could not move the package back into the stack has
    // nothing to say in the row layer either: flipping the rows alone
    // would leave the two layers disagreeing, which is what this route
    // now exists not to do. The disable direction still writes: the user
    // asked for off, and the row layer is one of the places that holds
    // it off.
    const patchGate = (ok || !enabled) && (enabled ? bundleSwitch.ok : true)
    // What the row layer said before this call, so a rollback can put
    // each row back the way it was rather than the other way round.
    const prePatch = patchGate ? readUserPatchState(userPatchPath) : null
    // The name the loader composed for a row, for the rows whose user-layer
    // entry carries one of its own: the host skips an entry whose `name` is
    // not this one, so its flag is not a decision about the row (#1113).
    const expectedNameFor = (rowId: string): string | null => namedRows.get(rowId) ?? composedRowName(host, rowId)
    /** A user-layer flag counts only when the row it names is this entry. */
    const rowIsOurs = (rowId: string): boolean => prePatch !== null && rowFlagApplies(prePatch, rowId, expectedNameFor(rowId))
    if (patchRows.length > 0 && patchGate && prePatch !== null) {
      // Disable touches every row: one left behind leaves the package
      // half-on. Enable leaves the bundle's own opt-in rows alone — they are
      // off by the bundle's default, and `enableRow` answers a row with no
      // block by appending `disabled: false`, which would switch them on as a
      // side effect of turning the package itself back on (#876) — except to
      // remove a block an earlier disable left on one, which is a cleanup and
      // never a force-enable. Expression-decided rows stay out for the same
      // reason (#1043): their condition is evaluated by the host at compose
      // time, and a literal `disabled: false` written above it force-opened
      // a row the environment keeps off, which then held the package pending
      // at activation — except, again, to clean a block an earlier disable
      // left, which restores the expression's authority, never a forced on.
      let targets: string[] = []
      const flipped: { rowId: string; removedMarketName?: string }[] = []
      if (componentPatch !== null) {
        const result = await writeComponentSwitchPatch(userPatchPath, name, componentPatch, enabled, checkActive)
        checkActive?.()
        if (!result.ok) patchWrite = result
      } else {
        targets = enabled
          ? patchRows.filter(rowId => (!optOutRows.has(rowId) && !expressionRows.has(rowId)) || (rowIsOurs(rowId) && prePatch.disables.includes(rowId)))
          : patchRows
      }
      for (const rowId of targets) {
        // #1110: an opt-in or expression row that the user's layer still holds
        // closed can only be CLEANED here. `enableRow`'s force-enable appends
        // `disabled: false` after the user's longer entry, and the host
        // composes later entries last — so the append is what switched a row
        // on that #876/#1043 say must never be forced on.
        const cleanOnly = optOutRows.has(rowId) || expressionRows.has(rowId)
        const expectedName = expectedNameFor(rowId)
        // DSH drops a simple id/disabled override when enabling would restore
        // the bundle default. An exact module name keeps the user's enable
        // in the shared patch layer for followOutsideEnable (#1196). A
        // carrier's own subpath entries need that same evidence (#1242);
        // its bundle row can also return through recovery, not user intent.
        const recordModuleName = stackToggle && !cleanOnly && namedRows.has(rowId)
        const result: Awaited<ReturnType<typeof enableRow>> = enabled
          ? await enableRow(userPatchPath, rowId, { cleanOnly, expectedName, packageName: name, checkActive })
          : await disableRow(userPatchPath, rowId, { expectedName, recordModuleName, packageName: name })
        checkActive?.()
        if (result.ok) {
          flipped.push({ rowId, removedMarketName: result.removedMarketName })
          continue
        }
        patchWrite = result
        break
      }
      if (patchWrite === null && targets.length > 0) {
        logEvent('info', 'toggle', `${name}: patch layer ${enabled ? 'enabled' : 'disabled'} rows ${targets.join(', ')}`)
      } else if (patchWrite !== null) {
        logEvent('warn', 'toggle', `${name}: patch layer write refused — ${patchWrite.reason}`)
        // The two layers move together or neither does (#696): an enable
        // that wrote some of its rows and then met a refusal goes all
        // the way back — every row it flipped, then the stack. The
        // disable direction keeps what it got, because a row the patch
        // layer refuses to flip does not make the plugin live again.
        if (enabled) {
          for (const { rowId, removedMarketName } of flipped) {
            // A row that was disabled gets its block back; a row that was
            // not loses the block this enable added. Leaving a
            // `disabled: false` behind would force-enable it in the
            // user's own patch layer — the same disagreement this route
            // exists to end, one row smaller.
            if (removedMarketName !== undefined || (rowIsOurs(rowId) && prePatch.disables.includes(rowId))) {
              const expectedName = removedMarketName ?? expectedNameFor(rowId)
              const recordModuleName = removedMarketName !== undefined
              const back = await disableRow(userPatchPath, rowId, { expectedName, recordModuleName, packageName: name, checkActive })
              checkActive?.()
              if (!back.ok) logEvent('warn', 'toggle', `${name}: patch row ${rowId} could not be put back — ${back.reason}`)
            } else if (prePatch === null || !rowIsOurs(rowId) || !prePatch.forced.includes(rowId)) {
              // A row already forced on before this call got nothing from
              // the enable; that block is the user's to keep.
              const cleanedRow = removeRowBlocks(userPatchPath, [rowId], name)
              if (!cleanedRow.ok) logEvent('warn', 'toggle', `patch row could not be cleared — ${cleanedRow.reason}`)
            }
          }
          if (stackChanged) {
            try {
              removeProfileBundle(activeProfileDir, name)
              logEvent('info', 'toggle', `${name}: dsh.profile.bundles entry withdrawn — the enable did not happen`)
            } catch (error) {
              bundleSwitch = { ok: false, reason: error instanceof Error ? error.message : String(error) }
              logEvent('warn', 'toggle', `${name}: dsh.profile.bundles rollback failed — ${bundleSwitch.reason}`)
            }
          }
          if (wasDisabled) await setPluginEnabled(name, false, undefined, false, checkActive)
          // #575: a failed enable leaves the plugin as it was, and the
          // reply has to say so — otherwise the switch shows a state the
          // rollback just undid.
          ok = false
          reason ??= patchWrite.reason ?? undefined
        }
      }
    }
    let replayPending: true | undefined
    if (replayWaitMs > 0) {
      if (!bundleSwitch.ok) {
        if (wasDisabled) await setPluginEnabled(name, false)
        ok = false
        reason = '保存插件列表失败。请检查权限后重试 / Could not save the plugin list. Check permissions and retry.'
      } else if (ok) {
        const remaining = new Set([...componentNames.keys()].filter(id => !keepOff?.has(id)))
        const waitUntil = Math.min(Date.now() + replayWaitMs, replayDeadline)
        do {
          for (const entry of host.loader.entries()) {
            const id = loaderEntryId(entry).split(':').at(-1) ?? ''
            const entryName = entry.options.name
            if (!remaining.has(id) || (entryName !== name && (entryName === undefined || packageOfEntryName(entryName) !== name))) continue
            const fiber = entry.fiber as { state?: number } | undefined
            if (fiber !== undefined && (fiber.state === undefined || fiber.state === ACTIVE_FIBER_STATE)) {
              remaining.delete(id)
            }
          }
          const waitLeft = waitUntil - Date.now()
          if (remaining.size === 0 || waitLeft <= 0) break
          await new Promise(resolve => setTimeout(resolve, Math.min(250, waitLeft)))
        } while (!disposed)
        if (remaining.size > 0) {
          replayPending = true
          reason = '设置已保存，组件尚未加载。请重启 DSH 后查看 / Settings saved. If the components have not started, restart DSH.'
        }
      }
    }
    logEvent(ok ? 'info' : 'error', 'toggle', `${name}: ${enabled ? 'on' : 'off'} ok=${String(ok)}`)
    return { ok, reason, patchRows, patchWrite, carrierRows, isCarrier, bundleSwitch, replayPending }
  }

  /**
   * The plugin inventory the recovery surface is allowed to switch.
   *
   * It has to be built HERE and handed over before the restart, because the
   * process that can still see the live loader tree is the one being
   * replaced: after a failed boot there is no loader to ask, and the whole
   * point of the recovery page is to change what that tree looks like next
   * time.
   *
   * Only plugins that can affect the HOST boot are listed — a package with no
   * bundle rows and no carrier row cannot keep dsh from starting, so
   * offering it a switch would be noise in the one screen that has to stay
   * short. Host infrastructure is listed but not toggleable (same rule and
   * same reason as the live toggle route: switching it off breaks the chain
   * that would apply the fix).
   */
  function recoveryInventory(): RecoveryPlugin[] {
    const installed = readInstalled(config.profile, activeProfileDir)
    const patch = readUserPatchState(userPatchPath)
    const names = Object.keys(installed)
    const flags = packagePatchFlags(host, activeProfileDir, names, patch)
    const plugins: RecoveryPlugin[] = []
    for (const name of names) {
      const rows = rowIdsForPackage(host, activeProfileDir, name)
      const carrier = carrierRowIds(activeProfileDir, name).length > 0
      if (rows.length === 0 && !carrier) continue
      const isProtected = isProtectedModule(name)
      plugins.push({
        name,
        rows,
        enabled: !(disabled.has(name) || flags.disabled.includes(name)),
        protected: isProtected,
        carrier,
        // The market's own row IS switchable here, unlike in its live page:
        // when the market's own update is what broke the boot, "turn the
        // market off and start" is the escape hatch, and the user is already
        // past the point where the market's UI keeps itself alive.
        toggleable: !isProtected,
        ...(isProtected ? { note: 'host infrastructure / 宿主基础设施' } : {}),
      })
    }
    // Alphabetical: a recovery page is read top to bottom under stress, and
    // loader order is not an order a user can predict.
    return plugins.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  }

  /**
   * Names and `#<id>`s the HOST loader is running right now — the loader's own
   * evidence alone.
   *
   * `liveNames()` adds the market's hot-mount records on top, which is the
   * right answer for "is this plugin up" but not for "did the HOST already
   * mount it": a record the market wrote and the loader no longer holds would
   * adopt a loader entry that does not exist (#1317).
   */
  function loaderLiveNames(): Set<string> {
    const live = new Set<string>()
    for (const entry of host.loader.entries()) {
      if (!isLiveFiber(entry.fiber)) continue
      if (entry.options.name !== undefined) {
        live.add(entry.options.name)
        // A SUBPATH entry is up, and its package is therefore up — but the
        // package name never appears as an entry name (#646). Without this,
        // a plugin mounted as `aegis/extensions/dsh/index.js` reads as "not
        // enabled / needs restart" while its entry is visibly live.
        const owner = packageOfEntryName(String(entry.options.name))
        if (owner !== null) live.add(owner)
      }
      // Entry IDS too, under a `#` prefix that cannot collide with a package
      // name. A CARRIER bundle's row names the package it mounts, not
      // itself (#156: @tt-a1i/archify-dsh inserts an entry named
      // @deepseek-ai/dsh-skill-filesystem), so its own name never appears
      // here — but the id it created does, and that id is unique to its
      // patch. Verification needs both, and putting them in one set means
      // no call site can pass the names and forget the ids.
      // `id: 1` in the patch file is a NUMBER by the time the loader holds
      // it, and `.split` on it took the whole `/installed` handler down with
      // a 400 and an empty body (#1071).
      const entryId = loaderEntryId(entry)
      if (entryId !== '') {
        live.add(`#${entryId}`)
        // Loader ids may carry an include prefix (`include:archify-…`).
        const bare = entryId.split(':').pop()
        if (bare !== undefined && bare !== entryId) live.add(`#${bare}`)
      }
    }
    return live
  }

  /**
   * Everything live in the running composition: the market's own hot mounts
   * plus the host loader's entries. This is the source of truth for
   * verifyActivation's `live` state — without the loader side, every
   * boot-loaded bundle plugin would read as "restart", and without the hot
   * records a mount this process made is reported live even where the host's
   * entry listing cannot see it.
   */
  function liveNames(): Set<string> {
    const live = new Set(listLiveHotMounts())
    for (const name of loaderLiveNames()) live.add(name)
    return live
  }

  /**
   * The host's own rows for a package, as the loader holds them right now.
   *
   * Rows the MARKET created are left out (`mkt-` ids, see `hotMount`): a hot
   * mount that failed in this session also leaves an entry without a fiber,
   * and that one really does come back on the next start (#575).
   */
  function loaderRowsOf(name: string): { disabled: boolean; live: boolean }[] {
    const entries = [...host.loader.entries()]
    const ownedRows = new Set(rowIdsForPackage(host, activeProfileDir, name))
    const mine = (entry: (typeof entries)[number]): boolean => {
      const id = typeof entry.options.id === 'string' ? entry.options.id : ''
      const bare = id.split(':').pop() ?? id
      if (bare.startsWith('mkt-')) return false
      const entryName = entry.options.name
      if (typeof entryName === 'string' && (entryName === name || packageOfEntryName(entryName) === name)) return true
      return ownedRows.has(bare)
    }
    return entries.filter(mine).map(entry => {
      let disabled = false
      try {
        disabled = entry.disabled === true
      } catch { /* an expression that cannot be evaluated is not a switch */ }
      return { disabled, live: isLiveFiber(entry.fiber) }
    })
  }

  /** A disabled loader row has no fiber but still makes its package switchable. */
  function loaderEntryObserved(name: string): boolean {
    // `loaderRowsOf` is the single reader: two callers disagreeing about what
    // "observed" means is how a row ends up switchable and not-switchable at
    // once (#1023).
    const entries = [...host.loader.entries()]
    if (entries.some(entry => {
      const entryName = entry.options.name
      return typeof entryName === 'string' && (entryName === name || packageOfEntryName(entryName) === name)
    })) return true
    const ownedRows = new Set(rowIdsForPackage(host, activeProfileDir, name))
    return entries.some(entry => {
      const id = entry.options.id
      return typeof id === 'string' && ownedRows.has(id.split(':').pop() ?? id)
    })
  }

  /**
   * Rows the loaders made for this package and never started (#1023).
   *
   * Only a row this START created counts: the market's own hot mounts are
   * excluded (they retry on the next start), and a package with no row at all
   * is the ordinary "restart to apply" case, not this one.
   */
  function loaderNeverStarted(name: string): boolean {
    const rows = loaderRowsOf(name)
    return rows.length > 0 && rows.every(row => !row.live && !row.disabled)
  }

  function isNonToggleableLibrary(name: string): boolean {
    const manifest = readInstalledManifest(config.profile, name, activeProfileDir) as { dsh?: { kind?: unknown; bundle?: unknown; client?: unknown } } | null
    if (!isDeclaredLibraryDsh(manifest?.dsh) && !isFreeSearchExtensionDsh(manifest?.dsh)) return false
    return verifyActivation(config.profile, name, liveNames(), activeProfileDir, disabled.has(name), undefined,
      loaderEntryObserved(name)).library === true
  }

  /**
   * Drop live hot mounts whose package was removed outside the market
   * (e.g. `dsh plugin remove` in a terminal): the stale mount would keep
   * serving a client bundle that 404s after refresh, wedging the page
   * until a restart (#29 by @SunYanbox).
   */
  async function dropStaleHotMounts(): Promise<void> {
    for (const name of listHotMounts()) {
      if (existsSync(join(activeProfileDir, 'node_modules', name, 'package.json'))) continue
      await hotUnmount(name)
      logEvent('warn', 'hot-sweep', `${name}: package removed outside the market — live mount dropped`)
    }
  }

  /** Every plugin command goes through the pnpm-drift recovery wrapper (#20). */
  const runPlugin = (profile: string, args: string[], preserveProfilePolicy = false, run = commands.runPlugin) =>
    withHoistRecovery(run, profile, args, activeProfileDir, { marketFlags, preserveProfilePolicy, ...(preserveProfilePolicy ? { releaseAgeBypass: false } : {}) })
  /** The same, minus the release-age bypass: for a fresh install pinned to a young release (#594). */
  const runPluginKeepingReleaseAge = (profile: string, args: string[]) =>
    withHoistRecovery(commands.runPlugin, profile, args, activeProfileDir, { releaseAgeBypass: false, marketFlags })
  /** Mature npm updates must preserve both release-age enforcement and profile policy files. */
  const runMaturePluginUpdate = (profile: string, args: string[]) =>
    withHoistRecovery(commands.runPlugin, profile, args, activeProfileDir, { releaseAgeBypass: false, marketFlags, preserveProfilePolicy: true })

  /**
   * The argv that rematerializes a restored manifest's build on this host.
   *
   * On a host that takes the market's options, one `pnpm install` does it. A
   * host that runs pnpm itself — the official Desktop bridge (#732) — accepts
   * only `add <target>` and refuses `install` outright, so there it is an
   * `add` of the exact version the restored manifest pins, which is what that
   * host's own manager pipeline materializes. A range is deliberately not
   * usable: it would re-resolve to whatever is newest and call that the
   * previous build.
   *
   * @returns null when nothing expressible is left, in which case the caller
   *   reports that rather than sending a command the host will refuse.
   */
  function rematerializeArgs(name: string, pinned: string | undefined, preserveProfilePolicy = false): string[] | null {
    if (marketFlags && preserveProfilePolicy) return ['--no-frozen-lockfile', 'install']
    if (marketFlags) return ['--no-frozen-lockfile', RELEASE_AGE_OVERRIDE, 'install']
    if (pinned !== undefined && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(pinned)) return ['add', `${name}@${pinned}`]
    return null
  }

  /** Why a rematerialization could not even be attempted here (see above). */
  function cannotRematerializeDetail(name: string, pinned: string | undefined): string {
    return `这台宿主只接受按精确版本重新安装，「${name}」改动前在 profile 里写作 ${pinned ?? '（不在 profile 里）'}，市场无法在它上面重建上一版 / this host can only reinstall an exact version, and "${name}" was declared as ${pinned ?? '(not in the profile)'}, so the previous build cannot be rematerialized there`
  }

  /**
   * The installed package this entry replaces under a former name (#1012).
   *
   * Identity, not naming. Two packages are one plugin when they insert the
   * same loader rows, and both sides state theirs: the installed copy in the
   * patch files it ships, the published copy in its tarball. Comparing those
   * costs no install and cannot be fooled by a package that merely shares a
   * name — which is exactly what a rename breaks.
   *
   * The catalog's `previousNpm` narrows the candidates and supplies the only
   * statement of intent; the rows confirm it. A row read that fails proves
   * nothing, so the catalog's claim stands; rows that ARE readable and
   * disjoint say these are two plugins after all, and the install proceeds.
   */
  async function renamePredecessor(
    entry: { name: string; npm?: unknown; previousNpm?: unknown },
    installed: Record<string, string>,
    registryBase: string,
  ): Promise<string | null> {
    const candidates = declaredPredecessors(entry, installed)
    if (candidates.length === 0) return null
    if (typeof entry.npm !== 'string' || !NPM_NAME_RE.test(entry.npm)) return null
    if (candidates.length > 1) {
      logEvent('warn', 'install', `${entry.name}: ${candidates.join(', ')} all answer to a former name — not replacing any of them`)
      return null
    }
    const current = candidates[0]!
    const installedIds = bundlePatchInsertedIds(join(activeProfileDir, 'node_modules', current))
    if (installedIds.length === 0) return current
    const bytes = await packageFileFromRegistry(registryBase, entry.npm, 'package/cordis.patch.yml')
    if (bytes === null) return current
    const incomingIds = parsePatchRows(bytes.toString('utf8')).insertedIds
    if (incomingIds.length === 0) return current
    if (sameLoaderRows(installedIds, incomingIds)) return current
    logEvent('info', 'install', `${entry.name}: ${current} declares no row this release inserts — installing beside it`)
    return null
  }

  /**
   * Refuse a fresh install whose bundle patch inserts a row id the host's own
   * layers already own (#1260).
   *
   * The failure this prevents cannot be repaired from the market afterwards:
   * once the row lands, the host's plugin manager page owns that id, so the
   * marketplace's switch and uninstall are refused, and the host's own CLI
   * rejects the profile until the row is edited by hand. Refusing before pnpm
   * runs leaves the profile untouched.
   *
   * Judged on the release being installed (exact version when the route
   * resolved one), read from the published tarball — the same artifact pnpm
   * will install. An unreadable artifact answers "cannot tell", and the
   * install proceeds: a registry hiccup must never become a refusal (#1012's
   * rule for the rename check, applied here).
   *
   * @returns true when the request was answered with a refusal.
   */
  async function refuseProtectedRowConflict(
    pkg: string,
    target: string,
    displayName: string,
    region: Region,
    response: ServerResponse,
  ): Promise<boolean> {
    // `target` is either the bare name (latest) or `<pkg>@<version>`.
    const exact = target.startsWith(`${pkg}@`) ? target.slice(pkg.length + 1) : null
    if (exact !== null && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(exact)) return false
    const inserted = await candidateInsertedIds(routesFor(region).npmRegistry, pkg, exact)
    if (inserted === null || inserted.length === 0) return false
    const conflicts = findRowIdConflicts(inserted, protectedRowIds(analyzeActiveProfile()))
    if (conflicts.length === 0) return false
    const first = conflicts[0]!
    const extra = conflicts.length > 1 ? `（另有 ${String(conflicts.length - 1)} 处同名行）` : ''
    logEvent('warn', 'install-rejected',
      `${displayName}: bundle patch inserts row id "${first.rowId}" already owned by ${first.owner}${conflicts.length > 1 ? ` (+${String(conflicts.length - 1)} more)` : ''}`)
    sendJson(response, 409, {
      errorCode: 'ROW_ID_CONFLICT',
      conflicts,
      error: `「${displayName}」的补丁里有一行 id「${first.rowId}」，与宿主「${first.owner}」已占用的受保护行同名${extra}。安装后会占用该行，可能导致开关或卸载受阻、或配置校验失败。请让插件作者为这一行改用唯一 id 后重新发布；本次未安装，现有配置未改动。 / "${displayName}" ships a patch row whose id "${first.rowId}" collides with a protected row owned by ${first.owner}${conflicts.length > 1 ? ` (plus ${String(conflicts.length - 1)} more)` : ''}. Installing it would take over that host row, which can conflict with plugin management or fail profile validation. Ask the plugin author to use a unique row id and republish; nothing was installed and your configuration was not changed.`,
    })
    return true
  }

  /**
   * Undo a clean-exit update whose new build cannot boot. Restoring only the
   * manifest pin (the original #159 behavior) leaves the bad package files
   * on disk, and the boot resolves bundle patches from node_modules — the
   * next start still fails. Re-run pnpm install against the restored
   * manifest to rematerialize the previous build's files.
   */
  async function rollbackUpdateBuild(
    name: string,
    manifestBefore: ProfileManifestSnapshot,
    rematerializeWhenManifestUnchanged = false,
    preserveProfilePolicy = false,
  ): Promise<{ ok: boolean; detail: string | null }> {
    const rolledBack = restoreProfileManifest(config.profile, manifestBefore, activeProfileDir)
    if (rolledBack.length === 0 && !rematerializeWhenManifestUnchanged) return { ok: true, detail: null }
    // CI=true (the market always runs pnpm that way) turns frozen-lockfile
    // on, and the restored manifest pin now disagrees with the lockfile the
    // bad add just wrote — without the flag this restore run fails with
    // ERR_PNPM_OUTDATED_LOCKFILE (measured). The age override lets pnpm
    // re-resolve a previous release that is still inside its fresh window.
    // Flags come BEFORE the command: preparePluginArgs treats the last arg as
    // the package target and rejects a trailing flag, while pnpm accepts the
    // same flags in front of `install`.
    //
    // On a host that runs pnpm itself neither flag exists and `install` is not
    // accepted at all (#732), so there the build is rematerialized through the
    // exact target — see `rematerializeArgs`.
    const pinned = manifestBefore.dependencies[name]
    const args = rematerializeArgs(name, pinned, preserveProfilePolicy)
    if (args === null) return { ok: false, detail: cannotRematerializeDetail(name, pinned) }
    const reinstall = await runPlugin(config.profile, args, preserveProfilePolicy)
    const ok = reinstall.exitCode === 0 && !reinstall.timedOut && !reinstall.cancelled
    if (ok) logEvent('info', 'update', `${name}: previous build rematerialized (${rolledBack.join(', ')})`)
    return { ok, detail: ok ? null : failureDetail(reinstall) }
  }

  type ProfileLockfileSnapshot =
    | { present: false }
    | { present: true; contents: Buffer }

  type ManifestCapture =
    | { ok: true; snapshot: ProfileManifestSnapshot }
    | { ok: false; detail: string }

  type LockfileCapture =
    | { ok: true; snapshot: ProfileLockfileSnapshot }
    | { ok: false; detail: string }

  type UpdateRollbackSource =
    | { kind: 'npm'; beforeVersion: string; lockfileBefore: ProfileLockfileSnapshot }
    // Any git-sourced install, GitHub or not (#632): the exact target is the
    // source pinned to the commit captured before the update.
    | { kind: 'git'; target: string; beforeCommit: string; beforeVersion: string | null; lockfileBefore: ProfileLockfileSnapshot; keepRepairedLock: boolean }
    | { kind: 'manifest' }
    | {
      kind: 'linked-checkout'
      link: DetachedCheckoutLink
      target: string
      manifestBefore: ProfileManifestSnapshot
      lockfileBefore: LockfileCapture
    }

  type UpdateRollbackPlan =
    | { available: true; source: UpdateRollbackSource }
    | { available: false; detail: string; lockfileBefore?: ProfileLockfileSnapshot }

  /**
   * Discriminated preflight for rollback state. readProfileManifestSnapshot
   * intentionally degrades read/parse failures to an empty profile for
   * diagnostics callers; an update must never mistake that fabricated empty
   * value for a rollback snapshot and erase real dependencies.
   */
  function captureUpdateManifest(): ManifestCapture {
    const file = join(activeProfileDir, 'package.json')
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as unknown
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { ok: false, detail: 'the profile package.json root is not an object' }
      }
      const manifest = value as { dependencies?: unknown; dsh?: unknown }
      if (manifest.dependencies !== undefined && (
        typeof manifest.dependencies !== 'object'
        || manifest.dependencies === null
        || Array.isArray(manifest.dependencies)
        || Object.values(manifest.dependencies).some(spec => typeof spec !== 'string')
      )) {
        return { ok: false, detail: 'the profile package.json dependency map is malformed' }
      }
      if (manifest.dsh !== undefined && (
        typeof manifest.dsh !== 'object'
        || manifest.dsh === null
        || Array.isArray(manifest.dsh)
      )) {
        return { ok: false, detail: 'the profile package.json dsh field is malformed' }
      }
      const dsh = typeof manifest.dsh === 'object' && manifest.dsh !== null && !Array.isArray(manifest.dsh)
        ? manifest.dsh as Record<string, unknown>
        : undefined
      if (dsh?.profile !== undefined && (
        typeof dsh.profile !== 'object'
        || dsh.profile === null
        || Array.isArray(dsh.profile)
      )) {
        return { ok: false, detail: 'the profile package.json dsh.profile field is malformed' }
      }
      const profile = typeof dsh?.profile === 'object' && dsh.profile !== null && !Array.isArray(dsh.profile)
        ? dsh.profile as Record<string, unknown>
        : undefined
      return {
        ok: true,
        snapshot: {
          dependencies: { ...(manifest.dependencies as Record<string, string> | undefined) },
          profileBundles: profile !== undefined && Object.hasOwn(profile, 'bundles')
            ? { present: true, value: structuredClone(profile.bundles) }
            : { present: false },
        },
      }
    } catch (error) {
      return { ok: false, detail: `the profile package.json could not be read: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /** Exact pnpm importer state paired with one pre-update manifest snapshot. */
  function captureProfileLockfile(): LockfileCapture {
    const file = join(activeProfileDir, 'pnpm-lock.yaml')
    try {
      return { ok: true, snapshot: { present: true, contents: readFileSync(file) } }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true, snapshot: { present: false } }
      }
      const detail = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        detail: `更新前无法读取 pnpm-lock.yaml，因此自动回滚不可用：${detail} / The pre-update pnpm-lock.yaml could not be read, so automatic rollback is unavailable: ${detail}`,
      }
    }
  }

  type LockedDependency = string | { specifier?: unknown; version?: unknown }

  function capturedDependencies(snapshot: ProfileLockfileSnapshot): Record<string, LockedDependency> | undefined {
    if (!snapshot.present) return undefined
    try {
      const parsed = loadYaml(snapshot.contents.toString('utf8')) as {
        importers?: Record<string, { dependencies?: Record<string, LockedDependency> }>
      } | null
      return parsed?.importers?.['.']?.dependencies
    } catch {
      return undefined
    }
  }

  /** Resolved npm version for one dependency in a captured pnpm v9 importer. */
  function capturedNpmVersion(snapshot: ProfileLockfileSnapshot, name: string): string | null {
    const dependency = capturedDependencies(snapshot)?.[name]
    const raw = typeof dependency === 'string' ? dependency : dependency?.version
    if (typeof raw !== 'string') return null
    return /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\(|$)/.exec(raw)?.[1] ?? null
  }

  function lockRecordsRelease(snapshot: ProfileLockfileSnapshot, name: string, target: string): boolean {
    const dependency = capturedDependencies(snapshot)?.[name]
    return typeof dependency === 'object' && dependency !== null
      && dependency.specifier === target && dependency.version === target
  }

  /** Restore lockfile bytes atomically, or restore the fact it was absent. */
  function restoreProfileLockfile(snapshot: ProfileLockfileSnapshot): { ok: boolean; detail: string | null } {
    const file = join(activeProfileDir, 'pnpm-lock.yaml')
    if (!snapshot.present) {
      try {
        rmSync(file, { force: true })
        return { ok: true, detail: null }
      } catch (error) {
        return { ok: false, detail: `the newly created lockfile could not be removed: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    const temp = `${file}.dsh-market-rollback-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    try {
      writeFileSync(temp, snapshot.contents)
      renameSync(temp, file)
      return { ok: true, detail: null }
    } catch (error) {
      try { rmSync(temp, { force: true }) } catch { /* best-effort temp cleanup */ }
      return { ok: false, detail: `the pre-update lockfile could not be restored: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /**
   * Re-add one immutable source while restoring both durable manifest spelling
   * and the exact pre-update importer/lock resolution around the command.
   * The second lock restore is load-bearing for floating tags: real pnpm 11
   * rewrites `latest` to an exact specifier during the add, and putting only
   * package.json back makes the next frozen install reject the profile.
   */
  async function rollbackExactTarget(
    name: string,
    manifestBefore: ProfileManifestSnapshot,
    lockfileBefore: ProfileLockfileSnapshot,
    target: string,
    keepRepairedLock = false,
    preserveProfilePolicy = false,
    expectedGitCommit?: string,
  ): Promise<{ ok: boolean; detail: string | null }> {
    restoreProfileManifest(config.profile, manifestBefore, activeProfileDir)
    const preparedLock = restoreProfileLockfile(lockfileBefore)
    if (!preparedLock.ok) return preparedLock
    let finalLockError: string | null = null
    // The lock can already name the old identity while pnpm's package bytes
    // were replaced before the rejected update failed. A normal exact add is
    // then an "already up to date" no-op; --force is what rematerializes the
    // captured version/commit/archive instead of blessing corrupted bytes.
    //
    // #991 recovery keeps release-age enforcement, just like the forward add.
    // `--force` and the legacy age override are market options, and the official
    // Desktop bridge refuses them outright (#732). There the rollback is the
    // bare exact target: the host's own manager pipeline is what installs it,
    // and sending the options anyway failed the rollback with 127 — which
    // read as "the previous build could not be verified" while node_modules
    // still held the bad build.
    const add = await runPlugin(config.profile, marketFlags
      ? ['add', '--force', ...(preserveProfilePolicy ? [] : [RELEASE_AGE_OVERRIDE]), target]
      : ['add', target], preserveProfilePolicy)
    // Read the resolution pnpm just wrote, before the saved lock replaces it.
    const wrongCommit = expectedGitCommit !== undefined && gitIdentityCommit(target) !== expectedGitCommit
    // Exact recovery targets deliberately pin versions/commits. Keep the
    // user's durable range, tag, floating github shortcut, or release URL.
    restoreProfileManifest(config.profile, manifestBefore, activeProfileDir)
    // When an independently authoritative old identity (an installed npm
    // version or pinned Git manifest) disagrees with a missing/stale lock,
    // keep the exact add's repaired OLD resolution. Floating sources instead
    // need their captured importer/lock bytes back.
    if (wrongCommit || !keepRepairedLock || add.exitCode !== 0 || add.timedOut || add.cancelled) {
      const restoredLock = restoreProfileLockfile(lockfileBefore)
      finalLockError = restoredLock.detail
    }
    if (finalLockError !== null) return { ok: false, detail: finalLockError }
    if (add.exitCode !== 0 || add.timedOut || add.cancelled) {
      return { ok: false, detail: failureDetail(add) }
    }
    if (wrongCommit) return { ok: false, detail: `the reinstall did not resolve to commit ${expectedGitCommit}` }
    if (!hasLoadableEntry(activeProfileDir, name)) {
      return { ok: false, detail: 'the previous source was reinstalled without a loadable entry' }
    }
    return { ok: true, detail: null }
  }

  /** Restore the exact npm build that was on disk before the update. */
  async function rollbackNpmBuild(
    name: string,
    manifestBefore: ProfileManifestSnapshot,
    beforeVersion: string,
    lockfileBefore: ProfileLockfileSnapshot,
    preserveProfilePolicy = false,
  ): Promise<{ ok: boolean; detail: string | null }> {
    const rollback = await rollbackExactTarget(name, manifestBefore, lockfileBefore, `${name}@${beforeVersion}`, false, preserveProfilePolicy)
    if (!rollback.ok) return rollback
    const restoredVersion = readInstalledVersion(config.profile, name, activeProfileDir)
    if (restoredVersion !== beforeVersion) {
      return { ok: false, detail: `expected v${beforeVersion} after rollback, found v${restoredVersion ?? 'unknown'}` }
    }
    logEvent('info', 'update-rollback', `${name}: restored npm build v${beforeVersion}`)
    return { ok: true, detail: null }
  }

  /**
   * The commit pnpm recorded for a git-sourced install, read the way pnpm
   * wrote it: a `type: git` resolution for a plain remote, and the host's
   * archive tarball otherwise — `git+https://github.com/o/r.git` resolves to
   * a tarball, not a git entry, so reading only one of the two would report
   * a rollback that really happened as unverified (#632). gitlab.com and
   * bitbucket.org resolve to an archive the same way (#637), which is why
   * the lookup is by `hostedRepoKey` and not by a GitHub repo.
   */
  function gitIdentityCommit(spec: string): string | null {
    const fromGit = readGitResolutionCommit(config.profile, spec, activeProfileDir)
    if (fromGit !== null || repoOfTarget(spec)?.includes('#path:/')) return fromGit
    const key = hostedRepoKey(spec)
    return key === null
      ? null
      : readLockCommits(config.profile, activeProfileDir).get(key) ?? null
  }

  /**
   * `spec` pinned to `commit`, keeping any selector it already carries.
   *
   * Deliberately not `gitTargetAtCommit`: that one produces a target the HOST
   * has to accept, so it refuses the `&` that carries a `path:` selector beside
   * a commit (dsh-cli's target grammar). This value never leaves the profile —
   * the host still receives the bare floating spec — so the selector can be
   * preserved here. Measured on pnpm 11.7.0 and 12.4.1: `#<sha>&path:/sub`
   * resolves to exactly that commit and pnpm writes the floating specifier
   * back.
   * @returns the pinned spelling, or the spec itself when it already carries
   *   exactly this commit.
   */
  function pinSpecToCommit(spec: string, commit: string): string {
    const hash = spec.indexOf('#')
    if (hash === -1) return `${spec}#${commit}`
    // Drop a previous commit, keep every other fragment (`path:`, `semver:`).
    const rest = spec.slice(hash + 1).split('&').filter(part => part !== '' && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(part))
    return `${spec.slice(0, hash)}#${[commit, ...rest].join('&')}`
  }

  function exactGitRollbackTarget(target: string, beforeCommit: string): string | null {
    if (repoOfTarget(target) !== null) {
      return githubCommitOfTarget(target) === beforeCommit
        ? target
        : githubTargetAtCommit(target, beforeCommit)
    }
    // A non-GitHub remote (#632): the identity is the URL's own pin or the
    // commit pnpm recorded for it, and the remote as spelled, pinned to that
    // commit, is the exact target.
    return gitCommitOfTarget(target) === beforeCommit
      ? target
      : gitTargetAtCommit(target, beforeCommit)
  }

  /** Restore a git-sourced update by re-adding the commit captured before it. */
  async function rollbackGitBuild(
    name: string,
    manifestBefore: ProfileManifestSnapshot,
    target: string,
    beforeCommit: string,
    beforeVersion: string | null,
    lockfileBefore: ProfileLockfileSnapshot,
    keepRepairedLock: boolean,
    preserveProfilePolicy = false,
  ): Promise<{ ok: boolean; detail: string | null }> {
    // Preserve an already immutable durable spelling (including a pinned
    // codeload URL). Rewriting that source to github: while keeping the
    // repaired lock would make its importer disagree with package.json.
    // Floating shortcuts still need to be converted to an exact commit.
    const rollbackTarget = exactGitRollbackTarget(target, beforeCommit)
    if (rollbackTarget === null) {
      return { ok: false, detail: 'the previous git target is invalid; nothing to roll back to' }
    }
    const rollback = await rollbackExactTarget(name, manifestBefore, lockfileBefore, rollbackTarget, keepRepairedLock, preserveProfilePolicy, beforeCommit)
    if (!rollback.ok) return rollback
    if (beforeVersion !== null && readInstalledVersion(config.profile, name, activeProfileDir) !== beforeVersion) {
      return { ok: false, detail: `the reinstalled Git package does not have its previous version ${beforeVersion}` }
    }
    logEvent('info', 'update-rollback', `${name}: restored git build at ${beforeCommit}`)
    return { ok: true, detail: null }
  }

  function verifyRestoredCheckout(name: string): void {
    if (!hasLoadableEntry(activeProfileDir, name, config.dshInstallDir)) {
      throw new Error('the original checkout has no loadable entry at its saved location')
    }
  }

  function checkingCheckoutRepair(round: CheckoutRepairRound): boolean {
    return !disposed && checkoutRepairRound === round && performance.now() < round.deadline
  }

  function reportCheckoutRepair(round: CheckoutRepairRound, entries: CheckoutRecoveryEntry[]): void {
    if (disposed || checkoutRepairRound !== round) return
    checkoutRepairRound = undefined
    if (checkoutRepairTimer !== undefined) clearTimeout(checkoutRepairTimer)
    checkoutRepairTimer = undefined
    checkoutRecovery = entries.length === 0 ? undefined : { checking: false, entries }
  }

  function checkoutRecoveryEntry(record: PendingCheckoutLink, reason: CheckoutRecoveryEntry['reason']): CheckoutRecoveryEntry {
    let sourceExists = false
    try {
      const link = recordedCheckoutLink(activeProfileDir, record.name, record.spec, record.rawTarget)
      sourceExists = checkoutSourceExists(link)
    } catch { /* A moved or inaccessible checkout cannot be confirmed. */ }
    return { name: record.name, reason, sourceExists }
  }

  function checkoutLinkOutstanding(record: PendingCheckoutLink, manifest: ReturnType<typeof captureUpdateManifest>): boolean {
    if (manifest.ok && manifest.snapshot.dependencies[record.name] !== record.spec) return false
    try {
      return lstatSync(join(activeProfileDir, 'node_modules', record.name), { throwIfNoEntry: false }) === undefined
    } catch {
      return true
    }
  }

  function checkoutCommandBusy(): boolean {
    return mutationBusy || commands.busy?.() === true || commands.packageWritesSettled?.() === false
  }

  function clearCompletedCheckout(record: PendingCheckoutLink): void {
    if (checkoutCommandBusy() || hasUnsettledPackageRun(activeProfileDir)) return
    withIdleProfile(activeProfileDir, () => {
      if (checkoutCommandBusy() || hasUnsettledPackageRun(activeProfileDir)) return
      const manifest = captureUpdateManifest()
      if (checkoutLinkOutstanding(record, manifest)) return
      const latest = checkoutLinks.list()
      const kept = latest.filter(item => item.name !== record.name || item.spec !== record.spec || item.rawTarget !== record.rawTarget)
      if (kept.length !== latest.length) checkoutLinks.save(kept)
    })
  }

  function tickCheckoutRepair(round: CheckoutRepairRound, attempt: boolean): void {
    if (disposed || checkoutRepairRound !== round) return
    if (performance.now() >= round.deadline) {
      let records = round.records
      try { records = checkoutLinks.list() } catch { /* Report the last readable records. */ }
      const manifest = captureUpdateManifest()
      const entries = records
        .filter(record => checkoutLinkOutstanding(record, manifest))
        .map(record => checkoutRecoveryEntry(record, round.reason))
      if (entries.length > 0) {
        logEvent('warn', 'checkout-recovery', `automatic checkout recovery stopped after 30 seconds (${round.reason})`)
      }
      reportCheckoutRepair(round, entries)
      return
    }
    // The clock also runs while the host helper is pending, so a stalled
    // import or callback cannot extend the round. Every write checks it again.
    if (attempt && !round.inFlight) {
      round.inFlight = true
      void repairCheckoutLinks(round).finally(() => { round.inFlight = false })
    }
    if (checkoutRepairRound !== round) return
    checkoutRepairTimer = setTimeout(() => {
      checkoutRepairTimer = undefined
      tickCheckoutRepair(round, true)
    }, Math.min(CHECKOUT_REPAIR_INTERVAL_MS, round.deadline - performance.now()))
    checkoutRepairTimer.unref?.()
  }

  function startCheckoutRepair(switchedName?: string): void {
    if (disposed || checkoutRepairRound !== undefined) return
    let records: PendingCheckoutLink[]
    try {
      records = checkoutLinks.list()
    } catch (error) {
      logEvent('warn', 'checkout-recovery', `could not read pending local checkout links — ${String(error)}`)
      return
    }
    if (records.length === 0) {
      checkoutRecovery = undefined
      return
    }
    if (switchedName !== undefined) {
      const switchedRecord = records.find(record => record.name === switchedName)
      if (switchedRecord === undefined) return
      // A successful switch or one whose synchronous rollback reconnected the
      // link must not reopen some other package's expired recovery.
      if (!checkoutLinkOutstanding(switchedRecord, captureUpdateManifest())) {
        try {
          clearCompletedCheckout(switchedRecord)
        } catch (error) {
          logEvent('warn', 'checkout-recovery', `could not clear a completed checkout switch record — ${String(error)}`)
        }
        return
      }
    }
    const round: CheckoutRepairRound = {
      deadline: performance.now() + CHECKOUT_REPAIR_WAIT_MS, inFlight: false, reason: 'profile-busy', records,
    }
    checkoutRepairRound = round
    checkoutRecovery = { checking: true, entries: [] }
    tickCheckoutRepair(round, switchedName === undefined)
  }

  function checkoutRepairBlocked(round: CheckoutRepairRound): boolean {
    if (!checkingCheckoutRepair(round)) return true
    if (checkoutCommandBusy()) {
      round.reason = 'profile-busy'
      return true
    }
    if (hasUnsettledPackageRun(activeProfileDir)) {
      round.reason = 'package-run'
      return true
    }
    return false
  }

  async function repairCheckoutLinks(round: CheckoutRepairRound): Promise<void> {
    try {
      round.records = checkoutLinks.list()
      if (round.records.length === 0) {
        reportCheckoutRepair(round, [])
        return
      }
      if (checkoutRepairBlocked(round)) return
      const repairLocked = (): boolean => {
        if (checkoutRepairBlocked(round)) return false
        const records = checkoutLinks.list()
        const current = captureUpdateManifest()
        if (!current.ok) throw new Error(current.detail)
        const lockfile = captureProfileLockfile()
        if (!lockfile.ok) throw new Error(lockfile.detail)
        const lockedDependencies = capturedDependencies(lockfile.snapshot)
        const kept: PendingCheckoutLink[] = []
        for (const record of records) {
          if (current.snapshot.dependencies[record.name] !== record.spec) continue
          try {
            const link = recordedCheckoutLink(activeProfileDir, record.name, record.spec, record.rawTarget)
            if (lstatSync(link.path, { throwIfNoEntry: false }) !== undefined) continue
            const locked = lockedDependencies?.[record.name]
            if (typeof locked === 'object' && locked !== null && locked.specifier !== record.spec) {
              throw new Error('the lockfile now records a different source')
            }
            restoreCheckoutLink(link, false, () => verifyRestoredCheckout(record.name))
            logEvent('info', 'update-rollback', `${record.name}: reconnected the local checkout after the source switch`)
          } catch (error) {
            kept.push(record)
            logEvent('warn', 'update-rollback', `${record.name}: could not reconnect the saved local checkout — ${String(error)}`)
          }
        }
        if (kept.length !== records.length) checkoutLinks.save(kept)
        reportCheckoutRepair(round, kept.map(record => checkoutRecoveryEntry(record, 'check-failed')))
        return true
      }
      const repaired = withIdleProfile(activeProfileDir, repairLocked)
      if (repaired === null && !checkoutRepairBlocked(round)) {
        round.reason = 'writer-lock'
        checkoutHostLock ??= loadHostProfileLock(config.dshInstallDir ?? findDshInstallDir())
        const hostLock = await checkoutHostLock
        if (checkoutRepairBlocked(round)) return
        if (hostLock === null) {
          if (!checkoutHostLockUnavailableLogged) {
            checkoutHostLockUnavailableLogged = true
            logEvent('warn', 'checkout-recovery', 'host checkout lock helper unavailable; only unoccupied profile locks can be used')
          }
        } else {
          try {
            await hostLock(join(activeProfileDir, 'package.json'), async () => repairLocked(), { waitMs: 0 })
          } catch (error) {
            if (!(error instanceof Error) || !error.message.includes('timed out waiting for the writer lock')) throw error
          }
        }
      }
    } catch (error) {
      if (checkingCheckoutRepair(round)) {
        logEvent('warn', 'checkout-recovery', `could not settle pending local checkout links — ${String(error)}`)
        reportCheckoutRepair(round, round.records.map(record => checkoutRecoveryEntry(record, 'check-failed')))
      }
    }
  }

  function entriesExcept<T>(entries: Record<string, T> | undefined, name: string): Record<string, T> {
    const other = { ...entries }
    delete other[name]
    return other
  }

  function bundleRowsExcept(snapshot: ProfileManifestSnapshot, name: string): unknown {
    if (!snapshot.profileBundles.present) return []
    const rows = snapshot.profileBundles.value
    return Array.isArray(rows) ? rows.filter(row => row !== name) : rows
  }

  function restoreLinkedUpdate(
    name: string,
    source: Extract<UpdateRollbackSource, { kind: 'linked-checkout' }>,
    restoreProfile: boolean,
  ): { ok: boolean; detail: string | null } {
    const busy = { ok: false, detail: 'another plugin operation is running' }
    if (commands.busy?.() === true || commands.packageWritesSettled?.() === false) return busy
    try {
      return withIdleProfile(activeProfileDir, () => restoreLinkedUpdateLocked(name, source, restoreProfile)) ?? busy
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  function restoreLinkedUpdateLocked(
    name: string,
    source: Extract<UpdateRollbackSource, { kind: 'linked-checkout' }>,
    restoreProfile: boolean,
  ): { ok: boolean; detail: string | null } {
    const current = captureUpdateManifest()
    if (!current.ok) return { ok: false, detail: current.detail }
    const before = source.manifestBefore
    const previous = before.dependencies[name]
    const installed = current.snapshot.dependencies[name]
    const release = isGitHubReleaseTarballSpec(source.target)
    const installedReplacement = installed === source.target
    if (installed !== previous && (!restoreProfile || !installedReplacement)) {
      return { ok: false, detail: 'the installed source cannot be attributed to this switch' }
    }
    const lockNow = restoreProfile ? captureProfileLockfile() : null
    const lockBefore = source.lockfileBefore
    if (lockNow !== null) {
      if (!lockBefore.ok) return { ok: false, detail: lockBefore.detail }
      if (!lockNow.ok) return { ok: false, detail: lockNow.detail }
      const dependenciesMatch = isDeepStrictEqual(entriesExcept(before.dependencies, name), entriesExcept(current.snapshot.dependencies, name))
      const bundleRowsMatch = isDeepStrictEqual(bundleRowsExcept(before, name), bundleRowsExcept(current.snapshot, name))
      const lockedDependenciesMatch = isDeepStrictEqual(
        entriesExcept(capturedDependencies(lockBefore.snapshot), name),
        entriesExcept(capturedDependencies(lockNow.snapshot), name),
      )
      if (!dependenciesMatch || !bundleRowsMatch || !lockedDependenciesMatch) {
        return { ok: false, detail: 'other profile dependencies or bundle rows changed during the switch' }
      }
    }
    // pnpm can materialize a release and write its exact URL to the lockfile
    // before it changes package.json. Require new evidence for this importer
    // before moving an occupied package slot with the original declaration.
    const landedRelease = release && lockNow?.ok === true && lockBefore.ok
      && !lockRecordsRelease(lockBefore.snapshot, name, source.target)
      && lockRecordsRelease(lockNow.snapshot, name, source.target)
    restoreCheckoutLink(source.link, restoreProfile && (installedReplacement || landedRelease), () => {
      verifyRestoredCheckout(name)
      if (!restoreProfile) return
      try {
        restoreProfileManifest(config.profile, before, activeProfileDir)
        const restored = captureUpdateManifest()
        if (!restored.ok || restored.snapshot.dependencies[name] !== previous) throw new Error('could not restore the local dependency declaration')
        if (lockBefore.ok) {
          const locked = restoreProfileLockfile(lockBefore.snapshot)
          if (!locked.ok) throw new Error(locked.detail ?? 'could not restore the previous lockfile')
        }
      } catch (error) {
        restoreProfileManifest(config.profile, current.snapshot, activeProfileDir)
        if (lockNow?.ok) restoreProfileLockfile(lockNow.snapshot)
        throw error
      }
    })
    return { ok: true, detail: null }
  }

  async function executeUpdateRollback(
    name: string,
    manifestBefore: ProfileManifestSnapshot,
    source: UpdateRollbackSource,
    preserveProfilePolicy = false,
  ): Promise<{ ok: boolean; detail: string | null }> {
    if (source.kind === 'npm') {
      return rollbackNpmBuild(name, manifestBefore, source.beforeVersion, source.lockfileBefore, preserveProfilePolicy)
    }
    if (source.kind === 'git') {
      return rollbackGitBuild(name, manifestBefore, source.target, source.beforeCommit, source.beforeVersion, source.lockfileBefore, source.keepRepairedLock, preserveProfilePolicy)
    }
    if (source.kind === 'linked-checkout') return restoreLinkedUpdate(name, source, true)
    return rollbackUpdateBuild(name, manifestBefore, true, preserveProfilePolicy)
  }

  interface PendingRollback {
    id: string
    kind: 'update' | 'install'
    names: string[]
    expectedState: ProfileStateFingerprint
    manifestBefore?: ProfileManifestSnapshot
    updateSource?: UpdateRollbackSource
    preserveProfilePolicy?: boolean
  }

  interface ProfileStateFingerprint {
    packageJson: Buffer
    lockfile: ProfileLockfileSnapshot
  }

  const pendingRollbacks = new Map<string, PendingRollback>()
  let rollbackSequence = 0

  function captureProfileStateFingerprint(): ProfileStateFingerprint | null {
    try {
      const packageJson = readFileSync(join(activeProfileDir, 'package.json'))
      const lockfile = captureProfileLockfile()
      return lockfile.ok ? { packageJson, lockfile: lockfile.snapshot } : null
    } catch {
      return null
    }
  }

  function sameProfileLockfile(left: ProfileLockfileSnapshot, right: ProfileLockfileSnapshot): boolean {
    if (left.present !== right.present) return false
    return !left.present || (right.present && left.contents.equals(right.contents))
  }

  function profileStateMatches(expected: ProfileStateFingerprint): boolean {
    const current = captureProfileStateFingerprint()
    return current !== null
      && current.packageJson.equals(expected.packageJson)
      && sameProfileLockfile(current.lockfile, expected.lockfile)
  }

  function savePendingRollback(record: Omit<PendingRollback, 'id' | 'expectedState'>): string | null {
    const expectedState = captureProfileStateFingerprint()
    if (expectedState === null) return null
    const id = `rollback-${String(rollbackSequence++)}`
    pendingRollbacks.set(id, { ...record, id, expectedState })
    return id
  }

  async function removeInstalledPackage(name: string): Promise<{ ok: boolean; hot: boolean; detail: string | null }> {
    // Asked BEFORE the removal, while the files are still there to look at.
    // A native addon is never released by unloading (#441): Node has no
    // dlclose, so the process keeps the `.node` open until it exits, and on
    // Windows the next install of the same plugin fails renaming over it.
    // Reporting this uninstall as `hot` would be claiming it took effect
    // without a restart, which for these is exactly what did not happen —
    // and the page then tells the user to refresh, which is the one thing
    // that cannot help.
    const native = holdsNativeAddon(config.profile, name, activeProfileDir)
    // Asked BEFORE the removal, like `native` above and for the same reason:
    // the row ids come from the package's own bundle patch, which the remove
    // deletes. Read afterwards this returns [] and the rows survive the
    // package as boot-time orphans (#799).
    const ownedRows = rowIdsForPackage(host, activeProfileDir, name)
    // #987: written down before the destructive step, because the process can
    // be unloaded between the remove and the cleanup below — and a row whose
    // package is gone can stop the next boot.
    const rowJournal = PendingRowJournal.forProfile(activeProfileDir)
    rowJournal.begin({ profile: config.profile, name, patchPath: userPatchPath, rows: ownedRows })
    const result = await runPlugin(config.profile, ['remove', name])
    if (result.exitCode !== 0 || result.timedOut || result.cancelled) {
      // Nothing was removed: the rows are still configuration, not orphans.
      rowJournal.finish(config.profile, name)
      return { ok: false, hot: false, detail: failureDetail(result) }
    }
    // A host that owns the composition replays it instead of being
    // second-guessed: the market's hot tree would look for an entry it never
    // created, miss the host's own, and report "restart required" about a
    // plugin the host just unmounted.
    const hostResult = hostActivation ? await hostActivation.activate() : undefined
    const unmounted = hostActivation ? hostResult!.ok : await hotUnmount(name)
    if (hostResult !== undefined && !hostResult.ok) {
      logEvent('warn', 'host-activation', `${name}: ${hostResult.error}`)
    }
    // #662: the removal is confirmed — drop the host bridge link the boot
    // projection may have left pointing at the now-gone package.
    removeDanglingHostBridge(name, activeProfileDir, config.dshInstallDir ?? findDshInstallDir())
    // #1191: a `link:` install leaves its junction behind on Windows, and the
    // next install of the same name then fails renaming over it.
    removeLeftoverProfileLink(config.profile, name, activeProfileDir)
    // Kept on the host path too, and deliberately: `setEntryDisabled` only
    // scans the entries THIS process can see by name and returns false when
    // none match, so it costs a lookup — and it preserves what #213 is about.
    // The host owns the entry it created; the market owns any it can still
    // see, and "some other activation source succeeded" is not evidence about
    // this one.
    let entryDisabled = false
    if (!disposed) {
      try {
        entryDisabled = await themes.setEntryDisabled(name, true)
      } catch (error) {
        if (!disposed && !isInactiveContextError(error)) throw error
      }
    }
    const hot = (unmounted || entryDisabled) && !native
    if (native) {
      logEvent('info', 'uninstall', `${name} ships or depends on a native addon; a restart is needed before it can be installed again`)
    }
    const cleanedOwned = removeRowBlocks(userPatchPath, ownedRows, name)
    if (!cleanedOwned.ok) logEvent('warn', 'uninstall', `patch rows could not be cleared — ${cleanedOwned.reason}`)
    else rowJournal.finish(config.profile, name)
    disabled.delete(name)
    replacedWhileLive.delete(name)
    removeFromGroups({ groups, groupOrder }, name)
    writeMarketState(activeProfileDir, { disabled, groups, groupOrder })
    return { ok: true, hot, detail: null }
  }

  /**
   * Errors the profile analysis reports about the restored composition —
   * a bundle or a user-patch insert naming a package that is not in
   * node_modules. #205: those surfaced only at the NEXT boot, as a Loader
   * ERR_MODULE_NOT_FOUND with nothing tying it to the restore that caused it.
   *
   * Reported, never rolled back. A restore undone halfway can leave someone
   * worse off than the state they were trying to leave, and after a
   * cross-machine restore they still have the old machine to compare against.
   * Naming the packages is what they cannot do for themselves.
   *
   * An analysis that throws is not allowed to fail a restore that already
   * succeeded — the profile is on disk either way.
   */
  function restoredBootErrors(): string[] {
    try {
      return analyzeActiveProfile().summary.errors
    } catch (error) {
      logEvent('warn', 'restore', `post-restore analysis failed: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  /**
   * Bundles the profile declares that will not resolve at boot.
   *
   * The boot loader reads `dsh.profile.bundles` and dies on the first name it
   * cannot resolve — the whole profile, not just that plugin (#339). The
   * rollback that leaves such a row behind is fixed, but the market issues
   * one call and the host owns both writes, so this is the net under any
   * write path that does the same thing next: check at the end of an
   * operation instead of letting the next restart be the one to find out.
   *
   * Judged by the SAME analysis the diagnostics page uses, deliberately. A
   * bundle can legitimately live in the dsh installation rather than the
   * profile's node_modules (#316), and reimplementing that resolution here
   * would call those orphans.
   */
  /**
   * The plugin is declared and loadable again, so the record of the failure
   * that made the market drop its declaration is spent (#663).
   *
   * Cleared explicitly on a successful install/update rather than filtered
   * out when the notice is rendered: a predicate that hides the entry when
   * the package reappears cannot tell "reinstalled and working" from
   * "declared again by hand and still broken", and the silent direction is
   * the wrong one for a message whose job is to explain an absence.
   */
  function clearBrokenPlugin(name: string): void {
    if (!clearBrokenPluginState(activeProfileDir, name)) return
    marketState.brokenPlugins = readMarketState(activeProfileDir).brokenPlugins
    logEvent('info', 'update-reinstalled', `${name}: installed again — the removed-declaration notice for it is cleared`)
  }

  function orphanBundles(report?: CheckReport): string[] {
    try {
      return (report ?? analyzeActiveProfile()).bundles
        // Not an in-box bundle we merely could not locate (#369): those are
        // supplied by the dsh installation, and failing to find one is a gap
        // in what this process can see rather than a profile that will not
        // start. Reporting them here rolled back a good update.
        .filter(layer => layer.directory === null && layer.unresolvedInbox !== true)
        .map(layer => layer.name)
    } catch (error) {
      logEvent('warn', 'install', `bundle resolution check failed: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  /**
   * Report bystander plugins that stayed in `dependencies` but lost their
   * `dsh.profile.bundles` row during an install, update, or uninstall (#720, #1384).
   * Read-only: the market never writes rows back on a successful run because the
   * host's Plugins page also switches packages off by removing that row (#696).
   */
  function reportDroppedBundles(
    operation: 'install' | 'update' | 'uninstall',
    subject: string,
    manifestBefore: ProfileManifestSnapshot,
    except?: ReadonlySet<string>,
  ): string[] {
    const dropped = bundlesDroppedFromProfile(manifestBefore, config.profile, activeProfileDir, except)
    if (dropped.length > 0) {
      logEvent('warn', `${operation}-bundles-dropped`,
        `${subject}: after this ${operation} ${dropped.join(', ')} ${dropped.length === 1 ? 'is' : 'are'} still declared in dependencies but no longer in dsh.profile.bundles, so ${dropped.length === 1 ? 'it' : 'they'} will not load — the market did not write that change (#720)`)
    }
    return dropped
  }

  async function refuseWorkspaceRoot(target: string, name: string, response: ServerResponse): Promise<boolean> {
    const root = await mismatchedWorkspaceRoot(target, name, region)
    if (root === null) return false
    logEvent('warn', 'install-rejected', `${name}: ${target} resolves to workspace root ${root}`)
    sendJson(response, 400, {
      error: `这条收录链接指向仓库根包「${root}」。请到收录仓库反馈，补上「${name}」的子目录或 npm 来源。 / This entry points to the repository root (${root}). Ask the catalog maintainers to link the subdirectory or npm release for ${name}.`,
    })
    return true
  }

  /**
   * Whether a `#path:` target still points at a directory that exists.
   *
   * A catalog entry can name a monorepo subpackage that the author has since
   * moved or renamed. pnpm's failure for that is unrecognisable — the user
   * sees a resolver error and no reason to suspect the entry rather than
   * their own machine (#346). Audited the live catalog while looking into
   * it: 8 of the 224 subpath entries point at a directory that is gone.
   *
   * Only ever called AFTER an install has already failed, so the happy path
   * pays nothing, and a network problem here just means no extra sentence.
   */
  async function staleSubpath(target: string): Promise<string | null> {
    const match = /^github:([^#]+)#path:\/(.+)$/.exec(target)
    if (match === null) return null
    const [, repo, subpath] = match
    try {
      const res = await marketFetch(
        `https://raw.githubusercontent.com/${repo!}/HEAD/${subpath!}/package.json`,
        { signal: AbortSignal.timeout(6000) },
      )
      if (res.ok) return null
      if (res.status !== 404) return null
    } catch {
      return null
    }
    return `目录条目指向的子目录在仓库里已不存在（${repo!} 的 ${subpath!}），多半是作者改名或移动了它——这不是你的环境的问题。请到 awesome-dsh-plugin 反馈这条收录已失效。 / This catalog entry points at a subdirectory that no longer exists in the repository (${subpath!} in ${repo!}); the author most likely renamed or moved it. Nothing is wrong with your setup — please report the stale entry to awesome-dsh-plugin.`
  }

  class RestoreForbiddenError extends Error {}

  function hasActivePolicy(policy: Policy): boolean {
    return policy.path !== null
      || policy.allow !== null
      || policy.deny.length > 0
      || Object.keys(policy.pins).length > 0
      || Object.keys(policy.mirrors).length > 0
      || !policy.userCatalogs
      || !policy.publicCatalog
      || policy.problems.length > 0
  }

  function githubUrlFromSpec(spec: string): string | undefined {
    const gh = /^github:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?:[#/?]|$)/iu.exec(spec)
    if (gh !== null) return `https://github.com/${gh[1]!}`
    const git = /^(?:git\+)?https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?(?:[#/?]|$)/iu.exec(spec)
    if (git !== null) return `https://github.com/${git[1]!}`
    return undefined
  }

  function aliasedNpmPackage(spec: string): string | null {
    if (!/^npm:/iu.test(spec)) return null
    const rest = spec.slice(4).trim()
    const match = /^((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)(?:@|$)/iu.exec(rest)
    return match !== null ? match[1]! : ''
  }

  async function restoreBackup(
    value: unknown,
    options: { remoteRequest?: boolean } = {},
  ): Promise<{ files: number; errors: { name: string; error: string }[]; unportable?: Array<{ name: string; spec: string }>; pinned?: Array<{ name: string; from: string; to: string }>; bootErrors?: string[] }> {
    const remoteRequest = options.remoteRequest === true
    // Validate and enforce remote/policy rules BEFORE probing pnpm or writing
    // any files to disk, so a refused backup leaves activeProfileDir untouched.
    const validated = validatedBackup(value)
    if (remoteRequest && validated.files.some(file => isNpmrcPath(file.path))) {
      throw new RestoreForbiddenError('backups containing .npmrc cannot be restored from a remote host / 远程访问不允许恢复包含 .npmrc 的备份')
    }

    // Snapshot the target's manifest BEFORE the backup files overwrite it, so
    // the restore can merge rather than replace: plugins the target already
    // has that are NOT in the backup stay installed instead of silently
    // dropping off the manifest (partial exports, issue #89). The mutation
    // lock is owned by withMutationLock now, so no `installing` flag here.
    const manifestBefore = JSON.parse(readFileSync(join(activeProfileDir, 'package.json'), 'utf8')) as Record<string, unknown>
    const currentDeps = manifestBefore.dependencies !== null && typeof manifestBefore.dependencies === 'object' && !Array.isArray(manifestBefore.dependencies)
      ? manifestBefore.dependencies as Record<string, unknown>
      : {}
    const backupPkgEntry = validated.files.find((file): file is { path: 'package.json'; json: Record<string, unknown> } => file.path === 'package.json')
    const backupDeps = backupPkgEntry?.json.dependencies !== null && typeof backupPkgEntry?.json.dependencies === 'object' && !Array.isArray(backupPkgEntry?.json.dependencies)
      ? backupPkgEntry.json.dependencies as Record<string, unknown>
      : {}

    const policy = getPolicy()
    const policyActive = hasActivePolicy(policy)
    const changedDeps: Array<[string, string]> = []
    for (const [name, rawSpec] of Object.entries(backupDeps)) {
      if (SELF_NAMES.has(name)) continue
      if (typeof rawSpec !== 'string') throw new Error(`invalid dependency spec for ${name}`)
      if (currentDeps[name] === rawSpec) continue
      const spec = rawSpec.trim()
      if (remoteRequest && /^(?:file|link):/iu.test(spec)) {
        throw new RestoreForbiddenError(`local file:/link: dependency "${name}" cannot be restored from a remote host / 远程访问不允许恢复本地路径依赖（${name}）`)
      }
      changedDeps.push([name, spec])
    }

    const policyPinned: Array<{ name: string; from: string; to: string }> = []
    const forcedSpecs = new Map<string, string>()
    if (policyActive && changedDeps.length > 0) {
      if (policy.allow !== null && policy.allow.length === 0) {
        logEvent('warn', 'restore-rejected', 'organization policy currently disallows installing or changing plugins')
        throw new RestoreForbiddenError('你的组织策略当前禁止安装或变更插件 / your organization policy does not allow installing or changing plugins')
      }
      const registry = await loadRegistry().catch(() => null)
      for (const [name, spec] of changedDeps) {
        const catalogEntry = registry?.plugins.find(p =>
          (typeof p.npm === 'string' && p.npm.toLowerCase() === name.toLowerCase())
          || p.name.toLowerCase() === name.toLowerCase())
        const candidate = catalogEntry ?? { name, npm: name, url: githubUrlFromSpec(spec) }
        if (!entryAllowed(candidate, policy.allow, policy.deny)) {
          logEvent('warn', 'restore-rejected', `not allowed by policy: ${name}`)
          throw new RestoreForbiddenError(`你的组织不允许安装或恢复这个插件（${name}） / your organization does not allow installing or restoring this plugin (${name})`)
        }
        const aliased = aliasedNpmPackage(spec)
        if (aliased !== null) {
          if (aliased === '' || !entryAllowed({ name: aliased, npm: aliased }, policy.allow, policy.deny)) {
            logEvent('warn', 'restore-rejected', `aliased package not allowed by policy: ${name} -> ${spec}`)
            throw new RestoreForbiddenError(`你的组织不允许安装或恢复这个插件（${name}） / your organization does not allow installing or restoring this plugin (${name})`)
          }
        }
        const orgPin = pinnedVersion(name, policy)
        if (orgPin !== undefined) {
          if (spec !== orgPin) {
            forcedSpecs.set(name, orgPin)
            policyPinned.push({ name, from: spec, to: orgPin })
          }
          continue
        }
        if (/^(?:file|link|https?|git\+|github|ssh):/iu.test(spec)) {
          const allowedTarget = catalogEntry !== undefined ? installTargetFor(catalogEntry) : null
          const matchesCatalogTarget = allowedTarget !== null && (spec === allowedTarget || spec.startsWith(`${allowedTarget}#`))
          if (!matchesCatalogTarget && (policy.allow !== null || !policy.userCatalogs || /^(?:file|link):/iu.test(spec))) {
            logEvent('warn', 'restore-rejected', `unapproved source spec under policy: ${name} -> ${spec}`)
            throw new RestoreForbiddenError(`你的组织策略不允许从非目录来源恢复插件（${name}） / your organization policy does not allow restoring plugins from unapproved sources (${name})`)
          }
        }
      }
    }

    if (!await probePnpm()) throw new Error('pnpm is required to restore plugins')
    const restored = restoreProfileBackup(config.profile, value, activeProfileDir, {
      skipProtectedPackageManagerFiles: policyActive || remoteRequest,
    })
    try {
      // Merge: current deps stay, backup specs win on name conflicts; bundle
      // lists are unioned. Full exports merge to the backup view unchanged.
      const mergedManifest = mergeRestoreManifest(
        JSON.parse(readFileSync(join(activeProfileDir, 'package.json'), 'utf8')) as Record<string, unknown>,
        manifestBefore,
      )
      // This profile belongs to the process running the restore, and the
      // market is part of it: a backup written by another market version
      // would have the install below swap this package's files under the
      // live module — the mixed state the update route refuses (#608), and
      // here it also removes the code that is going to answer this request.
      // The running spec wins; the backup's is reported so the update flow
      // can apply it as its own restart-aware operation.
      const selfPins = pinRunningDeps(mergedManifest, manifestBefore, SELF_NAMES)
      const mergedDeps = { ...selfPins.dependencies }
      for (const [name, orgPin] of forcedSpecs) {
        mergedDeps[name] = orgPin
      }
      mergedManifest.dependencies = mergedDeps
      const allPinned = [...selfPins.pinned, ...policyPinned]
      if (allPinned.length > 0) {
        logEvent('warn', 'restore', `kept pinned version(s) — ${allPinned.map(dep => `${dep.name}: ${dep.from} -> ${dep.to}`).join('; ')}`)
      }
      writeFileSync(join(activeProfileDir, 'package.json'), `${JSON.stringify(mergedManifest, null, 2)}\n`)
      // Named BEFORE the install runs, because that is the install this
      // will make fail: a `link:/Users/…` spec from another machine points
      // at a path that does not exist here (#205). Reported rather than
      // rewritten — where those files should live is the operator's call.
      const unportable = unportableDeps(mergedManifest.dependencies)
      if (unportable.length > 0) {
        logEvent('warn', 'restore', `machine-specific dependency paths in the restored manifest — ${unportable.map(dep => `${dep.name}: ${dep.spec}`).join('; ')}`)
      }
      const result = await runPlugin(config.profile, ['install'])
      if (result.exitCode === 0 && !result.timedOut && !result.cancelled) {
        invalidateUpdates()
        const bootErrors = restoredBootErrors()
        if (bootErrors.length > 0) {
          logEvent('warn', 'restore', `restored profile will not boot as-is — ${bootErrors.join('; ')}`)
        }
        return { files: restored.files, errors: [], unportable, pinned: allPinned, ...(bootErrors.length > 0 ? { bootErrors } : {}) }
      }

      // A bad dependency makes pnpm abort the whole install. Retry the
      // backed-up plugins individually so one failure cannot block the rest.
      // activeProfileDir, NOT profileDir(config.profile): in DSH Desktop the
      // profile directory is host-authoritative (#72) and the ambient
      // derivation would edit the WRONG profile's manifest.
      const manifestFile = join(activeProfileDir, 'package.json')
      const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as {
        dependencies?: Record<string, string>
        dsh?: { profile?: { bundles?: string[] } }
      }
      const dependencies = Object.entries(manifest.dependencies ?? {})
      const desiredBundles = [...(manifest.dsh?.profile?.bundles ?? [])]
      // Keep the running market out of the retry wipe. Clearing it from the
      // manifest this process is serving from drops it out of its own bundle
      // list mid-restore, and `pnpm add` of it writes this package's files
      // under the live module — the two ways a restore breaks the very plugin
      // that is running it. It is installed, and `selfPins` kept its spec.
      // The merged manifest also contains plugins installed after the backup.
      // Keep them in place: a failed re-add of a local or private plugin would
      // otherwise remove it from the profile on a partially successful restore.
      const retryDependencies = dependencies.filter(([name]) => !SELF_NAMES.has(name) && Object.hasOwn(backupDeps, name))
      // With no plugins to retry, a failed install must still roll back the
      // configuration. Desktop only supports add/remove, so its refusal of
      // bare install is expected even for a settings-only restore.
      const unsupportedInstall = !marketFlags && result.exitCode === 127 && result.wroteNothing === true
        && !result.busy && !result.runtimeDisposed && !result.cancelled && !result.timedOut
      if (retryDependencies.length === 0 && !unsupportedInstall) {
        logEvent('error', 'restore', `install failed — ${failureDetail(result)}`)
        throw new Error('插件安装未完成，备份没有恢复。请查看市场日志后重试。 / Plugin installation did not finish, so the backup was not restored. Check the market log and try again.')
      }
      const retryNames = new Set(retryDependencies.map(([name]) => name))
      manifest.dependencies = Object.fromEntries(dependencies.filter(([name]) => !retryNames.has(name)))
      if (Array.isArray(manifest.dsh?.profile?.bundles)) {
        manifest.dsh.profile.bundles = desiredBundles.filter(bundle => !retryNames.has(bundle))
      }
      writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
      const errors: { name: string; error: string }[] = []
      let installed = 0
      let activeRunPlugin = runPlugin
      let runtimeHandoffs = 0
      const MAX_RUNTIME_HANDOFFS = 8
      for (let index = 0; index < retryDependencies.length; index += 1) {
        const [name, spec] = retryDependencies[index]!
        const target = /^(?:file|link|github|git\+|https?):/.test(spec) ? spec : `${name}@${spec}`
        let item: InstallResult | null = null
        try {
          item = await activeRunPlugin(config.profile, ['add', target])
          // #1358: HMR can reload the market itself mid-restore, disposing the
          // runtime closure held by this in-flight loop. Hand off to the newly
          // mounted runtime for the same profile instead of failing the rest of
          // the backup against a disposed runtime.
          while (item.runtimeDisposed === true && runtimeHandoffs < MAX_RUNTIME_HANDOFFS) {
            const replacement = await commandRuntime?.waitForReplacement?.(activeRunPlugin)
            if (replacement === null || replacement === undefined || replacement === activeRunPlugin) break
            runtimeHandoffs += 1
            activeRunPlugin = replacement
            logEvent('warn', 'restore', `market runtime was reloaded during restore; continuing from ${name} on the new runtime`)
            item = await activeRunPlugin(config.profile, ['add', target])
          }
          if (item.runtimeDisposed === true) {
            const remaining = retryDependencies.slice(index)
            const reason = `宿主重载或停止了插件市场，未能继续安装此插件（共 ${String(remaining.length)} 个未安装）。请重启 DSH 后重新导入备份。 / The host reloaded or stopped the market before this plugin could be installed (${String(remaining.length)} remaining). Restart DSH and restore the backup again.`
            logEvent('warn', 'restore', `aborted restore after runtime disposal with ${String(remaining.length)} plugin(s) not attempted`)
            for (const [pendingName] of remaining) {
              errors.push({ name: pendingName, error: reason })
            }
            break
          }
          if (item.exitCode === 0 && !item.timedOut && !item.cancelled
            && existsSync(join(activeProfileDir, 'node_modules', name, 'package.json'))) {
            installed += 1
            if (desiredBundles.includes(name)) {
              const current = JSON.parse(readFileSync(manifestFile, 'utf8')) as typeof manifest
              current.dsh ??= {}
              current.dsh.profile ??= {}
              current.dsh.profile.bundles ??= []
              if (!current.dsh.profile.bundles.includes(name)) {
                current.dsh.profile.bundles.push(name)
                writeFileSync(manifestFile, `${JSON.stringify(current, null, 2)}\n`)
              }
            }
            continue
          }
          errors.push({ name, error: failureDetail(item).trim() || 'pnpm failed' })
        } catch (error) {
          errors.push({ name, error: error instanceof Error ? error.message : String(error) })
        }
        if (item?.wroteNothing !== true) {
          const current = JSON.parse(readFileSync(manifestFile, 'utf8')) as typeof manifest
          if (current.dependencies !== undefined && Object.hasOwn(current.dependencies, name)) {
            delete current.dependencies[name]
            writeFileSync(manifestFile, `${JSON.stringify(current, null, 2)}\n`)
          }
        }
      }
      if (installed === 0 && retryDependencies.length > 0) {
        restored.rollback()
      }
      invalidateUpdates()
      const bootErrors = restoredBootErrors()
      if (bootErrors.length > 0) {
        logEvent('warn', 'restore', `restored profile will not boot as-is — ${bootErrors.join('; ')}`)
      }
      // The retry deletes every dependency that failed, so re-reading the
      // manifest would report an empty unportable list — the in-memory
      // manifest names `{}` for the same reason (#205). Report the machine-
      // specific paths among the failures instead: those are the ones the
      // operator has to act on, and the generic pnpm error never says so.
      const failed = new Set(errors.map(error => error.name))
      return {
        files: restored.files,
        errors,
        unportable: unportable.filter(dep => failed.has(dep.name)),
        pinned: allPinned,
        ...(bootErrors.length > 0 ? { bootErrors } : {}),
      }
    } catch (error) {
      restored.rollback()
      throw error
  }
  }

  type RouteHandler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
  type RouteDefinition = { kind: 'exact' | 'prefix'; path: string; handler: RouteHandler }
  const legacyHandlers = new Map<string, RouteHandler>()
  // In-memory replays created by `invokeLegacy` (deferred drain, v1 async
  // continuation) already passed external HTTP admission on the original
  // request; their `source.socket` may be closed (`remoteAddress === undefined`)
  // by the time replay runs, so post-read admission only guards external reads.
  const internalReplays = new WeakSet<IncomingMessage>()
  const captureLegacy = (path: string, route: RouteDefinition): RouteDefinition => {
    legacyHandlers.set(path, route.handler)
    return route
  }
  const operationsV1 = new UpdateOperationStoreV1(BOOT_ID)

  /** Invoke one existing route in memory so v1 reuses the battle-tested executor. */
  async function invokeLegacy(
    path: string,
    source: IncomingMessage,
    method: 'GET' | 'POST',
    body?: unknown,
    url = path,
    options?: { drainCall?: DrainCall },
  ): Promise<{ status: number; payload: unknown }> {
    const handler = legacyHandlers.get(path)
    if (handler === undefined) throw new Error(`legacy route is unavailable: ${path}`)
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const replay = Readable.from(chunks) as unknown as IncomingMessage
    Object.assign(replay, {
      method,
      url,
      headers: { ...source.headers },
      socket: source.socket,
    })
    internalReplays.add(replay)
    if (options?.drainCall !== undefined) drainCalls.set(replay, options.drainCall)
    let status = 200
    let text = ''
    const captured = {
      writeHead(code: number) { status = code; return this },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
        return this
      },
    } as unknown as ServerResponse
    await handler(replay, captured)
    let payload: unknown = null
    try { payload = text === '' ? null : JSON.parse(text) as unknown } catch { payload = { error: text } }
    return { status, payload }
  }

  const drainPathOf = (kind: DrainIntent['kind']): string =>
    kind === 'install' ? '/dsh-market/install' : kind === 'update' ? '/dsh-market/update' : '/dsh-market/uninstall'

  const withoutBusyPolicy = (body: Record<string, unknown>): Record<string, unknown> => {
    const { busyPolicy: _busyPolicy, ...rest } = body
    return rest
  }

  /** Whether the executor still sees the exact facts the user approved. */
  const drainIntentMatches = (expected: DrainIntent, actual: DrainIntent): boolean => {
    if (expected.kind !== actual.kind) return false
    if (expected.expected.target !== undefined && expected.expected.target !== actual.expected.target) return false
    if (expected.expected.spec !== undefined && expected.expected.spec !== actual.expected.spec) return false
    if (expected.expected.version !== undefined && expected.expected.version !== actual.expected.version) return false
    return true
  }

  /**
   * Resolve the default GitHub commit for an install that needs an immutable target.
   *
   * `acceleratedTarget` deliberately leaves global installs to pnpm, but a
   * deferred drain operation must name one immutable artifact. Without this, a
   * bare `github:owner/repo` (and a `#path:` selector) could never satisfy the
   * exact-target gate in the global region.
   */
  const pinGithubTarget = async (target: string, region: Region): Promise<string> => {
    if (githubCommitOfTarget(target) !== null) return target
    const match = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(target)
    if (match === null) return target
    const sha = await resolveHeadCommit(match[1]!, region)
    if (sha === null) return target
    return githubTargetAtCommit(target, sha) ?? target
  }

  /**
   * Run the route's ordinary validation without mutating anything, and keep
   * the target it resolved. The probe body asks the agent guard to stand
   * aside: drain mode is exactly what is going to wait for those Agents.
   */
  const captureDrainIntent = async (
    request: IncomingMessage,
    body: Record<string, unknown>,
    path: string,
  ): Promise<DrainIntent> => {
    let captured: DrainIntent | null = null
    const result = await runInProbe(() => invokeLegacy(path, request, 'POST', {
      ...withoutBusyPolicy(body),
      confirmAgentsRunning: true,
    }, path, {
      drainCall: { role: 'probe', onIntent: intent => { captured = intent } },
    }))
    if (captured === null) {
      // A successful route answer with no boundary intent is the ordinary
      // no-op (`skipped: "current"`), not a refusal. Keep that result.
      if (result.status >= 200 && result.status < 300) throw new DrainNoop(result.status, result.payload)
      throw new DrainRefusal(result.status, result.payload)
    }
    return captured
  }

  /**
   * Re-run the route for real under the mutation lane. The expected intent is
   * checked at the same boundary the probe captured it; a changed registry
   * target or installed baseline stops with `targetChanged` before pnpm.
   */
  const executeDrain = async (
    kind: DrainIntent['kind'],
    request: IncomingMessage,
    body: Record<string, unknown>,
    intent: DrainIntent | null,
    onPhase: (phase: 'verifying') => void,
  ): Promise<DrainExecutionResult> => {
    const replayBody: Record<string, unknown> = {
      ...withoutBusyPolicy(body),
      confirmAgentsRunning: true,
    }
    const path = drainPathOf(kind)
    return await invokeLegacy(path, request, 'POST', replayBody, path, {
      drainCall: { role: 'execute', expected: intent, onPhase },
    })
  }

  const drainUnsupported = (response: ServerResponse, detail: string): void => {
    sendJson(response, 400, {
      ok: false,
      unsupported: true,
      failureCode: 'AGENT_DRAIN_UNSUPPORTED',
      error: `${detail} / This host cannot safely wait for running Agents, so nothing was changed.`,
    })
  }

  const drainBusy = (response: ServerResponse): void => {
    sendJson(response, 409, {
      ok: false,
      busy: true,
      failureCode: 'OPERATION_BUSY',
      error: '另一个插件操作正在等待或运行，未执行任何修改。 / Another plugin operation is already waiting or running; nothing was changed.',
    })
  }

  /** Shared entry point for `busyPolicy: "drain"` in the three package routes. */
  const handleDrainRequest = async (
    response: ServerResponse,
    request: IncomingMessage,
    kind: DrainIntent['kind'],
    body: Record<string, unknown>,
    name: string,
    url?: string,
  ): Promise<void> => {
    const support = drainCoordinator.support()
    if (!support.supported) {
      drainUnsupported(response, `这个宿主不支持等待 Agent 空闲（${support.reason}）`)
      return
    }
    if (drainCoordinator.hasActive() || mutationBusy) {
      drainBusy(response)
      return
    }
    const result = await drainCoordinator.begin({
      kind,
      name,
      ...(url === undefined ? {} : { url }),
      captureIntent: () => captureDrainIntent(request, body, drainPathOf(kind)),
      execute: (intent, onPhase) => executeDrain(kind, request, body, intent, onPhase),
    })
    if (result.mode === 'inline') {
      sendJson(response, result.result.status, result.result.payload)
      return
    }
    if (result.mode === 'deferred') {
      sendJson(response, 202, {
        ok: true,
        accepted: true,
        operationId: result.operation.operationId,
        operation: result.operation,
      })
      return
    }
    if (result.mode === 'terminal') {
      // The operation ended before it could be deferred (cancelled during the
      // probe, or the inventory became unreadable). Do not answer 202 for a
      // task the client would render as still waiting.
      sendJson(response, result.status, result.payload)
      return
    }
    if (result.mode === 'refused') {
      sendJson(response, result.status, result.payload)
      return
    }
    if (result.mode === 'busy') {
      drainBusy(response)
      return
    }
    drainUnsupported(response, `这个宿主不支持等待 Agent 空闲（${result.reason}）`)
  }

  const packageNameFrom = (request: IncomingMessage): string => {
    try { return new URL(request.url ?? '', 'http://localhost').searchParams.get('name') ?? '' } catch { return '' }
  }

  const operationIdFrom = (request: IncomingMessage): string => {
    try { return new URL(request.url ?? '', 'http://localhost').searchParams.get('operationId') ?? '' } catch { return '' }
  }

  const forceCheckFrom = (request: IncomingMessage): boolean => {
    try { return new URL(request.url ?? '', 'http://localhost').searchParams.get('force') === '1' } catch { return false }
  }

  /**
   * The npm package an install with no registry spec of its own is compared
   * against: a `file:` package matched to the catalog (#429), or a
   * generation the desktop host linked in (#497). Null for everything else
   * — a developer's own `link:` checkout is never compared online.
   */
  const onlineSourceOf = (
    plugins: Awaited<ReturnType<typeof loadRegistry>>['plugins'],
    name: string,
    spec: string,
  ): string | null => {
    if (!spec.toLowerCase().startsWith('file:') && !isGenerationLink(spec)) return null
    const evidence = readInstalledRepoEvidence(config.profile, name, spec, activeProfileDir)
    const entry = findCatalogEntryForLocal(plugins, name, evidence.identities, evidence.hints)
    const target = entry === null ? null : restoreTargetForLocal(entry, evidence.identities)
    return target !== null && NPM_NAME_RE.test(target) ? target : null
  }

  // Snapshot reads can resolve blocked catalog aliases using the last
  // successful catalog lookup, without starting network work of their own.
  let notificationCatalog: Awaited<ReturnType<typeof loadRegistry>>['plugins'] = []

  /**
   * The two inputs `checkUpdates` needs beyond the profile itself: which
   * packages follow a release channel, and which local/generation installs
   * have a catalog source worth comparing against.
   *
   * Extracted so the market page's own listing, the single-package v1
   * endpoint and the v1 summary cannot drift apart (#602). A client that
   * renders a badge from the summary and a row from the single check has to
   * get the same answer, and the only way to guarantee that is for both to
   * ask the same question.
   */
  async function updateCheckInputs(): Promise<{
    channelFor: Map<string, Channel>
    onlineSourceFor: Map<string, string>
    catalogNpmByRepo: Map<string, string>
    releaseSources: Map<string, CatalogReleaseSource>
    sourceMigrationFor: Map<string, GitToNpmMigration | NpmRenameMigration>
    lookupFailed: boolean
  }> {
    // Only the market itself follows the channel setting (see
    // MarketSettings.channel): a user opting into betas is volunteering to
    // try THIS plugin early, not to be handed every other author's
    // unreleased work.
    const channel = activeChannel()
    const installed = readInstalled(config.profile, activeProfileDir)
    const channelFor = new Map(
      Object.keys(installed)
        .filter(name => SELF_NAMES.has(name))
        .map(name => [name, channel] as const),
    )
    const onlineSourceFor = new Map<string, string>()
    // Which registry name — if any — an archive-URL install may be updated
    // through, keyed by the GitHub repo the archive came from (#768). Same
    // failure semantics as below: a failed registry load leaves the map
    // empty, and an empty map authorizes nothing.
    const catalogNpmByRepo = new Map<string, string>()
    const releaseSources = new Map<string, CatalogReleaseSource>()
    const sourceMigrationFor = new Map<string, GitToNpmMigration | NpmRenameMigration>()
    let lookupFailed = false
    try {
      const registry = await loadRegistry()
      notificationCatalog = registry.plugins
      invalidateNotificationLocalState()
      for (const [name, spec] of Object.entries(installed)) {
        const source = onlineSourceOf(registry.plugins, name, spec)
        if (source !== null) onlineSourceFor.set(name, source)
        // Only an installed GitHub release-tarball URL can match a catalog
        // release archive; npm ranges and local links would otherwise scan the
        // whole catalog entry by entry on every update check (#1535).
        if (isGitHubReleaseTarballSpec(spec)) {
          const releases = registry.plugins.map(plugin => catalogReleaseSourceOf(spec, plugin)).filter((value): value is CatalogReleaseSource => value !== null)
          // A shared asset must not select one of several monorepo manifests.
          const unique = new Map(releases.map(value => [JSON.stringify(value), value]))
          if (unique.size === 1) releaseSources.set(name, [...unique.values()][0]!)
        }
        // Keep migration hints in the shared result: a background refresh
        // must not erase the action the Installed page already displayed.
        const migration = findGitToNpmMigration(registry.plugins, spec)
        if (migration !== null) sourceMigrationFor.set(name, migration)
        else if (isRegistryRangeSpec(spec)) {
          const rename = findCatalogRename(registry.plugins, name)
          if (rename !== null && installed[rename.target] === undefined) {
            sourceMigrationFor.set(name, { kind: 'npm-rename', from: name, target: rename.target })
          }
        }
      }
      for (const plugin of registry.plugins) {
        if (plugin.npm === null || plugin.npm === undefined) continue
        const repoKey = catalogRepoKey(plugin.url)
        if (repoKey !== null) catalogNpmByRepo.set(repoKey, plugin.npm)
      }
    } catch (error) {
      lookupFailed = true
      logEvent('warn', 'updates', `package source lookup failed — ${error instanceof Error ? error.message : String(error)}`)
    }
    return { channelFor, onlineSourceFor, catalogNpmByRepo, releaseSources, sourceMigrationFor, lookupFailed }
  }

  /** The host disables a bundle by removing it from the boot composition. */
  const unbundledPackages = (
    names: readonly string[],
    manifests: ReadonlyMap<string, unknown>,
    live: ReadonlySet<string>,
    composedBundles: readonly string[] = readProfileBundles(activeProfileDir),
  ): string[] => {
    const composed = new Set(composedBundles)
    return names.filter(name => {
      if (INBOX_BUNDLES.has(name) || composed.has(name) || live.has(name)) return false
      const manifest = manifests.get(name) as { dsh?: { bundle?: unknown } } | null | undefined
      return typeof manifest === 'object' && manifest !== null && manifest.dsh?.bundle !== undefined
        && !bundlePatchIsEmpty(join(activeProfileDir, 'node_modules', name))
    })
  }

  interface NotificationLocalState {
    installed: Record<string, string>
    inventory: UpdateNotificationInventory
    preferences: Pick<UpdateNotificationSnapshot, 'updateExempt' | 'disabled' | 'blocked'>
  }
  interface NotificationLocalCacheEntry extends NotificationLocalState {
    signature: string
    localPaths: string[]
    localStatKey: string
  }
  const notificationManifestPath = join(activeProfileDir, 'package.json')
  const notificationLockPath = join(activeProfileDir, 'pnpm-lock.yaml')
  const notificationModulesDir = join(activeProfileDir, 'node_modules')
  const notificationModulesMetaPath = join(notificationModulesDir, '.modules.yaml')
  const notificationStatePath = marketStatePath(activeProfileDir)
  const statToken = (filePath: string): string => {
    try {
      const s = statSync(filePath, { bigint: true })
      return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
    } catch {
      return 'missing'
    }
  }
  const statTokens = (paths: readonly string[]): string => paths.map(statToken).join('|')
  let cachedRuntimeKey: string | null = null
  let cachedRuntime: { version: string | null; coreNames: string[] } = { version: null, coreNames: [] }
  const notificationHostRuntime = (): { key: string; version: string | null; coreNames: string[] } => {
    const resourcesPath = (process as { resourcesPath?: string }).resourcesPath ?? ''
    const key = `${process.argv[1] ?? ''}\0${resourcesPath}\0${currentLauncherInstallAnchor() ?? ''}`
    if (cachedRuntimeKey !== key) {
      const runtime = dshHostInfo()
      cachedRuntime = {
        version: runtime?.version ?? null,
        coreNames: [...corePackageNames(runtime?.directory ?? null)].sort(),
      }
      cachedRuntimeKey = key
    }
    return { key, ...cachedRuntime }
  }
  const notificationLoaderKey = (live: ReadonlySet<string>): string => {
    const entries = [...host.loader.entries()].map(entry => {
      const rawId = entry.options?.id
      const id = typeof rawId === 'string' ? rawId : typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : ''
      const name = typeof entry.options?.name === 'string' ? entry.options.name : ''
      return `${id}\x1f${name}`
    })
    return `${[...live].sort().join('\x1f')}\x1e${entries.join('\x1d')}`
  }
  let notificationLocalCache: NotificationLocalCacheEntry | null = null
  let pinnedNotificationLocalState: NotificationLocalState | null = null
  // Reuse one local snapshot across unchanged 30s polls and share the parsed
  // manifest/lockfile pass between inventory, preferences and overlay (#1463).
  const readNotificationLocalState = (): NotificationLocalState => {
    if (pinnedNotificationLocalState !== null) return pinnedNotificationLocalState
    const live = liveNames()
    const runtime = notificationHostRuntime()
    const signature = [
      String(notificationLocalEpoch),
      activeChannel(),
      config.region,
      marketState.githubProxy ?? '',
      runtime.key,
      notificationLoaderKey(live),
      statToken(notificationManifestPath),
      statToken(notificationLockPath),
      statToken(notificationModulesMetaPath),
      statToken(notificationModulesDir),
      statToken(notificationStatePath),
      statToken(userPatchPath),
    ].join('\0')
    if (
      notificationLocalCache !== null
      && notificationLocalCache.signature === signature
      && statTokens(notificationLocalCache.localPaths) === notificationLocalCache.localStatKey
    ) {
      return notificationLocalCache
    }
    const { installed, bundles } = readInstalledAndBundles(config.profile, activeProfileDir)
    const entries = Object.entries(installed)
    const names = entries.map(([name]) => name)
    const hasGitSpecs = entries.some(([, spec]) => hostedRepoKey(spec) !== null)
    let lockText: string | null = null
    if (hasGitSpecs) {
      try { lockText = readFileSync(notificationLockPath, 'utf8') } catch { lockText = null }
    }
    const commits = lockText === null ? new Map<string, string>() : lockCommitsFromText(lockText)
    const manifests = new Map<string, unknown>()
    const localEvidence = new Map<string, InstalledRepoEvidence>()
    const localPathSet = new Set<string>()
    const packages: Record<string, string> = {}
    for (const [name, spec] of entries) {
      const manifest = readInstalledManifest(config.profile, name, activeProfileDir)
      manifests.set(name, manifest)
      const version = typeof manifest === 'object' && manifest !== null && typeof (manifest as { version?: unknown }).version === 'string'
        ? (manifest as { version: string }).version
        : null
      const gitCommit = lockText === null ? null : gitResolutionCommitFromText(lockText, spec)
      let evidence: InstalledRepoEvidence | null = null
      if (/^(?:file|link):/i.test(spec)) {
        // A local package can switch forks at the same path and version.
        // Reuse its manifest/checkout evidence, without scanning a directory
        // tree or changing the authority of explicit git/npm sources.
        evidence = readInstalledRepoEvidence(config.profile, name, spec, activeProfileDir)
        localEvidence.set(name, evidence)
        for (const watchPath of localPackageWatchPaths(config.profile, name, spec, activeProfileDir)) localPathSet.add(watchPath)
      }
      packages[name] = JSON.stringify([
        spec,
        version,
        gitCommit,
        commits.get(hostedRepoKey(spec) ?? '') ?? null,
        evidence,
      ])
    }
    const inventory: UpdateNotificationInventory = {
      context: JSON.stringify([activeProfileDir, activeChannel(), config.region, marketState.githubProxy, runtime.version, runtime.coreNames]),
      packages,
    }
    const state = readMarketState(activeProfileDir)
    const patchFlags = packagePatchFlags(host, activeProfileDir, names, readUserPatchState(userPatchPath))
    const inactive = new Set([...state.disabled, ...patchFlags.disabled, ...unbundledPackages(names, manifests, live, bundles)])
    const savedBlocked = new Set(state.blocked ?? [])
    const blocked = new Set(savedBlocked)
    if (savedBlocked.size > 0) {
      for (const [name, spec] of entries) {
        if (blocked.has(name)) continue
        // Resolve against the current source, not a stored name-to-name
        // map: a local package can change its repository at the same path.
        const evidence = localEvidence.get(name) ?? readInstalledRepoEvidence(config.profile, name, spec, activeProfileDir)
        const entry = findCatalogEntryForLocal(notificationCatalog, name, evidence.identities, evidence.hints)
        if (entry !== null && savedBlocked.has(entry.npm || entry.name)) blocked.add(name)
      }
    }
    const preferences: Pick<UpdateNotificationSnapshot, 'updateExempt' | 'disabled' | 'blocked'> = {
      updateExempt: state.updateExempt ?? [],
      disabled: [...inactive],
      blocked: [...blocked],
    }
    const localPaths = [...localPathSet]
    notificationLocalCache = {
      signature,
      localPaths,
      localStatKey: statTokens(localPaths),
      installed,
      inventory,
      preferences,
    }
    return notificationLocalCache
  }
  const readNotificationSnapshot = (): UpdateNotificationSnapshot => {
    pinnedNotificationLocalState = readNotificationLocalState()
    try {
      return updateNotifications.snapshot()
    } finally {
      pinnedNotificationLocalState = null
    }
  }

  const updateNotifications = createUpdateNotificationMonitor({
    boot: BOOT_ID,
    // Keep read receipts scoped across restarts without sending local paths.
    profileKey: createHash('sha256').update(activeProfileDir).digest('hex'),
    enabled: marketState.backgroundUpdateChecks === true,
    intervalHours: marketState.backgroundUpdateIntervalHours,
    // A learned blocker (#1252) holds the offered updates that would stop or
    // fail on it. On the official Desktop bridge (no market options) and on
    // Desktop hosts that is every one, as before; checkUpdates holds young
    // releases on those hosts too (#945). Elsewhere the update route never
    // stops on a blocker, and it sends most updates as an `add`, which it
    // retries once with the release-age bypass (#39) when pnpm refuses it for
    // a young lockfile entry, so those rows stay offered. A floating git
    // source may go out as `pnpm update <name>` instead; that verb gets no
    // retry and fails on the blocker, so its row stays held.
    overlay: updates => {
      if (!Object.values(updates).some(status => status.updateAvailable === true)) return updates
      if (!marketFlags || config.desktopHost === true) return applyProfileBlockers(updates, activeProfileDir)
      const installed = readNotificationLocalState().installed
      return applyProfileBlockers(updates, activeProfileDir, Date.now(), name => {
        const spec = installed[name]
        return spec === undefined || mayUpdateGitInPlace(spec)
      })
    },
    inventory: () => readNotificationLocalState().inventory,
    preferences: () => readNotificationLocalState().preferences,
    check: async force => {
      const installed = readInstalled(config.profile, activeProfileDir)
      if (Object.keys(installed).length === 0) return { updates: {} }
      const { channelFor, onlineSourceFor, catalogNpmByRepo, releaseSources, sourceMigrationFor, lookupFailed } = await updateCheckInputs()
      const runtime = dshHostInfo()
      const selfBundled = selfBundledByHost()
      const hostProvided = await hostProvidedBundles()
      const checked = await checkUpdates(config.profile, force, activeProfileDir, channelFor, onlineSourceFor, catalogNpmByRepo, {
        holdYoungReleases: config.desktopHost === true, releaseSources,
        ...(selfBundled ? { hostBundledSelf: { runningVersion: marketVersion() } } : {}),
        ...(hostProvided.size > 0 ? { hostProvidedBundles: hostProvided } : {}),
        ...(runtime?.version == null ? {} : { hostCompatibility: {
          version: runtime.version,
          packages: corePackageNames(runtime.directory ?? null),
          lookupVersion: async (name, version) => (await discoveryManifests.lookup([name], routesFor(region).npmRegistry,
            { record: false, versions: new Map([[name, version]]) }))[name] ?? null,
        } }),
      })
      const updates: Record<string, import('./updates.ts').UpdateStatus> = {}
      for (const [name, status] of Object.entries(checked)) {
        const sourceMigration = sourceMigrationFor.get(name)
        updates[name] = { ...status,
          ...(sourceMigration === undefined ? {} : { sourceMigration }),
          ...(lookupFailed ? { checkFailed: true as const, checkError: 'unavailable' as const } : {}),
        }
      }
      return { updates, ...(lookupFailed ? { error: 'Plugin sources could not be checked. Try again later.' } : {}) }
    },
  })

  /**
   * Pre-install host compatibility refusal, shared by the update route and
   * the fresh-install route (#404/#473 convention, extended to installs).
   *
   * Only a declaration that was READ and is not SATISFIED stops the
   * operation: undeclared, unreadable, and unknown host versions all pass
   * through (absence of a claim is not a verdict). `force` is the way past
   * a bundled host that misreports its version, exactly like the update
   * route. Returns true when a 400 has been sent and the caller must return.
   */
  async function refuseHostIncompatible(
    npmName: string | null,
    displayName: string,
    version: string | null,
    force: boolean,
    response: ServerResponse,
    region: Region,
    event: 'update-compat' | 'install-compat',
  ): Promise<boolean> {
    if (force || npmName === null) return false
    const host = dshHostInfo()
    // No host version means nothing to compare against: deriveHostCompatibility
    // would answer `unknown` and pass anyway, so skip the manifest fetch
    // entirely (one less network round-trip, identical verdict).
    if (host?.version == null) return false
    // Advisory only: this runs before the operation is allowed to proceed, so
    // it must not seed the index the diagnostics panel reads from (#619). A
    // lookup that recorded here decided the panel's next verdict for it — a
    // failed pre-flight left a failure cooldown behind, and a successful one
    // pinned the version being installed, so the panel answered "unknown" or
    // the wrong version for a package it had never actually asked about.
    // Judge the release being installed, not `latest` (#581): a `latest` read
    // refuses the very version the compatibility dialog just resolved for this
    // host, and it would equally pass a pinned release that is itself
    // incompatible. `registryLatest` is fetched once here because the index
    // answer is also what tells us whether the pin IS the latest release — in
    // which case there is nothing extra to ask for.
    const registry = routesFor(region).npmRegistry
    const latest = (await discoveryManifests.lookup([npmName], registry, { record: false }))[npmName] ?? null
    const facts = version === null || latest?.version === version
      ? latest
      : await discoveryManifests.lookupVersion(npmName, version, registry)
    const verdict = deriveHostCompatibility(
      facts,
      host?.version ?? null,
      corePackageNames(host?.directory ?? null),
    )
    if (verdict.status !== 'incompatible') return false
    version = version ?? facts?.version ?? null
    logEvent('warn', event, `${displayName}@${version} declares ${verdict.requirement ?? 'a host requirement'}; this host is ${host?.version ?? 'unknown'} — refused before installing`)
    const nothingWasInstalled = event === 'install-compat'
    sendJson(response, 400, {
      hostIncompatible: {
        name: displayName,
        version,
        requirement: verdict.requirement,
        hostVersion: host?.version ?? null,
        // #923: the client's "find a compatible version" search is keyed by
        // the npm name, and the install branch could fall back to the catalog
        // entry's `npm` while the update branch had nothing. The value is
        // already here — it is this function's first argument and the key the
        // registry lookup above used — so publish it.
        npmName,
      },
      error: nothingWasInstalled
        ? `${displayName} ${version ?? ''} 要求的 DSH 版本是 ${verdict.requirement ?? '未知'}，而当前运行的是 ${host?.version ?? '未知版本'}，装上多半会直接报错。已停止，没有安装任何东西。 / ${displayName} ${version ?? ''} declares it needs DSH ${verdict.requirement ?? '(unknown)'}, and this host is ${host?.version ?? 'unknown'}; installing it would most likely break the plugin. Nothing was installed.`
        : `${displayName} ${version ?? ''} 要求的 DSH 版本是 ${verdict.requirement ?? '未知'}，而当前运行的是 ${host?.version ?? '未知版本'}，装上多半会直接报错。已停止，插件保持在原来的版本。 / ${displayName} ${version ?? ''} declares it needs DSH ${verdict.requirement ?? '(unknown)'}, and this host is ${host?.version ?? 'unknown'}; installing it would most likely break the plugin. Nothing was changed.`,
    })
    return true
  }

  async function isPackageAllowedByPolicy(
    packageName: string,
    policy: Policy,
    catalogEntry?: (Pick<RegistryPlugin, 'name' | 'npm'> & { owner?: string | null; url?: string | null }) | null,
    spec?: string,
  ): Promise<boolean> {
    const repo = typeof spec === 'string' ? repoOfTarget(spec)?.split('#')[0] ?? null : null
    const repoUrl = repo !== null ? `https://github.com/${repo}` : undefined
    if (policy.deny.length > 0) {
      if (catalogEntry != null && !entryAllowed(catalogEntry, null, policy.deny)) return false
      if (!entryAllowed({ name: packageName, npm: packageName, url: repoUrl }, null, policy.deny)) return false
    }
    if (policy.allow === null) return true
    if (policy.allow.length === 0) return false
    if (catalogEntry != null && entryAllowed(catalogEntry, policy.allow, policy.deny)) return true
    if (entryAllowed({ name: packageName, npm: packageName, url: repoUrl }, policy.allow, policy.deny)) return true
    if (catalogEntry === undefined) {
      try {
        const registry = await loadRegistry()
        const key = packageName.toLowerCase()
        const matched = registry.plugins.find(p =>
          (typeof p.npm === 'string' && p.npm.toLowerCase() === key) || p.name.toLowerCase() === key,
        )
        if (matched !== undefined && entryAllowed(matched, policy.allow, policy.deny)) return true
      } catch {
        // Fail closed when the catalog cannot be read under an active allowlist.
      }
    }
    return false
  }

  /**
   * Every market route goes through the host's own request gate first (#603).
   *
   * One entry for all of them, so a route added later cannot forget it: the
   * report's ask was a single place that holds for reads and writes alike. On a
   * host that publishes no gate this is a pass-through.
   *
   * Not on a Desktop host yet. Its page loads from `dsh-app://` through the
   * app's own protocol handler, and whether those requests carry the session
   * the host's gate checks has not been measured on a real Desktop; enforcing
   * it blind could lock the market's own page out of its API. #603's exposure
   * is `dsh web` reached through a proxy or a tunnel, which this covers.
   */
  const enforceHostGate = config.desktopHost !== true
  // Every dispose the host hands back is recorded as it arrives, so a later
  // registration that throws can undo the ones before it: `webServer.register`
  // fails when another plugin already owns the path, and by then the routes
  // registered earlier have no other owner (#1309).
  const settledRoutes: (() => void)[] = []
  const registerRoute = (route: Parameters<WebServerService['register']>[0]): (() => void) => {
    const handler = route.handler
    const dispose = enforceHostGate
      ? host.webServer.register({
          ...route,
          handler: (request: IncomingMessage, response: ServerResponse) => {
            if (refuseUnadmitted(request, response)) return
            return handler(request, response)
          },
        })
      : host.webServer.register(route)
    settledRoutes.push(dispose)
    return dispose
  }

  type AdmittedRead<T> = { ok: true; value: T } | { ok: false }

  const readAdmittedRawBody = async (
    request: IncomingMessage,
    response: ServerResponse,
    maxBytes: number,
    options?: ReadBodyOptions,
  ): Promise<AdmittedRead<Buffer>> => {
    let raw: Buffer
    try {
      raw = await readRawBody(request, maxBytes, options)
    } catch (error) {
      if (error instanceof RequestBodyTimeoutError) {
        sendBodyTimeout(request, response)
        return { ok: false }
      }
      throw error
    }
    if (!internalReplays.has(request) && enforceHostGate && refuseUnadmitted(request, response)) {
      return { ok: false }
    }
    return { ok: true, value: raw }
  }

  const readAdmittedJsonBody = async <T = unknown>(
    request: IncomingMessage,
    response: ServerResponse,
    options?: ReadBodyOptions & { maxBytes?: number; allowEmpty?: boolean; invalidAsNull?: boolean },
  ): Promise<AdmittedRead<T>> => {
    const maxBytes = options?.maxBytes ?? 4096
    let rawRead: AdmittedRead<Buffer>
    try {
      rawRead = await readAdmittedRawBody(request, response, maxBytes, options)
    } catch (error) {
      if (options?.invalidAsNull === true && error instanceof RequestBodyTooLargeError) {
        sendJson(response, 413, { ok: false, error: error.message }, { connection: 'close' })
        return { ok: false }
      }
      throw error
    }
    if (!rawRead.ok) return rawRead
    if (rawRead.value.length === 0 && options?.allowEmpty === true) {
      return { ok: true, value: null as T }
    }
    try {
      return { ok: true, value: JSON.parse(rawRead.value.toString('utf8')) as T }
    } catch (error) {
      if (options?.invalidAsNull === true && error instanceof SyntaxError) {
        return { ok: true, value: null as T }
      }
      throw error
    }
  }

  const telemetryOptions: HeartbeatOptions = {
    version: marketVersion(),
    hostVersion: () => dshHostInfo()?.version ?? null,
    kind: () => (config.desktopHost === true ? 'desktop' : 'web'),
    region: () => region,
  }

  /**
   * In-process reload of the market itself (see src/self-reload.ts).
   *
   * Available when the host can replace modules (its HMR service, DSH 0.2.1
   * and later) and the market is an installed package of this profile — a
   * development checkout has no newer files on disk to switch to.
   */
  const selfPackageName = (): string | null =>
    ['dshmarket', 'dsh-market'].find(candidate => readInstalled(config.profile, activeProfileDir)[candidate] !== undefined) ?? null
  const hostHmr = () => asHmr(host.get?.('hmr'))
  const selfReloadAvailable = (): boolean =>
    hostHmr() !== undefined && host.get?.('profileContext') !== undefined && selfPackageName() !== null
  // Announced once the routes below are up; handlers read it lazily.
  let instanceClaim: ReturnType<typeof claimInstance> | undefined

  // Built by a function rather than inline: if one registration throws, the
  // partially evaluated array is dropped and the disposers already collected
  // in `settledRoutes` are the only handle left to undo them (#1309).
  const buildRouteTable = (): (() => void)[] => [
    // The market page was opened. The page says so once per load; the count
    // keeps the first one of each UTC day and ignores the rest. Answered at
    // once: the page never waits on a network round trip for a count.
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/telemetry/opened',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        void sendOpened(telemetryOptions)
        response.writeHead(204)
        response.end()
      },
    }),
    // Local-only circuit breaker fault report from the frontend sponsor
    // ErrorBoundary (Spec §6 Gate ③): trips a 24h pause on this host only.
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/sponsors/fault',
      handler: (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        recordSponsorClientFault()
        response.writeHead(204)
        response.end()
      },
    }),
    // Phase 2 (§7.1-§7.2): late follow-up when page 0 returned `pending: true`
    // or when the market becomes visible / returns to Discover after >= 30m.
    // Shares the inflight refresh promise up to 12s; replies 200 only when
    // `effectiveHash` differs from `have`, otherwise 204.
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/sponsors',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        const query = new URL(request.url ?? '/', 'http://localhost').searchParams
        const afterRaw = query.get('after')
        const after = afterRaw !== null && /^\d+$/u.test(afterRaw) ? Number(afterRaw) : undefined
        const haveRaw = query.get('have')
        const have = haveRaw !== null && haveRaw !== '' ? haveRaw : undefined

        const controller = new AbortController()
        // Watch `response` close (not `request` close, which fires on Node 24+
        // as soon as a bodyless GET finishes reading its empty request stream).
        const onClose = () => {
          if (!response.writableEnded) controller.abort()
        }
        response.on?.('close', onClose)
        try {
          const updated = await waitForSponsorsUpdate({
            version: marketVersion(),
            after,
            have,
            signal: controller.signal,
          })
          if (controller.signal.aborted || response.writableEnded) return
          if (updated === null) {
            response.writeHead(204, { 'cache-control': 'no-store' })
            response.end()
            return
          }
          sendJson(response, 200, updated)
        } finally {
          response.off?.('close', onClose)
        }
      },
    }),
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/telemetry',
      handler: async (request, response) => {
        if (request.method === 'GET') {
          sendJson(response, 200, { enabled: readTelemetryState().enabled && getPolicy().telemetry !== false, ...(getPolicy().telemetry === false ? { locked: true } : {}) })
          return
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        if (getPolicy().telemetry === false) {
          sendJson(response, 403, { ok: false, code: 'locked', error: '你的组织已关闭匿名使用统计，这里不能改。 / Your organization turned the anonymous count off; it cannot be changed here.' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ enabled?: unknown } | null>(request, response)
          if (!read.ok) return
          const body = read.value
          if (body === null || typeof body !== 'object' || typeof body.enabled !== 'boolean') {
            sendJson(response, 400, { error: 'enabled must be a boolean' })
            return
          }
          setTelemetryEnabled(body.enabled)
          sendJson(response, 200, { ok: true, enabled: body.enabled })
        } catch {
          sendJson(response, 400, { error: '没能保存这个设置，请再试一次。 / Could not save this setting. Try again.' })
        }
      },
    }),
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/update-notifications',
      handler: async (request, response) => {
        if (request.method === 'GET') {
          sendJson(response, 200, readNotificationSnapshot())
          return
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody(request, response)
          if (!read.ok) return
          const body = read.value
          if (body === null || typeof body !== 'object' || Array.isArray(body)) {
            sendJson(response, 400, { error: 'expected an update-check setting or check request' })
            return
          }
          const { enabled, intervalHours, check } = body as { enabled?: unknown; intervalHours?: unknown; check?: unknown }
          if ((enabled !== undefined && typeof enabled !== 'boolean') || (check !== undefined && check !== true)
            || (intervalHours !== undefined && !isUpdateCheckIntervalHours(intervalHours))
            || (enabled === undefined && intervalHours === undefined && check === undefined)) {
            sendJson(response, 400, { error: 'enabled must be a boolean; intervalHours must be 6, 12, 72 or 168; check must be true' })
            return
          }
          if (typeof enabled === 'boolean' || isUpdateCheckIntervalHours(intervalHours)) {
            const state = readStateForChange()
            if (typeof enabled === 'boolean') state.backgroundUpdateChecks = enabled
            if (isUpdateCheckIntervalHours(intervalHours)) state.backgroundUpdateIntervalHours = intervalHours
            // Validate the complete request, then persist both choices before
            // changing the live timer. Partial preference writes keep the other.
            writeMarketState(activeProfileDir, state)
            marketState.backgroundUpdateChecks = state.backgroundUpdateChecks
            marketState.backgroundUpdateIntervalHours = state.backgroundUpdateIntervalHours
            if (isUpdateCheckIntervalHours(intervalHours)) updateNotifications.setIntervalHours(intervalHours)
            if (typeof enabled === 'boolean') updateNotifications.setEnabled(enabled)
            invalidateNotificationLocalState()
          }
          if (check === true) await updateNotifications.check(true)
          sendJson(response, 200, readNotificationSnapshot())
        } catch {
          sendJson(response, 400, { error: 'Could not change update checks. Try again.' })
        }
      },
    }),
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/api/v1/capabilities',
      handler: (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        const canRestart = restartAllowed(config)
        sendJson(response, 200, {
          schema: UPDATE_API_V1_SCHEMA,
          apiVersion: 1,
          // Machine-readable, because a policy that lives only in a markdown
          // file is one a client never reads. `beta` says the shape may still
          // change; it becomes `stable` once a release stops moving it, and
          // that is the point at which the compatibility promise starts.
          stability: 'beta',
          marketVersion: marketVersion(),
          profile: config.profile,
          bootId: BOOT_ID,
          runtime: config.desktopHost === true ? 'desktop' : 'web',
          features: {
            check: true,
            update: true,
            progress: true,
            rollback: true,
            restart: canRestart,
            // A capability bit, not just an endpoint path: a client that
            // renders an update badge has to know the aggregate exists
            // without probing for it (#602).
            updatesSummary: true,
            // Whether this host can put live Agents under a maintenance hold
            // while a deferred mutation waits for a safe boundary (#411).
            agentDrain: drainCoordinator.support().supported,
          },
          busyPolicies: ['reject', 'drain'],
          restart: {
            supported: canRestart,
            managedBy: canRestart ? 'market' : config.desktopHost === true ? 'desktop-host' : 'operator',
            supervisor: detectedSupervisor(),
            debugger: detectedDebugger(),
          },
          operationRetention: 'current-process',
          operationLimit: MAX_UPDATE_OPERATIONS_V1,
          endpoints: {
            updates: '/dsh-market/api/v1/updates',
            updatesSummary: '/dsh-market/api/v1/updates/summary',
            operations: '/dsh-market/api/v1/operations',
            rollback: '/dsh-market/api/v1/rollback',
            restart: '/dsh-market/api/v1/restart',
          },
        })
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/api/v1/updates/summary',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          const updates = await updateNotifications.check(forceCheckFrom(request))
          // `packages` carries the same objects the single-package endpoint
          // returns, so one parser serves both. Only updatable ones: a badge
          // wants the count, a panel wants the rows, and neither wants to
          // filter the whole profile itself.
          const packages = Object.entries(updates)
            .filter(([, status]) => status.updateAvailable === true)
            .map(([name, status]) => ({
              name,
              source: status.kind,
              installedVersion: status.current ?? status.version,
              latestVersion: status.compatibleVersion ?? status.latest,
            }))
          sendJson(response, 200, {
            schema: UPDATE_API_V1_SCHEMA,
            // The denominator, so a caller can tell "nothing to update" from
            // "nothing was looked at" — which is the difference between a
            // badge that is right and one that is merely quiet.
            checked: Object.keys(readInstalled(config.profile, activeProfileDir)).length,
            updatable: packages.length,
            packages,
          })
        } catch (error) {
          sendJson(response, 500, {
            schema: UPDATE_API_V1_SCHEMA,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/api/v1/updates',
      handler: async (request, response) => {
        if (request.method === 'GET') {
          const name = packageNameFrom(request)
          if (!NPM_NAME_RE.test(name)) {
            sendJson(response, 400, { schema: UPDATE_API_V1_SCHEMA, error: 'a valid package name is required' })
            return
          }
          try {
            const force = forceCheckFrom(request)
            // The same inputs the market page builds, so a generation (#497)
            // or a catalog-matched local package answers here with the
            // release it can be compared against rather than with nothing.
            const update = (await updateNotifications.check(force))[name]
            if (update === undefined) {
              sendJson(response, 404, { schema: UPDATE_API_V1_SCHEMA, error: 'plugin is not installed' })
              return
            }
            sendJson(response, 200, {
              schema: UPDATE_API_V1_SCHEMA,
              package: {
                name,
                source: update.kind,
                installedVersion: update.current ?? update.version,
                latestVersion: update.compatibleVersion ?? update.latest,
                updateAvailable: update.updateAvailable,
                channelSwitch: update.channelSwitch ?? null,
              },
            })
          } catch (error) {
            sendJson(response, 500, {
              schema: UPDATE_API_V1_SCHEMA,
              error: error instanceof Error ? error.message : String(error),
            })
          }
          return
        }

        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { schema: UPDATE_API_V1_SCHEMA, error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ packageName?: unknown; force?: unknown; busyPolicy?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          const packageName = typeof body.packageName === 'string' ? body.packageName : ''
          if (!NPM_NAME_RE.test(packageName)) {
            sendJson(response, 400, { schema: UPDATE_API_V1_SCHEMA, error: 'a valid package name is required' })
            return
          }
          if (operationsV1.hasActive() || drainCoordinator.hasActive() || mutationBusy) {
            sendJson(response, 409, {
              schema: UPDATE_API_V1_SCHEMA,
              error: 'another public update operation is already running',
              failure: {
                code: 'OPERATION_BUSY',
                message: 'another public update operation is already running',
                retryable: true,
              },
            })
            return
          }
          const installedVersion = readInstalledVersion(config.profile, packageName, activeProfileDir)
          if (installedVersion === null) {
            sendJson(response, 404, {
              schema: UPDATE_API_V1_SCHEMA,
              error: 'plugin is not installed',
              failure: {
                code: 'PLUGIN_NOT_INSTALLED',
                message: 'plugin is not installed in this profile',
                retryable: false,
              },
            })
            return
          }
          // Public clients see the same actionable release as Installed. The
          // exact pin is carried through both immediate and drain execution.
          const compatibleTarget = async (): Promise<string | undefined> => {
            const offered = body.force === true ? undefined : (await updateNotifications.check())[packageName]
            return offered?.updateAvailable === true ? offered.compatibleVersion : undefined
          }
          if (body.busyPolicy === 'drain') {
            const support = drainCoordinator.support()
            if (!support.supported) {
              sendJson(response, 400, {
                schema: UPDATE_API_V1_SCHEMA,
                error: `agent drain is unavailable on this host (${support.reason})`,
                failure: {
                  code: 'AGENT_DRAIN_UNSUPPORTED',
                  message: `agent drain is unavailable on this host (${support.reason})`,
                  retryable: false,
                },
              })
              return
            }
            const compatibleVersion = await compatibleTarget()
            const replayBody: Record<string, unknown> = {
              name: packageName,
              ...(body.force === true ? { force: true } : {}),
              ...(compatibleVersion === undefined ? {} : { compatVersion: compatibleVersion }),
            }
            let intent: DrainIntent
            try {
              intent = await captureDrainIntent(request, replayBody, '/dsh-market/update')
            } catch (error) {
              if (error instanceof DrainNoop) {
                const noop = (error.payload !== null && typeof error.payload === 'object' && !Array.isArray(error.payload))
                  ? error.payload as Record<string, unknown>
                  : {}
                sendJson(response, error.status, { schema: UPDATE_API_V1_SCHEMA, ...noop })
                return
              }
              if (!(error instanceof DrainRefusal)) throw error
              const refused = (error.payload !== null && typeof error.payload === 'object')
                ? error.payload as Record<string, unknown>
                : {}
              const message = typeof refused.error === 'string' ? refused.error : 'the update was refused before it could be deferred'
              const code = refused.targetChanged === true ? 'TARGET_CHANGED'
                : refused.failureCode === 'MISSING_OTHER_BUNDLE' ? 'MISSING_OTHER_BUNDLE' : 'UPDATE_REJECTED'
              sendJson(response, error.status, {
                schema: UPDATE_API_V1_SCHEMA,
                error: message,
                failure: { code, message, retryable: code === 'TARGET_CHANGED' },
              })
              return
            }
            const operation = operationsV1.create(packageName, installedVersion)
            let finished = false
            const finishPublic = (status: number, payload: unknown): void => {
              operationsV1.finish(
                operation.operationId,
                status,
                payload,
                readInstalledVersion(config.profile, packageName, activeProfileDir),
              )
              finished = true
            }
            const begin = await drainCoordinator.begin({
              kind: 'update',
              name: packageName,
              forceDeferred: true,
              captureIntent: async () => intent,
              execute: async (planned, onPhase) => {
                const result = await executeDrain('update', request, replayBody, planned, onPhase)
                finishPublic(result.status, result.payload)
                return result
              },
              onUpdate: view => {
                if (view.wait !== null) operationsV1.setWait(operation.operationId, view.wait)
                if (view.state === 'running') operationsV1.start(operation.operationId)
                if (view.state === 'verifying') operationsV1.beginVerifying(operation.operationId)
                if (view.state === 'succeeded' || view.state === 'failed' || view.state === 'cancelled') {
                  if (view.state === 'failed' && view.failure?.code === 'AGENT_BARRIER_LOST') {
                    finishPublic(409, {
                      ok: false,
                      failureCode: 'AGENT_BARRIER_LOST',
                      error: view.failure.message,
                    })
                    return
                  }
                  if (view.state === 'cancelled') {
                    // A cancel or unload that landed after the executor
                    // returned success still owns the final state.
                    finishPublic(200, { ok: false, cancelled: true })
                    return
                  }
                  if (finished) return
                  {
                    finishPublic(500, {
                      ok: false,
                      error: view.failure?.message ?? 'the deferred update failed',
                      ...(view.failure?.code === undefined ? {} : { failureCode: view.failure.code }),
                      ...(view.failure?.code === 'TARGET_CHANGED' ? { targetChanged: true } : {}),
                    })
                  }
                }
              },
            })
            if (begin.mode === 'deferred') {
              sendJson(response, 202, {
                schema: UPDATE_API_V1_SCHEMA,
                operation: operationsV1.get(operation.operationId),
              })
              return
            }
            if (begin.mode === 'terminal') {
              finishPublic(begin.status, begin.payload)
              if (begin.status >= 200 && begin.status < 300) {
                sendJson(response, 200, {
                  schema: UPDATE_API_V1_SCHEMA,
                  operation: operationsV1.get(operation.operationId),
                })
              } else {
                const error = begin.operation.failure?.message ?? 'the deferred update did not start'
                sendJson(response, begin.status, {
                  schema: UPDATE_API_V1_SCHEMA,
                  error,
                  failure: {
                    code: begin.operation.failure?.code ?? 'UPDATE_FAILED',
                    message: error,
                    retryable: true,
                  },
                })
              }
              return
            }
            if (begin.mode === 'busy') {
              finishPublic(409, { ok: false, busy: true, error: 'another plugin operation is already waiting or running' })
              sendJson(response, 409, {
                schema: UPDATE_API_V1_SCHEMA,
                error: 'another plugin operation is already waiting or running',
                failure: { code: 'OPERATION_BUSY', message: 'another plugin operation is already waiting or running', retryable: true },
              })
              return
            }
            if (begin.mode === 'unsupported') {
              finishPublic(400, { ok: false, error: `agent drain is unavailable on this host (${begin.reason})` })
              sendJson(response, 400, {
                schema: UPDATE_API_V1_SCHEMA,
                error: `agent drain is unavailable on this host (${begin.reason})`,
                failure: { code: 'AGENT_DRAIN_UNSUPPORTED', message: `agent drain is unavailable on this host (${begin.reason})`, retryable: false },
              })
              return
            }
            if (begin.mode === 'refused') {
              finishPublic(begin.status, begin.payload)
              sendJson(response, begin.status, {
                schema: UPDATE_API_V1_SCHEMA,
                error: 'the deferred update was refused',
                failure: { code: 'UPDATE_REJECTED', message: 'the deferred update was refused', retryable: false },
              })
              return
            }
            // `forceDeferred` never chooses the inline path; keep the response
            // shape honest if that ever changes.
            finishPublic(begin.result.status, begin.result.payload)
            sendJson(response, begin.result.status, {
              schema: UPDATE_API_V1_SCHEMA,
              operation: operationsV1.get(operation.operationId),
            })
            return
          }
          const operation = operationsV1.create(packageName, installedVersion)
          operationsV1.start(operation.operationId)
          // The ordinary public POST acknowledges with an operation ID before
          // network lookups, as it did before host-aware selection.
          void compatibleTarget().then(compatibleVersion => invokeLegacy('/dsh-market/update', request, 'POST', {
            name: packageName,
            ...(body.force === true ? { force: true } : {}),
            ...(compatibleVersion === undefined ? {} : { compatVersion: compatibleVersion }),
          })).then(({ status, payload }) => {
            operationsV1.finish(
              operation.operationId,
              status,
              payload,
              readInstalledVersion(config.profile, packageName, activeProfileDir),
            )
          }).catch((error) => {
            operationsV1.finish(
              operation.operationId,
              500,
              { error: error instanceof Error ? error.message : String(error) },
              readInstalledVersion(config.profile, packageName, activeProfileDir),
            )
          })
          sendJson(response, 202, {
            schema: UPDATE_API_V1_SCHEMA,
            operation: operationsV1.get(operation.operationId),
          })
        } catch (error) {
          sendJson(response, 400, {
            schema: UPDATE_API_V1_SCHEMA,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/api/v1/operations',
      handler: (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        const operation = operationsV1.get(operationIdFrom(request), progress)
        if (operation === null) {
          sendJson(response, 404, { schema: UPDATE_API_V1_SCHEMA, error: 'operation not found in this host process' })
          return
        }
        sendJson(response, 200, { schema: UPDATE_API_V1_SCHEMA, operation })
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/api/v1/rollback',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { schema: UPDATE_API_V1_SCHEMA, error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ operationId?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          const operationId = typeof body.operationId === 'string' ? body.operationId : ''
          const trackedOperation = operationsV1.get(operationId)
          const legacyRollbackId = operationsV1.beginRollback(operationId)
          if (legacyRollbackId === null || trackedOperation === null) {
            sendJson(response, 409, { schema: UPDATE_API_V1_SCHEMA, error: 'rollback is not available for this operation' })
            return
          }
          const result = await invokeLegacy('/dsh-market/rollback', request, 'POST', { rollbackId: legacyRollbackId })
          const installedVersion = readInstalledVersion(config.profile, trackedOperation.packageName, activeProfileDir)
          const operation = operationsV1.finishRollback(operationId, result.status, result.payload, installedVersion)
          sendJson(response, 200, { schema: UPDATE_API_V1_SCHEMA, operation })
        } catch (error) {
          sendJson(response, 400, {
            schema: UPDATE_API_V1_SCHEMA,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/api/v1/restart',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        const result = await invokeLegacy('/dsh-market/restart', request, 'POST', {})
        sendJson(response, result.status, { schema: UPDATE_API_V1_SCHEMA, result: result.payload })
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/backup',
      handler: (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        // Profile exports carry configuration that may include credentials
        // (config.toml, .env, …), so they stay limited to loopback peers
        // without proxy forwarding (review #63). Unlike process control,
        // browsers omit the Origin header on `<a download>` GET navigations,
        // so a missing Origin passes; a present one must still match Host.
        if (!trustedDownloadRequest(request)) {
          sendJson(response, 403, { error: 'backup export is limited to same-origin loopback requests' })
          return
        }
        try {
          const data = createProfileBackup(config.profile, activeProfileDir)
          const backup = JSON.stringify(data, null, 2)
          const timestamp = new Date(data.createdAt).toLocaleString('sv-SE').replace(/\D/g, '')
          response.writeHead(200, {
            'cache-control': 'no-store',
            'content-type': 'application/json; charset=utf-8',
            'content-disposition': `attachment; filename="dsh-dshmarket-backup-${timestamp}.json"`,
          })
          response.end(backup)
        } catch (error) {
          // Logged as well as returned: the client shows the reason inline,
          // and the log export is what a report can carry (kettly1260 on #55
          // saw only "HTTP 500" because the message was thrown away here).
          const reason = error instanceof Error ? error.message : String(error)
          logEvent('error', 'backup', `export failed — ${reason}`)
          sendJson(response, 500, { error: reason })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/restore',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
        try {
          const read = await readAdmittedJsonBody<{ backup?: unknown }>(request, response, { maxBytes: MAX_BACKUP_BYTES + 4096 })
          if (!read.ok) return
          const body = read.value
          const remoteRequest = !trustedLocalFolderRequest(request)
          await withMutationLock(response, 'install', async () => {
            pendingRollbacks.clear()
            sendJson(response, 200, { ok: true, ...await restoreBackup(body.backup, { remoteRequest }) })
          })
        } catch (error) {
          const status = error instanceof RestoreForbiddenError ? 403 : 400
          sendJson(response, status, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/local-backup',
      handler: async (request, response) => {
        if (request.method === 'GET') {
          if (!sameOrigin(request) || !trustedLocalFolderRequest(request)) {
            return sendJson(response, 403, { error: 'local folder backup is limited to same-origin local requests' })
          }
          return sendJson(response, 200, readLocalBackupState())
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, POST' })
          response.end()
          return
        }
        if (!sameOrigin(request) || !trustedLocalFolderRequest(request)) {
          return sendJson(response, 403, { error: 'local folder backup is limited to same-origin local requests' })
        }
        try {
          const read = await readAdmittedJsonBody<{ action?: unknown; dir?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          if (body.action === 'clear-dir') {
            clearLocalBackupConfig()
            return sendJson(response, 200, { ok: true, dir: null, hasFile: false, lastBackupAt: null })
          }
          if (body.action === 'save-dir') {
            const state = saveLocalBackupDir(body.dir)
            return sendJson(response, 200, { ok: true, ...state })
          }
          const dir = typeof body.dir === 'string' && body.dir.trim() !== ''
            ? body.dir.trim()
            : readLocalBackupConfig()?.dir ?? ''
          if (body.action === 'backup') {
            const written = writeLocalFolderBackup(dir, createProfileBackup(config.profile, activeProfileDir))
            logEvent('info', 'local-backup', `wrote backup to ${written.file}`)
            return sendJson(response, 200, { ok: true, ...written, hasFile: true })
          }
          if (body.action === 'restore') {
            const loaded = readLocalFolderBackup(dir)
            return sendJson(response, 200, { ok: true, dir: loaded.dir, file: loaded.file, backup: loaded.backup })
          }
          sendJson(response, 400, { error: 'invalid local backup action' })
        } catch (error) {
          const status = error instanceof LocalBackupError ? 400 : 500
          const message = error instanceof Error ? error.message : String(error)
          logEvent('error', 'local-backup', `local folder backup failed — ${message}`)
          sendJson(response, status, {
            error: message,
            ...(error instanceof LocalBackupError ? { code: error.code } : {}),
          })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/webdav',
      handler: async (request, response) => {
        if (request.method === 'GET') {
          // #1058: whether a password is remembered, and for which address —
          // never the password itself.
          if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
          const stored = readWebdavSecret()
          return sendJson(response, 200, stored === null ? { remembered: false } : { remembered: true, url: stored.url, username: stored.username })
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
        try {
          const read = await readAdmittedJsonBody<{ action?: unknown; url?: unknown; username?: unknown; password?: unknown; remember?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          const url = typeof body.url === 'string' ? body.url : ''
          const username = typeof body.username === 'string' ? body.username : ''
          const typed = typeof body.password === 'string' ? body.password : ''
          if (body.action === 'forget') {
            clearWebdavSecret()
            return sendJson(response, 200, { ok: true })
          }
          if (body.action === 'remember') {
            if (typed === '' || url === '') return sendJson(response, 400, { error: 'nothing to remember' })
            writeWebdavSecret({ url, username, password: typed })
            return sendJson(response, 200, { ok: true })
          }
          // An empty field falls back to the remembered password, but only for
          // the exact address and user it was saved for.
          const password = typed !== '' ? typed : (username !== '' ? webdavSecretFor(url, username) ?? '' : '')
          if (body.action === 'backup') {
            await uploadWebdav(url, username, password, createProfileBackup(config.profile, activeProfileDir))
            if (body.remember === true && typed !== '') writeWebdavSecret({ url, username, password: typed })
            sendJson(response, 200, { ok: true })
          } else if (body.action === 'restore') {
            // The preview flow first returns the downloaded backup so the
            // client can show what will be restored; the real restore then
            // posts it to /dsh-market/restore, where downloadWebdav's strict
            // validation guarantees the fetch result is never blindly echoed
            // (review #63).
            const backup = await downloadWebdav(url, username, password)
            if (body.remember === true && typed !== '') writeWebdavSecret({ url, username, password: typed })
            sendJson(response, 200, { ok: true, backup })
          } else sendJson(response, 400, { error: 'invalid WebDAV action' })
        } catch (error) {
          // #999: a refusal that is not "the URL is wrong" says so — the code
          // and the address it resolved to ride along, so the UI (and any bug
          // report quoting the response) can tell a bad URL from a fake-ip
          // resolver answering 198.18.x.x for every host.
          const webdav = error instanceof WebdavUrlError
            ? { code: error.code, ...(error.address === undefined ? {} : { address: error.address }) }
            : {}
          sendJson(response, 400, { error: error instanceof Error ? error.message : String(error), ...webdav })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/gist',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
        // 25 s route-level ceiling: abort the underlying GitHub request too,
        // so the client always gets a definite, structured answer and a
        // wedged gh CLI / slow network can never leave a request running in
        // the background (issue #89; the error carries a code for the UI).
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(new GistError('Gist operation timed out', 'timeout')), 25_000)
        try {
          const read = await readAdmittedJsonBody<{ action?: unknown; token?: unknown; gistId?: unknown; includeDeps?: unknown; includeConfig?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          const { token, source } = await resolveGistTokenSource(body.token)
          if (body.action === 'export') {
            const gistIdInput = typeof body.gistId === 'string' ? body.gistId.trim() : ''
            const includeDeps = Array.isArray(body.includeDeps)
              ? body.includeDeps.filter((name): name is string => typeof name === 'string' && name !== '')
              : undefined
            const backup = createProfileBackup(config.profile, activeProfileDir, includeDeps !== undefined
              ? { includeDeps, includeConfig: body.includeConfig === true }
              : undefined)
            const content = JSON.stringify(backup, null, 2)
            if (!fitsGistLimit(content)) throw new Error('backup exceeds the GitHub Gist 1 MB limit')
            const ref = gistIdInput === ''
              ? await createGist(token, content, controller.signal)
              : await updateGist(token, parseGistId(gistIdInput), content, controller.signal)
            sendJson(response, 200, { ok: true, gistId: ref.id, gistUrl: ref.htmlUrl })
          } else if (body.action === 'import') {
            if (typeof body.gistId !== 'string' || body.gistId.trim() === '') throw new Error('gist id is required')
            const backup = await readGist(token, parseGistId(body.gistId), controller.signal)
            // Preview flow, same as WebDAV: the client reviews the backup and
            // posts it to /dsh-market/restore; readGist's strict validation
            // guarantees the fetch result is never blindly echoed.
            sendJson(response, 200, { ok: true, backup })
          } else if (body.action === 'verify') {
            await verifyGistToken(token, controller.signal)
            sendJson(response, 200, { ok: true, source })
          } else sendJson(response, 400, { error: 'invalid Gist action' })
        } catch (error) {
          sendJson(response, 400, { error: error instanceof Error ? error.message : String(error), code: gistErrorCode(error) })
        } finally {
          clearTimeout(timer)
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      // The card behind one `/find-plugin` row: the chat keeps only the
      // command's text, the structured picks live here under its command id.
      path: '/dsh-market/find-plugin/result',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        const params = new URL(request.url ?? '', 'http://x').searchParams
        const id = params.get('id') ?? ''
        const session = params.get('session') ?? ''
        const result = id !== '' ? resultFor(id) : session !== '' ? resultFor(`session:${session}`) : undefined
        if (result === undefined) sendJson(response, 404, { error: 'unknown result' })
        else sendJson(response, 200, { result })
      },
    }),
    registerRoute({
      kind: 'exact',
      // The market page's AI search: the user's default model picks from the catalog.
      path: '/dsh-market/ai-search',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        const read = await readAdmittedJsonBody<{ query?: unknown } | null>(request, response, { invalidAsNull: true })
        if (!read.ok) return
        const body = read.value
        const query = typeof body?.query === 'string' ? body.query.slice(0, 500) : ''
        if (query.trim() === '') {
          sendJson(response, 400, { code: 'empty', error: '请先描述你想要什么样的插件。 / Describe the plugin you want first.' })
          return
        }
        try {
          sendJson(response, 200, { result: await aiSearch(query, () => loadRegistry()) })
        } catch (error) {
          if (error instanceof FindPluginError) {
            sendJson(response, error.code === 'no-model' ? 409 : 502, { code: error.code, error: error.message })
            return
          }
          sendJson(response, 500, { code: 'model-failed', error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      // The user's say-so for AI search and /find-plugin to read their
      // installed and favorited plugins. GET reads it, POST {on} sets it.
      path: '/dsh-market/ai-use-my-plugins',
      handler: async (request, response) => {
        if (request.method === 'GET') {
          sendJson(response, 200, { on: usesMyPlugins() })
          return
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        const read = await readAdmittedJsonBody<{ on?: unknown } | null>(request, response, { invalidAsNull: true })
        if (!read.ok) return
        const body = read.value
        if (typeof body?.on !== 'boolean') {
          sendJson(response, 400, { error: 'on must be true or false' })
          return
        }
        try {
          setUsesMyPlugins(body.on)
          sendJson(response, 200, { on: body.on })
        } catch (error) {
          sendJson(response, 500, { error: `没能保存这个设置（${error instanceof Error ? error.message : String(error)}）。请重试。 / Could not save this setting. Try again.` })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      // "Recommend for me": the user's installed and favorited plugins, judged
      // by their default model. Only on a click (it reads both lists and spends
      // the user's tokens); nothing here runs by itself.
      path: '/dsh-market/ai-recommend',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        const read = await readAdmittedJsonBody<{ exclude?: unknown; lang?: unknown } | null>(request, response, { allowEmpty: true, invalidAsNull: true })
        if (!read.ok) return
        const body = read.value
        const exclude = Array.isArray(body?.exclude) ? body.exclude.filter((name): name is string => typeof name === 'string').slice(0, 200) : []
        try {
          const result = await aiRecommend({
            installed: Object.keys(readInstalled(config.profile, activeProfileDir)),
            favorites: readMarketState(activeProfileDir).favorites ?? [],
            exclude,
            preferZh: body?.lang !== 'en' && body?.lang !== 'ja',
          }, () => loadRegistry())
          sendJson(response, 200, { result })
        } catch (error) {
          if (error instanceof FindPluginError) {
            sendJson(response, error.code === 'no-model' || error.code === 'no-seeds' ? 409 : 502, { code: error.code, error: error.message })
            return
          }
          sendJson(response, 500, { code: 'model-failed', error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/registry',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          try {
            const query = new URL(request.url ?? '/', 'http://localhost').searchParams
            const pageText = query.get('page')
            const unpaged = pageText === null && request.headers['x-dsh-catalog-paging'] !== '1'
            if (!unpaged && pageText !== null && !/^\d{1,6}$/.test(pageText)) {
              sendJson(response, 400, { error: 'Invalid catalog page' })
              return
            }
            const page = unpaged ? 0 : Number(pageText ?? 0)
            let snapshot = unpaged ? null : query.get('snapshot')
            const isFreshPage0 = unpaged || (page === 0 && snapshot === null)
            const version = marketVersion()
            const budgetStartMs = Date.now()
            // Phase 2 (§7.1): start sponsor refresh in PARALLEL with catalog load
            // on fresh page 0 (no snapshot), sharing a single 300ms budget from
            // request start. Never awaited when catalog fails (502) or policy
            // disables sponsors.
            const sponsorsRefresh: OpenRefreshHandle | null = isFreshPage0
              ? startOpenRefreshIfNeeded({ version })
              : null

            const sendCatalog = async (registry: DiscoveryCatalog, paging?: { snapshot: string; page: number; pages: number }) => {
              const policy = clientPolicy()
              const includeSponsors = paging === undefined || paging.page === 0
              let sponsorsPending = false
              if (includeSponsors && sponsorsRefresh !== null && getPolicy().sponsors !== false) {
                const remainingMs = Math.max(0, SPONSORS_FIRST_PAINT_BUDGET_MS - (Date.now() - budgetStartMs))
                const settled = await awaitSponsorsBudget(sponsorsRefresh, remainingMs)
                sponsorsPending = !settled
                logEvent(
                  'info',
                  'sponsors',
                  `page-0 budget ${settled ? 'hit' : 'late'} (${String(Date.now() - budgetStartMs)}ms)`,
                )
              }
              const sponsors = includeSponsors
                ? toWireSponsors(resolveLocalSponsors({ version }), { pending: sponsorsPending })
                : undefined
              sendJson(response, 200, {
                registry, hostVersion: dshHostInfo()?.version ?? null,
                ...(Object.keys(policy).length > 0 ? { policy } : {}),
                ...(sponsors !== undefined ? { sponsors } : {}),
                ...paging,
              })
            }
            if (unpaged) {
              await sendCatalog(discoveryCatalog(await loadRegistry()).response)
              return
            }
            const now = Date.now()
            let registry: DiscoveryCatalog
            if (page === 0 && snapshot === null) {
              registry = discoveryCatalog(await loadRegistry()).response
              snapshot = [...catalogSnapshots].find(([, saved]) => saved.registry === registry)?.[0] ?? randomUUID()
            } else {
              const saved = catalogSnapshots.get(snapshot ?? '')
              if (snapshot === null || saved === undefined || saved.expiresAt <= now) {
                sendJson(response, 409, { error: 'The catalog changed while loading. Please retry.' })
                return
              }
              registry = saved.registry
            }
            const pages = Math.max(1, Math.ceil(registry.plugins.length / CATALOG_PAGE_SIZE))
            if (page >= pages) {
              sendJson(response, 400, { error: 'Invalid catalog page' })
              return
            }
            if (pages > 1) {
              // Keep two generations for overlapping opens; active reads renew their idle limit.
              catalogSnapshots.delete(snapshot)
              catalogSnapshots.set(snapshot, { registry, expiresAt: Date.now() + CATALOG_SNAPSHOT_TTL_MS })
              if (catalogSnapshots.size > 2) catalogSnapshots.delete(catalogSnapshots.keys().next().value!)
            }
            const start = page * CATALOG_PAGE_SIZE
            await sendCatalog({ ...registry, plugins: registry.plugins.slice(start, start + CATALOG_PAGE_SIZE) }, { snapshot, page, pages })
          } catch (error) {
            // Say what went wrong. The market used to substitute a bundled
            // copy here, so an unreachable registry looked exactly like a
            // reachable one with fewer plugins in it.
            const message = error instanceof Error ? error.message : String(error)
            logEvent('warn', 'registry', `catalog fetch failed: ${message}`)
            sendJson(response, 502, {
              error: message,
              // Which source said what, so the page can name the one to fix.
              ...(error instanceof CatalogLoadError ? { sources: error.sources } : {}),
            })
          }
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      /**
       * The repository behind an installed bundle, for the detail page's
       * "view source" row. Answered per package because the catalog is too
       * large to ship to one page; null when nothing declares a repository.
       */
      path: '/dsh-market/source-repo',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          const name = new URL(request.url ?? '/', 'http://localhost').searchParams.get('name') ?? ''
          const spec = readInstalled(config.profile, activeProfileDir)[name] ?? ''
          const evidence = readInstalledRepoEvidence(config.profile, name, spec, activeProfileDir)
          // Identities only: a `hint` is the checkout's Git origin, which
          // matching uses to disambiguate (#141) and need not be this package's
          // source. `split('#')` drops a monorepo subpath — the link is the repo.
          const repo = evidence.identities[0] ?? null
          // Prefer the spec's own web URL first so exact repo casing is
          // preserved for git specs (`git+https://github.com/Acme/GitWidget.git`);
          // fall back to normalized repo evidence for npm/local packages. The
          // manifest never answers for git specs since a fork keeps declaring upstream (#580).
          const url = sourceWebUrl(spec) ?? (repo === null ? null : `https://github.com/${repo.split('#')[0]}`)
          sendJson(response, 200, { url })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/discovery-compatibility',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        let body: unknown
        try {
          const read = await readAdmittedJsonBody(request, response, { maxBytes: 32 * 1024 })
          if (!read.ok) return
          body = read.value
        } catch (error) {
          sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
          return
        }
        const requested = body !== null && typeof body === 'object' && !Array.isArray(body)
          ? (body as { packages?: unknown }).packages
          : undefined
        if (!Array.isArray(requested) || requested.length > 64
          || !requested.every(name => typeof name === 'string' && NPM_NAME_RE.test(name))) {
          sendJson(response, 400, { error: 'packages must be an array of at most 64 npm package names' })
          return
        }
        const requestedEntries = (body as { entries?: unknown }).entries ?? []
        if (!Array.isArray(requestedEntries) || requestedEntries.length + requested.length > 64
          || !requestedEntries.every(url => typeof url === 'string' && parseSourceUrl(url) !== null)) {
          sendJson(response, 400, { error: 'entries must be GitHub catalog URLs; at most 64 packages and entries per batch' })
          return
        }
        const packages = new Set(requested as string[])
        const urls = new Set(requestedEntries as string[])
        const versions = discoveryHints((body as { versions?: unknown }).versions, packages, isExactReleaseVersion)
        const revisions = discoveryHints((body as { githubRevisions?: unknown }).githubRevisions, urls,
          (hint): hint is string => typeof hint === 'string' && hint.length === 64 && /^[a-f0-9]+$/.test(hint))
        if (versions === null || revisions === null) {
          sendJson(response, 400, { error: 'versions and githubRevisions must match entries in the current batch' })
          return
        }
        try {
          const host = dshHostInfo()
          const hostVersion = host?.version ?? null
          const hostPackages = corePackageNames(host?.directory ?? null)
          const npmRegistry = routesFor(region).npmRegistry
          const githubVerdicts = async (): Promise<Record<string, DiscoveryVerdict>> => {
            if (urls.size === 0) return {}
            const unavailable = deriveHostCompatibility(null, hostVersion, hostPackages)
            const catalog = await loadRegistry().then(discoveryCatalog).catch(() => null)
            if (catalog === null) {
              return Object.fromEntries([...urls].map(url => [url, { ...unavailable, retryAfterMs: DISCOVERY_RETRY_MS }]))
            }
            const results: Record<string, DiscoveryVerdict> = {}
            const fetchEntries: RegistryPlugin[] = []
            for (const url of urls) {
              const match = catalog.revisions.get(url)
              const expected = revisions.get(url)
              if (match === undefined || (expected !== undefined && expected !== match.revision)) {
                results[url] = { ...unavailable, catalogChanged: true }
                continue
              }
              const facts = catalogReleaseManifest(match.entry)
              if (facts === null) fetchEntries.push(match.entry)
              else results[url] = deriveHostCompatibility(facts, hostVersion, hostPackages)
            }
            if (fetchEntries.length === 0) return results
            const factsByUrl = await githubDiscoveryManifests.lookupGitHub(fetchEntries)
            for (const entry of fetchEntries) {
              const facts = factsByUrl[entry.url] ?? null
              results[entry.url] = facts === null ? { ...unavailable,
                retryAfterMs: githubDiscoveryManifests.githubRetryAfterMs(entry) || DISCOVERY_RETRY_MS,
              } : deriveHostCompatibility(facts, hostVersion, hostPackages)
            }
            return results
          }
          const [npmFacts, githubPlugins] = await Promise.all([
            discoveryManifests.lookup([...packages], npmRegistry, { versions }),
            githubVerdicts(),
          ])
          const npmPlugins = Object.fromEntries<DiscoveryVerdict>([...packages].map(name => {
            const facts = npmFacts[name] ?? null
            const verdict = deriveHostCompatibility(facts, hostVersion, hostPackages)
            return [name, facts === null ? { ...verdict,
              retryAfterMs: discoveryManifests.npmRetryAfterMs(name, npmRegistry, versions.get(name)) || DISCOVERY_RETRY_MS,
            } : verdict]
          }))
          sendJson(response, 200, { hostVersion, plugins: { ...npmPlugins, ...githubPlugins } })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/find-compatible',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ npmName?: unknown; upgradeOnly?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          const npmName = typeof body.npmName === 'string' ? body.npmName : ''
          const upgradeOnly = body.upgradeOnly === true
          if (!NPM_NAME_RE.test(npmName)) {
            sendJson(response, 400, { error: 'invalid npm package name' })
            return
          }
          const policy = getPolicy()
          if (policy.allow !== null && policy.allow.length === 0) {
            sendJson(response, 403, { error: '你的组织不允许安装这个插件 / your organization does not allow installing this plugin' })
            return
          }
          if (policy.deny.length > 0 && !entryAllowed({ name: npmName, npm: npmName }, null, policy.deny)) {
            sendJson(response, 403, { error: '你的组织不允许安装这个插件 / your organization does not allow installing this plugin' })
            return
          }
          // Curated-catalog membership is required, not a courtesy: without it
          // this route would be an open "read any packument on npm" proxy for
          // whatever can reach the host, and the market only ever searches for
          // a plugin it is showing the user anyway.
          const registry = await loadRegistry()
          const entry = registry.plugins.find(plugin => plugin.npm === npmName)
          if (entry === undefined) {
            if ((policy.allow !== null || policy.deny.length > 0) && !entryAllowed({ name: npmName, npm: npmName }, policy.allow, policy.deny)) {
              sendJson(response, 403, { error: '你的组织不允许安装这个插件 / your organization does not allow installing this plugin' })
              return
            }
            sendJson(response, 400, { error: 'package is not in the curated registry' })
            return
          }
          if (!entryAllowed(entry, policy.allow, policy.deny)) {
            sendJson(response, 403, { error: '你的组织不允许安装这个插件 / your organization does not allow installing this plugin' })
            return
          }
          const host = dshHostInfo()
          if (host?.version == null) {
            sendJson(response, 200, { compatibleVersion: null, reason: 'host-version-unknown' })
            return
          }
          // An update searches only NEWER releases: the newest compatible one
          // must not be the version already installed, and offering a
          // downgrade as an "update" is how a user ends up with an older
          // plugin than they started with.
          const currentVersion = upgradeOnly ? readInstalledVersion(config.profile, npmName, activeProfileDir) : null
          if (upgradeOnly && currentVersion === null) {
            sendJson(response, 200, { compatibleVersion: null, reason: 'installed-version-unknown' })
            return
          }
          // The update route's own rule (#991): the Desktop moves a stable npm
          // install only to a stable release, so a prerelease found here would
          // be an enabled button that answers 409 (#1161).
          const stableOnly = upgradeOnly && config.desktopHost === true && !SELF_NAMES.has(npmName)
            && isStableReleaseVersion(currentVersion)
          const orgPin = pinnedVersion(npmName, policy) ?? null
          const compatibleVersion = await findCompatibleVersion(
            npmName,
            host.version,
            corePackageNames(host.directory ?? null),
            routesFor(region).npmRegistry,
            undefined,
            currentVersion,
            stableOnly,
            orgPin,
            orgPin,
          )
          // A compatible version is only advice until the release-age gate
          // agrees: the dialog says "update to X", and clicking that used to
          // dead-end on a 409 the log never mentioned. Answer both questions
          // here, where the caller can say "in about N hours" up front.
          // An update on a CLI host has the one-shot release-age bypass (#39)
          // and installs a young release, the same reason checkUpdates holds
          // young releases on the Desktop only: there "held" would disable an
          // Update button that works.
          const ageGated = !upgradeOnly || config.desktopHost === true
          const maturity = compatibleVersion === null || !ageGated
            ? null
            : await readVersionMaturity(npmName, compatibleVersion, config.profile, activeProfileDir)
          logEvent('info', 'find-compatible',
            `${npmName}: host=${host.version}, after=${currentVersion ?? 'none'} → ${compatibleVersion ?? 'none'}`
            + ` (held=${maturity === null ? 'n/a' : String(maturity.held)}, maturity=${maturity?.reason ?? 'n/a'})`)
          sendJson(response, 200, { compatibleVersion, currentVersion, upgradeOnly, maturity })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/installed',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        await dropStaleHotMounts()
        const installed = readInstalled(config.profile, activeProfileDir)
        const repoIdentities: Record<string, string[]> = {}
        const repoHints: Record<string, string[]> = {}
        for (const [name, spec] of Object.entries(installed)) {
          const evidence = readInstalledRepoEvidence(config.profile, name, spec, activeProfileDir)
          if (evidence.identities.length > 0) repoIdentities[name] = evidence.identities
          if (evidence.hints.length > 0) repoHints[name] = evidence.hints
        }
        const present = Object.keys(installed).filter(
          name => readInstalledVersion(config.profile, name, activeProfileDir) !== null,
        )
        // User-patch-layer state (port of dsh-plugin-hub): rows the user
        // patch disables/force-enables, plus per-package flags so the UI can
        // show toggles made OUTSIDE the market (hand-edited cordis.patch.yml,
        // the dsh CLI) that state.json never sees.
        const patch = readUserPatchState(userPatchPath, bootReplayDeferred || pendingBootDisables !== undefined
          ? rowId => composedRowName(host, rowId)
          : undefined)
        const patchFlags = packagePatchFlags(host, activeProfileDir, Object.keys(installed), patch)
        const activation: Record<string, ReturnType<typeof verifyActivation> & { hostProvided?: string }> = {}
        const live = liveNames()
        // Read once for the whole list: a per-package answer would re-read
        // every other package's manifest.
        const dependencyOwners = readDependencyOwners(config.profile, Object.keys(installed), activeProfileDir)
        const installedManifests = new Map(Object.keys(installed).map(
          packageName => [packageName, readInstalledManifest(config.profile, packageName, activeProfileDir)] as const,
        ))
        // The host requirement on an installed row must describe the version
        // that is ON DISK. The discovery scan answers for the catalog entry's
        // version, and the catalog is rebuilt daily: a package installed or
        // updated outside the market — the dsh CLI, a pnpm update — can be
        // ahead of it, so its card was judged, and could be flagged red,
        // against a release the profile does not contain (#1406). The
        // manifests read above already carry the declarations, so this is pure
        // arithmetic on data in hand: no registry round trip, no second scan.
        const installedCompatibility: Record<string, HostCompatibility & { version?: string }> = {}
        const hostProvided = await hostProvidedBundles()
        {
          const runtime = dshHostInfo()
          const hostVersion = runtime?.version ?? null
          const hostPackages = corePackageNames(runtime?.directory ?? null)
          for (const [packageName, manifest] of installedManifests) {
            if (manifest === null) continue
            // A stale profile copy of an installation-provided bundle is not
            // what the host runs (#1539), so its old manifest requirements
            // must not flag the running app-bundled version as incompatible.
            if (hostProvided.has(packageName)) continue
            const version = (manifest as { version?: unknown }).version
            installedCompatibility[packageName] = {
              ...deriveHostCompatibility(manifestFacts(manifest), hostVersion, hostPackages),
              // Pair the version with the verdict from the same manifest read.
              ...(typeof version === 'string' && version.trim() !== '' ? { version } : {}),
            }
          }
        }
        // Display-only fallback for packages absent from the catalog (#1147).
        // Reuse these manifests; never use their metadata to infer a source.
        const descriptions: Record<string, string> = {}
        for (const [name, manifest] of installedManifests) {
          const description = typeof manifest === 'object' && manifest !== null
            ? (manifest as { description?: unknown }).description
            : undefined
          if (typeof description === 'string' && description.trim() !== '') descriptions[name] = description.trim()
        }
        const declaresDshSurface = (packageName: string): boolean => {
          const manifest = installedManifests.get(packageName)
          if (typeof manifest !== 'object' || manifest === null) return false
          const dsh = (manifest as { dsh?: unknown }).dsh
          // dsh.freeSearch / dsh.freeResearch are discovery markers for
          // dsh-free-search, not a DSH plugin surface (#1526): the extension is
          // imported by that tool from node_modules and never sees the loader.
          return dsh !== undefined && !isFreeSearchExtensionDsh(dsh)
        }
        // A package that declares a bundle but is not in dsh.profile.bundles
        // is not composed at boot: DSH's own plugin page turns a package off
        // by removing it from that list, and nothing the market recorded
        // says so (#696). Reported as off, unless it is live right now — a
        // hot mount from this session still runs until the next restart.
        const unbundled = unbundledPackages(Object.keys(installed), installedManifests, live)
        // Where the bundles the HOST ships mount a package by name.
        // pnpm's auto-install-peers writes a plugin's host peers into the
        // profile as dependencies — every plugin with a
        // `@deepseek-ai/dsh-client-*` peer pulls those in — and the bundles the
        // host ships mount the very same packages under row ids of their own
        // (#1367). Such a package is the bundle layer's, not the user's: a
        // card here offers 停用/卸载 for something the profile does not decide
        // whether to load, and the boot deliberately mounts no client-only
        // shim over it (#1137). Fold it out with the libraries instead.
        //
        // Only the in-box bundles may claim a package: every community bundle
        // mounts ITSELF by name in its own patch, so scanning the whole
        // `dsh.profile.bundles` list would mark each user plugin as provided by
        // itself and fold all of them out of the list. `profileBundleSet` is
        // the second belt for that: a package the user composed as a bundle is
        // never "host provided", whatever a layer's rows say.
        const profileBundles = readProfileBundles(activeProfileDir)
        const profileBundleSet = new Set(profileBundles)
        const hostBundles = profileBundles.filter(bundle => INBOX_BUNDLES.has(bundle))
        const hostBundleOwners = bundleLayerTargetOwners(activeProfileDir, hostBundles)
        // A package those bundles DECLARE rather than mount — `dsh-client-ui-dockkit`
        // is a plain dependency of `@deepseek-ai/dsh-web-app`, so no row names it
        // and the owner map above misses it, leaving a card that reads
        // "installed, not active" for a library the host itself needs (#1367).
        // Same answer, second source: who declares it.
        let freshState: MarketState
        try {
          freshState = syncDisabledAndGroupsFromDisk()
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
          return
        }
        // The deferred boot pass follows official enables asynchronously. Show
        // that same choice in the response that unblocked it, without making
        // the listing wait for loader updates or changing the shared set.
        const listedDisabled = pendingBootDisables === undefined ? disabled : new Set(disabled)
        if (pendingBootDisables !== undefined) {
          for (const name of pendingBootDisables) {
            if (enabledByProfile(name, patchFlags)) listedDisabled.delete(name)
          }
        }
        const hostBundleDependencies = bundleDeclaredDependencyOwners(activeProfileDir, hostBundles)
        for (const name of Object.keys(installed)) {
          const manifest = installedManifests.get(name) as { dsh?: { kind?: unknown; bundle?: unknown; client?: unknown } } | null | undefined
          const result = activationAfterReplace(
            verifyActivation(config.profile, name, live, activeProfileDir,
              listedDisabled.has(name) || patchFlags.disabled.includes(name) || unbundled.includes(name),
              undefined,
              (isDeclaredLibraryDsh(manifest?.dsh) || isFreeSearchExtensionDsh(manifest?.dsh)) && loaderEntryObserved(name),
              loaderNeverStarted(name)),
            replacedWhileLive.has(name),
          )
          // A package with no dsh surface of its own, outside the bundle
          // layer, that another installed package declares, is that package's
          // library rather than a plugin that failed to start (#634). Saying
          // "installed, not active" about a native binding sends the user
          // hunting for a problem that is not there.
          //
          // The dsh surface is what keeps a real plugin out of this: `inert`
          // also covers a plugin that simply is not wired into the running
          // composition, and one plugin depending on another is ordinary.
          const owner = dependencyOwners[name] ?? hostBundleDependencies.get(name)
          activation[name] = result.state === 'inert'
            && owner !== undefined && !declaresDshSurface(name)
            ? { ...result, dependencyOf: owner }
            : result
          // Named separately from `dependencyOf` (#634): that one answers "a
          // plugin here pulled this in", this one "the bundle layer mounts it
          // under a row id of its own". Both fold out of the card list, but a
          // live bundle-mounted package is not a library and must not borrow
          // the library's wording.
          const hostBundle = profileBundleSet.has(name) ? undefined : hostBundleOwners.get(name)
          if (hostBundle !== undefined && activation[name].dependencyOf === undefined && !SELF_NAMES.has(name)) {
            activation[name] = { ...activation[name], hostProvided: hostBundle }
          }
        }
        const diagnostics = diagnosePackageManifests([...installedManifests].map(([packageName, manifest]) => ({
          packageName,
          manifest,
        })))
        // #810: a client that reads its config from a name no loader entry
        // answers to reads NOTHING — blank or unwritable settings, and in the
        // reported case a panel stuck on a hardcoded fallback port — with no
        // error anywhere. Judged against everything this profile can be seen
        // to serve: each installed package's own patch rows (read once, for
        // the set AND for the "write this instead" value), the user patch's
        // rows — its inserts, plus the disables and force-enables, which both
        // name existing entry ids — and whatever the loader is running now.
        //
        // The gap: host-layer ids the market never reads a patch for. A plugin
        // reading a HOST entry's config by literal would be flagged wrongly
        // here, where the diagnostics page — which composes the host layers
        // too — can settle that difference.
        const ownEntryIds = new Map(Object.keys(installed).map(
          packageName => [packageName, bundlePatchInsertedIds(join(activeProfileDir, 'node_modules', packageName))] as const,
        ))
        const servedEntryIds = new Set<string>([...patch.inserts, ...patch.disables, ...patch.forced])
        for (const ids of ownEntryIds.values()) for (const id of ids) servedEntryIds.add(id)
        for (const entry of host.loader.entries()) {
          // Same numeric-id trap as `liveNames()` (#1071).
          const id = loaderEntryId(entry)
          if (id === '') continue
          servedEntryIds.add(id)
          const bare = id.split(':').pop()
          if (bare !== undefined) servedEntryIds.add(bare)
        }
        const configNamespaces = findUnservedConfigNamespaces(
          activeProfileDir,
          servedEntryIds,
          name => ownEntryIds.get(name) ?? [],
          activeProfileDir,
        )
        const manifestDeps = readManifestDeps(config.profile, activeProfileDir)
        sendJson(response, 200, {
          profile: config.profile,
          installed,
          descriptions,
          repoIdentities,
          repoHints,
          present,
          activation,
          diagnostics,
          live: listLiveHotMounts(),
          disabled: [...listedDisabled],
          groups,
          groupOrder,
          notes: freshState.notes ?? {},
          // When this market installed/updated each package (#1142). Read
          // from disk like `notes`, not from the boot-time snapshot: an
          // install in this session must show its date on the very refresh
          // that follows it.
          installTimes: freshState.installTimes ?? {},
          favorites: freshState.favorites ?? [],
          blocked: freshState.blocked ?? [],
          updateExempt: freshState.updateExempt ?? [],
          patch: { disables: patch.disables, forced: patch.forced, inserts: patch.inserts },
          patchDisabled: patchFlags.disabled,
          unbundled,
          // Packages the market had to stop declaring (#663). Read from disk
          // like `notes` and `installTimes` so a startup repair that finished
          // in the background (#1417) disappears immediately without waiting
          // for another restart.
          brokenPlugins: freshState.brokenPlugins ?? {},
          patchForced: patchFlags.forced,
          bundles: profileBundles.filter(name => !INBOX_BUNDLES.has(name) && !isDesktopBuiltinPlugin(name, manifestDeps[name])),
          // Only packages with a finding appear, so a healthy profile sends
          // nothing and the row renders nothing.
          configNamespaces: configNamespaces.length > 0 ? configNamespaces : undefined,
          // What each installed row's own manifest declares about this host
          // (#1406). Absent for a package that is not on disk, which is where
          // the row asks the discovery scan instead.
          installedCompatibility,
        })
      },
    }),

    // Pre-upgrade view: recompute Installed compatibility against a chosen
    // DSH version. Pure arithmetic on on-disk manifests (#1451).
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/host-versions',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          sendJson(response, 200, await listHostVersions())
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/installed-compatibility',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          const target = new URL(request.url ?? '/', 'http://localhost').searchParams.get('hostVersion')?.trim() ?? ''
          if (target === '' || !isSemver(target)) {
            sendJson(response, 400, {
              error: 'hostVersion must be an exact DSH release such as 0.3.0 or 0.3.0-rc.4 / hostVersion 必须是精确的 DSH 版本',
            })
            return
          }
          sendJson(response, 200, await previewInstalledAgainstHost(
            config.profile,
            activeProfileDir,
            target,
            discoveryManifests,
            config.desktopHost === true,
          ))
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/check',
      handler: (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          const report = analyzeActiveProfile()
          // #201: attach the #200 directional verdict to every peer row so the
          // diagnostics UI can tier risk / warning / info without recomputing
          // (the client cannot see peerDependenciesMeta on disk).
          for (const row of report.peerMismatches) {
            row.verdict = row.satisfied === false
              // `optional` is absent rather than false on a row the plugin
              // did not mark (#275), and absent means not optional.
              ? classifyPeer(row.plugin, row.name, row.range, row.resolved, row.optional === true)
              : { kind: 'none' }
          }
          // #810: a client that reads its config from a name no loader entry
          // answers to. Attached here rather than computed inside
          // `analyzeProfile` because that function is documented as safe on
          // every market open and this reads one bundle per installed plugin —
          // the diagnostics page is a page the user opened on purpose.
          //
          // Judged against the COMPOSITION's ids, not the package's own: a
          // package may mount another one (carrier form), and judging by own
          // ids would flag it.
          const served = new Set(report.rows.map(row => row.id))
          sendJson(response, 200, {
            ...report,
            configNamespaces: findUnservedConfigNamespaces(
              activeProfileDir,
              served,
              name => report.rows.filter(row => row.layer === name).map(row => row.id),
              activeProfileDir,
            ),
            sponsorsStatus: getSponsorsDiagnosticsStatus({ version: marketVersion() }),
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    // Issue #98 phase 2: reorder the community bundles. Official bundles are
    // fixed; the candidate is trial-validated (dry-run composition replay)
    // before the manifest is written — a broken order is refused and the
    // profile is never touched.
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/bundle-order',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        // Mutex with pnpm operations AND other direct writes (issue #98
        // analysis): reordering writes package.json directly; racing an
        // install/update/uninstall — or another direct write — would
        // corrupt the manifest (backup restore uses the same guard). The
        // lock is taken BEFORE the body is read so a slow/pending request
        // cannot interleave with another write either.
        // #125 hardening (lesson from #122: a bad order write can stop DSH
        // from starting): keep a pre-write profile backup and restore it
        // automatically if the write throws mid-flight, and persist a profile
        // snapshot before the write (issue #126) so the change is recoverable
        // from the snapshots tab — the backup is the immediate rollback net.
        let backup: ProfileBackup | null = null
        try {
          await withMutationLock(response, 'write', async () => {
            const read = await readAdmittedJsonBody<{ order?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            if (body === null || typeof body !== 'object') {
              sendJson(response, 400, { error: 'JSON body is required / 需要 JSON body' })
              return
            }
            if (!Array.isArray(body.order) || !body.order.every(item => typeof item === 'string')) {
              sendJson(response, 400, { error: 'order must be an array of bundle names / order 必须是 bundle 名称数组' })
              return
            }
            const order = body.order as string[]
              // Before/after rules (issue #98 phase 2): the merged stack must
              // satisfy every rule the bundles declare. Enforced BEFORE the
              // trial/write so a rule-breaking order is refused outright.
              const stack = readBundleStack(activeProfileDir, config.dshInstallDir)
              const merged = mergeOrder(stack.bundles, order, config.dshInstallDir)
              if (merged.ok) {
                const conflicts = validateOrder(merged.bundles, readBundleRules(activeProfileDir, config.dshInstallDir))
                if (conflicts.length > 0) {
                  logEvent('warn', 'bundle-order', `rejected by before/after rules: ${conflicts.map(c => c.reason).join('; ')}`)
                  sendJson(response, 422, {
                    error: 'the order violates declared before/after rules / 该顺序违反了插件声明的 before/after 规则',
                    conflicts,
                  })
                  return
                }
              }
              const trial = trialValidate(activeProfileDir, order, hostAnchorOption)
              if (!trial.ok) {
                const first = trial.errors[0]
                logEvent('warn', 'bundle-order', `rejected by trial validation: ${first?.message ?? 'unknown'}`)
                sendJson(response, 422, {
                  error: `trial validation failed — ${first?.message ?? 'this order would not boot'} / 试启动校验失败：${first?.message ?? '该顺序无法启动'}`,
                  trial: { errors: trial.errors, warnings: trial.warnings, diff: trial.diff },
                })
                return
              }
              backup = createProfileBackup(config.profile, activeProfileDir)
              // yzke review point 4 (issue #126): persist a profile snapshot BEFORE
              // the write (subject to the maxSnapshots quota), so the change is
              // recoverable from the snapshots tab; the in-process backup above
              // stays as the immediate rollback net (double protection).
              const captured = createProfileSnapshot(activeProfileDir, maxSnapshots)
              if (!captured.ok) {
                sendJson(response, 400, { error: captured.error })
                return
              }
              const snapshot = captured.snapshot
              pendingRollbacks.clear()
              const applied = applyBundleOrder(activeProfileDir, order, config.dshInstallDir)
              if (!applied.ok) {
                sendJson(response, 400, { error: applied.error })
                return
              }
              invalidateUpdates()
              logEvent('info', 'bundle-order', `applied new community order (snapshot ${snapshot.id})`)
              sendJson(response, 200, { ok: true, bundles: applied.bundles, snapshot: snapshot.id })
          })
        } catch (error) {
          // The write threw mid-flight: restore the pre-write profile so a
          // broken manifest can never stop DSH from starting (issue #125,
          // lesson from #122). Best-effort — a failing restore must not mask
          // the original error.
          if (backup !== null) {
            try {
              restoreProfileBackup(config.profile, backup, activeProfileDir)
              logEvent('error', 'bundle-order', `write failed — profile restored from pre-write backup: ${error instanceof Error ? error.message : String(error)}`)
            } catch {
              logEvent('error', 'bundle-order', 'write failed AND automatic rollback failed')
            }
          }
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    // Issue #98 phase 3: named plugin presets (bundle order + disable list).
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/presets',
      handler: async (request, response) => {
        if (request.method === 'GET') {
          sendJson(response, 200, { presets: listPresets(activeProfileDir) })
          return
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          // save carries the FULL community order + disabled list, which can
          // exceed the 4KiB default (CJK names are 3 bytes/char).
          const read = await readAdmittedJsonBody<{ action?: unknown; name?: unknown; bundleOrder?: unknown; disabled?: unknown } | null>(request, response, { maxBytes: 256 * 1024 })
          if (!read.ok) return
          const body = read.value
          if (body === null || typeof body !== 'object') {
            sendJson(response, 400, { error: 'JSON body is required / 需要 JSON body' })
            return
          }
          const name = body.name
          // Preview is a pure read; save/apply/delete write presets.json,
          // package.json and state.json, so they take the direct-write lock —
          // a concurrent pnpm run or another direct write must not interleave
          // (issue #98 analysis: write-route mutual exclusion).
          if (body.action === 'preview') {
            const previewed = previewPreset(activeProfileDir, name, config.dshInstallDir)
            sendJson(response, previewed.ok ? 200 : 422, previewed)
            return
          }
          await withMutationLock(response, 'write', async () => {
            switch (body.action) {
              case 'save': {
                const saved = savePreset(activeProfileDir, name, body.bundleOrder, body.disabled, config.dshInstallDir)
                sendJson(response, saved.ok ? 200 : 400, saved)
                return
              }
              case 'apply': {
                pendingRollbacks.clear()
                const applied = applyPreset(activeProfileDir, name, maxSnapshots, config.dshInstallDir)
                if (applied.ok) {
                  invalidateUpdates()
                  refreshMarketState()
                }
                sendJson(response, applied.ok ? 200 : 422, applied)
                return
              }
              case 'delete': {
                const deleted = deletePreset(activeProfileDir, name)
                sendJson(response, deleted.ok ? 200 : 400, deleted)
                return
              }
              default:
                sendJson(response, 400, { error: 'action must be save | preview | apply | delete / action 必须是 save | preview | apply | delete' })
            }
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    // Issue #98 phase 3 (#19): profile snapshots — list, create, restore.
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/snapshots',
      handler: async (request, response) => {
        if (request.method === 'GET') {
          sendJson(response, 200, { snapshots: listSnapshots(activeProfileDir) })
          return
        }
        if (request.method === 'POST') {
          if (!sameOrigin(request)) {
            sendJson(response, 403, { error: 'untrusted origin' })
            return
          }
          try {
            await withMutationLock(response, 'write', async () => {
              const captured = createProfileSnapshot(activeProfileDir, maxSnapshots)
              if (captured.ok) sendJson(response, 200, { ok: true, snapshot: captured.snapshot })
              else sendJson(response, 400, captured)
            })
          } catch (error) {
            sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        response.writeHead(405, { allow: 'GET, POST' })
        response.end()
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/restore-snapshot',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationLock(response, 'write', async () => {
            const read = await readAdmittedJsonBody<{ snapshot?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            if (body === null || typeof body !== 'object' || typeof body.snapshot !== 'string' || body.snapshot === '') {
              sendJson(response, 400, { error: 'snapshot id is required / 需要快照 id' })
              return
            }
            pendingRollbacks.clear()
            const restored = restoreSnapshot(activeProfileDir, body.snapshot)
            if (restored.ok) {
              invalidateUpdates()
              refreshMarketState()
            }
            sendJson(response, restored.ok ? 200 : 400, restored)
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    // #875: DSH's own fatal recovery replaces the profile patch with a stub
    // and renames the user's file to a `.bak-<epoch ms>` sibling, then boots
    // normally — so the loss is silent by construction. This is the read half
    // of the way back: what the patch looks like now, and what the backups
    // beside it still hold.
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/host-recovery',
      handler: (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        sendJson(response, 200, readHostRecoveryView(userPatchPath))
      },
    }),

    // The write half: put one backup back in place of the stub. Same mutation
    // lock as every other direct write (a pnpm operation in flight would be
    // reading the same file), same origin check, and the profile snapshot is
    // taken inside the restore itself so the two can never come apart.
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/host-recovery/restore',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationLock(response, 'write', async () => {
            const read = await readAdmittedJsonBody<{ name?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            if (body === null || typeof body !== 'object' || typeof body.name !== 'string' || body.name === '') {
              sendJson(response, 400, { error: 'backup name is required / 需要备份文件名' })
              return
            }
            const restored = restoreHostRecoveryBackup(userPatchPath, activeProfileDir, body.name, maxSnapshots)
            if (restored.ok) {
              // The patch is what the loader composes from: the rows take
              // effect the way any other patch write does.
              invalidateUpdates()
              refreshMarketState()
            }
            sendJson(response, restored.ok ? 200 : 400, restored)
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    // Issue #98 supplement: delete one snapshot (the cap also prunes old ones
    // automatically, but the user may want to drop a specific snapshot).
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/delete-snapshot',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationLock(response, 'write', async () => {
            const read = await readAdmittedJsonBody<{ snapshot?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            if (body === null || typeof body !== 'object' || typeof body.snapshot !== 'string' || body.snapshot === '') {
              sendJson(response, 400, { error: 'snapshot id is required / 需要快照 id' })
              return
            }
            // deleteSnapshot refuses traversal-shaped ids before touching the
            // filesystem (same discipline as restore); a false result means the
            // id is malformed or no such snapshot exists.
            const deleted = deleteSnapshot(activeProfileDir, body.snapshot)
            if (!deleted) {
              sendJson(response, 400, { ok: false, error: 'snapshot not found / 快照不存在' })
              return
            }
            logEvent('info', 'snapshot', `deleted ${body.snapshot}`)
            sendJson(response, 200, { ok: true, snapshot: body.snapshot })
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/use-skin',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ name?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          const name = typeof body.name === 'string' ? body.name : ''
          const installed = readInstalled(config.profile, activeProfileDir)
          const themeNames = await themes.installedThemeNames()
          if (disposed) return sendInterruptedSwitch(response)
          if (installed[name] === undefined || !themeNames.has(name)) {
            sendJson(response, 400, { error: 'not an installed theme' })
            return
          }
          // A theme switch writes the whole disable list. If it recovers
          // the boot read, finish the switch before replaying other packages.
          const activate = () => {
            if (disposed) return
            ensureMarketState()
            pendingRollbacks.clear()
            return themes.activateTheme(name)
          }
          const result = stateUnavailable || pendingBootDisables !== undefined
            ? await withMutationQueued(activate)
            : await activate()
          if (!result || disposed) return sendInterruptedSwitch(response)
          const { ok: activated, reason } = result
          logEvent(activated ? 'info' : 'error', 'use-skin', `${name}: ${activated ? 'active' : 'failed'}`)
          sendJson(response, activated ? 200 : 502, {
            ok: activated, live: listLiveHotMounts(), ...(reason === undefined ? {} : { error: reason }),
          })
        } catch (error) {
          if (error instanceof ThemeActivationInterrupted) return sendInterruptedSwitch(response)
          const message = error instanceof Error ? error.message : String(error)
          logEvent('error', 'use-skin', `route error: ${routeErrorLogDetail(error)}`)
          sendJson(response, 500, { error: message })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/toggle',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationLock(response, 'write', async () => {
            const read = await readAdmittedJsonBody<{ name?: unknown; enabled?: unknown }>(request, response)
            if (!read.ok) return
            const body = read.value
            const name = typeof body.name === 'string' ? body.name : ''
            const enabled = body.enabled === true
            if (name === 'dsh-market' || name === 'dshmarket') {
              sendJson(response, 400, { error: 'the market cannot be disabled from its own page; use the dsh CLI' })
              return
            }
            if (readInstalled(config.profile, activeProfileDir)[name] === undefined) {
              sendJson(response, 400, { error: 'plugin is not installed' })
              return
            }
            if (isNonToggleableLibrary(name)) {
              sendJson(response, 400, { error: '这是供插件使用的依赖库，无需启用或停用 / this library is for plugins to use; it has no on/off switch' })
              return
            }
          // Host infrastructure (port of dsh-plugin-hub): switching off the
          // timer/hmr/webserver/storage chain would break the very HMR the
          // patch layer relies on, so those rows refuse to toggle.
          if (isProtectedModule(name)) {
            sendJson(response, 403, {
              error: `${name} 属于宿主基础设施,禁止开关(会破坏热加载/传输/存储链) / ${name} is host infrastructure and cannot be toggled (it would break the hot-reload/transport/storage chain)`,
            })
            return
          }
          // #757: enabling a plugin the host's boot gate would skip anyway
          // would replay the bug — the toggle flips, the hot mount fails, and
          // the card reads "enabled, restart to apply" forever because no
          // restart can ever load it. Refuse up front and say what to do.
          // Client-only plugins never touch the host process, so the cap
          // cannot bite them (#758 review).
          if (enabled) {
            const gate = hasHostHalf(config.profile, name, activeProfileDir)
              ? hostPeerGate(activeProfileDir, name, defaultHostRuntimeFacts(activeProfileDir))
              : null
            if (gate !== null) {
              const remedy = peerGateRemedy(gate)
              sendJson(response, 409, {
                error: `${name} 新版要求宿主 ${gate.range},当前运行 ${gate.runtimeVersion},开了也不会生效;${remedy.zh} / ${name} needs host ${gate.range} but this host runs ${gate.runtimeVersion} — enabling it now would not take effect; ${remedy.en}`,
                incompatible: true,
              })
              return
            }
          }
          syncDisabledAndGroupsFromDisk()
          pendingRollbacks.clear()
          let themeFailure: string | undefined
          const isTheme = enabled && (await themes.installedThemeNames()).has(name)
          if (enabled && disposed) return sendInterruptedSwitch(response)
          const layers = isTheme
            // Theme exclusivity stays a Themes-page concern: enabling a theme
            // deactivates the previously active one, so only the last-enabled
            // theme is live (same semantics as use-skin).
            ? await switchPluginLayers(name, enabled, async (keepOff) => {
              const { ok, reason } = await themes.activateTheme(name, keepOff)
              themeFailure = reason
              return { ok, reason: reason ?? (ok ? undefined : 'theme activation failed — restart required / 主题启用失败，需要重启') }
            })
            : await switchPluginLayers(name, enabled)
          const { ok, reason } = layers
          const { patchRows, patchWrite, carrierRows, isCarrier, bundleSwitch } = layers
          // Activation reads the post-write truth: the switch state OR the
          // patch layer, so a disabled plugin never reports "restart to
          // apply".
          const patchNow = readUserPatchState(userPatchPath, id => composedRowName(host, id))
          const offNow = disabled.has(name) || packagePatchFlags(host, activeProfileDir, [name], patchNow).disabled.includes(name)
          // When the live composition does not match the requested state
          // (enable failed to hot-mount / disable left the fiber up), the
          // change lands on the next boot via the patch layer + state.json —
          // the client reuses the market's pending-restart banner for it.
          const liveNow = liveNames()
          const liveAfter = liveNow.has(name)
          // A carrier toggle moves the bundle in/out of dsh.profile.bundles,
          // which only takes effect on the next composition — always a restart.
          // Non-carrier plugins keep the live-mount based decision.
          // A plugin replaced on disk while its host half was running is
          // still serving the module this process imported, whatever the
          // loader's inventory says — re-enabling it re-creates the fiber
          // around the cached old build (#685, measured end to end with a
          // module-scope version marker). Enabling cannot make it current;
          // only a restart can.
          const staleModule = enabled && replacedWhileLive.has(name)
          const observed = activationAfterReplace(
            verifyActivation(config.profile, name, liveNow, activeProfileDir, offNow, undefined, loaderEntryObserved(name)),
            replacedWhileLive.has(name),
          )
          const reported = themeFailure !== undefined
            ? { ...observed, state: 'failed' as const, hot: false, reasons: [themeFailure] }
            : layers.replayPending === true && observed.state === 'live'
              ? { ...observed, state: 'restart' as const, hot: false, reasons: reason === undefined ? observed.reasons : [reason] }
              : observed
          const restart = !layers.unchanged && !(enabled && reported.state === 'failed')
            && (isCarrier || staleModule || layers.replayPending === true || (enabled ? !liveAfter : liveAfter))
          // A client-part plugin's UI is in the page already — toggling it
          // needs a browser refresh to show the change (same signal the
          // install flow uses for the hot banner).
          const refresh = !layers.unchanged && packageHasClientPart(activeProfileDir, name)
            sendJson(response, ok ? 200 : 502, {
              ok,
              name,
              enabled,
              disabled: [...disabled],
              live: listLiveHotMounts(),
              // The same verdict the listing gives (#685): the reply used the
              // loader inventory alone and said `live` for a plugin serving
              // its old build, while a refresh of the listing — which applies
              // activationAfterReplace — said `restart`. One moment, one story.
              activation: { [name]: reported },
              reason,
              patchRows,
              patchWrite: patchWrite ?? { ok: true, reason: null },
              carrier: carrierRows,
              bundleSwitch,
              restart,
              refresh,
            })
          })
        } catch (error) {
          if (error instanceof ThemeActivationInterrupted) return sendInterruptedSwitch(response)
          const message = error instanceof Error ? error.message : String(error)
          logEvent('error', 'toggle', `route error: ${routeErrorLogDetail(error)}`)
          sendJson(response, 500, { error: message })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/note',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationLock(response, 'write', async () => {
            const read = await readAdmittedJsonBody<{ name?: unknown; text?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            const name = typeof body?.name === 'string' ? body.name : ''
            if (name === '') {
              sendJson(response, 400, { error: 'name is required / 需要 name' })
              return
            }
            const state = readStateForChange()
            const notes = { ...state.notes }
            const text = typeof body?.text === 'string' ? body.text.trim().slice(0, MAX_NOTE) : ''
            // Empty clears rather than storing a blank: a row must not claim
            // to carry a note the user just erased.
            if (text === '') delete notes[name]
            else notes[name] = text
            writeMarketState(activeProfileDir, { ...state, notes })
            refreshMarketState()
            sendJson(response, 200, { ok: true, notes })
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    /**
     * The catalogs list in Settings: what is configured and how each source
     * answered the last read. Never carries a header, a token or a query string.
     */
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/catalogs',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          const config = catalogConfig()
          let sources: SourceInfo[] = []
          if (config.active) {
            // Reading also refreshes each source's status; a total failure
            // still carries the per-source answers.
            sources = await loadRegistry().then(registry => registry.sources ?? [], (error: unknown) => (error instanceof CatalogLoadError ? error.sources : []))
          }
          sendJson(response, 200, {
            sources,
            publicCatalog: { enabled: config.publicEnabled, locked: config.policy.publicCatalog === false },
            userCatalogsAllowed: config.policy.userCatalogs,
            limit: MAX_USER_CATALOGS,
            problems: config.policy.problems,
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    /**
     * Add a catalog of the user's own: one URL or absolute file path, read
     * once to prove it is a catalog, then saved. Refused wholesale while the
     * organization's policy says users may not add catalogs.
     */
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/catalogs/add',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationQueued(async () => {
            if (!getPolicy().userCatalogs) {
              sendJson(response, 403, { ok: false, code: 'locked', error: '你的组织不允许添加目录 / your organization does not allow adding catalogs' })
              return
            }
            const read = await readAdmittedJsonBody<{ source?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            const parsed = parseCatalogInput(typeof body?.source === 'string' ? body.source : '')
            if ('error' in parsed) {
              sendJson(response, 400, { ok: false, code: parsed.error, error: `invalid catalog address (${parsed.error}) / 目录地址不对` })
              return
            }
            const isLocal = trustedLocalFolderRequest(request)
            if (parsed.file !== undefined && !isLocal) {
              sendJson(response, 403, { ok: false, code: 'local-only', error: 'local catalog files are limited to same-origin local requests / 本地目录文件仅限本机同源页面添加' })
              return
            }
            const state = readStateForChange()
            const saved = [...(state.userCatalogs ?? [])]
            const id = userCatalogId(parsed)
            if (saved.some(entry => entry.id === id) || catalogConfig().extras.some(source => source.id === id)) {
              sendJson(response, 409, { ok: false, code: 'duplicate', error: 'this catalog is already added / 这个目录已经添加过了' })
              return
            }
            if (saved.length >= MAX_USER_CATALOGS) {
              sendJson(response, 400, { ok: false, code: 'limit', limit: MAX_USER_CATALOGS, error: `at most ${String(MAX_USER_CATALOGS)} catalogs / 最多添加 ${String(MAX_USER_CATALOGS)} 个目录` })
              return
            }
            // Read it once before keeping it: what is saved is known to work.
            const probe = await probeCatalog(parsed, process.env, { remoteRequest: !isLocal })
            if (probe.registry === null) {
              if (!isLocal) {
                const blocked = probe.info.error?.detail === 'blocked address'
                sendJson(response, blocked ? 403 : 400, {
                  ok: false,
                  code: blocked ? 'blocked' : 'unreadable',
                  error: blocked
                    ? 'this catalog address is not allowed from a remote host / 远程访问不允许添加此目录地址'
                    : 'could not read the catalog / 读不了这个目录',
                })
                return
              }
              sendJson(response, 400, { ok: false, code: 'unreadable', source: probe.info.error, error: `could not read the catalog (${probe.info.error?.code ?? 'unknown'}) / 读不了这个目录` })
              return
            }
            writeMarketState(activeProfileDir, { ...readStateForChange(), userCatalogs: [...saved, { id, ...parsed }] })
            refreshMarketState()
            forgetCatalog()
            invalidateUpdates()
            logEvent('info', 'catalog', `added catalog ${id} (${probe.info.where}), ${String(probe.info.count)} plugins`)
            sendJson(response, 200, { ok: true, id, count: probe.info.count, label: probe.info.label })
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    /**
     * Import an offline bundle: the request body IS the archive. It is
     * unpacked under the market's own directory with strict rules (see
     * offline.ts), read once as a catalog, and only then saved as one of the
     * user's catalogs.
     */
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/offline/import',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationQueued(async () => {
            if (!getPolicy().userCatalogs) {
              sendJson(response, 403, { ok: false, code: 'locked', error: '你的组织不允许添加目录 / your organization does not allow adding catalogs' })
              return
            }
            let archive: Buffer
            try {
              const read = await readAdmittedRawBody(request, response, MAX_BUNDLE_BYTES, {
                stallTimeoutMs: DEFAULT_BODY_STALL_TIMEOUT_MS,
                totalTimeoutMs: LARGE_BODY_TOTAL_TIMEOUT_MS,
              })
              if (!read.ok) return
              archive = read.value
            } catch (error) {
              if (error instanceof RequestBodyTooLargeError) {
                sendJson(response, 413, { ok: false, code: 'too-big', error: 'the bundle is too large / 离线包太大' }, { connection: 'close' })
                return
              }
              sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : 'failed to read bundle' })
              return
            }
            let extracted: ExtractedBundle
            try {
              extracted = extractBundle(archive)
            } catch (error) {
              const refused = error instanceof BundleError ? error : null
              logEvent('warn', 'offline', `bundle refused: ${refused === null ? String(error) : `${refused.code} ${refused.detail}`}`)
              sendJson(response, 400, { ok: false, code: refused?.code ?? 'not-archive', detail: refused?.detail ?? '', error: 'not a usable offline bundle / 这不是可用的离线包' })
              return
            }
            const entry = { file: extracted.catalogFile }
            const probe = await probeCatalog(entry)
            if (probe.registry === null) {
              rmSync(extracted.dir, { recursive: true, force: true })
              sendJson(response, 400, { ok: false, code: 'unreadable', source: probe.info.error, error: 'the bundle has no readable catalog / 离线包里的目录读不了' })
              return
            }
            const state = readStateForChange()
            const id = userCatalogId(entry)
            // A newer pack of the same catalog replaces the older import. The id
            // follows the content, so without this the old copy keeps winning
            // ("first source wins") and the new version never shows (#1295).
            // "Same catalog" means an earlier OFFLINE import with the same label.
            const labelKey = JSON.stringify(probe.info.label ?? null)
            const replaced: Array<{ id: string; file: string }> = []
            for (const item of state.userCatalogs ?? []) {
              if (item.id === id || item.file === undefined || !isInsideOfflineRoot(item.file)) continue
              const older = await probeCatalog({ file: item.file })
              if (older.registry !== null && labelKey !== 'null' && JSON.stringify(older.info.label ?? null) === labelKey) {
                replaced.push({ id: item.id, file: item.file })
              }
            }
            const saved = (state.userCatalogs ?? []).filter(item => item.id !== id && !replaced.some(old => old.id === item.id))
            if (saved.length >= MAX_USER_CATALOGS) {
              rmSync(extracted.dir, { recursive: true, force: true })
              sendJson(response, 400, { ok: false, code: 'limit', limit: MAX_USER_CATALOGS, error: `at most ${String(MAX_USER_CATALOGS)} catalogs / 最多添加 ${String(MAX_USER_CATALOGS)} 个目录` })
              return
            }
            writeMarketState(activeProfileDir, { ...state, userCatalogs: [...saved, { id, ...entry }] })
            for (const old of replaced) rmSync(dirname(old.file), { recursive: true, force: true })
            refreshMarketState()
            forgetCatalog()
            invalidateUpdates()
            logEvent('info', 'offline', `imported bundle ${extracted.id}: ${String(probe.info.count)} plugins, ${String(extracted.files)} files${replaced.length > 0 ? `, replaced ${String(replaced.length)} older import(s)` : ''}`)
            sendJson(response, 200, { ok: true, id, count: probe.info.count, label: probe.info.label, replaced: replaced.length })
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/catalogs/remove',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationQueued(async () => {
            const read = await readAdmittedJsonBody<{ id?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            const id = typeof body?.id === 'string' ? body.id : ''
            const state = readStateForChange()
            const saved = state.userCatalogs ?? []
            // A catalog the organization set is not the user's to remove.
            if (!saved.some(entry => entry.id === id)) {
              sendJson(response, 404, { ok: false, error: 'no such catalog / 没有这个目录' })
              return
            }
            const gone = saved.find(entry => entry.id === id)
            writeMarketState(activeProfileDir, { ...state, userCatalogs: saved.filter(entry => entry.id !== id) })
            // An imported bundle is the market's own copy: removing the catalog removes its files.
            if (gone?.file !== undefined && isInsideOfflineRoot(gone.file)) {
              rmSync(dirname(gone.file), { recursive: true, force: true })
            }
            refreshMarketState()
            forgetCatalog()
            invalidateUpdates()
            logEvent('info', 'catalog', `removed catalog ${id}`)
            sendJson(response, 200, { ok: true })
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/favorite',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationQueued(async () => {
            const read = await readAdmittedJsonBody<{ url?: unknown; favorited?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            const url = typeof body?.url === 'string' ? body.url.trim() : ''
            if (url === '' || (!url.startsWith('http://') && !url.startsWith('https://'))) {
              sendJson(response, 400, { error: 'url is required / 需要有效的 http(s) url' })
              return
            }
            const state = readStateForChange()
            const favorites = [...(state.favorites ?? [])]
            const favorited = body?.favorited === true
            if (favorited) {
              if (favorites.includes(url)) {
                sendJson(response, 200, { ok: true, favorites })
                return
              }
              if (favorites.length >= MAX_FAVORITES) {
                sendJson(response, 400, {
                  code: 'FAVORITES_LIMIT_REACHED',
                  limit: MAX_FAVORITES,
                  error: `favorites limit reached (${String(MAX_FAVORITES)}) / 收藏已达上限（${String(MAX_FAVORITES)}）`,
                })
                return
              }
              favorites.push(url)
            } else {
              const index = favorites.indexOf(url)
              if (index !== -1) favorites.splice(index, 1)
            }
            // Re-read immediately before write so a concurrent install cannot
            // leave us holding a stale disabled/groups snapshot (#414).
            const fresh = readStateForChange()
            writeMarketState(activeProfileDir, { ...fresh, favorites })
            refreshMarketState()
            sendJson(response, 200, { ok: true, favorites })
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/block',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationQueued(async () => {
            const read = await readAdmittedJsonBody<{ name?: unknown; blocked?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            const name = typeof body?.name === 'string' ? body.name.trim() : ''
            if (name === '' || name.length > MAX_BLOCKED_NAME) {
              sendJson(response, 400, { error: 'name is required / 需要 name' })
              return
            }
            const state = readStateForChange()
            const blocked = [...(state.blocked ?? [])]
            const wantBlocked = body?.blocked === true
            if (wantBlocked) {
              if (blocked.includes(name)) {
                sendJson(response, 200, { ok: true, blocked })
                return
              }
              if (blocked.length >= MAX_BLOCKED) {
                sendJson(response, 400, {
                  error: `blocked limit reached (${String(MAX_BLOCKED)}) / 屏蔽已达上限（${String(MAX_BLOCKED)}）`,
                })
                return
              }
              blocked.push(name)
            } else {
              const index = blocked.indexOf(name)
              if (index !== -1) blocked.splice(index, 1)
            }
            // Re-read immediately before write so a concurrent install cannot
            // leave us holding a stale disabled/groups snapshot (#414/#657).
            const fresh = readStateForChange()
            writeMarketState(activeProfileDir, { ...fresh, blocked })
            refreshMarketState()
            sendJson(response, 200, { ok: true, blocked })
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    // Share codes carry catalog entry URLs, not install targets. Create only
    // encodes the selection; resolve looks every URL up in the receiver's own
    // registry, so a code can never add a plugin the market does not list.
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/share',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { ok: false, error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ action?: unknown; urls?: unknown; code?: unknown } | null>(
            request, response, { maxBytes: MAX_SHARE_JSON_BYTES },
          )
          if (!read.ok) return
          const body = read.value
          if (body?.action === 'create') {
            if (!Array.isArray(body.urls)) {
              sendJson(response, 400, { ok: false, code: 'share-invalid-list', error: 'urls must be an array' })
              return
            }
            sendJson(response, 200, { ok: true, code: encodeShareCode(body.urls as unknown[]) })
            return
          }
          if (body?.action === 'resolve') {
            if (typeof body.code !== 'string') {
              sendJson(response, 400, { ok: false, code: 'share-missing', error: 'paste a share code first' })
              return
            }
            const urls = decodeShareCode(body.code)
            const registry = await loadRegistry()
            const byUrl = new Map(registry.plugins.map(plugin => [plugin.url, plugin]))
            const plugins = urls.flatMap(url => {
              const plugin = byUrl.get(url)
              return plugin === undefined ? [] : [plugin]
            })
            sendJson(response, 200, {
              ok: true, plugins, total: urls.length, missing: urls.length - plugins.length,
            })
            return
          }
          sendJson(response, 400, { ok: false, code: 'share-invalid-action', error: 'action must be create or resolve' })
        } catch (error) {
          if (error instanceof ShareCodeError) {
            sendJson(response, 400, { ok: false, code: error.code, error: error.message })
            return
          }
          sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/update-exempt',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationQueued(async () => {
            const read = await readAdmittedJsonBody<{ name?: unknown; exempt?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            const name = typeof body?.name === 'string' ? body.name.trim() : ''
            if (name === '' || name.length > MAX_BLOCKED_NAME) {
              sendJson(response, 400, { error: 'name is required / 需要 name' })
              return
            }
            const state = readStateForChange()
            const updateExempt = [...(state.updateExempt ?? [])]
            const wantExempt = body?.exempt === true
            if (wantExempt) {
              if (updateExempt.includes(name)) {
                sendJson(response, 200, { ok: true, updateExempt })
                return
              }
              if (updateExempt.length >= MAX_UPDATE_EXEMPT) {
                sendJson(response, 400, {
                  error: `update reminder list limit reached (${String(MAX_UPDATE_EXEMPT)}) / 不再提示已达上限（${String(MAX_UPDATE_EXEMPT)}）`,
                })
                return
              }
              updateExempt.push(name)
            } else {
              const index = updateExempt.indexOf(name)
              if (index !== -1) updateExempt.splice(index, 1)
            }
            const fresh = readStateForChange()
            writeMarketState(activeProfileDir, { ...fresh, updateExempt })
            refreshMarketState()
            sendJson(response, 200, { ok: true, updateExempt })
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/dismiss-broken',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationQueued(async () => {
            const read = await readAdmittedJsonBody<{ name?: unknown } | null>(request, response)
            if (!read.ok) return
            const body = read.value
            const name = typeof body?.name === 'string' ? body.name.trim() : ''
            if (name === '' || name.length > MAX_BLOCKED_NAME) {
              sendJson(response, 400, { error: 'name is required / 需要 name' })
              return
            }
            // The user's judgement that they no longer want to be told, not a
            // claim about the plugin: the declaration stays dropped, the
            // directory stays where it is, and nothing here is reinstalled.
            // #763's reporter had no way to make this banner go away at all —
            // the notice is durable by design (it is the only thing left that
            // says why the plugin vanished, #663) and the one action it offered
            // searches a catalog the plugin is no longer in.
            //
            // Re-read immediately before writing, so a concurrent install's
            // `clearBrokenPlugin` cannot be undone by a stale snapshot (#414/#657).
            const fresh = readStateForChange()
            const current = fresh.brokenPlugins ?? {}
            // Nothing to remove: answer with what is there and stop. A second
            // click on the same row, or a client whose view was already out of
            // date, must not rewrite state.json or append a log line claiming
            // the user hid a notice that was not there (#763 review).
            if (current[name] === undefined) {
              sendJson(response, 200, { ok: true, brokenPlugins: current })
              return
            }
            const next = { ...current }
            delete next[name]
            const brokenPlugins = Object.keys(next).length > 0 ? next : undefined
            // Explicitly present even when undefined: `writeMarketState` reads
            // omission as "this caller has nothing to say" and would keep the
            // entry on disk. Clearing the last one has to actually clear it.
            writeMarketState(activeProfileDir, { ...fresh, brokenPlugins })
            refreshMarketState()
            // Says what happened, in the log the reporter already had to export
            // to get an answer. Deliberately not "repaired" / "reinstalled":
            // nothing here fixed anything, and the directory is still there.
            logEvent('info', 'broken-notice-dismissed',
              `${name}: the user hid the removed-declaration notice for it; the profile's declarations and the plugin's directory are untouched, so the next drop of the same failure will write a new record`)
            sendJson(response, 200, { ok: true, brokenPlugins: next })
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/groups',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{
            action?: unknown
            name?: unknown
            newName?: unknown
            direction?: unknown
            members?: unknown
            enabled?: unknown
          }>(request, response)
          if (!read.ok) return
          const body = read.value
          const action = typeof body.action === 'string' ? body.action : ''
          const known = action === 'create' || action === 'rename' || action === 'delete'
            || action === 'move' || action === 'set-members' || action === 'toggle'
          if (!known) {
            sendJson(response, 400, { ok: false, error: 'unknown group action' })
            return
          }
          const applyAction = async () => {
            syncDisabledAndGroupsFromDisk()
            // Only membership and toggle operations need catalog-based theme classification.
            const installedNames = () => new Set(Object.keys(readInstalled(config.profile, activeProfileDir)))
            let ok = true
            let error: string | undefined
            let appliedSome = false
            let restartMembers: string[] = []
            let refreshMembers: string[] = []
            if (action === 'toggle') {
              const installed = installedNames()
              const themeNames = await themes.installedThemeNames()
              if (disposed) return sendInterruptedSwitch(response)
              const name = typeof body.name === 'string' ? body.name : ''
              const enabled = body.enabled === true
              if (groups[name] === undefined) {
                sendJson(response, 400, { ok: false, error: 'group not found / 分组不存在' })
                return
              }
              pendingRollbacks.clear()
              // Batch toggle: on = every installed member enabled, off = every
              // member disabled. Each member keeps its own persisted flag, so
              // later individual toggles still work (the group switch itself is
              // derived state and never stored).
              const failures: string[] = []
              let failureReason: string | undefined
              const replayDeadline = Date.now() + (config.hostReplayWaitMs ?? PROFILE_HMR_REPLAY_WAIT_MS)
              for (const member of groups[name]) {
                if (!installed.has(member)) continue
                if (isNonToggleableLibrary(member)) continue
                let result: LayerSwitch
                if (enabled && themeNames.has(member)) {
                  result = await switchPluginLayers(member, enabled, keepOff => themes.activateTheme(member, keepOff), replayDeadline)
                } else {
                  // The same two durable layers the single switch writes (#696):
                  // which control flipped a plugin must not change what is on disk.
                  result = await switchPluginLayers(member, enabled, undefined, replayDeadline)
                }
                if (disposed) return sendInterruptedSwitch(response)
                if (!result.ok) {
                  failures.push(member)
                  failureReason ??= result.reason
                  continue
                }
                if (result.unchanged) continue
                appliedSome = true
                // Same live-mismatch signal as the single toggle: a member
                // whose fiber did not follow the switch needs a boot.
                const liveAfter = liveNames().has(member)
                if (result.replayPending === true || (enabled ? !liveAfter : liveAfter)) restartMembers.push(member)
                // Client-part members need a page refresh to show the change.
                if (packageHasClientPart(activeProfileDir, member)) refreshMembers.push(member)
              }
              ok = failures.length === 0
              if (!ok) {
                const names = failures.join(', ')
                const [zh, en] = failureReason?.split(' / ', 2) ?? []
                error = '无法' + (enabled ? '启用 ' : '停用 ') + names + '。' + (zh ?? '检查插件设置后重试。')
                  + ' / Could not ' + (enabled ? 'enable ' : 'disable ') + names + '. ' + (en ?? 'Check the plugin settings and retry.')
              }
            } else {
              const state = { groups, groupOrder }
              const result = action === 'create' ? createGroup(state, body.name)
                : action === 'rename' ? renameGroup(state, body.name, body.newName)
                : action === 'delete' ? deleteGroup(state, body.name)
                : action === 'move' ? moveGroup(state, body.name, body.direction)
                : setGroupMembers(state, body.name, body.members, installedNames(), await themes.installedThemeNames())
              ok = result.ok
              error = result.error
            }
            if (ok && action !== 'toggle') writeMarketState(activeProfileDir, { disabled, groups, groupOrder })
            logEvent(ok ? 'info' : 'warn', 'groups',
              `${action}${typeof body.name === 'string' ? ' ' + body.name : ''}${ok ? '' : ` — ${error ?? ''}`}`)
            sendJson(response, ok ? 200 : 400, {
              ok,
              error,
              ...(!ok && appliedSome ? { partial: true } : {}),
              groups,
              groupOrder,
              disabled: [...disabled],
              restartMembers,
              refreshMembers,
            })
          }
          if (action === 'toggle') {
            // Hold the lane before reading state or awaiting theme discovery:
            // an install rollback must not overwrite a concurrent group switch (#1228).
            await withMutationLock(response, 'write', applyAction)
          } else {
            await applyAction()
          }
        } catch (error) {
          if (error instanceof ThemeActivationInterrupted) return sendInterruptedSwitch(response)
          const message = error instanceof Error ? error.message : String(error)
          logEvent('error', 'groups', `route error: ${routeErrorLogDetail(error)}`)
          sendJson(response, 500, { error: message })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/startup-repair/dismiss',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
        if (config.dismissStartupRepair === undefined || config.startupRepair === undefined) {
          return sendJson(response, 404, { error: 'startup repair is unavailable' })
        }
        const read = await readAdmittedJsonBody<{ name?: unknown; repairId?: unknown } | null>(request, response, { invalidAsNull: true })
        if (!read.ok) return
        const body = read.value
        if (typeof body?.name !== 'string' || !NPM_NAME_RE.test(body.name)
          || typeof body.repairId !== 'string' || body.repairId.trim() === '') {
          return sendJson(response, 400, { error: 'a package name and repair ID are required' })
        }
        try {
          config.dismissStartupRepair(body.name, body.repairId)
          sendJson(response, 200, { ok: true, startupRepair: config.startupRepair() })
        } catch {
          sendJson(response, 500, { error: 'could not dismiss the startup repair record' })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/status',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        await dropStaleHotMounts()
        const installed = readInstalled(config.profile, activeProfileDir)
        const statusPolicy = clientPolicy()
        sendJson(response, 200, {
          ...(Object.keys(statusPolicy).length > 0 ? { policy: statusPolicy } : {}),
          active: progress.active,
          target: progress.target,
          seconds: progress.active ? Math.round((Date.now() - progress.startedAt) / 1000) : 0,
          lastLine: progress.lastLine,
          phase: progress.phase,
          done: progress.done,
          total: progress.total,
          currentPackage: progress.currentPackage,
          downloaded: progress.downloaded,
          size: progress.size,
          ndjson: progress.ndjson,
          error: progress.error,
          cancelling: progress.cancelling,
          // The route-level operation flag, NOT progress.active: after pnpm
          // exits, install post-processing (retarget, validation, hot-mount)
          // still holds the operation lock for a moment — the exact window
          // where clicking the restart banner used to bounce off a 409 (#91).
          busy: installing || preflightActive > 0
            // The official Desktop manager runs its own operations (an
            // install, or the repair of one an earlier start interrupted).
            // While it does, every market command is refused with
            // `busy: true` — so the status has to say the same, or the
            // client's queue retries into that refusal every 2s (#1140).
            || commandRuntime?.busy?.() === true,
          // Queue drain signal for the client's install queue: the agent-file
          // guard values are already computed for every status poll, so the
          // client can decide when a queued operation may run without an
          // extra round trip. Absent ([]) means agents are idle.
          runningAgents: runningAgentsForGuard(),
          // Host-owned drain mode (#411). `agentDrain` is per request: a host
          // whose live Agent handles lack the maintenance boundary, or that
          // cannot report Agent creation, must keep the 409 fallback.
          agentDrain: drainCoordinator.support().supported,
          drainActive: drainCoordinator.hasActive(),
          drainOperations: drainCoordinator.list(),
          drainHistory: drainJournal.recent(10),
          startupRepair: config.startupRepair?.(),
          checkoutRecovery,
          pnpm: await commands.probePnpm(),
          boot: BOOT_ID,
          agentGuardAvailable: agentsGuardAvailable(),
          // Shown in the page heading so screenshots carry it (#159).
          version: marketVersion(),
          channel: activeChannel(),
          channels: CHANNELS,
          region,
          regions: REGIONS,
          anonymousCount: readTelemetryState().enabled && getPolicy().telemetry !== false,
          // Set by the organization: shown, not switchable.
          anonymousCountLocked: getPolicy().telemetry === false,
          // The padded/PATH- and CI-safe build environment currently pinned
          // (issue #336): composition plus any card-saved override. The card
          // edits exactly what this reports, so the form never shows a stale
          // idea of what the next install will build under.
          buildEnv: config.buildEnv ?? {},
          // The prefix the BROWSER should put in front of github.com URLs
          // (avatars, README images). Sent resolved rather than derived from
          // `region` on the client, so the routing table has one home and a
          // change to it cannot leave the two halves disagreeing.
          githubProxy: routesFor(region).githubProxy,
          // New clients use per-service candidates. Keep githubProxy above
          // for older bundles that understand only one prefix.
          githubRoutes: routesFor(region).githubRoutes,
          githubProxyCustom: marketState.githubProxy ?? null,
          githubProxyManaged: githubProxyManaged(),
          githubProxyByPolicy: githubProxyByPolicy(),
          // Whether the region was decided by the network check rather than
          // by the user — the card explains a choice it made on their behalf
          // exactly once, so nobody has to wonder why downloads moved.
          regionAuto,
          sidebarEntry: marketState.sidebarEntry !== false,
          // Whether DSH Desktop owns this process (the market cannot restart it).
          desktopHost: config.desktopHost === true,
          restart: restartAllowed(config),
          // Named so the UI can say WHY the button is gone. A blank
          // "no restart button" is the state #229 reported as broken.
          supervisor: detectedSupervisor(),
          debugger: detectedDebugger(),
          // Whether a restart asked for from THIS page could pass the route's
          // fence (#782). Per request, not per config: behind a reverse proxy
          // the POST arrives over the same path as this GET, so it fails for
          // the same reasons — and the banner used to render a button that
          // answered 403 every time, with nothing saying so in advance. It is
          // a prediction: the route still runs the whole fence on the POST.
          // Deliberately NOT folded into `restart`, which is also what the
          // settings page reads and writes back as the user's own choice.
          restartReachable: restartReachableFrom(request),
          // Same door, one notch wider for the desktop proxy (#903): the
          // card hides a remove button that could only ever answer 403.
          selfUninstallReachable: selfUninstallReachableFrom(request),
          selfManaged: !selfBundledByHost() && (installed.dshmarket !== undefined || installed['dsh-market'] !== undefined),
          selfHostBundled: selfBundledByHost(),
          // Whether POST /dsh-market/reload-self can swap a newer build of the
          // market in without restarting DSH. The page that has just loaded a
          // newer client than this server reads it to choose between "reload
          // the market" and "restart DSH".
          selfReload: selfReloadAvailable(),
          // Whether the host took the market's settings namespace (#677).
          // `unsupported-by-host` is 0.1.7 and newer, where settings come from
          // a plugin's Config schema and no third-party namespace is served —
          // which is why the market's plugin-configuration card is absent
          // there. Reported so a bug report can say which host generation it
          // came from instead of leaving the difference invisible.
          settingsNamespace: settingsNamespaceState(),
          installed,
        })
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/logs',
      handler: (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        const version = marketVersion()
        response.writeHead(200, {
          'cache-control': 'no-store',
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': 'attachment; filename="dsh-market-log.txt"',
        })
        // Built here, not in log.ts: this is the composition, and the log
        // module deliberately knows nothing about profiles. Each declared
        // bundle is marked with whether it actually resolves, because an
        // unresolvable one is what stops the next boot (#339, #341) and it
        // is invisible in a manifest listing on its own.
        const snapshot: string[] = []
        try {
          const report = analyzeActiveProfile()
          const installed = readInstalled(config.profile, activeProfileDir)
          snapshot.push(`dependencies (${String(Object.keys(installed).length)}):`)
          for (const [name, spec] of Object.entries(installed)) snapshot.push(`  ${name}: ${spec}`)
          snapshot.push(`bundles (${String(report.bundles.length)}):`)
          for (const layer of report.bundles) {
            const state = layer.directory !== null
          ? 'ok'
          : layer.unresolvedInbox === true
            ? 'supplied by the dsh installation (not locatable from here)'
            : 'NOT RESOLVED — the next start fails here'
        snapshot.push(`  ${layer.name}: ${state}`)
          }
          if (report.summary.errors.length > 0) {
            snapshot.push('errors:')
            for (const line of report.summary.errors) snapshot.push(`  ${line}`)
          }
        } catch (error) {
          snapshot.push(`profile state unavailable: ${error instanceof Error ? error.message : String(error)}`)
        }
        // The host version, and where it was found. Absent until now, and
        // it is the field investigations kept stalling on: #293 spent three
        // rounds before it emerged that the reporter's host was newer than
        // every attempt to reproduce, and a path under Electron's resources
        // is how a Desktop-bundled (possibly older, #139) host announces
        // itself. sanitize() rewrites the home prefix in the value.
        const host = dshHostInfo()
        response.end(exportLogs({
          'dsh-market': version,
          'dsh host': host === null
            ? 'not locatable from this process'
            : `${host.version} (${host.directory})`,
          platform: `${process.platform} ${process.arch}`,
          node: process.version,
          profile: config.profile,
          ...(config.origin === undefined ? {} : {
            'profile source': config.origin.profileSource,
            'launcher profileContext': `at start: ${config.origin.launcherAtStart}; now: ${config.origin.launcherNow()}`,
          }),
        }, snapshot, readPersistentLog(persistentLogFile)))
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/updates',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          const force = (request.url ?? '').includes('force=1')
          const updates = await updateNotifications.check(force)
          sendJson(response, 200, { updates })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    // Read-only notes for the update dialog (#294): release body and/or a
    // commit tail sliced at the installed sha, resolved from the catalog
    // side's daily probe — no GitHub API call is made here, ever. The handler
    // itself does not throw (every failure degrades to `kind: 'none'`), so a
    // dialog that cannot load its data shows a neutral statement rather than
    // an error banner.
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/changelog',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          const name = new URL(request.url ?? '/', 'http://localhost').searchParams.get('name') ?? ''
          if (name === '') {
            sendJson(response, 400, { error: 'name query parameter is required' })
            return
          }
          // The version the Update button installs, when the client knows it
          // (#1193); only exact stable versions or Git SHAs set a boundary.
          const target = new URL(request.url ?? '/', 'http://localhost').searchParams.get('target')
          sendJson(response, 200, await updateNotesFor(config.profile, activeProfileDir, name,
            target !== null && (isStableReleaseVersion(target) || isCommitId(target)) ? target : undefined))
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),


    registerRoute({
      kind: 'exact',
      path: '/dsh-market/migrate-source',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationLock(response, 'install', async () => {
            const read = await readAdmittedJsonBody<{ name?: unknown; kind?: unknown; to?: unknown; confirmAgentsRunning?: unknown }>(request, response)
            if (!read.ok) return
            ensureMarketState()
            const body = read.value
            const name = typeof body.name === 'string' ? body.name : ''
            if (!NPM_NAME_RE.test(name) || INBOX_BUNDLES.has(name)) {
              sendJson(response, 400, { error: 'plugin is not installed' })
              return
            }

            const manifestCapture = captureUpdateManifest()
            if (!manifestCapture.ok) {
              sendJson(response, 500, {
                error: `迁移前无法安全读取 profile package.json，未执行任何修改（${manifestCapture.detail}）。 / The profile package.json could not be captured safely before migration; nothing was changed (${manifestCapture.detail}).`,
              })
              return
            }
            const spec = manifestCapture.snapshot.dependencies[name]
            if (spec === undefined) {
              sendJson(response, 400, { error: 'plugin is not installed' })
              return
            }
            const policy = getPolicy()
            if (policy.allow !== null && policy.allow.length === 0) {
              logEvent('warn', 'source-migration-rejected', `${name}: not allowed by policy`)
              sendJson(response, 403, { error: '你的组织不允许迁移这个插件 / your organization does not allow migrating this plugin' })
              return
            }

            // Two ways in, one transaction out (#1012). The discovered
            // Git -> npm case needs no request body. An npm -> npm rename
            // cannot be discovered (the old spec names only the old package,
            // and the registry answers 404 for it), so the client carries the
            // target from the update failure's own artifact — and it is
            // re-verified against the catalog here rather than trusted: this
            // body is user-reachable, and the transaction runs `add <to>@latest`.
            const kind = body.kind === 'npm-rename' ? 'npm-rename' : 'git-to-npm'
            if (body.kind !== undefined && body.kind !== 'git-to-npm' && body.kind !== 'npm-rename') {
              sendJson(response, 400, {
                error: '迁移请求无法识别，没有做任何改动。 / This migration request could not be recognised; nothing was changed.',
              })
              return
            }
            let targetName: string
            let targetEntry: Pick<RegistryPlugin, 'name' | 'npm'> | null = null
            if (kind === 'npm-rename') {
              const to = typeof body.to === 'string' ? body.to.trim() : ''
              if (!NPM_NAME_RE.test(to) || to === name) {
                sendJson(response, 400, {
                  error: '目标包名无效，或仍是当前包名；未执行迁移。 / The target package name is invalid, or is still the current one; migration was not performed.',
                })
                return
              }
              // A registry dependency is a bare version range (the same shape
              // `isNpmRollbackSource` accepts). Everything else carries a
              // protocol or a path separator — `github:`, `file:`, `link:`,
              // `workspace:`, `catalog:`, `npm:other@1.0.0`, a tarball URL — and
              // replacing one of those with `to@latest` is not a rename (#1012).
              if (!isRegistryRangeSpec(spec)) {
                sendJson(response, 400, {
                  error: '当前安装不是 npm 依赖，不能按包名迁移。 / The current install is not an npm dependency, so it cannot be migrated by package name.',
                })
                return
              }
              // Verified the same way discovery finds it: exactly one catalog
              // entry declares this package as a former name of ITSELF, and
              // the target is the one it publishes under (#1012). A name pair
              // that nobody declares is not a rename, and two declarations are
              // ambiguity — both refuse, because the transaction removes an
              // installed package before this is answered.
              let verified = false
              try {
                const registry = await loadRegistry()
                const declared = findCatalogRename(registry.plugins, name)
                const named = findNpmTargetEntry(registry.plugins, to)
                verified = declared !== null && named !== null
                  && declared.target.toLowerCase() === to.toLowerCase()
                  && declared.entry === named
                if (verified) targetEntry = named
              } catch (error) {
                logEvent('warn', 'source-migration', `${name}: catalog lookup failed — ${error instanceof Error ? error.message : String(error)}`)
              }
              if (!verified) {
                if ((policy.allow !== null || policy.deny.length > 0) && !entryAllowed({ name: to, npm: to }, policy.allow, policy.deny)) {
                  logEvent('warn', 'source-migration-rejected', `${name} -> ${to}: not allowed by policy`)
                  sendJson(response, 403, { error: '你的组织不允许迁移到这个插件 / your organization does not allow migrating to this plugin' })
                  return
                }
                sendJson(response, 400, {
                  error: `目标包名 ${to} 不在市场目录里，或目录没有声明它是「${name}」的新名字；未执行迁移。 / The target ${to} is not in the market catalog, or the catalog does not declare it as the new name of "${name}"; migration was not performed.`,
                })
                return
              }
              targetName = to
            } else {
              let migration: ReturnType<typeof findGitToNpmMigration> = null
              try {
                const registry = await loadRegistry()
                migration = findGitToNpmMigration(registry.plugins, spec)
                if (migration !== null) targetEntry = findNpmTargetEntry(registry.plugins, migration.target)
              } catch (error) {
                logEvent('warn', 'source-migration', `${name}: catalog lookup failed — ${error instanceof Error ? error.message : String(error)}`)
              }
              if (migration === null) {
                sendJson(response, 400, {
                  error: '当前 Git 来源无法唯一核验到一个 npm 包，或包含显式 branch/tag/commit/ref；未执行迁移。 / This Git source cannot be uniquely verified to one npm package, or it carries an explicit branch/tag/commit/ref; migration was not performed.',
                })
                return
              }
              targetName = migration.target
            }
            if (!entryAllowed(targetEntry ?? { name: targetName, npm: targetName }, policy.allow, policy.deny)) {
              logEvent('warn', 'source-migration-rejected', `${name} -> ${targetName}: not allowed by policy`)
              sendJson(response, 403, { error: '你的组织不允许迁移到这个插件 / your organization does not allow migrating to this plugin' })
              return
            }
            // "The previous source" is the Git ref for a discovered migration
            // and the old package for a rename; every rollback sentence below
            // has to name whichever one this run actually restores.
            const restoredZh = kind === 'npm-rename' ? '原来的安装' : '原 Git 来源'
            const restoredEn = kind === 'npm-rename' ? 'the original install' : 'the previous Git source'
            if (targetName !== name && manifestCapture.snapshot.dependencies[targetName] !== undefined) {
              sendJson(response, 409, {
                error: `目标 npm 包 ${targetName} 已经作为独立依赖安装；为避免覆盖现有安装，未执行迁移。 / The target npm package ${targetName} is already installed as a separate dependency; migration was not performed to avoid overwriting it.`,
              })
              return
            }

            const busyAgents = runningAgentsForGuard()
            if (busyAgents.length > 0 && body.confirmAgentsRunning !== true) {
              sendJson(response, 409, {
                error: `有 agent 正在运行（${busyAgents.join(', ')}）。来源迁移会替换插件文件，请等它完成或取消后再迁移。 / ${busyAgents.length === 1 ? 'An agent is running' : 'Agents are running'} (${busyAgents.join(', ')}). Source migration replaces plugin files; wait for the running work to finish (or cancel it) before migrating.`,
                agentsBusy: true,
                runningAgents: busyAgents,
              })
              return
            }

            const lockfileCapture = captureProfileLockfile()
            if (!lockfileCapture.ok) {
              sendJson(response, 500, { error: lockfileCapture.detail })
              return
            }

            const wasLive = verifyActivation(config.profile, name, liveNames(), activeProfileDir, disabled.has(name)).state === 'live'
              && hasHostHalf(config.profile, name, activeProfileDir)
            const oldRows = rowIdsForPackage(host, activeProfileDir, name)
            // Identity evidence for a rename (#1012), read BEFORE the removal:
            // once `remove` runs, the installed old package — and with it the
            // only record of what it registers — is gone.
            const oldInsertIds = kind === 'npm-rename'
              ? shippedInsertedRowIds(join(activeProfileDir, 'node_modules', name))
              : []
            const patchFlags = packagePatchFlags(host, activeProfileDir, [name], readUserPatchState(userPatchPath))
            const wasDisabled = disabled.has(name)
            const manifestBefore = manifestCapture.snapshot
            const lockfileBefore = lockfileCapture.snapshot

            const rollbackMigration = async (): Promise<{ ok: boolean; detail: string | null }> => {
              restoreProfileManifest(config.profile, manifestBefore, activeProfileDir)
              const prepared = restoreProfileLockfile(lockfileBefore)
              if (!prepared.ok) return prepared
              const reinstallArgs = rematerializeArgs(name, manifestBefore.dependencies[name])
              if (reinstallArgs === null) {
                return { ok: false, detail: cannotRematerializeDetail(name, manifestBefore.dependencies[name]) }
              }
              const reinstall = await runPlugin(config.profile, reinstallArgs)
              restoreProfileManifest(config.profile, manifestBefore, activeProfileDir)
              const finalLock = restoreProfileLockfile(lockfileBefore)
              if (!finalLock.ok) return finalLock
              if (reinstall.exitCode !== 0 || reinstall.timedOut || reinstall.cancelled) {
                return { ok: false, detail: failureDetail(reinstall) }
              }
              return hasLoadableEntry(activeProfileDir, name)
                ? { ok: true, detail: null }
                : { ok: false, detail: `${restoredEn} was restored without a loadable entry` }
            }

            // `noteZh`/`noteEn` carry the "what you can do next" sentence, and
            // only the branch that actually restored the old install may say
            // it: after a failed rollback there is nothing to reassure the
            // user with, so the note is dropped rather than contradicting the
            // "could not be verified" fallout.
            const failWithRollback = async (
              detail: string,
              extra: Record<string, unknown> = {},
              status = 500,
              noteZh = '',
              noteEn = '',
            ): Promise<void> => {
              const rollback = await rollbackMigration()
              logEvent(
                rollback.ok ? 'warn' : 'error',
                'source-migration',
                `${name}: migration failed — ${detail}; ${rollback.ok ? `${restoredEn} restored` : `rollback failed: ${rollback.detail ?? 'unknown'}`}`,
              )
              // A 409 whose rollback failed is not a conflict the user can walk
              // away from — the install itself is now unverified — so the
              // status follows the rollback, not the reason we got here.
              sendJson(response, rollback.ok ? status : 500, {
                ok: false,
                error: rollback.ok
                  ? `${detail}；已恢复${restoredZh}。${noteZh === '' ? '' : ` ${noteZh}`} / ${detail}; ${restoredEn} was restored.${noteEn === '' ? '' : ` ${noteEn}`}`
                  : `${detail}；且${restoredZh}未能验证恢复（${rollback.detail ?? 'unknown'}）。 / ${detail}; restoration of ${restoredEn} could not be verified (${rollback.detail ?? 'unknown'}).`,
                rollback: rollback.ok,
                ...extra,
              })
            }

            const remove = await runPlugin(config.profile, ['remove', name])
            if (remove.exitCode !== 0 || remove.timedOut || remove.cancelled) {
              await failWithRollback(failureDetail(remove))
              return
            }

            const targetPin = pinnedVersion(targetName, policy)
            const addTarget = targetPin !== undefined ? `${targetName}@${targetPin}` : `${targetName}@latest`
            const add = await runPlugin(config.profile, ['add', addTarget])
            if (add.exitCode !== 0 || add.timedOut || add.cancelled) {
              await failWithRollback(failureDetail(add), {
                ignoredBuilds: blockedBuilds(add),
                cancelled: add.cancelled,
              })
              return
            }

            const after = readInstalled(config.profile, activeProfileDir)
            if (after[targetName] === undefined || (targetName !== name && after[name] !== undefined) || !hasLoadableEntry(activeProfileDir, targetName)) {
              await failWithRollback('npm 目标安装完成后未形成可加载且唯一的依赖。 / The npm target did not produce one loadable replacement dependency.')
              return
            }

            // The catalog's `previousNpm` is a CLAIM that the two package names
            // are one plugin, and the transaction above already acted on it by
            // replacing what the user had. Ask the packages themselves: the
            // rows each side declares it inserts are registry evidence, and two
            // packages that register disjoint rows are not the same plugin —
            // whatever the catalog says. Refuse and put the old one back rather
            // than leave a stranger's rows running under the old plugin's name
            // (#1012). Same question, same parser as the install-path gate
            // (`renamePredecessor`), which compares the installed package's
            // declared rows against the incoming registry `cordis.patch.yml`;
            // here both packages are already on disk, so both sides are read
            // the same way — including the conventional root patch file, which
            // that gate only knows on the incoming side.
            //
            // Both sides must SHOW evidence: a package with no patch file
            // declares nothing, and silence is not a contradiction.
            if (kind === 'npm-rename') {
              const newInsertIds = shippedInsertedRowIds(join(activeProfileDir, 'node_modules', targetName))
              if (oldInsertIds.length > 0 && newInsertIds.length > 0 && !sameLoaderRows(oldInsertIds, newInsertIds)) {
                // Both sides are third-party YAML: clip each id so a hostile
                // patch cannot turn this refusal into a megabyte response.
                const rows = (ids: string[]): string => {
                  const clip = (id: string): string => (id.length <= 48 ? id : `${id.slice(0, 48)}…`)
                  return ids.length <= 3
                    ? ids.map(clip).join(', ')
                    : `${ids.slice(0, 3).map(clip).join(', ')}, +${ids.length - 3}`
                }
                await failWithRollback(
                  `目录声明 ${name} 已改名为 ${targetName}，但两边的注册行不同（${name}: ${rows(oldInsertIds)}；${targetName}: ${rows(newInsertIds)}），说明它们不是同一个插件。 / The catalog declares ${name} was renamed to ${targetName}, but the two packages register different plugin rows (${name}: ${rows(oldInsertIds)}; ${targetName}: ${rows(newInsertIds)}), so they are not the same plugin.`,
                  {},
                  409,
                  `原来的版本仍然可用；如果目录写错了，请报告这一条。`,
                  `The original install is still usable; if the catalog is wrong, report that entry.`,
                )
                return
              }
            }

            const stack = readBundleStack(activeProfileDir, config.dshInstallDir)
            const trial = trialValidate(activeProfileDir, stack.community, hostAnchorOption)
            if (!trial.ok) {
              await failWithRollback(`迁移后的 profile 无法通过启动校验（${trial.errors[0]?.message ?? 'unknown'}）。 / The migrated profile failed boot validation (${trial.errors[0]?.message ?? 'unknown'}).`)
              return
            }

            if (targetName !== name) {
              if (wasDisabled) {
                disabled.delete(name)
                disabled.add(targetName)
              } else {
                disabled.delete(name)
              }
              for (const [group, members] of Object.entries(groups)) {
                const next: string[] = []
                for (const member of members) {
                  const mapped = member === name ? targetName : member
                  if (!next.includes(mapped)) next.push(mapped)
                }
                groups[group] = next
              }
              const marketNotes = marketState.notes ?? (marketState.notes = {})
              if (marketNotes[name] !== undefined) {
                if (marketNotes[targetName] === undefined) marketNotes[targetName] = marketNotes[name]
                delete marketNotes[name]
              }
              const marketBlocked = marketState.blocked ?? (marketState.blocked = [])
              const blockedAt = marketBlocked.indexOf(name)
              if (blockedAt !== -1) {
                marketBlocked.splice(blockedAt, 1)
                if (!marketBlocked.includes(targetName)) marketBlocked.push(targetName)
              }
              const marketExempt = marketState.updateExempt ?? (marketState.updateExempt = [])
              const exemptAt = marketExempt.indexOf(name)
              if (exemptAt !== -1) {
                marketExempt.splice(exemptAt, 1)
                if (!marketExempt.includes(targetName)) marketExempt.push(targetName)
              }
            }

            let stateWarning: string | null = null
            try {
              persistMarketState({
                disabled, groups, groupOrder,
                notes: marketState.notes, blocked: marketState.blocked, updateExempt: marketState.updateExempt,
              })
            } catch (error) {
              stateWarning = `市场状态未能持久化：${error instanceof Error ? error.message : String(error)} / Market state could not be persisted: ${error instanceof Error ? error.message : String(error)}`
              logEvent('warn', 'source-migration', `${name}: ${stateWarning}`)
            }

            const cleanedOld = removeRowBlocks(userPatchPath, oldRows, name)
            if (!cleanedOld.ok) logEvent('warn', 'install', `patch rows could not be cleared — ${cleanedOld.reason}`)
            const patchDisabled = wasDisabled || patchFlags.disabled.includes(name)
            const patchForced = !patchDisabled && patchFlags.forced.includes(name)
            const patchWarnings: string[] = []
            for (const rowId of rowIdsForPackage(host, activeProfileDir, targetName)) {
              const expectedName = composedRowName(host, rowId)
              const changed = patchDisabled
                ? await disableRow(userPatchPath, rowId, { expectedName, packageName: targetName })
                : patchForced
                  ? await enableRow(userPatchPath, rowId, { expectedName, packageName: targetName })
                  : { ok: true, reason: null }
              if (!changed.ok && changed.reason !== null) patchWarnings.push(changed.reason)
            }
            if (patchDisabled) await themes.setEntryDisabled(targetName, true)

            invalidateUpdates()
            if (wasLive) replacedWhileLive.add(targetName)
            const activation = {
              [targetName]: activationAfterReplace(
                verifyActivation(config.profile, targetName, liveNames(), activeProfileDir, disabled.has(targetName)),
                wasLive,
              ),
            }
            logEvent('info', 'source-migration', `${name}: ${spec} -> ${targetName} (${kind})`)
            sendJson(response, 200, {
              ok: true,
              from: { name, source: spec },
              to: { name: targetName, source: 'npm' },
              kind,
              activation,
              warnings: [stateWarning, ...patchWarnings].filter((value): value is string => value !== null && value !== ''),
            })
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute(captureLegacy('/dsh-market/update', {
      kind: 'exact',
      path: '/dsh-market/update',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        let switchedCheckout: string | undefined
        let updateLanded = false
        try {
          const read = await readAdmittedJsonBody<{
            name?: unknown
            force?: unknown
            restore?: unknown
            compatVersion?: unknown
            eligibleVersion?: unknown
            confirmAgentsRunning?: unknown
            busyPolicy?: unknown
          }>(request, response)
          if (!read.ok) return
          const body = read.value
          const name = typeof body.name === 'string' ? body.name : ''
          const drainCall = drainCallOf(request)
          if (drainCall === undefined && body.busyPolicy === 'drain') {
            if (body.restore === true) {
              sendJson(response, 400, {
                ok: false,
                unsupported: true,
                failureCode: 'AGENT_DRAIN_UNSUPPORTED',
                error: '从本地开发恢复不会走等待 Agent 的流程，请等 Session 结束后再试。 / Restoring a local development install does not use drain mode; try again after the running sessions finish.',
              })
              return
            }
            await handleDrainRequest(response, request, 'update', body as Record<string, unknown>, name)
            return
          }
          await withMutationLock(response, 'install', async () => {
            ensureMarketState()
            const force = body.force === true
            // A release the refusal dialog's own search confirmed compatible
            // (#581). Pinned below instead of resolving `latest` again —
            // which is the same release that was just refused.
            const compatVersion = isExactReleaseVersion(body.compatVersion)
              ? body.compatVersion
              : null
            const restore = body.restore === true
            if (body.eligibleVersion !== undefined && !isStableReleaseVersion(body.eligibleVersion)) {
              sendJson(response, 400, { error: 'Invalid eligibleVersion' })
              return
            }
            if (body.eligibleVersion !== undefined && compatVersion !== null) {
              sendJson(response, 400, { error: 'eligibleVersion and compatVersion cannot be combined' })
              return
            }
            const manifestCapture = captureUpdateManifest()
            if (!manifestCapture.ok) {
              sendJson(response, 500, {
                error: `更新前无法安全读取 profile package.json，未执行任何修改（${manifestCapture.detail}）。 / The profile package.json could not be captured safely before update; nothing was changed (${manifestCapture.detail}).`,
              })
              return
            }
            let spec = manifestCapture.snapshot.dependencies[name]
            if (spec === undefined || INBOX_BUNDLES.has(name)) {
              sendJson(response, 400, { error: 'plugin is not installed' })
              return
            }
            const policy = getPolicy()
            if (SELF_NAMES.has(name) && !policy.selfUpdate) {
              logEvent('warn', 'update-rejected', `${name}: self-update disabled by policy`)
              sendJson(response, 403, { error: '你的组织已关闭插件市场自更新 / your organization has disabled plugin market self-updates' })
              return
            }
            if (SELF_NAMES.has(name) && selfBundledByHost()) {
              logEvent('info', 'update-rejected', `${name}: bundled in host installation (dsh.optionalBundles)`)
              sendJson(response, 400, {
                error: '当前插件市场由桌面端安装包内置，升级桌面端时会一起更新；即使装进 profile 也会在下次启动时被移除，所以没有改动。 / This market is bundled with the desktop app and updates with it; a copy installed into the profile would be removed on next launch, so nothing was changed.',
              })
              return
            }
            const hostProvided = (await hostProvidedBundles()).get(name)
            if (hostProvided !== undefined) {
              const versionZh = hostProvided.version === null ? '' : `（当前 ${hostProvided.version}）`
              const versionEn = hostProvided.version === null ? '' : ` (${hostProvided.version})`
              logEvent('info', 'update-rejected', `${name}: provided by host installation (availability=installation${hostProvided.version === null ? '' : `, version=${hostProvided.version}`})`)
              sendJson(response, 400, {
                error: `这个插件由桌面端安装包内置${versionZh}，升级桌面端时会一起更新，市场不能单独更新或移除它；插件没有改动。 / This plugin is bundled with the desktop app${versionEn} and updates with it, so the market cannot update or remove it separately; nothing was changed.`,
              })
              return
            }
            if (policy.allow !== null && policy.allow.length === 0) {
              logEvent('warn', 'update-rejected', `${name}: not allowed by policy`)
              sendJson(response, 403, { error: '你的组织不允许更新这个插件 / your organization does not allow updating this plugin' })
              return
            }
            if (restore && !isLocalSpec(spec)) {
              sendJson(response, 400, { error: 'restore 只适用于 link:/file: 的本地开发安装。 / Restore only applies to locally developed link:/file: installs.' })
              return
            }
            if (restore && SELF_NAMES.has(name) && spec.toLowerCase().startsWith('link:')) {
              sendJson(response, 400, { error: '市场的本地开发链接不会被线上版本替换。 / The market\'s local development link is never replaced by an online release.' })
              return
            }
            const originalLink = restore && spec.toLowerCase().startsWith('link:') ? spec : null
            if (isLocalSpec(spec)) {
              if (!restore) {
                sendJson(response, 400, { error: 'locally linked plugins update from their checkout' })
                return
              }
              // Restore replaces the local checkout with the curated source
              // so the ordinary update check can see it again. Same add path
              // as a registry update — only the resolved target changes.
              let catalogTarget: string | null = null
              let restoredEntry: RegistryPlugin | null = null
              try {
                const registry = await loadRegistry()
                const evidence = readInstalledRepoEvidence(config.profile, name, spec, activeProfileDir)
                const entry = findCatalogEntryForLocal(registry.plugins, name, evidence.identities, evidence.hints)
                restoredEntry = entry
                catalogTarget = entry === null ? null : restoreTargetForLocal(entry, evidence.identities)
                const workspaceDeps = workspaceProtocolDeps(readInstalledManifest(config.profile, name, activeProfileDir))
                if (catalogTarget !== null && restoreBlockedByWorkspace(catalogTarget, workspaceDeps)) {
                  sendJson(response, 400, {
                    error: `该插件依赖 monorepo workspace 包（${workspaceDeps.join(', ')}），无法从 Git 子目录单独恢复。请继续用本地开发，或等作者发布 npm 后再恢复。 / This plugin depends on monorepo workspace packages (${workspaceDeps.join(', ')}); a git subdirectory install cannot resolve workspace: protocol. Keep the local checkout, or restore after the author publishes to npm.`,
                  })
                  return
                }
              } catch (error) {
                logEvent('warn', 'update', `${name}: restore catalog lookup failed — ${error instanceof Error ? error.message : String(error)}`)
              }
              if (catalogTarget === null) {
                sendJson(response, 400, {
                  error: '目录里找不到对应的线上版本，无法从本地开发恢复。 / No catalog entry matches this local plugin, so it cannot be restored to a registry install.',
                })
                return
              }
              if (restoredEntry === null || !entryAllowed(restoredEntry, policy.allow, policy.deny)) {
                logEvent('warn', 'update-rejected', `${name}: restore target not allowed by policy`)
                sendJson(response, 403, { error: '你的组织不允许安装这个插件 / your organization does not allow installing this plugin' })
                return
              }
              spec = catalogTarget
            }
            if (!restore && !(await isPackageAllowedByPolicy(name, policy, undefined, spec))) {
              logEvent('warn', 'update-rejected', `${name}: not allowed by policy`)
              sendJson(response, 403, { error: '你的组织不允许更新这个插件 / your organization does not allow updating this plugin' })
              return
            }
            // Replacing a package on disk under a live agent is a mixed-state
            // hazard the "restart" verdict cannot fix: the running module keeps
            // executing while its files change under it, so lazily imported
            // assets and data reads can fail or change version mid-turn.
            // Only explicit consent on this request bypasses the running-agent guard.
            const busyAgents = runningAgentsForGuard()
            if (busyAgents.length > 0 && body.confirmAgentsRunning !== true) {
              logEvent('warn', 'update-blocked', `${name}: refused while agents are running — ${busyAgents.join(', ')}`)
              sendJson(response, 409, {
                error: `有 agent 正在运行（${busyAgents.join(', ')}）。更新会直接替换插件文件，正在工作的 agent 可能在执行中途读到缺失或新版本的文件而报错；请等它完成或取消后再更新。 / ${busyAgents.length === 1 ? 'An agent is running' : 'Agents are running'} (${busyAgents.join(', ')}). Updating replaces plugin files in place, so a working agent can fail or mix versions mid-turn; wait for it to finish (or cancel it) before updating.`,
                agentsBusy: true,
                runningAgents: busyAgents,
              })
              return
            }
            // A plain dependency is not something this route can update (#793).
            // The detection layer no longer offers it, but a queued row, an old
            // page, or a direct call can still arrive here — and the host's
            // answer to a package with no bundle patch is `not-bundle` AFTER the
            // run, followed by a rollback message that reads as though the
            // profile were damaged. Nothing would have been touched. Refuse
            // before anything is, and say so. Skipped for a `restore`, which
            // replaces a local checkout with its catalog source on purpose.
            if (!restore && !isUpdatablePlugin(activeProfileDir, name, new Set(readProfileBundles(activeProfileDir)))) {
              logEvent('warn', 'update-refused', `${name}: not a plugin (no dsh field, not in dsh.profile.bundles, no patch row loads it) — nothing was changed`)
              sendJson(response, 400, {
                notAPlugin: true,
                error: `${name} 只是 profile 里的一个普通依赖，不是插件，市场没法更新它。什么都没有改动，也不需要回滚。如果要升级它，请在命令行里用 pnpm 升级。 / ${name} is a plain dependency in this profile, not a plugin, so the market cannot update it. Nothing was changed and nothing needs rolling back. To upgrade it, use pnpm from the command line.`,
              })
              return
            }
            const beforeInstalled = readInstalled(config.profile, activeProfileDir)
            // Re-running add re-resolves the source: git HEAD for github specs,
            // dist-tag latest for registry installs.
            // A GitHub source in EITHER spelling. A legacy regional install
            // can carry a proxied codeload URL rather than the `github:`
            // shortcut, and asking only about the shortcut sent those down
            // the npm path below —
            // where `name@latest` either fails or, far worse, installs an
            // unrelated package that happens to share the plugin's name.
            // The `github:` shortcut keeps its own handling, fragments and
            // all — `githubUpdateTarget` is what preserves a monorepo
            // `#path:` while dropping revision selectors (#281).
            //
            // A proxied codeload URL is the legacy spelling of the same
            // source. It has no fragment to preserve (subpath entries
            // are never accelerated), so the canonical shortcut is rebuilt
            // from it. Without this branch these fell through to the npm path
            // below, where `name@latest` either fails or — far worse —
            // installs an unrelated package that shares the plugin's name.
            //
            // Non-GitHub git remotes (Gitea / git+https): keep the remote URL
            // as the add target. Falling through to name@latest is what #525
            // reported — a colliding npm package replaced the private install.
            const { gitSpec, genericGitTarget } = gitUpdateTargets(spec)
            const isGit = gitSpec !== null || genericGitTarget !== null
            const orgPin = pinnedVersion(name, policy)
            // A queued exact compatibility target names an npm release. If
            // the source changed to Git in the meantime, taking this branch
            // would ignore the target and update an unrelated revision.
            if (compatVersion !== null && (isGit || restore)) {
              invalidateUpdates()
              sendJson(response, 409, { staleTarget: true, error: '插件来源已变化，请刷新市场。插件没有改动。 / The plugin source changed. Refresh the market; nothing was changed.' })
              return
            }
            const isReleaseTarball = !restore && isGitHubReleaseTarballSpec(spec)
            let releaseUpdate: Awaited<ReturnType<typeof publishedReleaseUpdate>> = null
            if (isReleaseTarball) {
              const source = (await updateCheckInputs()).releaseSources.get(name)
              if (source !== undefined) {
                const installedVersion = readInstalledVersion(config.profile, name, activeProfileDir)
                releaseUpdate = await publishedReleaseUpdate(source, name)
                if (releaseUpdate === null || (compatVersion !== null && releaseUpdate.version !== compatVersion)) {
                  sendJson(response, 409, { error: '无法确认新版完整包，插件没有改动。请刷新市场后重试。 / The published complete package could not be verified. Nothing was changed; refresh the market and try again.' })
                  return
                }
                if (orgPin !== undefined) {
                  const cmpPin = compareVersions(releaseUpdate.version, orgPin)
                  if (cmpPin === null || cmpPin > 0) {
                    logEvent('warn', 'update-rejected', `${name}@${releaseUpdate.version}: exceeds organization pin ${orgPin}`)
                    sendJson(response, 403, {
                      error: `你的组织把 ${name} 固定在 ${orgPin}，不能更新到更高的 ${releaseUpdate.version}；插件没有改动。 / Your organization pins ${name} to ${orgPin}, so updating to ${releaseUpdate.version} is not allowed. Nothing was changed.`,
                    })
                    return
                  }
                }
                if (installedVersion !== null && !isUpgrade(installedVersion, releaseUpdate.version)) {
                  invalidateUpdates()
                  if (installedVersion === releaseUpdate.version) sendJson(response, 200, { ok: true, skipped: 'current', name, version: installedVersion })
                  else sendJson(response, 400, { error: '新版完整包比已安装版本更旧，已停止更新。 / The published package is older than the installed version; nothing was changed.' })
                  return
                }
              }
            }
            const isNpmRollbackSource = !restore && !isGit && !isReleaseTarball
              // Market-managed npm installs persist only a range, version, or
              // dist-tag. Any protocol/path/manual shorthand needs its own
              // proven source-preserving rollback rather than being guessed
              // into name@<installed-version>.
              && !/[:/\\]/.test(spec)
            // Curated floating archives remain archives. Other non-Git
            // sources retain the existing repo-bound npm migration checks.
            const usesNpmUpdateTarget = !restore && !isGit && releaseUpdate === null
            // #768: an archive URL carries no registry identity, so
            // name@<tag> would not update this install — it would replace it
            // with whatever package shares its name. Only proceed when a
            // catalog entry owns both the repo the archive came from and
            // this name; anything else keeps the plugin exactly as it is.
            if (usesNpmUpdateTarget && /^https?:/i.test(spec)) {
              const repo = lookupRepoFromUrl(spec)
              const repoKey = repo === null ? null : catalogRepoKey(repo)
              const { catalogNpmByRepo } = await updateCheckInputs()
              if (repoKey === null || catalogNpmByRepo.get(repoKey) !== name) {
                logEvent('warn', 'updates', `refused update for ${name}: no catalog entry owns both the archive's repo and this name (${spec})`)
                sendJson(response, 400, {
                  error: `不能更新 ${name}：它是从一个压缩包链接装的，市场里的同名插件是另一个包，按名字更新会把它整个换掉。插件没有改动；想换成市场版本，先卸载它，再从市场安装。 / Cannot update ${name}: it was installed from an archive link, and the market's same-named plugin is a different package, so updating by name would replace it. Nothing was changed. To switch, uninstall it first, then install from the market.`,
                })
                return
              }
            }
            // `@latest` was hardcoded, so a beta subscriber would have been
            // told an update existed and then handed the stable build. The
            // dist-tag has to follow the same setting the offer came from.
            // The market follows its channel; everything else is `latest`.
            const selfChannel = orgPin === undefined && SELF_NAMES.has(name) ? activeChannel() : null
            const tag = selfChannel === null ? 'latest' : DIST_TAG[selfChannel]
            let expectedNpmVersion: string | null = releaseUpdate?.version ?? null
            /** The target could not be pinned because registry lookups failed (#1047). */
            let versionUnverified = false
            let enforceMatureReleaseAge = false
            // Resolve the registry pin BEFORE building the add target (#496).
            // Desktop's install boundary otherwise fetches `latest` again to
            // rewrite `@latest` into `name@x.y.z`; when the two views drift,
            // verification against the first fetch rolls back a correct
            // install. Pinning the already-resolved version here makes the
            // boundary a no-op rewrite and keeps one source of truth.
            //
            // The pin also decides what pnpm 11's fresh-release hold does,
            // which is the whole of #531 (@Astro-Han). Measured against real
            // pnpm 11.7.0 with `minimumReleaseAge: 1440` and a registry whose
            // publish times the measurement controlled — `latest` moved to a
            // version published five minutes earlier:
            //
            //   add pkg@latest  → exit 0, installs the OLDER version, writes
            //                     ^older into the manifest, and says NOTHING
            //                     about having skipped one.
            //   add pkg@2.0.0   → ERR_PNPM_NO_MATURE_MATCHING_VERSION,
            //                     nothing installed.
            //
            // The first is a silent downgrade the market can only notice
            // afterwards, by which point its own verification calls the
            // result a RESOLVED_VERSION_MISMATCH and rolls a real upgrade
            // back to where the user started — every day, for as long as
            // releases are daily. The second is an error the market already
            // recovers from: classifyPnpmFailure reads it as
            // release-age-violation and withHoistRecovery retries once with
            // --config.minimum-release-age=0 (#39).
            //
            // So a version resolved BEFORE the add is not only about the
            // Desktop boundary; it is what turns a silent skip into a
            // failure with a name.
            if (usesNpmUpdateTarget) {
              const installedVersion = readInstalledVersion(config.profile, name, activeProfileDir)
              if (compatVersion !== null && orgPin !== undefined && compatVersion !== orgPin) {
                const cmpPin = compareVersions(compatVersion, orgPin)
                if (cmpPin === null || cmpPin > 0) {
                  logEvent('warn', 'update-rejected', `${name}@${compatVersion}: exceeds organization pin ${orgPin}`)
                  sendJson(response, 403, {
                    error: `你的组织把 ${name} 固定在 ${orgPin}，不能更新到更高的 ${compatVersion}；插件没有改动。 / Your organization pins ${name} to ${orgPin}, so updating to ${compatVersion} is not allowed. Nothing was changed.`,
                  })
                  return
                }
                invalidateUpdates()
                sendJson(response, 409, { staleTarget: true, error: '组织指定的版本已变化，请刷新市场。插件没有改动。 / The organization has pinned a different version. Refresh the market; nothing was changed.' })
                return
              }
              // #991: Revalidate under the mutation lock against the CURRENT registry
              // and profile policy. The client's target is an optimistic concurrency
              // token, never an authorization to bypass pnpm's release-age window.
              const desktopStable = config.desktopHost === true && !SELF_NAMES.has(name)
                && isNpmRollbackSource && isStableReleaseVersion(installedVersion)
              if (desktopStable && compatVersion !== null && !isStableReleaseVersion(compatVersion)) {
                sendJson(response, 409, {
                  staleTarget: true,
                  error: '官方桌面端稳定版 npm 更新不自动选择预发布兼容版本；未修改插件。 / The Desktop stable npm update cannot automatically select a prerelease compatibility target. Nothing was changed.',
                })
                return
              }
              // Keep the compatibility dialog's original no-op/downgrade
              // decisions before consulting the mature-version ceiling.
              if (desktopStable && compatVersion !== null) {
                const direction = compareVersions(compatVersion, installedVersion)
                if (direction === 0) {
                  invalidateUpdates()
                  sendJson(response, 200, { ok: true, skipped: 'current', name, version: installedVersion })
                  return
                }
                if (direction !== null && direction < 0) {
                  sendJson(response, 400, {
                    error: `无法用这个版本更新：它为当前 DSH 兼容，但 ${compatVersion} 比已装的 ${installedVersion} 更旧，更新会降级，已停止。 / That version cannot update this plugin: ${compatVersion} is compatible with this host but older than the installed ${installedVersion}, so it would be a downgrade. Nothing was changed.`,
                  })
                  return
                }
              }
              if (desktopStable) {
                const endpointLatest = await fetchRegistryLatest(name)
                // What the organization allows as the newest, when it pinned one.
                const orgNewest = orgPin ?? endpointLatest
                // Repeated legacy requests are already complete. An explicit
                // client target must still pass the stale-target checks below.
                if (body.eligibleVersion === undefined && compatVersion === null && orgNewest === installedVersion) {
                  invalidateUpdates()
                  sendJson(response, 200, { ok: true, skipped: 'current', name, version: installedVersion })
                  return
                }
                const eligible = await resolveDesktopMatureUpdate(name, installedVersion, config.profile, activeProfileDir, endpointLatest, compatVersion ?? orgPin)
                if (body.eligibleVersion !== undefined && body.eligibleVersion !== eligible.candidate) {
                  invalidateUpdates()
                  sendJson(response, 409, {
                    staleTarget: true,
                    error: `更新目标已经变化（原目标 ${body.eligibleVersion}；当前合规目标 ${eligible.candidate ?? '无'}）。请刷新后重新选择。 / The eligible update target changed. Refresh and choose again.`,
                  })
                  return
                }
                if (eligible.candidate === null) {
                  invalidateUpdates()
                  sendJson(response, 409, {
                    staleTarget: true,
                    error: `无法确认 ${name} 存在符合当前等待策略的升级版本（${eligible.reason}），没有修改插件。 / No eligible update can be verified against the current release-age policy. Nothing was changed.`,
                  })
                  return
                }
                // Older clients have no target token. They may still install
                // a mature latest, but cannot silently get a different build
                // from the version their UI presented.
                if (compatVersion === null && body.eligibleVersion === undefined && eligible.candidate !== orgNewest) {
                  invalidateUpdates()
                  sendJson(response, 409, { staleTarget: true, error: '当前最新版仍在等待期；请刷新市场以确认可安装的成熟版本。 / The latest release is held. Refresh the market to confirm the exact mature target.' })
                  return
                }
                // compatVersion is an existing host-compatibility escape hatch,
                // never an exemption from the profile's release-age policy.
                // The dialog that produced compatVersion promised this exact
                // version, so a bare "not verified mature" dead-ends the user
                // in a refusal with no cause and no next step. Answer in the
                // three parts AGENTS.md asks for: what happened (held), why
                // (wait window, still short by N hours), what now (keep the
                // current version, try again after).
                if (compatVersion !== null && eligible.candidate !== compatVersion) {
                  invalidateUpdates()
                  const maturity = await readVersionMaturity(name, compatVersion, config.profile, activeProfileDir)
                  const heldHours = maturity.nextMaturityAt === null
                    ? null
                    : Math.max(1, Math.ceil((Date.parse(maturity.nextMaturityAt) - Date.now()) / 3_600_000))
                  const windowHours = maturity.releaseAgeMs === null ? 24 : Math.round(maturity.releaseAgeMs / 3_600_000)
                  const gapZh = heldHours === null ? '一天左右' : `约 ${heldHours} 小时`
                  const waitZh = `${gapZh}后`
                  const waitEn = heldHours === null ? 'in about a day' : `in about ${heldHours} ${heldHours === 1 ? 'hour' : 'hours'}`
                  const keptZh = installedVersion === null ? '插件没有改动' : `插件仍是 ${installedVersion}`
                  logEvent('warn', 'update-held',
                    `${name}@${compatVersion}: compatible with this host but inside the release-age wait `
                    + `(window=${windowHours}h, candidate=${eligible.candidate ?? 'none'}, maturity=${maturity.reason}, retry=${waitEn})`)
                  sendJson(response, 409, {
                    staleTarget: true,
                    failureCode: maturity.reason === 'held' ? 'RELEASE_AGE_HELD' : 'RELEASE_AGE_UNVERIFIED',
                    requestedVersion: compatVersion,
                    candidate: eligible.candidate,
                    nextMaturityAt: maturity.nextMaturityAt,
                    releaseAgeMs: maturity.releaseAgeMs,
                    error: `没法更新到 ${compatVersion}：它能兼容当前 DSH，但还在发布等待期——新版本发布后要等 ${windowHours} 小时才算稳定，它还差${gapZh}。${keptZh}，可以${waitZh}再更新一次。 / `
                      + `Cannot update to ${compatVersion} yet: it does support this DSH, but it is still inside the release-age wait (a new release has to settle for ${windowHours} hours; ${gapZh === '一天左右' ? 'about a day' : `about ${heldHours} hours`} to go). Nothing was changed${installedVersion === null ? '' : ` — the plugin is still on ${installedVersion}`}; update again ${waitEn}.`,
                  })
                  return
                }
                expectedNpmVersion = eligible.candidate
                enforceMatureReleaseAge = true
              }
              // The requested release replaces the resolved one, and with it
              // every check below that exists to judge `latest`: re-running
              // them would refuse the version the dialog just found, in a loop
              // with the user in it. The ONE judgement kept is direction —
              // a compatible release can legitimately be older than what is
              // installed, and an update must never be a downgrade (#64).
              if (compatVersion !== null) {
                const direction = installedVersion === null ? null : compareVersions(compatVersion, installedVersion)
                if (direction === 0) {
                  logEvent('info', 'update', `${name} already at the requested ${compatVersion}; nothing to do`)
                  invalidateUpdates()
                  sendJson(response, 200, { ok: true, skipped: 'current', name, version: installedVersion })
                  return
                }
                if (direction !== null && direction < 0) {
                  logEvent('info', 'update', `${name} refused: the compatible release ${compatVersion} is older than installed=${installedVersion}`)
                  sendJson(response, 400, {
                    error: `无法用这个版本更新：它为当前 DSH 兼容，但 ${compatVersion} 比已装的 ${installedVersion} 更旧，更新会降级，已停止。 / That version cannot update this plugin: ${compatVersion} is compatible with this host but older than the installed ${installedVersion}, so it would be a downgrade. Nothing was changed.`,
                  })
                  return
                }
                expectedNpmVersion = compatVersion
              }
              const registryLatest = expectedNpmVersion ?? compatVersion ?? (orgPin !== undefined
                ? orgPin
                : (selfChannel === null
                  ? await fetchNpmLatest(name)
                  : await versionOnChannel(name, selfChannel, await fetchNpmLatest(name))))
              if (expectedNpmVersion === null) expectedNpmVersion = registryLatest
              // Both registry lookups failed (#1047): nothing can be pinned,
              // so pnpm resolves the dist-tag itself. That is a working
              // install on a degraded registry, not a failure — but the
              // version that lands was chosen by pnpm, not verified here, and
              // the user is told so once instead of never.
              if (expectedNpmVersion === null) {
                versionUnverified = true
                logEvent('warn', 'update', `${name}: registry metadata unavailable; installing ${name}@${tag} unpinned — the resolved version is unverified (#1047)`)
              }
              // Never let `@latest` walk a profile BACKWARDS (#64 by @ZeroOrigin64):
              // a package whose latest dist-tag was left on an older release turns
              // this update into a downgrade that also rewrites an exact pin to
              // `@latest`. Detection already hides the button; this guards the
              // route itself. Unreadable versions fall through and update as before.
              //
              // A channel-following package is exempt from the DIRECTION, not
              // from the check. Going backwards is exactly what "put me back on
              // stable" means, and #64 is about a downgrade nobody asked for —
              // so here the guard only refuses when the channel already points
              // at what is installed, and it compares against the target tag
              // rather than `latest`, which is not the tag being installed.
              const refuse = selfChannel === null
                ? installedVersion !== null && registryLatest !== null && !isUpgrade(installedVersion, registryLatest)
                : installedVersion !== null && registryLatest !== null && installedVersion === registryLatest
              // "Already there" is not a failure (#495 by @Ztyss). The two
              // halves of this guard are different events wearing one reply:
              // the registry pointing at an OLDER release is a downgrade the
              // user must see, while it pointing at exactly what is installed
              // means the request is a no-op — usually because the page's
              // updatable list was snapshotted before an earlier round of the
              // same batch updated this plugin. Answering that with a 400 made
              // a batch that did everything right report "update failed" for
              // three plugins that were already on the version they asked for.
              //
              // 200 with `skipped`, so the page can drop the row and re-read
              // the list rather than counting a failure; no restart is owed,
              // because nothing on disk changed.
              if (refuse && installedVersion === registryLatest) {
                logEvent('info', 'update', `${name} already current at ${installedVersion}; nothing to do`)
                // The listing that offered this update is provably behind the
                // profile, so drop it rather than serve the same wrong row for
                // the rest of the TTL.
                invalidateUpdates()
                sendJson(response, 200, { ok: true, skipped: 'current', name, version: installedVersion })
                return
              }
              if (refuse) {
                logEvent('info', 'update', `${name} refused: latest=${registryLatest} is not newer than installed=${installedVersion}`)
                sendJson(response, 400, {
                  error: `更新会降级：registry 上的最新版是 ${registryLatest}，比已装的 ${installedVersion} 还旧，已停止，插件保持不变。 / Updating would downgrade this plugin: the registry's latest (${registryLatest}) is older than the installed ${installedVersion}, so nothing was changed.`,
                })
                return
              }
              // Ask BEFORE installing whether this release says it needs a
              // newer host than the one running (#404 by @Ztyss).
              //
              // The report: a caret range floated a plugin onto a release
              // that had migrated to a host API the user's bundled runtime
              // did not have. It installed silently and broke the panel; the
              // only way back was a manual downgrade. The market noticed
              // nothing, because at the time it only compared what a plugin
              // DECLARED, and almost nothing declared anything — the reason
              // this was left open rather than built.
              //
              // #473 changed that premise. Reading `engines.dsh` together
              // with the lockstep `@deepseek-ai/dsh-*` peers took catalog
              // coverage from about 2% to about 60%, so for most plugins
              // there is now a claim to check. Discover already shows it;
              // this is the same derivation applied at the moment it can
              // still prevent something.
              //
              // Only a CONFIRMED mismatch stops here: `incompatible` means a
              // declaration was read and is not satisfied. Undeclared,
              // unreadable, and unknown host versions all go through, which
              // is most of the ecosystem and the same stance Discover takes
              // — absence of a claim is not a verdict.
              //
              // `force` is the way past it, because the market can be the
              // wrong one here: a bundled host that misreports its version
              // makes a satisfiable requirement look unsatisfied, and the
              // user who knows that must not be locked out of their own
              // profile. Refused with 400 and the facts, so the page can ask
              // rather than dead-end.
              if (selfChannel === null && registryLatest !== null) {
                if (await refuseHostIncompatible(name, name, registryLatest, force, response, region, 'update-compat')) return
              }
            }
            // Re-accelerated from the unpinned shortcut, never from the
            // installed URL: that one names the commit already on disk, so
            // reusing it would be an update that can never move.
            //
            // A restore is not an update. `spec` by now IS the catalog target
            // the checkout is being put back onto, and it is already exact: a
            // `#path:` on it selects which package, not which version, and a
            // prebuilt Release tarball (#250) is a URL that `@latest` must not
            // be glued onto — only a bare npm name wants the dist-tag.
            // acceleratedTarget returns anything that is not a bare
            // `github:owner/repo` untouched, so passing a restore through it
            // still gets a China-region mirror where one applies and changes
            // nothing where one does not.
            const restorePin = restore && NPM_NAME_RE.test(spec) ? pinnedVersion(spec, policy) : undefined
            let target = restore
              ? (NPM_NAME_RE.test(spec) ? `${spec}@${restorePin ?? tag}` : await acceleratedTarget(spec, region))
              : releaseUpdate !== null ? releaseUpdate.target
              : usesNpmUpdateTarget
                ? (expectedNpmVersion !== null ? `${name}@${expectedNpmVersion}` : `${name}@${tag}`)
                : genericGitTarget !== null
                  ? genericGitTarget
                  : await acceleratedTarget(gitSpec!, region)
            if (drainCall !== undefined && (drainCall.role === 'probe' || drainCall.expected !== null)) {
              target = await pinGithubTarget(target, region)
            } else if (!marketFlags && !restore) {
              // The desktop manager owns pnpm's environment. Resolve a floating
              // GitHub subdirectory over the market's HTTP route so pnpm can
              // fetch the exact archive without a second git ls-remote.
              const source = githubShortcut(target)
              if (source?.subpath != null && target.endsWith(`#path:/${source.subpath}`)) {
                const pinned = await pinGithubTarget(target, region)
                if (supportsExactRollbackTarget(pinned)) target = pinned
              }
            }
            const repoIdentity = isGit ? repoOfTarget(spec) : null
            const repoKey = repoIdentity?.split('#')[0] ?? null
            // A non-GitHub remote (#632) has no repo key. Its identity is the
            // URL's own pin or the commit pnpm recorded for the remote, the
            // same two reads the update check already trusts for it.
            const genericGit = isGit && repoKey === null
            const sourceKind = repoKey !== null ? 'GitHub' : 'git'
            const hasGitSubpath = repoIdentity?.includes('#path:/')
              ?? (genericGit && /#(?:[^#]*&)?path:/.test(spec))
            // Captured BEFORE pnpm replaces the files: afterwards the loader
            // inventory reads exactly the same, because replacing a package
            // on disk does not unload the module the process already imported.
            // A client-only package has no host half to go stale: its bundle
            // is re-fetched from disk on the next page load, so an update to
            // one needs a refresh, not a restart.
            const wasLive = verifyActivation(config.profile, name, liveNames(), activeProfileDir, disabled.has(name)).state === 'live'
              && hasHostHalf(config.profile, name, activeProfileDir)
            const beforeVersion = readInstalledVersion(config.profile, name, activeProfileDir)
            // #874: on DSH Desktop a generation-managed plugin is materialised
            // by the host and its `dependencies` entry is suspended while pnpm
            // runs, so the profile lockfile never records it. Read here, before
            // the command is sent, while the projection is still intact.
            const generationManaged = generationManagedNames(config.profile, activeProfileDir).has(name)
            const beforePackageName = readInstalledPackageName(config.profile, name, activeProfileDir)
            // A durable manifest pin is independently authoritative. When its
            // captured lock is missing or stale, the exact OLD re-add repairs
            // that lock and rollback must keep the repair. Floating Git specs
            // still derive identity from the captured lock, so their exact
            // importer bytes remain the authority after rematerialization.
            const manifestPinnedCommit = repoKey !== null
              ? githubCommitOfTarget(spec)
              : genericGit ? gitCommitOfTarget(spec) : null
            const capturedLockCommit = isGit ? gitIdentityCommit(spec) : null
            const beforeCommit = manifestPinnedCommit ?? capturedLockCommit
            const keepRepairedGitLock = manifestPinnedCommit !== null
              && capturedLockCommit !== manifestPinnedCommit
            const gitRollbackTarget = beforeCommit === null
              ? null
              : exactGitRollbackTarget(spec, beforeCommit)
            // A floating git spec leaves `add` nothing to change: the target is
            // byte-identical to the specifier already in the manifest. `update
            // <name>` re-resolves inside that specifier, which is what a
            // mutable `github:owner/repo` (or `#branch` / `#semver:`) wants.
            // Anything whose target differs from the specifier — npm pins,
            // a de-pinned commit, a rebuilt codeload shortcut, a restore —
            // keeps `add`, because there the new target IS the change.
            //
            // ⚠️ The no-op is `pnpm install`'s, not `pnpm add`'s (#786).
            // Measured on pnpm 11.7.0 against a remote whose HEAD was advanced
            // between two runs: `pnpm install` answered "Already up to date"
            // and left the lockfile commit alone, while `pnpm add <that same
            // specifier>` re-resolved it to the new HEAD. So a host that takes
            // only `add`/`remove` (#732) can still perform this re-resolve —
            // and has to be asked that way, because it answers `update` with
            // exit 127, which is what made every floating-git update fail on
            // the official desktop profile.
            const reresolveInPlace = isGit && !restore && target === spec
            const inPlaceUpdate = reresolveInPlace && marketFlags
            // force: the user chose to install a fresh release without the
            // default one-day safety wait; scoped to this single command.
            //
            // The override is a market option, so a host that runs pnpm itself
            // does not take it (#732); there the plain form goes out and the
            // host's own manager pipeline applies its release policy. That is
            // the same trade the held-back fresh install already makes: the
            // version the host admits now, with the newer one still offered by
            // the update check.
            const addArgs = inPlaceUpdate
              ? (force ? ['update', RELEASE_AGE_OVERRIDE, name] : ['update', name])
              : (force && marketFlags && config.desktopHost !== true ? ['add', RELEASE_AGE_OVERRIDE, target] : ['add', target])
            // Rolling back this plugin cannot repair another package that was
            // already missing (#1502). Check both before queuing and again under
            // the mutation lock after a wait. The target itself may be a repair.
            const beforeReport = analyzeActiveProfile()
            if (!restore) {
              const missing = orphanBundles(beforeReport).filter(other => other !== name)
              if (missing.length > 0) {
                const plugins = missing.join(', ')
                sendJson(response, 422, {
                  ok: false,
                  failureCode: 'MISSING_OTHER_BUNDLE',
                  orphanBundles: missing,
                  error: `找不到插件 ${plugins}，${name} 尚未更新。下次启动可能失败。请重新安装缺失的插件，或移除不再使用的插件后重试。 / ${name} was not updated because ${plugins} could not be found. The next start may fail. Reinstall the missing plugins or remove the ones you no longer use, then try again.`,
                })
                return
              }
            }
            if (drainCall !== undefined) {
              // Only a deferred operation needs an immutable target. An inline
              // drain runs now, with the ordinary route's tolerance for an
              // unpinned registry answer.
              if (drainCall.role === 'probe' || drainCall.expected !== null) {
                const exact = restore
                  ? false
                  : usesNpmUpdateTarget
                    ? expectedNpmVersion !== null
                    : /^https?:/i.test(target)
                      || githubCommitOfTarget(target) !== null
                      || gitCommitOfTarget(target) !== null
                if (!exact) {
                  sendJson(response, 409, {
                    targetChanged: true,
                    error: '无法确认这次要更新的精确版本，因此不会在等待后执行。请刷新市场后重新选择。 / The exact update target could not be verified, so it will not run after waiting. Refresh the market and choose again.',
                  })
                  return
                }
              }
              const intent: DrainIntent = {
                kind: 'update',
                name,
                expected: { target, spec, version: beforeVersion },
              }
              if (drainCall.role === 'probe') {
                drainCall.onIntent(intent)
                sendJson(response, 200, { ok: true, drainPreflight: true })
                return
              }
              if (drainCall.expected !== null && !drainIntentMatches(drainCall.expected, intent)) {
                sendJson(response, 409, {
                  targetChanged: true,
                  error: '等待期间更新目标或已装版本变了，没有执行更新。请刷新后重新选择。 / The update target or the installed version changed while waiting; nothing was updated. Refresh and choose again.',
                })
                return
              }
            }
            // Exact manifest snapshot for failure rollback (#65, #339) — the
            // host can write dependencies AND dsh.profile.bundles before a
            // hard-failed add, leaving residue that breaks the next boot.
            pendingRollbacks.clear()
            const compatibilityBefore = assessCompatibilityFromReport(activeProfileDir, beforeReport)
            // pnpm re-extracts the whole tree on any operation, so a plugin
            // nobody touched can come back pristine-and-broken, or lose a
            // patch that was holding it together (#222). Only what THIS run
            // broke is attributable to it, so the profile is swept before as
            // well as after.
            const bundlesBefore = brokenClientBundles(config.profile, activeProfileDir)
            const manifestBefore = manifestCapture.snapshot
            const lockfileCapture = captureProfileLockfile()
            const previousVersionZh = beforeVersion === null ? '更新前版本未知' : `更新前版本为 v${beforeVersion}`
            const previousVersionEn = beforeVersion === null ? 'the previous version is unknown' : `the previous version was v${beforeVersion}`
            let rollbackPlan: UpdateRollbackPlan = restore
              ? { available: true, source: { kind: 'manifest' } }
              : !lockfileCapture.ok
                ? { available: false, detail: lockfileCapture.detail }
                : isGit
                  ? hasGitSubpath && (repoKey === null || gitRollbackTarget === null || !supportsExactRollbackTarget(gitRollbackTarget))
                    ? {
                        available: false,
                        detail: `更新前的 ${sourceKind} 来源使用 monorepo 子目录${beforeCommit === null ? '' : `（提交 ${beforeCommit}）`}，当前 DSH 命令无法表达该精确目标，因此自动回滚不可用；需要时请手工重新安装该提交。 / The previous ${sourceKind} source uses a monorepo subpath${beforeCommit === null ? '' : ` at commit ${beforeCommit}`}; the current DSH command cannot express that exact target, so automatic rollback is unavailable. Reinstall that commit manually if needed.`,
                        lockfileBefore: lockfileCapture.snapshot,
                      }
                    : beforeCommit === null
                      ? {
                          available: false,
                          detail: `未能确认更新前的 ${sourceKind} 提交，因此自动回滚不可用；需要时请从可信来源手工重新安装先前版本。 / The previous ${sourceKind} commit could not be verified, so automatic rollback is unavailable. Reinstall the prior version manually from a trusted source if needed.`,
                          lockfileBefore: lockfileCapture.snapshot,
                        }
                      : gitRollbackTarget === null || !supportsExactRollbackTarget(gitRollbackTarget)
                        ? {
                            available: false,
                            detail: `当前宿主无法安装更新前的精确 ${sourceKind} 提交 ${beforeCommit}，因此自动回滚不可用；需要时请手工重新安装该提交。 / This host cannot install the exact previous ${sourceKind} commit ${beforeCommit}, so automatic rollback is unavailable. Reinstall that commit manually if needed.`,
                            lockfileBefore: lockfileCapture.snapshot,
                          }
                        : {
                            available: true,
                            source: {
                              kind: 'git',
                              target: spec,
                              beforeCommit,
                              beforeVersion,
                              lockfileBefore: lockfileCapture.snapshot,
                              keepRepairedLock: keepRepairedGitLock,
                            },
                          }
                  : isReleaseTarball
                    // A release download URL is not a content identity: GitHub
                    // assets can be replaced unless immutable releases are
                    // enabled. Re-adding the same URL could bless different
                    // bytes, so restore durable state but never claim an exact
                    // build rollback without a captured content binding.
                    ? {
                        available: false,
                        detail: `${previousVersionZh}，但先前的 Release 归档没有经过验证的不可变内容标识；同一链接以后可能返回不同文件，因此自动回滚不可用。需要时请从可信来源手工重新安装${beforeVersion === null ? '先前版本' : ` v${beforeVersion}`}。 / ${previousVersionEn}, but the previous Release archive has no verified immutable content identity; the same URL may later return different bytes, so automatic rollback is unavailable. Reinstall ${beforeVersion === null ? 'the prior version' : `v${beforeVersion}`} manually from a trusted source if needed.`,
                        lockfileBefore: lockfileCapture.snapshot,
                      }
                    : isNpmRollbackSource
                      ? beforeVersion === null
                        ? {
                            available: false,
                            detail: '未能确认更新前安装的 npm 版本，因此自动回滚不可用；需要时请从可信来源手工重新安装先前版本。 / The previously installed npm version could not be verified, so automatic rollback is unavailable. Reinstall the prior version manually from a trusted source if needed.',
                            lockfileBefore: lockfileCapture.snapshot,
                          }
                        : lockfileCapture.snapshot.present
                          // ...except for the packages the host installs as
                          // generations: their absence from the lockfile is
                          // how that install works, not evidence of a source
                          // this rollback cannot prove (#874).
                          && !generationManaged
                          && capturedNpmVersion(lockfileCapture.snapshot, name) !== beforeVersion
                          ? {
                              available: false,
                              // Name all three: the version on disk, the version
                              // the lockfile records, and the one a rollback
                              // would install (#732). The old wording named the
                              // first two only by implication, and a user who
                              // reads "the exact source cannot be proven" has
                              // nothing to act on — the reproducer's way out was
                              // to align package.json with the installed build,
                              // which is what this now says.
                              detail: `更新前 node_modules 里装的是 v${beforeVersion}，但 pnpm-lock.yaml 里 ${name} 记的是 ${capturedNpmVersion(lockfileCapture.snapshot, name) ?? '（没有记录）'}，两者不一致，无法证明精确来源，因此自动回滚不可用（要回滚的是 ${name}@${beforeVersion}）。需要时请手工重新安装 ${name}@${beforeVersion}，或先把 package.json 与 pnpm-lock.yaml 对齐到 v${beforeVersion}。 / The build on disk before the update was v${beforeVersion}, but pnpm-lock.yaml records ${capturedNpmVersion(lockfileCapture.snapshot, name) ?? 'nothing'} for ${name}: they disagree, so the exact source cannot be proven and automatic rollback is unavailable. Reinstall ${name}@${beforeVersion} manually if needed, or align package.json and pnpm-lock.yaml with v${beforeVersion} first.`,
                              lockfileBefore: lockfileCapture.snapshot,
                            }
                          : !supportsExactRollbackTarget(`${name}@${beforeVersion}`)
                            ? {
                                available: false,
                                detail: `当前宿主无法安装更新前的精确 npm 目标 ${name}@${beforeVersion}（v${beforeVersion}），因此自动回滚不可用；需要时请手工重新安装该版本。 / This host cannot install the exact previous npm target ${name}@${beforeVersion} (v${beforeVersion}), so automatic rollback is unavailable. Reinstall that version manually if needed.`,
                                lockfileBefore: lockfileCapture.snapshot,
                              }
                            : { available: true, source: { kind: 'npm', beforeVersion, lockfileBefore: lockfileCapture.snapshot } }
                      : {
                          available: false,
                          detail: `更新前的来源 ${spec} 不是受支持的精确回滚目标（${previousVersionZh}），因此自动回滚不可用；需要时请从可信来源手工重新安装先前版本。 / The previous source ${spec} is not a supported exact rollback target (${previousVersionEn}), so automatic rollback is unavailable. Reinstall the prior version manually from a trusted source if needed.`,
                          lockfileBefore: lockfileCapture.snapshot,
                        }
            // Another release already in this profile is still inside the safety
            // wait (#1252). pnpm checks the whole lockfile before any change, so
            // this update would fail exactly as the last one did — and write
            // and restore the profile on the way. Where a one-shot bypass is
            // available the run can still succeed, so only the hosts without
            // one (the official Desktop, mature-only updates) stop here.
            if (!marketFlags || enforceMatureReleaseAge) {
              const blocker = headlineBlocker(activeReleaseBlockers(activeProfileDir))
              if (blocker !== null) {
                logEvent('info', 'update-held', `${name}: not started — ${blocker.name}@${blocker.version} in this profile is still inside the safety wait${blocker.readyAt === null ? ' (end unknown)' : ` until ${blocker.readyAt}`} (#1252)`)
                sendJson(response, 409, {
                  ok: false,
                  failureCode: 'PROFILE_RELEASE_BLOCKED',
                  profileBlocked: { name: blocker.name, version: blocker.version, readyAt: blocker.readyAt },
                  error: releaseBlockedMessage(blocker),
                })
                return
              }
            }
            // The desktop host names the package a run installed by diffing the
            // profile manifest before and after pnpm. A floating re-resolve is
            // sent as the bare remote URL, which pnpm writes back byte-for-byte
            // — so that diff is empty, and the manager's fallback only
            // recognises a `name@…` spec, which a bare URL is not. Both reads
            // therefore come back empty and the run fails as
            // `ambiguous-install` AFTER pnpm has already re-resolved and built
            // the new commit (#786 follow-up).
            //
            // Declaring the package at the commit already on disk for the
            // duration of the run gives that diff exactly one entry. pnpm
            // rewrites the floating specifier as it re-resolves, so the durable
            // declaration is unchanged; a failed run restores the manifest from
            // the snapshot above.
            //
            // `reresolveInPlace` is not the only shape whose diff is empty.
            // When the manifest holds the spelling pnpm itself wrote for a
            // GitHub source — `git+https://owner/repo.git` — and the market
            // sends the `github:owner/repo` shortcut, the target differs from
            // the specifier but pnpm still gives the specifier back unchanged,
            // so the host answers `ambiguous-install` again (#803; measured on
            // pnpm 11.7.0, the version DSH Desktop bundles, against the
            // reporter's own spec pair). One question covers both: pnpm leaves
            // the specifier as it was, so the diff the host reads is empty.
            //
            // The pin is the market's own write to a foreign pipeline, so it is
            // scoped to the host that reads the manifest itself. A host that
            // takes market options lets the market verify its own run, and gets
            // no extra manifest write.
            //
            // Other git hosts may only represent a subdirectory pin in the manifest.
            const pinValue = gitRollbackTarget ?? (hasGitSubpath && beforeCommit !== null
              ? pinSpecToCommit(spec, beforeCommit)
              : null)
            const identifiesInstalledByManifestDiff = !marketFlags
            const pinnedForIdentification = isGit && !restore
              && identifiesInstalledByManifestDiff
              && pinValue !== null && pinValue !== spec
            if (pinnedForIdentification) {
              declareProfileDependency(config.profile, name, pinValue, activeProfileDir)
            }
            // #928: an update is remove-then-add, and a host killed between
            // the two leaves a package that is simply gone — with no record
            // of what was being attempted, because the completion log never
            // runs. Write the intent first, so the log can answer "where did
            // my plugin go" after the fact.
            logEvent('info', 'update-start', `${name} -> ${target} (profile ${config.profile})`)
            // A live hot mount is an include tree holding an ABSOLUTE file URL
            // into node_modules. pnpm replaces that directory while the tree
            // is still mounted, and the tree's next import of the old path
            // fails with ERR_MODULE_NOT_FOUND — reported as THIS update's
            // failure, rolled back, every time (#1022). Drop the mount first:
            // the files are about to be replaced anyway, and the market
            // already tells the user the new build needs a restart.
            // Only a package the profile's bundle layer composes again is
            // dropped: that is the one whose mount comes back on the next
            // start, and the one the report is about — the market re-adds a
            // newly enabled plugin to that list itself (#696). A mount with no
            // durable row behind it is the only thing keeping such a package
            // running, so this leaves it alone.
            if (listHotMounts().includes(name) && readProfileBundles(activeProfileDir).includes(name)) {
              const dropped = await hotUnmount(name)
              logEvent('info', 'update', `${name}: hot mount dropped before the files are replaced (#1022)${dropped ? '' : ' (no live handle)'}`)
            }
            // Even when a candidate was mature during validation, pnpm may
            // reject the operation because another lockfile entry is young or
            // the registry changes. Never retry this update with an age bypass.
            if (!assertDrainMutation(request, response)) return
            let checkoutSource: Extract<UpdateRollbackSource, { kind: 'linked-checkout' }> | null = null
            if (originalLink !== null) {
              if (commands.busy?.() === true || commands.packageWritesSettled?.() === false) {
                sendJson(response, 409, { busy: true, error: 'another plugin operation is running' })
                return
              }
              try {
                const prepared = withIdleProfile(activeProfileDir, () => {
                  const current = captureUpdateManifest()
                  if (!current.ok || current.snapshot.dependencies[name] !== originalLink) {
                    throw new Error('the local dependency changed. Refresh the market before switching')
                  }
                  const lockfileBefore = captureProfileLockfile()
                  const link = detachCheckoutLink(activeProfileDir, name, originalLink, saved => {
                    checkoutLinks.record({ name, spec: originalLink, rawTarget: saved.rawTarget })
                  })
                  return { link, manifestBefore: current.snapshot, lockfileBefore }
                })
                if (prepared === null) {
                  sendJson(response, 409, { busy: true, error: 'another plugin operation is running' })
                  return
                }
                if (prepared.link !== null) {
                  checkoutSource = { ...prepared, kind: 'linked-checkout', link: prepared.link, target }
                  switchedCheckout = name
                  rollbackPlan = { available: true, source: checkoutSource }
                }
              } catch (error) {
                const detail = error instanceof Error ? error.message : String(error)
                sendJson(response, 409, {
                  targetChanged: true,
                  error: `无法安全断开本地插件链接（${detail}）。请检查链接后重试。 / Could not safely disconnect the local plugin link (${detail}). Check the link and try again.`,
                })
                return
              }
            }
            const detachedCheckout = checkoutSource?.link
            const runCheckoutSwitch = detachedCheckout === undefined ? undefined : async (profile: string, args: string[]) => {
              if (args[0] !== 'store') {
                const prepared = withIdleProfile(activeProfileDir, () => {
                  const current = captureUpdateManifest()
                  const dependency = current.ok ? current.snapshot.dependencies[name] : undefined
                  if (!current.ok || (dependency !== originalLink && dependency !== target)) {
                    throw new Error('the profile dependency changed after the switch started')
                  }
                  keepCheckoutDetached(detachedCheckout)
                  return true
                })
                if (prepared === null) throw new Error('another plugin operation is running')
              }
              return commands.runPlugin(profile, args)
            }
            let result: InstallResult
            try {
              result = enforceMatureReleaseAge
                ? await runMaturePluginUpdate(config.profile, addArgs)
                : await runPlugin(config.profile, addArgs, false, runCheckoutSwitch)
            } catch (error) {
              if (checkoutSource !== null && commands.busy?.() !== true) {
                const attached = restoreLinkedUpdate(name, checkoutSource, false)
                if (!attached.ok) logEvent('warn', 'update-rollback', `${name}: could not reconnect the checkout — ${attached.detail}`)
              }
              throw error
            }
            drainPhaseOf(request)?.('verifying')
            if (result.selfSwapped === true) {
              // The host swapped the running market for the new build while it
              // ran this very request (see `updateInPlace`): this instance is
              // disposed, and everything below asks it for services it no
              // longer has — the loader inventory above all. The answer is
              // already in the result, and the new instance is serving.
              invalidateUpdates()
              if (result.exitCode === 0) {
                logEvent('info', 'update', `${name}: the host swapped in the new build while answering this request`)
                sendJson(response, 200, {
                  ok: true,
                  name,
                  selfSwapped: true,
                  // The page is still the old one: say so, so the market's own
                  // "apply now" prompt (which only reloads the page here) shows.
                  activation: {
                    [name]: {
                      state: 'restart',
                      bundle: true,
                      hot: false,
                      reasons: ['新版本已经换上，刷新页面就能用上。 / The new version is already running; reload the page to use it.'],
                    },
                  },
                })
              } else {
                logEvent('error', 'update', `${name}: the host replaced the running market and the update did not hold — ${result.stderr.slice(0, 400)}`)
                sendJson(response, 502, {
                  ok: false,
                  error: result.stderr,
                  ...(result.refusalCode === undefined ? {} : { failureCode: result.refusalCode }),
                })
              }
              return
            }
            if (checkoutSource !== null && result.repairOnRestart === true) {
              // A direct add can time out without a remove/reinstall journal
              // (#928). Wait for the manager before reattaching a checkout
              // pnpm might still replace.
              logEvent('warn', 'update', `${name}: the desktop manager did not settle during the source switch. The checkout is retained.`)
              sendJson(response, 502, {
                ok: false,
                timedOut: result.timedOut,
                failureCode: result.refusalCode,
                error: '宿主尚未完成切换，源码仍在。等插件管理器结束后检查当前安装来源。如果 profile 仍指向本地但链接缺失，请完全退出 DSH，再恢复原链接。 / The plugin manager has not settled the switch. Your checkout is intact. Check the installed source once it finishes. If the profile still declares the local checkout and its link is missing, quit DSH before reconnecting the link.',
              })
              return
            }
            const cancelled = result.cancelled
            // The pin above is the market's own write, so it is undone whenever
            // pnpm did not replace it. Measured on pnpm 11.7.0 and 12.4.1, a
            // bare `add` of a floating git URL rewrites the manifest back to
            // the floating specifier as it re-resolves, which makes this a
            // no-op on every normal run. It is the safety net for the runs that
            // do not: a declaration left pinned to the old commit would
            // silently freeze a plugin the user believes is floating. Only that
            // one dependency is touched, so a bundle row the run legitimately
            // added is left alone.
            if (pinnedForIdentification
              && readProfileManifestSnapshot(config.profile, activeProfileDir).dependencies[name] === pinValue) {
              declareProfileDependency(config.profile, name, spec, activeProfileDir)
            }
            const rollbackAttemptBuild = async (): Promise<{ ok: boolean; detail: string | null }> => {
              if (rollbackPlan.available) {
                return executeUpdateRollback(name, manifestBefore, rollbackPlan.source, enforceMatureReleaseAge)
              }
              restoreProfileManifest(config.profile, manifestBefore, activeProfileDir)
              const lockRestore = rollbackPlan.lockfileBefore === undefined
                ? { ok: true, detail: null }
                : restoreProfileLockfile(rollbackPlan.lockfileBefore)
              return {
                ok: false,
                detail: lockRestore.ok ? rollbackPlan.detail : `${rollbackPlan.detail}; ${lockRestore.detail ?? 'the lockfile could not be restored'}`,
              }
            }
            let rollbackOk = true
            let rollbackDetail: string | null = null
            let hardFailureRollbackError: string | null = null
            if (checkoutSource !== null
              && (cancelled || result.busy === true || result.wroteNothing === true
                || pnpmNeverStarted(result) || pnpmRefusedYoungRelease(result))) {
              const restored = restoreLinkedUpdate(name, checkoutSource, cancelled)
              rollbackOk = restored.ok
              rollbackDetail = restored.detail
              if (!restored.ok) {
                hardFailureRollbackError = `${name} 的本地链接未能恢复（${restored.detail}）。请检查 profile 的安装记录与链接。 / The local link for ${name} could not be restored (${restored.detail}). Check the profile dependency and link.`
                logEvent('warn', 'update-rollback', hardFailureRollbackError)
              }
            }
            // Set when this failure made the market drop the plugin's own
            // declaration (#663). The client needs it in the ANSWER as well as
            // in state.json: the notice has to appear on the failure the user
            // is looking at, not only after a reload.
            let removedDeclaration: { name: string; spec: string; reason: BrokenReason } | null = null
            // A non-zero exit or timeout can happen after pnpm has replaced
            // both package.json and node_modules. Restoring the manifest alone
            // leaves the rejected build running after restart. Reinstall the
            // exact prior source identity unless the host rejected the start
            // as busy or the user deliberately cancelled and chose to inspect
            // the resulting partial state.
            // pnpm never launched (#502): nothing was written, so there is
            // nothing to restore — and the notice this block produces when a
            // rollback cannot be verified ("inspect this profile before
            // restarting") would be alarm over an untouched profile, on top
            // of a failure the user already cannot act on from here.
            // The host holds the package's files open (#608): pnpm staged the
            // new build beside the old one and the final rename was refused.
            // Reinstalling the previous build would run that same rename
            // against the same open handles, so it is not attempted. What can
            // be put back from here is the durable state — package.json,
            // which the host may have rewritten before pnpm ran (#65), and
            // pnpm-lock.yaml, which pnpm rewrites before it links — and
            // whether the previous build still has a loadable entry is checked
            // rather than assumed: pnpm clears as much of the target directory
            // as it can before retrying the rename, so files beside the locked
            // one can already be gone.
            const keepLockedBuild = (): { ok: boolean; detail: string | null; missingEntry: boolean } => {
              restoreProfileManifest(config.profile, manifestBefore, activeProfileDir)
              const lock = lockfileCapture.ok
                ? restoreProfileLockfile(lockfileCapture.snapshot)
                : { ok: false, detail: lockfileCapture.detail }
              // The entry check runs BEFORE the lockfile's verdict, because it
              // does not depend on it and it is the one that decides whether
              // the profile may keep declaring this package. Answering the
              // lockfile first hard-coded `missingEntry: false` (#663 review):
              // a build pnpm had already emptied then fell to the "could not be
              // fully restored" branch — which only logs — while
              // `restoreProfileManifest` above had ALREADY put the declaration
              // back. The next start failed composition, which is the exact
              // failure this branch exists to prevent.
              if (!hasLoadableEntry(activeProfileDir, name)) {
                const incomplete = 'the previous build is incomplete (package.json or its entry file is missing)'
                return {
                  ok: false,
                  // The lockfile's own reason is worth keeping on the record:
                  // it is logged beside this verdict, and losing it would make
                  // "why was nothing restored" unanswerable.
                  detail: lock.ok || lock.detail === null ? incomplete : `${incomplete} — ${lock.detail}`,
                  missingEntry: true,
                }
              }
              if (!lock.ok) return { ...lock, missingEntry: false }
              return { ok: true, detail: null, missingEntry: false }
            }

            /**
             * Stop declaring a package whose directory can no longer compose
             * (#663).
             *
             * This is the one thing the market CAN do about the failure that
             * brought it here. pnpm was refused when it tried to rename this
             * plugin's new build over the old directory because a live process
             * holds the directory open (measured: `EBUSY` on the emptied
             * directory itself, so the lock is on the directory, not on a file
             * inside it). Moving that directory aside, or deleting it — the two
             * remedies the report asked for — are the SAME rename and delete
             * pnpm just had refused, so both would fail here too.
             *
             * What is left, and what is actually enough: the harm is not the
             * leftover directory, it is that the profile still DECLARES it.
             * Composition stats the declared package's `package.json`, gets
             * ENOENT, and on Desktop the window never opens — the reporter's
             * only way out was uninstalling by hand, losing the version pin.
             * Dropping the declaration removes that failure outright, touches
             * nothing the user owns, and leaves the directory exactly where the
             * user can retry it after quitting DSH.
             *
             * `hasLoadableEntry` is the market's own answer to "can this build
             * load" — it is what the message we are replacing already asserts,
             * and what the install path acts on when an installed package fails
             * it. Acting on it here rather than inventing a second, narrower
             * probe keeps one answer to one question.
             */
            const dropBrokenDeclaration = (reason: string, kind: BrokenReason = 'incomplete-build-locked'): void => {
              const spec = manifestBefore.dependencies[name] ?? ''
              const dropped = dropFromManifest(config.profile, name, activeProfileDir)
              const fresh = readStateForChange()
              const brokenPlugins = {
                ...(fresh.brokenPlugins ?? {}),
                [name]: { spec, reason: kind, at: new Date().toISOString() },
              }
              marketState.brokenPlugins = brokenPlugins
              writeMarketState(activeProfileDir, { ...fresh, brokenPlugins })
              // The log line is the durable record: the notice is per-session,
              // and the plugin is gone from the installed list — so without
              // this, "my plugin disappeared" has no answer anywhere.
              logEvent('error', 'update-removed-declaration',
                `${name}: ${reason}; removed from the profile's dependencies and dsh.profile.bundles so the next start can compose — reinstall it from the market after quitting DSH`
                + (dropped ? '' : ' (nothing to drop: the profile did not declare it under either key)'))
            }
            if (result.repairOnRestart === true) {
              // The manager stopped answering and may already have removed the
              // package. Restoring through it would block on the profile lock
              // it still holds, so the journal repairs the profile on the next
              // start instead (#928).
              logEvent('warn', 'update',
                `${name}: the desktop manager did not settle; the removal will be finished or undone on the next start`)
            }
            if ((result.exitCode !== 0 || result.timedOut) && !cancelled && result.busy !== true
              && !pnpmNeverStarted(result)
              // The manager never settled (#928): the profile may be
              // half-updated, and its write lock is still held by whatever
              // stopped answering. Nothing the route can do here can restore
              // it; the market's journal does that on the next start.
              && result.repairOnRestart !== true
              // The host refused before running pnpm (#897): nothing was
              // written, so there is nothing to restore — and the "could not
              // verify restoration, inspect this profile" warning this block
              // raises on a failed rollback would be alarm about an untouched
              // profile.
              && result.wroteNothing !== true
              // pnpm ran, then refused a too-young release without writing
              // (#919). Same untouched profile; skipping the rollback keeps
              // the release-age reason visible instead of covering it with a
              // false "restoration could not be verified" alarm.
              && !pnpmRefusedYoungRelease(result)
              // The child booted the profile again and lost the host port
              // AFTER pnpm wrote this update (#975). Rolling back would
              // undo a build that is already on disk.
              && !(isHostPortCollision(result) && updateApplied({
                profile: config.profile,
                name,
                isGit,
                beforeVersion,
                beforeCommit,
                spec,
                explicitDir: activeProfileDir,
              }))) {
              if (checkoutSource === null && pnpmBlockedByOpenFiles(result)) {
                const kept = keepLockedBuild()
                rollbackOk = kept.ok
                rollbackDetail = kept.detail
                if (kept.ok) {
                  // A short answer of its own: the client shows only the tail
                  // of stderr, which would be the English half of the
                  // classifier's explanation. The long form stays in stderr.
                  hardFailureRollbackError = `${name} 更新未生效：运行中的 DSH 占用着它的文件，pnpm 无法替换目录；package.json 与 pnpm-lock.yaml 已恢复为更新前的版本，更新前构建的入口仍在。请完全退出 DSH 后再更新一次。 / ${name} update did not apply: the running DSH holds its files open and pnpm could not replace the directory; package.json and pnpm-lock.yaml are back to the previous version and the previous build still has its entry. Quit DSH completely and update again.`
                  logEvent('warn', 'update', `${name}: the running host holds its files open, so the update did not apply; package.json and pnpm-lock.yaml restored, previous build still has a loadable entry, nothing reinstalled`)
                } else if (kept.missingEntry) {
                  // Nothing worth keeping AND nothing composable: the profile
                  // must stop declaring it, or the next start is the one that
                  // finds out (#663).
                  dropBrokenDeclaration('the update was blocked by open files and the previous build is incomplete')
                  removedDeclaration = { name, spec: manifestBefore.dependencies[name] ?? '', reason: 'incomplete-build-locked' }
                  hardFailureRollbackError = `${name} 更新未生效：运行中的 DSH 占用着它的文件，pnpm 无法替换目录，而且更新前的构建已经残缺。留着一个「声明了却装不起来」的插件会让下一次启动卡在 profile 组装——桌面端会直接打不开窗口——所以市场已经把它从 package.json 与 dsh.profile.bundles 里移除了。目录本身没有被删（它的子进程正占用着，DSH 运行时无法移除），版本声明已记下：**完全退出 DSH 之后**在市场里重新安装它即可。 / ${name} update did not apply: the running DSH holds its files open, pnpm could not replace the directory, and the previous build is already incomplete. Leaving a declared-but-uninstallable plugin behind makes the next start fail during profile composition — on Desktop the window does not open at all — so the market removed it from package.json and dsh.profile.bundles. The directory itself was not deleted (this plugin's own process holds it open, which is why DSH cannot remove it while running); the version it had is recorded: reinstall it from the market after quitting DSH completely.`
                  logEvent('error', 'update-rollback', `${name}: the running host holds its files open and the previous state could not be fully restored — ${kept.detail ?? 'unknown'}`)
                } else {
                  hardFailureRollbackError = `${name} 更新未生效：运行中的 DSH 占用着它的文件，pnpm 无法替换目录，且更新前的状态未能完整恢复（${kept.detail ?? 'unknown'}）。DSH 运行期间无法重装，请完全退出 DSH 后再更新一次。 / ${name} update did not apply: the running DSH holds its files open and pnpm could not replace the directory, and the previous state could not be fully restored (${kept.detail ?? 'unknown'}). It cannot be reinstalled while DSH is running; quit DSH completely and update again.`
                  logEvent('error', 'update-rollback', `${name}: the running host holds its files open and the previous state could not be fully restored — ${kept.detail ?? 'unknown'}`)
                }
              } else {
                const rollback = await rollbackAttemptBuild()
                rollbackOk = rollback.ok
                rollbackDetail = rollback.detail
                if (rollback.ok) {
                  logEvent('warn', 'update', `${name}: failed update command; previous build restored and verified`)
                } else {
                  const cause = pnpmFailureMessage(result, activeProfileDir)
                  const detailRaw = rollback.detail ?? 'unknown'
                  const detailParts = detailRaw.split(' / ')
                  const detailZh = detailParts.length === 2
                    && /[\u3400-\u9FFF]/.test(detailParts[0]!)
                    && !/[\u3400-\u9FFF]/.test(detailParts[1]!)
                    ? detailParts[0]! : detailRaw
                  const detailEn = detailParts.length === 2
                    && /[\u3400-\u9FFF]/.test(detailParts[0]!)
                    && !/[\u3400-\u9FFF]/.test(detailParts[1]!)
                    ? detailParts[1]! : detailRaw
                  const rollbackNotice = checkoutSource !== null
                    ? `${name} 换用线上版本失败，源码仍在，但无法恢复 profile 中的链接（${detailZh}）。请完全退出 DSH 后检查本地插件链接。 / The switch to the online release failed for ${name}. The checkout is intact, but its profile link could not be restored (${detailEn}). Quit DSH before inspecting that link.`
                    : `${name} 更新失败，且更新前的构建未能验证恢复（${detailZh}）；请先检查该 profile，再重新启动。 / ${name} update failed and restoration of the previous build could not be verified (${detailEn}); inspect this profile before restarting.`
                  hardFailureRollbackError = cause === undefined ? rollbackNotice : `${cause}\n${rollbackNotice}`
                  logEvent('error', 'update-rollback', `${name}: failed update command and restoration of the previous build could not be verified — ${rollback.detail ?? 'unknown'}`)
                }
              }
            }
            // A cancel is left as the user found it — except when it landed
            // while pnpm was swapping the directory (#663). pnpm empties the
            // target before it retries the rename, so a cancel at that point
            // leaves the same declared-but-empty shell the open-file refusal
            // above leaves, and the next start fails composition the same way:
            // the reporter's Desktop crashed twice before its own recovery
            // helper switched the plugin off. The branch above keys on pnpm's
            // error text, which a cancelled run never produces, so it never
            // ran. The question it asks does not depend on how the run ended —
            // can this package still load? — so ask it here too. A cancel that
            // left the previous build intact (the common case) is untouched.
            if (checkoutSource === null && cancelled && !hasLoadableEntry(activeProfileDir, name)) {
              const kept = keepLockedBuild()
              if (kept.missingEntry) {
                dropBrokenDeclaration('the update was cancelled while pnpm was replacing the directory, and the previous build is incomplete', 'incomplete-build-cancelled')
                removedDeclaration = { name, spec: manifestBefore.dependencies[name] ?? '', reason: 'incomplete-build-cancelled' }
              }
            }
            let ok = result.exitCode === 0 && !result.timedOut && !cancelled
            if (!ok && !cancelled && isHostPortCollision(result) && updateApplied({
              profile: config.profile,
              name,
              isGit,
              beforeVersion,
              beforeCommit,
              spec,
              explicitDir: activeProfileDir,
            })) {
              ok = true
              logEvent('info', 'update', `${name}: command exited after the host port was already in use; the new build is on disk, treating as success (#975)`)
            }
            let stale = false
            let versionFailureCode: 'DOWNGRADE_DETECTED' | 'RESOLVED_VERSION_MISMATCH' | null = null
            let versionFailureError: string | null = null
            let activation: Record<string, ReturnType<typeof verifyActivation>> | undefined
            if (ok) {
              if (restore) {
                // Restore succeeds when the spec is no longer local, even if
                // the checkout already sat on the same version as latest.
                const afterSpec = readInstalled(config.profile, activeProfileDir)[name]
                const stillLocal = afterSpec !== undefined && isLocalSpec(afterSpec)
                if (stillLocal) {
                  ok = false
                  if (checkoutSource !== null) {
                    const restored = await rollbackAttemptBuild()
                    rollbackOk = restored.ok
                    rollbackDetail = restored.detail
                  }
                }
              } else {
                stale = isStaleUpdate({
                  isGit,
                  beforeVersion,
                  afterVersion: readInstalledVersion(config.profile, name, activeProfileDir),
                  beforeCommit,
                  afterCommit: isGit ? gitIdentityCommit(spec) : null,
                })
                if (stale) ok = false
              }
            }
            // Verify the bytes that landed against the pin this run asked for.
            // When the route already sent an exact `name@x.y.z` (#496), that
            // pin is authoritative: Desktop's install boundary must not be
            // allowed to lower the bar by reporting a different
            // `resolvedNpmVersion`. Only a floating dist-tag target (registry
            // metadata unavailable, so the add still says `@latest`/`@beta`)
            // adopts the boundary's reported pin — that is the version the
            // host actually handed to pnpm.
            //
            // Getting LESS than the pin is still a mismatch (including the
            // historical `@latest` + minimumReleaseAge silent-hold shape,
            // when a floating tag is what was sent). A version above the pin
            // is only possible on a floating target whose resolver moved
            // forward mid-download; that stays accepted.
            if (ok && (usesNpmUpdateTarget || releaseUpdate !== null)) {
              const floatingDistTag = expectedNpmVersion === null
              if (
                floatingDistTag
                && typeof result.resolvedNpmVersion === 'string'
                && result.resolvedNpmVersion !== ''
              ) {
                expectedNpmVersion = result.resolvedNpmVersion
              }
              const afterVersion = readInstalledVersion(config.profile, name, activeProfileDir)
              const direction = beforeVersion !== null && afterVersion !== null
                ? compareVersions(afterVersion, beforeVersion)
                : null
              const unexpectedDowngrade = selfChannel === null && direction !== null && direction < 0
              // Only a version BELOW the target is a mismatch. `latest` can move
              // forward while pnpm is still downloading — a large plugin gives
              // the author minutes of window — and rejecting the newer release
              // that arrives would roll back a good update and report it as a
              // failure. Getting less than we asked for is the actual symptom.
              const target = expectedNpmVersion
              const targetOrder = target !== null && afterVersion !== null
                ? compareVersions(afterVersion, target)
                : null
              const targetMismatch = releaseUpdate !== null ? afterVersion !== target : target !== null && (
                afterVersion === null
                || (targetOrder !== null
                  // Comparable: getting LESS than we asked for is the symptom.
                  // A version above the target is `latest` moving forward while
                  // pnpm was still downloading, which is a good update.
                  ? targetOrder < 0
                  // Not comparable as semver. With no way to tell forward from
                  // back, keep the exact check this replaced.
                  : afterVersion !== target)
              )
              if (unexpectedDowngrade || targetMismatch) {
                versionFailureCode = unexpectedDowngrade ? 'DOWNGRADE_DETECTED' : 'RESOLVED_VERSION_MISMATCH'
                ok = false
                const rollback = await rollbackAttemptBuild()
                rollbackOk = rollback.ok
                rollbackDetail = rollback.detail
                const mismatchZh = unexpectedDowngrade
                  ? `${name} 更新实际解析为 v${afterVersion ?? 'unknown'}，低于更新前的 v${beforeVersion ?? 'unknown'}；已拒绝降级`
                  : `${name} 更新目标为 v${expectedNpmVersion ?? 'unknown'}，但实际安装为 v${afterVersion ?? 'unknown'}`
                const mismatchEn = unexpectedDowngrade
                  ? `${name} resolved to v${afterVersion ?? 'unknown'}, below the installed v${beforeVersion ?? 'unknown'}; the downgrade was rejected`
                  : `${name} targeted v${expectedNpmVersion ?? 'unknown'} but installed v${afterVersion ?? 'unknown'}`
                versionFailureError = rollback.ok
                  ? `${mismatchZh}；已自动恢复原版本。 / ${mismatchEn}; the previous build was restored.`
                  : `${mismatchZh}；回滚未能验证恢复原版本（${rollback.detail ?? 'unknown'}）。 / ${mismatchEn}; restoration of the previous build could not be verified (${rollback.detail ?? 'unknown'}).`
                logEvent('error', 'update-version',
                  `${name}: ${versionFailureCode} before=${beforeVersion ?? 'unknown'} expected=${expectedNpmVersion ?? 'unknown'} actual=${afterVersion ?? 'unknown'}${rollback.ok ? '; previous build restored' : `; rollback failed: ${rollback.detail ?? 'unknown'}`}`)
              }
            }
            // The new build has to be loadable (#159). pnpm exits 0 for any
            // tarball it can extract, and the version really did change, so
            // nothing above notices a package that arrived without its entry
            // artifact — a registry mirror serving a source-only tarball for
            // a just-published version is the reported case, a plugin author
            // shipping a broken `files` list is the other one.
            //
            // Activation cannot stand in for this check: a package updating
            // ITSELF still reports live, because the running fiber belongs to
            // the OLD code that is already in memory. The failure only
            // surfaces on the next boot, as a profile that will not start.
            // The directory a dependency is installed under must hold the
            // package it is named for: DSH Desktop composes a profile by that
            // rule and refuses to start otherwise ("profile package identity
            // is invalid", #694). An upstream rename lands exactly there — the
            // new commit's package.json names another package, pnpm installs
            // it under the old dependency key and exits 0, and nothing above
            // looks at the name. Only a mismatch THIS update introduced counts;
            // whatever the directory held before is not this run's to judge.
            let renamedTo: string | null = null
            if (ok && beforePackageName === name) {
              const afterPackageName = readInstalledPackageName(config.profile, name, activeProfileDir)
              if (afterPackageName !== null && afterPackageName !== name) {
                renamedTo = afterPackageName
                ok = false
                const rollback = await rollbackAttemptBuild()
                rollbackOk = rollback.ok
                rollbackDetail = rollback.detail
                logEvent('error', 'update',
                  `${name}: the update installed a package named ${afterPackageName} (renamed upstream) — ${rollback.ok ? 'previous build restored' : `could not restore previous files: ${rollback.detail ?? 'unknown'}`}`)
              }
            }
            let brokenEntry = false
            if (ok && !hasLoadableEntry(activeProfileDir, name)) {
              brokenEntry = true
              ok = false
              const rollback = await rollbackAttemptBuild()
              rollbackOk = rollback.ok
              rollbackDetail = rollback.detail
              logEvent('error', 'update',
                `${name}: updated build has no loadable entry — ${rollback.ok ? 'previous build restored' : `could not restore previous files: ${rollback.detail ?? 'unknown'}`}`)
            }
            // Composition-level boot check for the remaining brick shapes:
            // duplicate loader entry ids, unparseable bundle patches, or
            // bundle layers that no longer resolve. hasLoadableEntry cannot
            // see these because the entry file exists — the profile still
            // cannot boot until the next start.
            let trialError: string | null = null
            if (ok) {
              const stack = readBundleStack(activeProfileDir, config.dshInstallDir)
              const trial = trialValidate(activeProfileDir, stack.community, hostAnchorOption)
              if (!trial.ok) {
                ok = false
                // Name the LAYER, not only the message: the first error is
                // often about a different bundle than the one being updated
                // (#688 — the official dsh-web-app's patch list, blamed on
                // whatever plugin the user happened to update), and a message
                // without the layer reads as an accusation of the wrong package.
                const firstIssue = trial.errors[0]
                const first = firstIssue === undefined
                  ? 'the composition would not boot'
                  : `${firstIssue.layer}: ${firstIssue.message}`
                const rollback = await rollbackAttemptBuild()
                rollbackOk = rollback.ok
                rollbackDetail = rollback.detail
                // Keep the rollback trace in the log. Repeating it in both
                // languages can push the recovery command past the UI limit.
                trialError = rollback.ok
                  ? `${name} 更新后未通过启动检查（${first}）。已恢复原版本文件，请解决上述问题后重试。 / The startup check failed after updating ${name} (${first}). The previous build was restored. Resolve the reported problem before trying again.`
                  : `${name} 更新后未通过启动检查（${first}）。回滚未能恢复原版本文件，请运行 dsh plugin --profile ${config.profile} install 手工恢复。详情见市场日志。 / The startup check failed after updating ${name} (${first}). The previous files could not be restored. Run 'dsh plugin --profile ${config.profile} install' to recover. See the market log for details.`
                logEvent('error', 'update',
                  `${name}: trial validation failed — ${first}${rollback.ok ? '; previous build restored' : `; could not restore previous files: ${rollback.detail ?? 'unknown'}`}`)
              }
            }
            let compatibility: {
              code: 'soft-incompatible'
              risks: CompatibilityRisk[]
              shadowedNames?: DuplicateName[]
              brokenBundles?: Array<{ name: string; reason: string }>
              rollbackId?: string
              rollbackUnavailable?: string
            } | undefined
            if (ok) {
              updateLanded = true
              invalidateUpdates()
              // Remembered, not just reported: the listing recomputes
              // activation on every page load and would otherwise call this
              // live again the moment the user refreshed.
              // A host that swaps the new build in itself (HMR: `applied`) left
              // no old module running, so there is nothing stale to remember
              // or to ask a restart for — and the remembered flag would keep
              // saying "restart" on every later page load.
              const staleModule = wasLive && result.liveSwap !== true
              if (staleModule) replacedWhileLive.add(name)
              else replacedWhileLive.delete(name)
              if (!disposed) {
                try {
                  activation = {
                    [name]: activationAfterReplace(
                      verifyActivation(config.profile, name, liveNames(), activeProfileDir, disabled.has(name)),
                      staleModule,
                    ),
                  }
                } catch {
                  // The host disposed this market context while reloading the updated plugin (#1360).
                }
              }
              const after = assessCompatibilityFromReport(activeProfileDir, analyzeActiveProfile())
              const risks = introducedRisks(compatibilityBefore, after)
              // An update can introduce shadowing too: a bundle migration
              // moves a plugin between layers, which is exactly the shape
              // #230 reported (bundle layer vs user patch layer).
              const shadowed = introducedDuplicateNames(compatibilityBefore, after)
              // See the install route: an update is the operation the #222
              // report actually hit.
              const bundleCheck = checkClientBundle(config.profile, name, activeProfileDir)
              const brokenBundles = newlyBrokenBundles(
                bundlesBefore,
                [
                  ...(bundleCheck.ok ? [] : [{ name, reason: bundleCheck.reason ?? 'parse failed' }]),
                  ...brokenClientBundles(config.profile, activeProfileDir),
                ].filter((entry, index, all) => all.findIndex(other => other.name === entry.name) === index),
              )
              const needsRollback = risks.length > 0 || brokenBundles.length > 0
              // Shadowing alone stays informational (#913): still reported so the
              // operator can look, but it proves nothing broke — so it must not
              // arm a rollback button or claim the previous state was lost.
              if (needsRollback || shadowed.length > 0) {
                const rollbackId = needsRollback && rollbackPlan.available
                  ? savePendingRollback({
                      kind: 'update',
                      names: [name],
                      manifestBefore,
                      updateSource: rollbackPlan.source,
                      preserveProfilePolicy: enforceMatureReleaseAge,
                    })
                  : null
                compatibility = {
                  code: 'soft-incompatible',
                  risks,
                  shadowedNames: shadowed.length > 0 ? shadowed : undefined,
                  brokenBundles: brokenBundles.length > 0 ? brokenBundles : undefined,
                  ...(needsRollback
                    ? rollbackId !== null
                      ? { rollbackId }
                      : {
                        rollbackUnavailable: rollbackPlan.available
                          ? `更新完成后无法安全捕获 profile 状态（${previousVersionZh}），因此自动回滚不可用；需要时请从可信来源手工重新安装先前版本。 / The post-update profile state could not be captured safely (${previousVersionEn}), so automatic rollback is unavailable. Reinstall the prior version manually from a trusted source if needed.`
                          : rollbackPlan.detail,
                        }
                    : {}),
                }
                if (brokenBundles.length > 0) {
                  logEvent('error', 'update-bundle', `${brokenBundles.map(entry => `${entry.name}: ${entry.reason}`).join('; ')}`)
                }
                if (risks.length > 0) {
                  logEvent('warn', 'update-compat', `${name}: introduced host-compatibility risks — ${risks.map(risk => `${risk.peer}@${risk.range} vs ${risk.resolved}`).join('; ')}`)
                }
                if (shadowed.length > 0) {
                  logEvent('warn', 'update-shadow', `${name}: introduced cross-layer duplicate loader names — ${shadowed.map(entry => `${entry.name} (${entry.layers.join(' + ')})`).join('; ')}`)
                }
              }
            }
            // Diagnose the stale outcome with EVIDENCE (#45 by @ayingQAQ):
            // only blame pnpm's fresh-release wait when the target's latest
            // release really is young; otherwise be honest that the cause is
            // unconfirmed. Git installs never hit the age gate.
            const youngRelease = stale && !isGit ? await latestPublishedRecently(name) : false
            const staleReason = stale ? (youngRelease === true ? 'release-age' : 'unknown') : null
            const staleError = !stale
              ? null
              : staleReason === 'release-age'
                ? '这个新版本刚发布不久。为了安全，系统默认会等它发布满一天后再安装——刚发布的版本偶尔会被发现问题然后撤回。可以明天再试，或点「立即更新」不再等待。 / This version was just released; for safety, installs normally wait about a day after a release. Try again tomorrow, or click "Update now" to install it right away.'
                : '更新命令执行完成，但版本没有变化，原因未能确认。点「立即更新」重试通常能解决；若仍不行，请导出日志反馈。 / The update command completed but the version did not change; the cause could not be confirmed. Clicking "Update now" to retry usually resolves it — if not, export the log and report it.'
            // Actionable, because the user's own recovery is the right one:
            // the bad artifact is cached under its integrity hash, so a plain
            // re-add reuses it — the package has to be removed first.
            const brokenEntryError = !brokenEntry ? null
              : rollbackOk
                ? `${name} 更新后缺少入口文件（package.json 的 main/exports 指向的文件不存在），已自动回滚并重新安装原版本文件，下次启动不受影响。这通常是镜像源在新版本刚发布时同步不完整；若仍需这个版本，请先卸载再从官方源重装。 / ${name} arrived without the entry file its package.json points at; the previous build was restored, so the next boot is unaffected. A registry mirror serving an incomplete tarball for a just-published version is the usual cause — remove the package and reinstall from the official registry if you still want this version.`
                : `${name} 更新后缺少入口文件（package.json 的 main/exports 指向的文件不存在），且未能验证恢复原版本文件（${rollbackDetail ?? 'unknown'}）；请先检查该 profile，再重新启动。 / ${name} arrived without the entry file its package.json points at, and restoration of the previous build could not be verified (${rollbackDetail ?? 'unknown'}); inspect this profile before restarting.`

            // Actionable for the same reason: the fix is a reinstall under the
            // new name, which the market cannot do on its own without also
            // rewriting the profile's bundle list.
            const renamedError = renamedTo === null ? null
              : rollbackOk
                ? `${name} 的上游已把包改名为 ${renamedTo}：新版本会装在旧名字下，DSH 下次启动会拒绝这个 profile，所以本次更新已自动回滚、原版本已恢复。目录如果声明了这次改名，「已安装」里会出现迁移入口。 / ${name} was renamed upstream to ${renamedTo}: the new version would sit under the old name and DSH would refuse to start this profile, so the update was rolled back and the previous build restored. If the catalog declares this rename, the installed list offers the migration.`
                : `${name} 的上游已把包改名为 ${renamedTo}，且未能验证恢复原版本（${rollbackDetail ?? 'unknown'}）。 / ${name} was renamed upstream to ${renamedTo}, and restoration of the previous build could not be verified (${rollbackDetail ?? 'unknown'}).`

            const cancelDiff = cancelled ? changedSince(beforeInstalled) : null
            if (cancelDiff !== null && checkoutSource !== null && !rollbackOk) {
              if (!cancelDiff.changed.includes(name)) cancelDiff.changed.push(name)
              cancelDiff.partial = true
            }
            // Build-script blocks hit updates too (#69): a leftover invalid
            // allowBuilds entry (pnpm's placeholder bug, #56) or a newly
            // build-required dep fails the add with ERR_PNPM_IGNORED_BUILDS.
            // Reporting the blocked packages here gives the client the same
            // approve-and-retry banner the install flow has had since #6.
            // Same rule as the install route (#754): a failure that merely
            // MENTIONS a skipped build is not a failure ABOUT one, and offering
            // to approve it sends the user to press a button that cannot help.
            const ignoredBuilds = cancelled
              ? undefined
              : ok
                ? (Array.isArray(result.ignoredBuilds) && result.ignoredBuilds.length > 0 ? [...result.ignoredBuilds] : undefined)
                : failedOnBlockedBuilds(result) ? blockedBuilds(result) : undefined
            if (ok) clearBrokenPlugin(name)
            // #1093: the same leftover rows, on the update side. The old
            // version's `minimumReleaseAgeExclude` row outlives the update and
            // points at a build that is no longer on disk. Rows naming the
            // version that IS installed stay: a fresh release may need exactly
            // that row at the next install.
            if (ok && !restore) {
              try {
                const installedNow = readInstalledVersion(config.profile, name, activeProfileDir)
                if (installedNow !== null) {
                  const staleExcludes = dropReleaseAgeExcludes(config.profile, name, activeProfileDir, installedNow)
                  if (staleExcludes.length > 0) {
                    logEvent('info', 'update', `${name}: dropped ${String(staleExcludes.length)} minimumReleaseAgeExclude row(s) for versions no longer installed`)
                  }
                }
              } catch (error) {
                logEvent('warn', 'update', `${name}: could not clear old minimumReleaseAgeExclude rows — ${error instanceof Error ? error.message : String(error)}`)
              }
            }
            // A package still installed but no longer in dsh.profile.bundles
            // after this run stops loading and says nothing (#720). The market
            // does not write that list from anything but the current list, so
            // this is the host's reconcile or something outside — and either way
            // it has left no trace until now. Name it, once, with the operation
            // that was running when it happened. Read-only: the list is also how
            // the official plugin page switches a package off (#696), so putting
            // rows back would undo a deliberate removal.
            const droppedBundles = reportDroppedBundles(
              'update',
              name,
              manifestBefore,
              new Set([name, ...(removedDeclaration === null ? [] : [removedDeclaration.name])]),
            )
            // #935: the desktop manager's removeBundle writes the bundle row
            // out FIRST and only then checks whether a live fiber still uses
            // the package — so a `bundle-in-use` refusal leaves the row gone
            // while dependencies and node_modules stay. The plugin keeps
            // running this session and silently fails to load next boot.
            // Restore the row, scoped to exactly that refusal and to this
            // operation's own target: the read-only stance in #720/#696
            // still holds for every other way a row can disappear.
            //
            // #1323: the same holds for ANY failure after the host's removal
            // step, not only that refusal. removeBundle drops the row, then
            // runs `pnpm remove`; when pnpm fails (a fresh-release wait, a
            // network error) it throws without putting the row back, so the
            // package stays installed and never loads again — and the next
            // successful install of it lands on a row that is not there.
            // Gated on the package still being on disk: a removal that really
            // happened has nothing to restore.
            if (!ok && !cancelled && (result.refusalCode === 'bundle-in-use' || existsSync(join(activeProfileDir, 'node_modules', name, 'package.json'))) && (checkoutSource === null || rollbackOk)) {
              const targetRowDropped = bundlesDroppedFromProfile(
                manifestBefore, config.profile, activeProfileDir,
                new Set(removedDeclaration === null ? [] : [removedDeclaration.name]),
              ).includes(name)
              if (targetRowDropped && addProfileBundle(activeProfileDir, name)) {
                logEvent('warn', 'update-bundles-restored',
                  `${name}: the desktop app removed its bundle row before the update failed${result.refusalCode === undefined ? '' : ` (${String(result.refusalCode)})`} — restored it so the plugin still loads on the next boot (#935, #1323)`)
              }
            }
            // A FAILED update can also drop rows it never intended to touch.
            // The rollback path ("restoration of the previous build could not
            // be verified") rewrites the manifest through pnpm and the plugin
            // command, and neither carries the bundle rows it did not own: a
            // bystander keeps its dependency and its node_modules but loses
            // its `dsh.profile.bundles` row, so it silently stops loading on
            // the next boot while this operation reported a failure about
            // something else entirely.
            //
            // Restoring is sound exactly because the operation FAILED: nobody
            // expressed a deliberate removal, and the package is still on
            // disk — putting the row back restores what the user had before
            // the operation. A successful update keeps the read-only stance
            // (#720/#696), where a missing row may be a deliberate switch-off.
            if (!ok && !cancelled && checkoutSource === null) {
              const lostRows = bundlesDroppedFromProfile(
                manifestBefore, config.profile, activeProfileDir,
                new Set(removedDeclaration === null ? [] : [removedDeclaration.name]),
              ).filter(bundle => bundle !== name
                && existsSync(join(activeProfileDir, 'node_modules', bundle, 'package.json')))
              for (const bundle of lostRows) {
                if (addProfileBundle(activeProfileDir, bundle)) {
                  logEvent('warn', 'update-bundles-restored',
                    `${bundle}: lost its dsh.profile.bundles row while ${name}'s update failed — restored it so the plugin still loads on the next boot (#720)`)
                }
              }
            }
            // The update landed: stamp it before answering (#1142). `ok` is
            // final by now — every check that can still turn a run into a
            // failure (version mismatch, rename, missing entry, trial boot)
            // has run, so a rejected update never moves the date.
            if (ok) recordUpdated(activeProfileDir, [name])
            logEvent(ok || cancelled ? 'info' : 'error', 'update',
              `${name} -> ${target} exit=${String(result.exitCode)}${result.timedOut ? ' TIMEOUT' : ''}${cancelled ? ' CANCELLED' : ''}${stale ? ` STALE(${staleReason ?? 'unknown'})` : ''}${ok || cancelled ? '' : ` err=${failureDetail(result)}`}`)
            // The run this update just made is what taught the market which
            // release is in the way (#1252): say it by name, with the time.
            const learnedBlocker = !ok && !cancelled && pnpmRefusedYoungRelease(result)
              ? headlineBlocker(activeReleaseBlockers(activeProfileDir))
              : null
            // A user-cancelled run is a quiet outcome, not an error.
            sendJson(response, ok || cancelled ? 200 : result.busy === true ? 409 : 502, {
              ok,
              cancelled: cancelled || undefined,
              busy: result.busy || undefined,
              stale: stale || undefined,
              partial: cancelDiff?.partial,
              changed: cancelDiff?.changed,
              activation,
              compatibility,
              ignoredBuilds,
              // Named here rather than left for the next restart to find
              // (#339). Empty on every healthy operation, so the client only
              // ever sees this when something really is unbootable.
              ...(() => { const orphans = orphanBundles(); return orphans.length > 0 ? { orphanBundles: orphans } : {} })(),
              staleReason: staleReason ?? undefined,
              // The host's own refusal code when it stopped before pnpm
              // (#909): `market-self-update` tells a client that the button
              // cannot work on this host, not that the update was broken.
              // Desktop wraps any failed pnpm command as `operation-error`, so
              // let a learned profile release blocker (#1252, #1323) surface as
              // `PROFILE_RELEASE_BLOCKED` ahead of that generic wrapper.
              failureCode: versionFailureCode
                ?? (result.needsRestart === true ? 'RESTART_REQUIRED' : undefined)
                ?? (learnedBlocker !== null && (result.refusalCode === undefined || result.refusalCode === 'operation-error')
                  ? 'PROFILE_RELEASE_BLOCKED'
                  : result.refusalCode),
              ...(learnedBlocker === null ? {} : { profileBlocked: { name: learnedBlocker.name, version: learnedBlocker.version, readyAt: learnedBlocker.readyAt } }),
              renamedTo: renamedTo ?? undefined,
              removedDeclaration: removedDeclaration ?? undefined,
              // #1047: no version could be pinned, so this is the one pnpm
              // chose. The client marks the row `warned` rather than `done`
              // and names the version, because "installed" and "installed
              // something we verified" are not the same answer.
              ...(versionUnverified ? { versionUnverified: { installed: readInstalledVersion(config.profile, name, activeProfileDir) } } : {}),
              ...(droppedBundles.length > 0 ? { droppedBundles } : {}),
              // Last, so the specific ones above keep the floor they had: this
              // only fills the case where every named branch said nothing and
              // the user would otherwise get pnpm's stack (#848).
              // The host's own refusal sentence (#897): when it stopped
              // before running pnpm there is no classifier for its words and
              // no rollback behind it, so without this the answer carried no
              // reason at all.
              // Release-age on Desktop (#919): withHoistRecovery already wrote
              // the wait note into stderr (and stripped the false "already
              // retried" classifier). Prefer that over pnpmFailureMessage,
              // which would re-surface the classifier alone — the client
              // shows body.error first.
              error: versionFailureError ?? renamedError ?? trialError ?? brokenEntryError
                ?? (result.repairOnRestart === true && result.stderr.trim() !== '' ? result.stderr.trim() : undefined)
                ?? hardFailureRollbackError ?? staleError
                ?? (result.wroteNothing === true && result.stderr.trim() !== '' ? result.stderr.trim() : undefined)
                ?? (pnpmRefusedYoungRelease(result) && result.stderr.trim() !== '' ? result.stderr.trim() : undefined)
                ?? pnpmFailureMessage(result, activeProfileDir) ?? undefined,
              exitCode: result.exitCode,
              timedOut: result.timedOut,
              stdout: result.stdout,
              stderr: result.stderr,
              installed: readInstalled(config.profile, activeProfileDir),
            })
          }, request)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          warnHost(`[dsh-market] update failed: ${message}`)
          logEvent('error', 'update', `route error: ${routeErrorLogDetail(error)}`)
          if (updateLanded && (disposed || isInactiveContextError(error))) {
            sendJson(response, 200, { ok: true, marketReloaded: true })
            return
          }
          sendJson(response, 500, { error: message })
        } finally {
          if (switchedCheckout !== undefined) startCheckoutRepair(switchedCheckout)
        }
      },
    })),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/setup-pnpm',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          const result = await commands.provisionPnpm()
          sendJson(response, 200, { ok: result.ok, error: result.hint })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    /**
     * Remove the market itself, from its card on the plugin configuration
     * page. Deliberately NOT the generic uninstall route, which keeps
     * refusing the market: a destructive action on the thing serving the
     * request should be reachable only from the surface built for it, and
     * never as a stray `{ name: "dshmarket" }` on the ordinary path.
     *
     * Removing itself is safe, which is not obvious and was measured before
     * this was written: an already-imported module does not vanish with its
     * files, so the process keeps serving and the response completes
     * normally. The profile boots clean afterwards, with the market's rows
     * gone from `dependencies` and `dsh.profile.bundles`.
     */
    /**
     * Which release channel the market offers ITSELF from.
     *
     * Writable from the card because the settings scope is host-mode only —
     * a browser that is not on loopback never gets one, and the choice would
     * be unreachable there. Same-origin POST, like every other mutation.
     */
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/channel',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ channel?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          const wanted = asChannel(body.channel)
          if (wanted === null) {
            sendJson(response, 400, { error: 'channel must be "stable", "beta" or "dev"' })
            return
          }
          // Persisted with the market's own durable state, so the choice
          // survives a restart — a setting that forgets is a setting the
          // user has to make again every boot.
          persistMarketState({ channel: wanted })
          config.channel = wanted
          // The cached listing was computed for the old channel, so the very
          // next check would answer for a setting that no longer applies.
          invalidateUpdates()
          logEvent('info', 'channel', `release channel set to ${wanted}`)
          sendJson(response, 200, { ok: true, channel: wanted })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    /**
     * Which mirrors every outbound request uses.
     *
     * Beside the channel route rather than in the settings namespace, and
     * for the reason recorded there: a value the market stores in its own
     * state.json cannot also be owned by the settings schema without the two
     * writing over each other.
     */
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/region',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ region?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          const wanted = asRegion(body.region)
          if (wanted === null) {
            sendJson(response, 400, { error: 'region must be "global" or "china"' })
            return
          }
          // A choice made by hand is no longer the probe's choice, so the
          // one-time explanation stops being offered.
          persistMarketState({ region: wanted, regionAuto: undefined })
          applyRegion(wanted)
          config.region = wanted
          regionAuto = false
          // Both caches were filled from the other region's origins. The
          // catalog validator in particular is scoped to the URL that issued
          // it and would be meaningless against the new one.
          forgetCatalog()
          invalidateUpdates()
          logEvent('info', 'region', `download region set to ${wanted}`)
          sendJson(response, 200, { ok: true, region: wanted })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    /**
     * Whether the market also has its own row in the sidebar (#846).
     *
     * GET as well as POST: the browser half decides whether to register the
     * row on every page load, and `/dsh-market/status` probes pnpm on each
     * call — too much to pay before a sidebar row can appear.
     *
     * Written through the long-lived `marketState` like the region, so a
     * later write from that object cannot put the old answer back (#435).
     */
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/sidebar-entry',
      handler: async (request, response) => {
        if (request.method === 'GET') {
          sendJson(response, 200, {
            // Shown unless turned off (the default changed from off to on).
            enabled: marketState.sidebarEntry !== false,
            // Absent means nobody has ever chosen. On a host with no settings
            // page the row is then shown by default, because it is the only
            // way into the market (#846).
            chosen: typeof marketState.sidebarEntry === 'boolean',
          })
          return
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ enabled?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          if (typeof body.enabled !== 'boolean') {
            sendJson(response, 400, { error: 'enabled must be true or false' })
            return
          }
          // The row is one of three doors (#1015). Turning it off while both
          // page entries are already hidden would leave the market with no
          // way in at all, so the pair of preferences is answered together.
          const fresh = readStateForChange()
          if (!body.enabled && closesEveryDoor({ ...entryDoors(fresh), sidebarEntry: false })) {
            sendJson(response, 409, { error: 'at least one market entry must stay visible / 至少保留一个市场入口' })
            return
          }
          persistMarketState({ sidebarEntry: body.enabled }, fresh)
          logEvent('info', 'sidebar', `sidebar entry ${body.enabled ? 'on' : 'off'}`)
          sendJson(response, 200, { ok: true, enabled: body.enabled })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    /**
     * Whether the market's own page stays in Settings and whether it keeps
     * its tab on the host's Plugins page (#1015).
     *
     * One route for both because the rule that binds them spans all three
     * doors: refusing the last one needs the sidebar's saved answer, which
     * each handler here can see. Two separate routes would each know half
     * the state and each have to re-derive it.
     *
     * GET as well as POST: the browser half registers both entries during
     * page load, before /status — which probes pnpm on every call.
     *
     * The HOST still decides which of these doors exist (older hosts have no
     * Plugins tab, and the desktop shell may hide the settings section).
     * That half is answered in the browser; this route only stores and
     * combines the user's answers.
     */
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/entry-visibility',
      handler: async (request, response) => {
        if (request.method === 'GET') {
          const doors = entryDoors()
          sendJson(response, 200, {
            settingsSection: doors.settingsSection,
            pluginsTab: doors.pluginsTab,
            // Unchosen, the browser still shows the settings entry when it is
            // the host's only door.
            settingsSectionChosen: typeof marketState.settingsSection === 'boolean',
          })
          return
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ settingsSection?: unknown; pluginsTab?: unknown } | null>(request, response)
          if (!read.ok) return
          const body = read.value
          const hasSection = body !== null && body.settingsSection !== undefined
          const hasTab = body !== null && body.pluginsTab !== undefined
          if (!hasSection && !hasTab) {
            sendJson(response, 400, { error: 'settingsSection or pluginsTab is required' })
            return
          }
          if ((hasSection && typeof body?.settingsSection !== 'boolean') || (hasTab && typeof body?.pluginsTab !== 'boolean')) {
            sendJson(response, 400, { error: 'settingsSection and pluginsTab must be true or false' })
            return
          }
          const fresh = readStateForChange()
          const next = {
            ...entryDoors(fresh),
            ...(hasSection ? { settingsSection: body?.settingsSection as boolean } : {}),
            ...(hasTab ? { pluginsTab: body?.pluginsTab as boolean } : {}),
          }
          if (closesEveryDoor(next)) {
            sendJson(response, 409, { error: 'at least one market entry must stay visible / 至少保留一个市场入口' })
            return
          }
          // Save against the same state that passed the last-door check.
          persistMarketState({
            ...(hasSection ? { settingsSection: body?.settingsSection as boolean } : {}),
            ...(hasTab ? { pluginsTab: body?.pluginsTab as boolean } : {}),
          }, fresh)
          logEvent('info', 'entries', `settings section ${next.settingsSection ? 'on' : 'off'}, plugins tab ${next.pluginsTab ? 'on' : 'off'}`)
          sendJson(response, 200, { ok: true, settingsSection: next.settingsSection, pluginsTab: next.pluginsTab })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    /**
     * Last-resort GitHub prefix for networks where every built-in route is
     * unavailable. It is one escape hatch, not three service-level knobs;
     * the service ordering itself remains maintained by the routing table.
     */
    registerRoute({
      kind: 'exact',
      path: '/dsh-market/github-proxy',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        if (githubProxyManaged()) {
          sendJson(response, 409, { error: 'GitHub proxy is managed by DSHM_GITHUB_PROXY' })
          return
        }
        try {
          const read = await readAdmittedJsonBody<{ proxy?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          const wanted = body.proxy === null ? null : normalizeGithubProxy(body.proxy)
          if (body.proxy !== null && wanted === null) {
            sendJson(response, 400, {
              error: 'proxy must be an HTTPS prefix without credentials, query parameters, or a fragment',
            })
            return
          }
          persistMarketState({ githubProxy: wanted ?? undefined })
          setCustomGithubProxy(wanted)
          invalidateUpdates()
          logEvent('info', 'region', wanted === null
            ? 'custom GitHub route cleared; automatic routing restored'
            : 'custom GitHub route updated')
          sendJson(response, 200, { ok: true, githubProxyCustom: wanted })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/build-env',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request) || !trustedLocalFolderRequest(request)) {
          sendJson(response, 403, { error: 'build environment changes are limited to same-origin local requests / 构建环境只允许本机同源页面修改' })
          return
        }
        try {
          // The card always sends the FULL map it wants (an empty object
          // means "clear → inherit the composition"). Keys are validated
          // POSIX-style; PATH and CI are rejected because the market computes
          // both for its children and a saved value for them would silently
          // do nothing (issue #336; see src/dsh-cli.ts spawnEnv).
          // The body limit is this route's own. The default (4 KiB) is the
          // size of ONE allowed value (MAX_ENV_VALUE), so a map holding a
          // single maximum-length value plus its JSON wrapper could never be
          // sent — the sanitizer's cap and the transport's cap have to be
          // different sizes for either to mean anything (#527 review).
          const read = await readAdmittedJsonBody<{ buildEnv?: unknown }>(request, response, { maxBytes: 256 * 1024 })
          if (!read.ok) return
          const body = read.value
          if (body.buildEnv === null || typeof body.buildEnv !== 'object' || Array.isArray(body.buildEnv)) {
            sendJson(response, 400, {
              error: 'buildEnv must be a KEY/value 对象（空对象表示清除）/ buildEnv must be a KEY/value object (an empty object clears it)',
            })
            return
          }
          const next = buildEnvFromUnknown(body.buildEnv)
          // Saving applies immediately to the LIVE config, so the next
          // install builds under it without a restart; an empty or cleared
          // map inherits the composition instead of freezing an old save.
          persistMarketState({ buildEnv: next })
          config.buildEnv = next ?? composedBuildEnv
          logEvent('info', 'build-env', next === undefined
            ? 'build environment cleared (composition inherits)'
            : `build environment saved: ${Object.keys(next).join(', ')}`)
          sendJson(response, 200, { ok: true, buildEnv: config.buildEnv ?? {} })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/self-uninstall',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        // The same single door the restart route uses — and only it. Both
        // end the market's life in this process, so neither may be driven by
        // a remote or forwarded client. A separate `sameOrigin` call would
        // read as an extra guard while testing nothing: origin-matches-host
        // is already part of what this checks, so no request can fail one
        // and pass the other.
        if (!trustedSelfUninstallRequest(request)) {
          // Says what to do, not only which policy refused it: this is the one
          // button whose failure leaves the user with no other way out of the
          // page they are looking at (#903).
          sendJson(response, 403, {
            error: `不能从这个地址卸载插件市场（只接受本机同源请求）。请在运行 DSH 的机器上执行 \`dsh plugin --profile ${config.profile} remove dshmarket\`；桌面端也可以在它自己的「设置 → 插件」里移除。 / The market can only be removed from the same machine it runs on. Run \`dsh plugin --profile ${config.profile} remove dshmarket\` there, or remove it from the desktop app's Settings → Plugins.`,
          })
          return
        }
        try {
          await withMutationLock(response, 'install', async () => {
            const read = await readAdmittedJsonBody<{ confirm?: unknown; purge?: unknown }>(request, response)
            if (!read.ok) return
            const body = read.value
            // An explicit flag, not merely reaching the endpoint: this is the
            // one route whose accidental success cannot be undone from the UI
            // that would have undone it.
            if (body.confirm !== true) {
              sendJson(response, 400, { error: 'self-uninstall requires an explicit confirmation' })
              return
            }
            if (selfBundledByHost()) {
              sendJson(response, 400, {
                error: '当前插件市场由桌面端安装包内置，不能从 profile 卸载；请在桌面端的插件设置里关闭它。 / This market is bundled with the desktop app and cannot be removed from the profile; turn it off in the desktop app plugin settings.',
              })
              return
            }
            const installed = readInstalled(config.profile, activeProfileDir)
            const selfName = ['dshmarket', 'dsh-market'].find(candidate => installed[candidate] !== undefined)
            if (selfName === undefined) {
              sendJson(response, 400, { error: 'the market is not an installed dependency of this profile' })
              return
            }

            pendingRollbacks.clear()
            const result = await runPlugin(config.profile, ['remove', selfName])
            const ok = result.exitCode === 0 && !result.timedOut && !result.cancelled
            if (!ok) {
              // Report what pnpm actually said. A bare "removal failed" on
              // the one action the user cannot retry from a UI that is
              // still there would leave them with nothing to act on.
              const said = (result.stderr.trim() || result.stdout.trim()).slice(-800)
              sendJson(response, 502, {
                ok: false,
                error: said === '' ? 'removing the market failed' : said,
                timedOut: result.timedOut,
                cancelled: result.cancelled,
              })
              return
            }

            // Opt-in cleanup. Rows the market wrote to the USER patch layer
            // outlive it: a plugin switched off here stays off after the
            // market is gone, and the only UI that could switch it back on
            // has just been removed. Only rows belonging to packages on the
            // market's own disable list are touched — a hand-written row is
            // the user's, not ours.
            // #662 first, while the filesystem is the only thing touched:
            // the market's own host bridge dangles the moment the remove
            // succeeds, and this route is the last code of ours to run.
            removeDanglingHostBridge(selfName, activeProfileDir, config.dshInstallDir ?? findDshInstallDir())
            const purge = body.purge === true
            const restored: string[] = []
            if (purge) {
              for (const name of disabled) {
                const ids = rowIdsForPackage(host, activeProfileDir, name)
                if (ids.length > 0) {
                  const cleanedIds = removeRowBlocks(userPatchPath, ids, name)
                  if (!cleanedIds.ok) logEvent('warn', 'patch', `patch rows could not be cleared — ${cleanedIds.reason}`)
                  restored.push(name)
                }
              }
              purgeMarketState(activeProfileDir)
            }
            logEvent('info', 'self-uninstall',
              `removed ${selfName}${purge ? `; purged state, restored ${String(restored.length)} disabled plugin(s)` : '; state kept'}`)

            sendJson(response, 200, {
              ok: true,
              removed: selfName,
              purged: purge,
              restored,
              restart: restartAllowed(config),
            })

            // AFTER the response. The package is gone from disk, so the host
            // now 404s on this plugin's client bundle while the loader entry
            // is still live — the shape that wedges the whole page on the
            // next refresh (#37). Disabling our own entry composes the page
            // without the market instead. Deferred because it disposes the
            // context this handler runs in.
            //
            // This is also why nothing here schedules a restart. An earlier
            // version offered one, first as a button in the end state (which
            // could only answer 405, since the disable takes the restart
            // route with it) and then as a checkbox in the confirmation. Both
            // were asking the user to arrange a consequence rather than
            // stating it: the browser drops the market the moment this runs,
            // and the leftover disabled entry is cleared by whatever restart
            // happens next. There is no decision to offer.
            setTimeout(() => {
              void themes.setEntryDisabled(selfName, true).catch(() => { /* a later restart resolves it either way */ })
            }, 0)
          })
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/reload-self',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        if (restarting) {
          sendJson(response, 409, { busy: true, error: 'restart already scheduled' })
          return
        }
        try {
          // Under the same lock as every other change: a swap ends the instance
          // that would have finished a running install, so none may be running,
          // and none may start while it happens. A second request answers 409.
          const outcome = await withMutationLock(response, 'write', async (): Promise<SelfReloadOutcome> => {
            const name = selfPackageName()
            swappingSelf = true
            try {
              return await reloadSelf({
                hmr: hostHmr,
                runningVersion: marketVersion(),
                installedVersion: () => name === null ? null : readInstalledVersion(config.profile, name, activeProfileDir),
                packageDir: () => join(activeProfileDir, 'node_modules', name ?? 'dshmarket'),
                instanceId: instanceClaim?.id ?? '',
                log: (level, detail) => logEvent(level, 'reload', detail),
              })
            } finally { swappingSelf = false }
          })
          if (outcome === null) return
          const reply = selfReloadReply(outcome)
          sendJson(response, reply.status, reply.body)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logEvent('error', 'reload', `route error: ${routeErrorLogDetail(error)}`)
          sendJson(response, 500, { ok: false, error: message })
        }
      },
    }),

    registerRoute(captureLegacy('/dsh-market/restart', {
      kind: 'exact',
      path: '/dsh-market/restart',
      handler: (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        // One-click restart contributed in #14 by @ysyyhhh.
        if (!restartAllowed(config)) {
          sendJson(response, 403, { error: 'self-restart is disabled for this host' })
          return
        }
        if (detectedDebugger() !== null) {
          sendJson(response, 403, { error: 'self-restart is disabled while the host is under a debugger' })
          return
        }
        if (!trustedRestartRequest(request)) {
          sendJson(response, 403, { error: 'restart is limited to same-origin loopback requests' })
          return
        }
        if (writing || installing) {
          sendJson(response, 409, { error: 'cannot restart while a plugin operation is running' })
          return
        }
        if (restarting) {
          sendJson(response, 409, { error: 'restart already scheduled' })
          return
        }
        restarting = true
        try {
          // The recovery handoff: if the replacement does
          // not come up, the failure prompt the user is about to meet has to
          // offer a way out — which plugins to enable at the next start, with
          // the ones this boot blamed marked. The inventory travels with the
          // restart because this process is the last one that can see it.
          const handoff: RecoveryHandoffConfig = {
            profile: config.profile,
            profileDir: activeProfileDir,
            patchPath: userPatchPath,
            bootId: BOOT_ID,
            marketVersion: marketVersion(),
            scheduledAt: new Date().toISOString(),
            plugins: recoveryInventory(),
          }
          const result = scheduleRestart(servingPort(request), handoff)
          logEvent('info', 'restart', `scheduled pid=${String(result.pid)} helper=${String(result.helperPid)}${result.recovery === null ? '' : ` recovery=${result.recovery.config}`}`)
          sendJson(response, 202, { ok: true, boot: BOOT_ID, ...result })
        } catch (error) {
          restarting = false
          const message = error instanceof Error ? error.message : String(error)
          logEvent('error', 'restart', message)
          sendJson(response, 500, { error: message })
        }
      },
    })),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/approve-builds',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          // One-click build-script approval (#6 by @qichuang321): only
          // packages physically present in the profile's installed tree can
          // be allowed — the list is not free input. Presence is checked in
          // node_modules, NOT the dependencies map: pnpm's blocked build
          // scripts are usually TRANSITIVE deps (cloudflared, ssh2,
          // cpu-features…), which never appear in package.json (#56 by
          // @walnut1218).
          // pnpm 11's ndjson `ignored-scripts` event reports version-qualified
          // names (cloudflared@0.7.3); strip the @version suffix so the
          // allowlist keys and node_modules lookups use bare package names.
          const stripVersion = (name: string): string => {
            const at = name.lastIndexOf('@')
            return at > 0 ? name.slice(0, at) : name
          }
          const PKG_RE = /^(@[A-Za-z0-9-~][A-Za-z0-9._~-]*\/)?[A-Za-z0-9-~][A-Za-z0-9._~-]*$/
          const read = await readAdmittedJsonBody<{ packages?: unknown }>(request, response)
          if (!read.ok) return
          const body = read.value
          const requested = (Array.isArray(body.packages) ? body.packages.map(String).map(stripVersion) : [])
            .filter(name => PKG_RE.test(name))
          const installed = requested
            .filter(name => existsSync(join(activeProfileDir, 'node_modules', name, 'package.json')))
          // Git-hosted plugins rejected by pnpm's FETCHER (#68) exist in
          // neither node_modules nor package.json — the only trusted anchor
          // left is the curated registry itself: a name that resolves to a
          // github-sourced catalog entry may be approved pre-materialization.
          //
          // pnpm only matches a git-hosted dep's allowBuilds entry under its
          // stable `name@git+https://…` key (#68/#69) — a bare name entry is
          // ignored (verified against pnpm 11.21). Derive that key wherever
          // the git source is known — any host since #637: from the profile
          // spec for installed deps, from the curated registry for pending
          // ones. The bare name is kept alongside — it authorizes the
          // npm-sourced case.
          const specs = readInstalled(config.profile, activeProfileDir)
          const packages: string[] = []
          /**
           * Both key forms for one git source (#285 for GitHub, #637 for the rest).
           *
           * pnpm 11.21+ matches the stable `git+https://…` key; 11.8.0 — what
           * DSH Desktop bundles — matches only a commit-pinned codeload URL,
           * so on those versions the approval button wrote a key pnpm would
           * never read and could never work. The pin is resolved here rather
           * than assumed: `github:owner/repo` names no commit, and the one
           * pnpm will fetch is whatever HEAD is at install time.
           *
           * A pin that cannot be resolved is simply omitted. The stable key
           * still covers modern pnpm, and an approval that authorizes less
           * than hoped is better than one that fails.
           */
          const buildKeys = async (name: string, spec: string): Promise<string[]> => {
            const stable = gitAllowBuildsKey(name, spec)
            if (stable === null) return []
            const repo = repoOfTarget(spec)?.split('#')[0] ?? null
            // A proxied legacy install and the mirror-resolved github form
            // both already carry their commit; only a bare shortcut asks.
            // Off GitHub the same question is asked of the remote itself, over
            // the ref advertisement the update check already uses — there is no
            // api.github.com to ask, and the spec's own pin is preferred when
            // it has one.
            const pinned = repo !== null
              ? githubCommitOfTarget(spec) ?? await resolveHeadCommit(repo, region)
              : gitCommitOfTarget(spec)
                ?? await resolveGitRemoteHead(spec, gitRefOfTarget(spec) ?? undefined)
            if (pinned === null || pinned === undefined) return [stable]
            // Both pinned key forms, for either fetch mode (#784): a codeload
            // download matches the codeload key (review-measured on 11.7.0,
            // empty store), while a git clone matches the commit-pinned
            // git+https key, in the remote's own spelling. Deriving only the
            // codeload form left a git-clone fetch with no key pnpm would
            // read.
            const pinnedKeys = pinnedAllowBuildsKeys(name, spec, pinned)
            return pinnedKeys.length === 0 ? [stable] : [stable, ...pinnedKeys]
          }
          /**
           * The allowBuilds key pnpm itself printed when it refused this
           * package's build, as an array (empty when it printed none).
           *
           * This is the most authoritative answer to "which key will pnpm
           * read": it names the commit the PENDING install actually fetches.
           * The installed spec cannot answer that for an update — it still
           * carries the OLD pin, so `buildKeys` derives a key the profile
           * already holds, and the retry fails byte-identically. Recorded for
           * an ignored build as well as a prepare refusal: both are pnpm
           * naming the dep path it wants allowlisted.
           */
          const printedKeysFor = (name: string): string[] => {
            // Load FIRST (PR #822 review): the in-memory map starts empty in a
            // new process, and the key pnpm printed before the restart lives
            // in the persisted file until this call brings it back.
            printedBuildKeysFile()
            const printed = printedBuildKeys.get(name)
            return printed === null || printed === undefined ? [] : [printed]
          }
          for (const name of requested) {
            if (installed.includes(name)) {
              // A git-hosted plugin pnpm just refused to prepare IS in
              // node_modules — the previous build is still sitting there — so
              // this is the branch an UPDATE takes, and it is the one that
              // matters most. Taking it without the refusal's own key is what
              // made approve-and-retry a no-op for git plugins: `buildKeys`
              // reads the installed spec, whose pin is the old commit, so the
              // button re-wrote an entry the profile already had while pnpm
              // kept demanding the new commit's key. On pnpm 11.x — what DSH
              // Desktop bundles — only the commit-pinned form authorizes a git
              // build, so that loop could never terminate. Merge the printed
              // key exactly as the pending-install branch below does.
              packages.push(name, ...await buildKeys(name, String(specs[name] ?? '')), ...printedKeysFor(name))
              continue
            }
            if (specs[name] !== undefined) continue
            // The catalog can now FAIL rather than quietly serving a bundled
            // copy, and this key is an optimisation, not a requirement: the
            // bare name already authorizes the npm-sourced case, and a git
            // source that misses its key simply prompts again. Losing the
            // catalog must not turn "allow this build" into a 500.
            let entry
            try {
              entry = (await loadRegistry()).plugins.find(p => p.name === name || p.npm === name)
            } catch (error) {
              logEvent('warn', 'approve-builds', `catalog unavailable, authorizing ${name} by name only: ${error instanceof Error ? error.message : String(error)}`)
              packages.push(name, ...printedKeysFor(name))
              continue
            }
            const target = entry === undefined ? null : installTargetFor(entry)
            const keys = target === null ? [] : await buildKeys(name, target)
            // A package pnpm refused to prepare in this process (#698) — a
            // transitive git dependency, typically, which no anchor above
            // knows. After the catalog, not before: for a catalog plugin the
            // derived keys are what pnpm 11.21 matches, and a refusal record
            // must add to them, never replace them. The bare name authorizes
            // it on pnpm 10.26+ and 11.0–11.5; the key pnpm printed, when it
            // printed one, is what the others match.
            const refused = printedBuildKeys.has(name) || commandRuntime?.hasPendingBuild?.(name) === true
            const printedKeys = printedKeysFor(name)
            if (keys.length > 0 || refused) {
              packages.push(name, ...keys, ...printedKeys)
            }
          }
          if (packages.length === 0) {
            sendJson(response, 400, { error: 'no installed packages given' })
            return
          }
          pendingRollbacks.clear()
          const approved = setAllowBuilds(config.profile, packages, activeProfileDir)
          commandRuntime?.approveBuilds?.(requested)
          logEvent('info', 'approve-builds', `allowed build scripts: ${approved.join(', ')}`)
          sendJson(response, 200, { ok: true, approved })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logEvent('error', 'approve-builds', `route error: ${routeErrorLogDetail(error)}`)
          sendJson(response, 500, { error: message })
        }
      },
    }),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/cancel',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        const read = await readAdmittedJsonBody<{ operationId?: unknown } | null>(request, response, {
          allowEmpty: true,
          invalidAsNull: true,
        })
        if (!read.ok) return
        const body = read.value
        const operationId = body !== null && typeof body === 'object' && typeof body.operationId === 'string'
          ? body.operationId
          : ''
        if (operationId !== '') {
          if (!drainCoordinator.cancel(operationId)) {
            sendJson(response, 400, { error: 'no deferred operation with that id' })
            return
          }
          logEvent('info', 'cancel', `cancelled deferred ${operationId}`)
          sendJson(response, 200, { ok: true, cancelled: true, operationId })
          return
        }
        // Cancel flow contributed in #6 by @qichuang321.
        if (!commands.cancelActive()) {
          sendJson(response, 400, { error: 'no operation is running' })
          return
        }
        logEvent('info', 'cancel', `cancelled ${progress.target || 'operation'}`)
        sendJson(response, 200, { ok: true, cancelled: true, target: progress.target })
      },
    }),

    registerRoute(captureLegacy('/dsh-market/uninstall', {
      kind: 'exact',
      path: '/dsh-market/uninstall',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        let uninstallLanded = false
        let contextDisposed = false
        try {
          const read = await readAdmittedJsonBody<{
            name?: unknown
            force?: unknown
            confirmAgentsRunning?: unknown
            busyPolicy?: unknown
          }>(request, response)
          if (!read.ok) return
          const body = read.value
          const name = typeof body.name === 'string' ? body.name : ''
          if (drainCallOf(request) === undefined && body.busyPolicy === 'drain') {
            await handleDrainRequest(response, request, 'uninstall', body as Record<string, unknown>, name)
            return
          }
          await withMutationLock(response, 'install', async () => {
            ensureMarketState()
            // Only the INDETERMINATE patch case is forceable, below. A patch
            // that definitely names the package stays refused: there the user
            // has a concrete thing to go fix, so an override would only help
            // them break their next boot.
            const force = body.force === true
            if (name === 'dsh-market' || name === 'dshmarket') {
              sendJson(response, 400, { error: 'the market cannot uninstall itself; use the dsh CLI' })
              return
            }
            // The bridge cleanup this route performs joins the package name
            // into a host node_modules path (#662); a hand-edited manifest
            // carrying `../../evil` must not escape that join.
            if (!NPM_NAME_RE.test(name)) {
              sendJson(response, 400, { error: 'plugin is not installed' })
              return
            }
            if (readInstalled(config.profile, activeProfileDir)[name] === undefined) {
              sendJson(response, 400, { error: 'plugin is not installed' })
              return
            }
            const userPatchReferences = userPatchPackageReferences(userPatchPath, name)
            if (userPatchReferences === null && !force) {
              // Refusing here is right — an unreadable patch might still load
              // the package, and removing it would break the next boot. But
              // refusing with NO way through is the wrong shape: the market
              // cannot say which row to fix, and the moment someone wants to
              // uninstall is usually the moment something is already broken.
              // So this one is forceable, and says so.
              logEvent('warn', 'uninstall-blocked', `${name}: user cordis.patch.yml could not be inspected safely`)
              sendJson(response, 409, {
                error: `无法安全卸载 ${name}：当前 profile 的 cordis.patch.yml 无法读取为有效的补丁列表，因此无法排除它仍在引用该包。请先检查补丁文件；确认无关后可强制卸载。 / Cannot safely uninstall ${name}: this profile's cordis.patch.yml could not be read as a valid patch list, so the market cannot rule out a remaining package reference. Check the patch file; you can force the uninstall once you are sure it is unrelated.`,
                userPatchInspectionFailed: true,
                forceable: true,
              })
              return
            }
            if (userPatchReferences === null) {
              logEvent('warn', 'uninstall', `${name}: forced past an unreadable user cordis.patch.yml`)
            }
            if (userPatchReferences !== null && userPatchReferences.length > 0) {
              const listed = userPatchReferences.join(', ')
              logEvent('warn', 'uninstall-blocked', `${name}: user cordis.patch.yml still inserts ${listed}`)
              sendJson(response, 409, {
                error: `无法卸载 ${name}：当前 profile 的 cordis.patch.yml 仍通过 insert 引用 ${listed}。请先移除这些用户补丁引用再重试；市场不会自动改写用户补丁。 / Cannot uninstall ${name}: this profile's cordis.patch.yml still inserts ${listed}. Remove those user-owned patch references first and retry; the market will not rewrite the user patch automatically.`,
                userPatchReferenced: true,
                patchReferences: userPatchReferences,
              })
              return
            }
            const busyAgents = runningAgentsForGuard()
            if (busyAgents.length > 0 && body.confirmAgentsRunning !== true) {
              logEvent('warn', 'uninstall-blocked', `${name}: refused while agents are running — ${busyAgents.join(', ')}`)
              sendJson(response, 409, {
                error: `有 agent 正在运行（${busyAgents.join(', ')}）。卸载会修改插件文件，正在工作的 agent 可能在中途报错；请等它完成或取消后再卸载。 / ${busyAgents.length === 1 ? 'An agent is running' : 'Agents are running'} (${busyAgents.join(', ')}). Uninstalling changes plugin files, so a working agent can fail mid-turn; wait for it to finish (or cancel it) before uninstalling.`,
                agentsBusy: true,
                runningAgents: busyAgents,
              })
              return
            }
            const drainCall = drainCallOf(request)
            if (drainCall !== undefined) {
              const installedSpec = readInstalled(config.profile, activeProfileDir)[name]
              if (installedSpec === undefined) {
                sendJson(response, 400, { error: 'plugin is not installed' })
                return
              }
              const intent: DrainIntent = {
                kind: 'uninstall',
                name,
                expected: { spec: installedSpec, version: readInstalledVersion(config.profile, name, activeProfileDir) },
              }
              if (drainCall.role === 'probe') {
                drainCall.onIntent(intent)
                sendJson(response, 200, { ok: true, drainPreflight: true })
                return
              }
              if (drainCall.expected !== null && !drainIntentMatches(drainCall.expected, intent)) {
                sendJson(response, 409, {
                  targetChanged: true,
                  error: '等待期间这个插件的已装版本变了，没有执行卸载。请刷新后重新确认。 / The installed version changed while waiting; nothing was uninstalled. Refresh and confirm again.',
                })
                return
              }
            }
            pendingRollbacks.clear()
            const beforeInstalled = readInstalled(config.profile, activeProfileDir)
            const manifestBefore = readProfileManifestSnapshot(config.profile, activeProfileDir)
            // isDisabled comes from the patch layer (#130) — keep it while the
            // lock moves into withMutationLock (#125).
            const activation = {
              [name]: verifyActivation(config.profile, name, liveNames(), activeProfileDir, disabled.has(name)),
            }
            // Capture whether the plugin has a client part BEFORE removal — after
            // runPlugin the package may be gone from node_modules, so a post-hoc
            // check would always return false on a successful uninstall.
            const hadClientPart = packageHasClientPart(activeProfileDir, name)
            // Also captured before the removal, and for the same reason: a
            // native addon in this plugin or one of its dependencies is not
            // released by unloading it (#441). Node has no dlclose, so the
            // process holds the `.node` until it exits — and on Windows the
            // next install of the same plugin then fails renaming over the
            // copy this process is still holding. Calling such an uninstall
            // `hot` would send the user to a page refresh, which is the one
            // thing that cannot help.
            const heldNativeAddon = holdsNativeAddon(config.profile, name, activeProfileDir)
            // And once more, for the same reason: `rowIdsForPackage` names the
            // rows from the package's own bundle patch, which the remove below
            // deletes. Asked afterwards it answers [] on exactly the uninstall
            // it is meant to clean up after, and the rows outlive the package
            // as boot-time orphans (#799).
            const ownedRows = rowIdsForPackage(host, activeProfileDir, name)
            // #928: the same intent record as the update path — an uninstall
            // interrupted mid-remove leaves the same "where did it go" with no
            // entry saying what was running.
            logEvent('info', 'uninstall-start', `${name} (profile ${config.profile})`)
            // #987: the rows are journaled BEFORE the remove for the same
            // reason they are read before it — and because this process can be
            // unloaded in between (the official Desktop replays its plugin set
            // after a profile change), which used to leave an insert naming a
            // package that is no longer installed.
            const rowJournal = PendingRowJournal.forProfile(activeProfileDir)
            rowJournal.begin({ profile: config.profile, name, patchPath: userPatchPath, rows: ownedRows })
            if (!assertDrainMutation(request, response)) return
            const result = await runPlugin(config.profile, ['remove', name])
            drainPhaseOf(request)?.('verifying')
            const cancelled = result.cancelled
            let ok = result.exitCode === 0 && !result.timedOut && !cancelled
            const cancelDiff = cancelled ? changedSince(beforeInstalled) : null
            // Half-uninstall guard: pnpm can fail a remove AFTER deleting
            // node_modules but BEFORE saving package.json (#65's write-order
            // mirror image — a file locked mid-unlink aborts the run). The
            // manifest would then reference a package that no longer exists,
            // and the next boot fails to activate the ghost dependency.
            // Reconcile from disk truth: when the package is gone, finish
            // the removal the CLI could not; when it is intact, keep the
            // manifest so the user can simply retry.
            const halfGone = !ok && !cancelled
              && !existsSync(join(activeProfileDir, 'node_modules', name, 'package.json'))
            let reconciled = false
            if (halfGone) {
              reconciled = dropFromManifest(config.profile, name, activeProfileDir)
              logEvent('warn', 'uninstall', `${name}: remove failed (exit ${String(result.exitCode)}) but the package is gone from disk; ${reconciled ? 'reconciled manifest lists to match' : 'manifest lists already clean'}`)
              // Same disk truth, but the failure is the host port collision
              // after a successful remove (#975): report success so the
              // client does not treat a finished uninstall as a failure.
              if (isHostPortCollision(result)) ok = true
            }
            // The remove did not land and nothing half-gone was found: the
            // package (and its rows) are exactly as they were.
            if (!ok && !halfGone && !cancelled) rowJournal.finish(config.profile, name)
            let hot = false
            if (ok || halfGone) {
              uninstallLanded = true
              invalidateUpdates()
              // #662: the removal is final (confirmed exit or reconciled
              // from disk truth) — the host node_modules bridge the boot
              // projection left for this package must not outlive it.
              removeDanglingHostBridge(name, activeProfileDir, config.dshInstallDir ?? findDshInstallDir())
              // #1191: a `link:` install leaves its junction behind on Windows, and the
              // next install of the same name then fails renaming over it.
              removeLeftoverProfileLink(config.profile, name, activeProfileDir)
              // A host that owns the composition replays it: asking first is
              // what keeps the market from looking for an entry it never
              // created, and then telling the user to restart about a plugin
              // the host has already unmounted.
              const hostResult = hostActivation ? await hostActivation.activate() : undefined
              hot = hostActivation ? hostResult!.ok : await hotUnmount(name)
              if (hostResult !== undefined && !hostResult.ok) {
                logEvent('warn', 'host-activation', `${name}: ${hostResult.error}`)
              }
              // Bundle-layer plugins never hot-mount, but their loader entry
              // is still LIVE in this process — after the remove deleted the
              // package, the next refresh would 404 on its client bundle and
              // wedge the whole page until a dsh restart (#37 by
              // @1123762794). Live-disable the entry so the refresh composes
              // without it; after a real restart the entry is gone anyway.
              //
              // Both run, unconditionally. This used to short-circuit on the
              // hot unmount, which is right only while a package has ONE
              // activation source — a package that is both hot-mounted AND
              // reachable through the bundle layer got half its cleanup, and
              // the surviving half is exactly the 404-on-refresh wedge above
              // (#213). setEntryDisabled just scans entries by name and
              // returns false when none match, so calling it after a
              // successful unmount costs a lookup and nothing else.
              //
              // The same reasoning holds when the HOST reported success: it
              // owns the entry it created, the market owns whatever entry it
              // can still see, and neither is evidence about the other.
              let entryDisabled = false
              if (!disposed) {
                try {
                  entryDisabled = await themes.setEntryDisabled(name, true)
                } catch (error) {
                  // The host's profile HMR watcher can reload the profile (and
                  // dispose this market fiber) right after `pnpm remove` lands
                  // on disk; an inactive-context throw here must not turn a
                  // committed uninstall into HTTP 500 or skip disk cleanup (#1491).
                  if (!disposed && !isInactiveContextError(error)) throw error
                  contextDisposed = true
                }
              } else {
                contextDisposed = true
              }
              hot = hot || entryDisabled
              if (heldNativeAddon && hot) {
                logEvent('info', 'uninstall', `${name} ships or depends on a native addon, which this process cannot release — reporting the uninstall as needing a restart`)
              }
              hot = hot && !heldNativeAddon
              // Patch-layer rows must not survive the remove either: a
              // `- id: X` + `disabled: true` row for a package that no longer
              // mounts is a boot-time orphan (port of dsh-plugin-hub).
              const cleanedOwned = removeRowBlocks(userPatchPath, ownedRows, name)
              if (!cleanedOwned.ok) logEvent('warn', 'uninstall', `patch rows could not be cleared — ${cleanedOwned.reason}`)
              // Either way the record is settled: cleaned means nothing is
              // left to do, and an unclean file is reported above rather than
              // turned into a silent retry loop on every start.
              else rowJournal.finish(config.profile, name)
              // When the host runs its own profile HMR watcher, wait for it to
              // drop the uninstalled bundle's loader entry (and evict its ESM
              // modules) before returning. Returning while chokidar is still in
              // its write-finish debounce lets an immediate reinstall coalesce
              // the remove+add into a no-op, leaving the disabled entry behind
              // and preventing the reinstalled version from loading (#1317).
              // If the replay disposes this market context while we are checking
              // or waiting, stop waiting cleanly instead of throwing 500 (#1491).
              if (!hostActivation && !disposed && !contextDisposed) {
                const ownedSet = new Set(ownedRows)
                const hasHostLoaderEntry = (): boolean => {
                  if (disposed || contextDisposed) return false
                  try {
                    return [...host.loader.entries()].some(entry => {
                      const id = loaderEntryId(entry)
                      const bare = id.split(':').pop() ?? id
                      if (bare.startsWith('mkt-')) return false
                      const entryName = entry.options.name
                      if (typeof entryName === 'string' && (entryName === name || packageOfEntryName(entryName) === name)) return true
                      return ownedSet.has(bare)
                    })
                  } catch (error) {
                    if (!disposed && !isInactiveContextError(error)) throw error
                    contextDisposed = true
                    return false
                  }
                }
                const replayWaitMs = (() => {
                  if (!hasHostLoaderEntry()) return 0
                  if (config.hostReplayWaitMs !== undefined) return config.hostReplayWaitMs
                  try {
                    return liveNames().has(PROFILE_HMR_ENTRY) ? PROFILE_HMR_REPLAY_WAIT_MS : 0
                  } catch (error) {
                    if (!disposed && !isInactiveContextError(error)) throw error
                    contextDisposed = true
                    return 0
                  }
                })()
                if (replayWaitMs > 0) {
                  const waitUntil = Date.now() + replayWaitMs
                  while (!disposed && !contextDisposed && Date.now() < waitUntil && hasHostLoaderEntry()) {
                    await new Promise(resolve => setTimeout(resolve, 250))
                  }
                }
              }
              // The disable list must not keep a removed plugin: a later
              // reinstall starts enabled. Group memberships follow the same
              // rule so no group toggle ever targets a ghost member.
              syncDisabledAndGroupsFromDisk()
              disabled.delete(name)
              removeFromGroups({ groups, groupOrder }, name)
              writeMarketState(activeProfileDir, { disabled, groups, groupOrder })
              // A removed package's stamps must not outlive it (#1142): a
              // later reinstall is a new install, and keeping the old date
              // would make the list claim a history the profile no longer has.
              forgetInstalled(activeProfileDir, name)
              // #1093: pnpm writes a `minimumReleaseAgeExclude` row when it
              // installs a version still inside the wait window, and removing
              // the dependency never touches that file. Left behind, the row
              // pins a version of a package the profile no longer has, and it
              // reads as live policy to anyone debugging a release-age refusal.
              try {
                const droppedExcludes = dropReleaseAgeExcludes(config.profile, name, activeProfileDir)
                if (droppedExcludes.length > 0) {
                  logEvent('info', 'uninstall', `${name}: dropped ${String(droppedExcludes.length)} minimumReleaseAgeExclude row(s) its install had added`)
                }
              } catch (error) {
                // The uninstall already happened; a policy file this could not
                // read is a reported warning, not a failure of the removal.
                logEvent('warn', 'uninstall', `${name}: could not clear its minimumReleaseAgeExclude rows — ${error instanceof Error ? error.message : String(error)}`)
              }
            }
            const droppedBundles = reportDroppedBundles('uninstall', name, manifestBefore, new Set([name]))
            const persistAfterDispose = disposed || contextDisposed ? { fallbackFile: persistentLogFile } : undefined
            logEvent(ok || cancelled ? 'info' : 'error', 'uninstall',
              `${name} exit=${String(result.exitCode)}${cancelled ? ' CANCELLED' : ''}${ok ? ` live-removed=${String(hot)}` : cancelled ? '' : ` err=${failureDetail(result)}`}`,
              persistAfterDispose)
            sendJson(response, ok || cancelled ? 200 : result.busy === true ? 409 : 502, {
              ok,
              cancelled: cancelled || undefined,
              busy: result.busy || undefined,
              // A failed remove whose package vanished from disk was
              // reconciled: the manifest lists match disk truth again, the
              // removal is final (a retry would 400 on "not installed").
              reconciled: reconciled || undefined,
              hot,
              ...(disposed || contextDisposed ? { marketReloaded: true } : {}),
              // A client-part plugin's UI is already injected into the page; after
              // uninstall the injected bundle stays live until a refresh, so the
              // same banner as enable/disable prompts the user to reload.
              // Gate on hot: non-hot uninstalls already show the restart banner,
              // and adding a refresh banner there would double-banner (#213's
              // pendingRefreshNames merge exists specifically to avoid that).
              refresh: ok && hot && hadClientPart,
              partial: cancelDiff?.partial,
              changed: cancelDiff?.changed,
              ...(droppedBundles.length > 0 ? { droppedBundles } : {}),
              // This route had no failure sentence at all, so a recognized pnpm
              // failure during a remove reached the client as the tail of
              // pnpm's stack, like the update route before #848.
              error: ok || cancelled ? undefined : pnpmFailureMessage(result, activeProfileDir),
              // The state of the package that was just removed (captured pre-op).
              activation,
              exitCode: result.exitCode,
              stdout: result.stdout,
              stderr: result.stderr,
              installed: readInstalled(config.profile, activeProfileDir),
            })
          }, request)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          warnHost(`[dsh-market] uninstall failed: ${message}`)
          logEvent('error', 'uninstall', `route error: ${routeErrorLogDetail(error)}`)
          if (uninstallLanded && (disposed || isInactiveContextError(error))) {
            sendJson(response, 200, {
              ok: true,
              hot: false,
              marketReloaded: true,
              installed: readInstalled(config.profile, activeProfileDir),
            })
            return
          }
          sendJson(response, 500, { error: message })
        }
      },
    })),

    registerRoute({
      kind: 'exact',
      path: '/dsh-market/remove-declaration',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'Request blocked because it came from another page. Open the Market and try again. / 请求来自其他页面，已拦截。请打开插件市场重试。' })
          return
        }
        try {
          await withMutationLock(response, 'install', async () => {
            const read = await readAdmittedJsonBody<{ name?: unknown } | null>(request, response, { invalidAsNull: true })
            if (!read.ok) return
            const name = typeof read.value?.name === 'string' ? read.value.name : ''
            if (!NPM_NAME_RE.test(name)) {
              sendJson(response, 400, { error: 'Nothing removed. The plugin name is invalid. Refresh the installed list and try again. / 移除失败。插件名无效。请刷新已安装列表后重试。' })
              return
            }
            if (name === 'dsh-market' || name === 'dshmarket' || INBOX_BUNDLES.has(name)) {
              sendJson(response, 400, { error: 'This declaration is protected because DSH or the Market uses it. Manage it under Plugins. / 此声明供 DSH 或市场使用，已保留。请到「插件」页管理。' })
              return
            }
            const installed = readInstalled(config.profile, activeProfileDir)
            const spec = Object.hasOwn(installed, name) ? installed[name] : undefined
            const verdict = classifyDeclarationRemoval({
              declared: spec !== undefined || readProfileBundles(activeProfileDir).includes(name),
              loadable: hasLoadableEntry(activeProfileDir, name),
            })
            const copy = DECLARATION_REMOVAL_COPY[verdict]
            if (verdict !== 'remove') {
              sendJson(response, verdict === 'not-declared' ? 400 : 409, { error: `${copy.en} / ${copy.zh}` })
              return
            }

            const fresh = readStateForChange()
            const before = readProfileManifestSnapshot(config.profile, activeProfileDir)
            const dropped = dropFromManifest(config.profile, name, activeProfileDir)
            if (dropped) {
              const brokenPlugins = {
                ...fresh.brokenPlugins,
                [name]: { spec: spec ?? '', reason: 'declaration-removed' as const, at: new Date().toISOString() },
              }
              fresh.disabled.delete(name)
              try {
                writeMarketState(activeProfileDir, { ...fresh, brokenPlugins })
              } catch (error) {
                restoreProfileManifest(config.profile, before, activeProfileDir)
                throw error
              }
              marketState.brokenPlugins = brokenPlugins
              disabled.delete(name)
              logEvent('info', 'remove-declaration', `${name}: ${copy.en} / ${copy.zh}`)
            }
            sendJson(response, 200, { ok: true, dropped, patchRowsLeft: true })
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logEvent('error', 'remove-declaration', `route error: ${routeErrorLogDetail(error)}`)
          sendJson(response, 500, { error: 'Could not save the removal. Check access to the profile folder, then refresh the list before trying again. / 移除未能保存。请检查配置目录权限，刷新列表后再试。' })
        }
      },
    }),

    registerRoute(captureLegacy('/dsh-market/rollback', {
      kind: 'exact',
      path: '/dsh-market/rollback',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        try {
          await withMutationLock(response, 'install', async () => {
            const read = await readAdmittedJsonBody<{ rollbackId?: unknown }>(request, response)
            if (!read.ok) return
            const body = read.value
            const id = typeof body.rollbackId === 'string' ? body.rollbackId : ''
            const pending = pendingRollbacks.get(id)
            if (pending === undefined) {
              sendJson(response, 400, { error: 'rollback is not available (it may have been superseded by another operation) / 回滚已不可用（可能已被后续操作覆盖）' })
              return
            }
            // The token captures whole-profile manifest and lock state. A
            // terminal-side pnpm/dsh command is outside this route's mutation
            // lock, so internal invalidation alone cannot prevent an old token
            // from overwriting a newer external edit. Refuse unless the exact
            // post-operation state that the user was shown is still current.
            if (!profileStateMatches(pending.expectedState)) {
              pendingRollbacks.delete(id)
              sendJson(response, 400, {
                error: 'rollback is not available because the profile changed after this operation / 操作后配置已发生变化，回滚不可用',
              })
              return
            }
            let ok = true
            let hot = false
            let detail: string | null = null
            if (pending.kind === 'update') {
              const name = pending.names[0]!
              const result = pending.updateSource === undefined
                ? { ok: false, detail: 'the saved update rollback source is unavailable' }
                : await executeUpdateRollback(name, pending.manifestBefore!, pending.updateSource, pending.preserveProfilePolicy)
              ok = result.ok
              detail = result.detail
            } else {
              for (const name of pending.names) {
                const result = await removeInstalledPackage(name)
                hot ||= result.hot
                if (!result.ok) {
                  ok = false
                  detail = result.detail
                  break
                }
              }
            }
            if (ok) {
              pendingRollbacks.delete(id)
              invalidateUpdates()
              logEvent('info', 'rollback', `${pending.kind}: ${pending.names.join(', ')} restored`)
            } else {
              logEvent('error', 'rollback', `${pending.kind}: ${pending.names.join(', ')} failed — ${detail ?? 'unknown'}`)
            }
            sendJson(response, ok ? 200 : 502, {
              ok,
              rolledBack: ok,
              hot,
              detail: detail ?? undefined,
              installed: readInstalled(config.profile, activeProfileDir),
            })
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          host.logger?.warn(`[dsh-market] rollback failed: ${message}`)
          logEvent('error', 'rollback', `route error: ${routeErrorLogDetail(error)}`)
          sendJson(response, 500, { error: message })
        }
      },
    })),

    registerRoute(captureLegacy('/dsh-market/install', {
      kind: 'exact',
      path: '/dsh-market/install',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        // Set once the package is on disk, so a failure after that point is not reported as a failed install.
        let installLanded = false
        try {
          const read = await readAdmittedJsonBody<{
            url?: unknown
            force?: unknown
            version?: unknown
            busyPolicy?: unknown
          }>(request, response)
          if (!read.ok) return
          const body = read.value
          const drainCall = drainCallOf(request)
          if (drainCall === undefined && body.busyPolicy === 'drain') {
            const requestedUrl = typeof body.url === 'string' ? body.url : ''
            await handleDrainRequest(
              response,
              request,
              'install',
              body as Record<string, unknown>,
              requestedUrl === '' ? 'install' : requestedUrl,
              requestedUrl === '' ? undefined : requestedUrl,
            )
            return
          }
          await withMutationLock(response, 'install', async () => {
            ensureMarketState()
            const force = body.force === true
            const url = typeof body.url === 'string' ? body.url : ''
            // A release the user picked from the refusal dialog's own search
            // (#581): it was confirmed compatible by /dsh-market/find-compatible,
            // so it is pinned below instead of resolving `latest` again.
            let requestedVersion = typeof body.version === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(body.version)
              ? body.version
              : null
            const registry = await loadRegistry()
            const entry = registry.plugins.find(p => p.url.toLowerCase() === url.toLowerCase())
            if (entry === undefined) {
              logEvent('warn', 'install-rejected', `not in curated registry: ${url.slice(0, 120)}`)
              sendJson(response, 400, { error: 'plugin is not in the curated registry' })
              return
            }
            // The list above is already narrowed by the policy's `allow`/`deny`;
            // asked again here so this route does not depend on that happening
            // upstream (the check that matters is the one next to the install).
            const installPolicy = getPolicy()
            if (!entryAllowed(entry, installPolicy.allow, installPolicy.deny)) {
              logEvent('warn', 'install-rejected', `not allowed by policy: ${entry.name}`)
              sendJson(response, 403, { error: '你的组织不允许安装这个插件 / your organization does not allow installing this plugin' })
              return
            }
            if (((typeof entry.npm === 'string' && SELF_NAMES.has(entry.npm)) || SELF_NAMES.has(entry.name)) && selfBundledByHost()) {
              logEvent('info', 'install-rejected', `${entry.name}: bundled in host installation (dsh.optionalBundles)`)
              sendJson(response, 400, {
                error: '当前插件市场由桌面端安装包内置，升级桌面端时会一起更新；即使装进 profile 也会在下次启动时被移除，所以没有改动。 / This market is bundled with the desktop app and updates with it; a copy installed into the profile would be removed on next launch, so nothing was changed.',
              })
              return
            }
            // The organization fixed this package's version: that exact release
            // installs, whatever the page asked for.
            const orgPin = typeof entry.npm === 'string' ? pinnedVersion(entry.npm) : undefined
            if (orgPin !== undefined) requestedVersion = orgPin
            // A caller that named a version must not silently get `latest`.
            // `body.version` only survives the pattern above when it is an
            // exact release; a dist-tag (`next`), a range (`^0.3.0`) or a
            // wildcard falls out as null and the install then resolves the
            // package name on its own. That is the worst of the three possible
            // answers: the page said prerelease, the profile records `latest`,
            // and nothing anywhere says the request was not honoured (#1404).
            // The organization pin above is the one legitimate override, so
            // the refusal sits after it and only fires when nothing else
            // supplied a version.
            if (requestedVersion === null && typeof body.version === 'string' && body.version.trim() !== '') {
              const wanted = body.version.trim()
              // Not an exact release: either a dist-tag the registry can
              // resolve, or something that names no release at all. A tag is
              // resolved here and from then on treated as the exact version it
              // named, so it goes through the same compatibility gate below
              // (#1404). Anything else is refused — never quietly installed as
              // `latest` (#1436).
              const resolved = DIST_TAG_NAME.test(wanted) && typeof entry.npm === 'string' && entry.npm !== ''
                ? await resolveDistTag(entry.npm, wanted)
                : null
              if (resolved === null) {
                logEvent('warn', 'install-rejected', `version is not an exact release or a known dist-tag: ${wanted.slice(0, 60)}`)
                sendJson(response, 400, {
                  error: 'version must be an exact release such as 1.2.3 or 1.2.3-rc.1, or a dist-tag this package publishes such as next / version 必须是精确版本，或该包确实发布的 dist-tag',
                })
                return
              }
              logEvent('info', 'install', `${entry.name}: dist-tag ${wanted} resolves to ${resolved}`)
              requestedVersion = resolved
            }
            const plainTarget = installTargetFor(entry)
            if (plainTarget === null) {
              sendJson(response, 400, { error: 'unsupported source url' })
              return
            }
            // A bare registry name hands the choice of version to pnpm, and
            // pnpm 11's fresh-release hold makes that choice silently: a
            // release younger than minimumReleaseAge is skipped for the newest
            // mature one, exit 0, so a fresh install lands one release behind
            // and the `^0.x` it writes never floats to the next minor (#594).
            // An exact target does not get that treatment. On a profile that
            // leaves minimumReleaseAge at pnpm's default, pnpm installs the
            // named version and records it in minimumReleaseAgeExclude
            // (measured on 11.8.0, 11.21.0 and 12.4.1), no bypass involved.
            // Where the key is set explicitly it fails with
            // NO_MATURE_MATCHING_VERSION, and that policy is the profile's to
            // keep: unlike the update route (#496/#531), a fresh install does
            // not answer it with the one-shot bypass — the young version is
            // not installed yet, so the bypass would be what installs it —
            // but goes back to the bare name, which is what pnpm's hold was
            // going to install anyway, and says so. A registry that cannot
            // be read keeps the bare name too: the old behaviour, never a
            // refused install.
            const registryLatest = NPM_NAME_RE.test(plainTarget) ? await fetchNpmLatest(plainTarget) : null
            const pinnedTarget = requestedVersion !== null && NPM_NAME_RE.test(plainTarget)
              ? `${plainTarget}@${requestedVersion}`
              : registryLatest !== null && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(registryLatest)
                ? `${plainTarget}@${registryLatest}`
                : plainTarget
            if (requestedVersion !== null && pinnedTarget !== plainTarget) {
              logEvent('info', 'install', `${entry.name}: selected ${pinnedTarget}`)
            } else if (pinnedTarget !== plainTarget) {
              logEvent('info', 'install', `${entry.name}: pinned to the registry's latest, ${registryLatest}, so pnpm's fresh-release hold cannot substitute an older version silently`)
            } else if (requestedVersion === null && NPM_NAME_RE.test(plainTarget)) {
              // The bare name goes to pnpm, whose release-age hold may pick an older mature version than
              // the one the catalog shows (#1306). Say so in the log, or the install cannot be explained.
              logEvent('warn', 'install', `${entry.name}: could not read the registry's latest (${registryLatest === null ? 'no answer' : `unusable value ${registryLatest}`}), so pnpm resolves the bare name and may install an older version than the catalog lists`)
            }
            // Resolve GitHub HEAD through the region's available routes, then
            // let pnpm fetch the canonical commit-pinned target.
            // Applied HERE, before the guards below, so every step downstream
            // reasons about the exact spec that will be installed. Returns
            // the original on any lookup failure (see accelerate.ts).
            let target = await acceleratedTarget(pinnedTarget, region)
            if (target !== pinnedTarget) {
              logEvent('info', 'region', `${entry.name}: resolved HEAD through an available ${region} route; downloading the commit-pinned GitHub target directly for pnpm integrity`)
            }
            // The global region has no proxy, so `acceleratedTarget` leaves a
            // bare `github:` shortcut to pnpm. A deferred drain operation
            // still needs the commit it was approved against.
            if (drainCall !== undefined && (drainCall.role === 'probe' || drainCall.expected !== null)) {
              target = await pinGithubTarget(target, region)
            }
            // Duplicate guard (#27): the same plugin listed under another name
            // (an alias entry pointing at the same repo) must never install
            // twice — two loader entries with one id brick the next boot.
            // Monorepo subpath entries (distinct plugins in one repo) pass:
            // their entry urls differ by subpath and identity is name-based.
            // A dependency left in package.json by a FAILED install (blocked
            // build scripts: pnpm writes the manifest, then exits 1) is NOT a
            // duplicate — it was never activated. Blocking the retry would
            // make the approve-builds flow dead-end, so a leftover that is the
            // SAME package/source (not a repo-only alias of a different entry)
            // and is not yet active (bundle layer or live mount) may be retried.
            const installedNow = readInstalled(config.profile, activeProfileDir)
            const aliasOf = findInstalledAlias(entry, installedNow)
            // When the duplicate guard allows a retry of a leftover dep, that
            // name must be treated as "newly added" by the post-install
            // validation and hot-mount below (it IS in package.json from the
            // failed attempt, so the plain before/after diff would miss it).
            let retryAlias: string | null = null
            if (aliasOf !== null) {
              // Same install? The leftover's own name/spec must match what we
              // are about to add — an npm entry retries under its npm name; a
              // github entry's package.json spec equals the target.
              // Compared as IDENTITIES, not as strings. One GitHub plugin has
              // several historical spellings — mutable or pinned `github:`
              // shortcuts and legacy proxied codeload tarballs — so a literal
              // comparison would call a leftover from before an upgrade or
              // region switch "a different source" and refuse the retry it
              // exists to allow. `repoOfTarget` returns null for npm names and file
              // links, which fall through to the string comparison below.
              const installedSpec = String(installedNow[aliasOf] ?? '').replace(/^file:/, '')
              const wantedSpec = String(target).replace(/^file:/, '')
              const installedRepo = repoOfTarget(installedSpec)
              const wantedRepo = repoOfTarget(wantedSpec)
              const sameSource = aliasOf.toLowerCase() === (entry.npm ?? '').toLowerCase()
                || (installedRepo !== null && installedRepo === wantedRepo)
                || installedSpec.toLowerCase() === wantedSpec.toLowerCase()
              let active = false
              try {
                const manifest = JSON.parse(readFileSync(join(activeProfileDir, 'package.json'), 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
                active = (manifest.dsh?.profile?.bundles ?? []).includes(aliasOf) || liveNames().has(aliasOf)
              } catch {
                // unreadable manifest — treat as active to stay safe
                active = true
              }
              if (active || !sameSource) {
                logEvent('warn', 'install-rejected', `${entry.name}: same plugin already installed as ${aliasOf}`)
                sendJson(response, 400, { error: `已以「${aliasOf}」安装过同一个插件，无需重复安装 / this plugin is already installed as "${aliasOf}"` })
                return
              }
              retryAlias = aliasOf
              logEvent('info', 'install', `${entry.name}: ${aliasOf} present but inactive (leftover of a failed install) — retrying`)
            }
            // Name-collision guard (#66): the curated registry lists DISTINCT
            // plugins sharing one name (both dsh-usage-stats, four dsh-memory…).
            // The alias guard above no longer cross-matches them (repo evidence
            // decides), but two packages with one name still cannot coexist —
            // pnpm would silently REPLACE the installed one's dependency entry.
            // Refuse with the honest reason instead.
            if (aliasOf === null) {
              const clashName = [entry.npm, entry.name].find(
                (n): n is string => typeof n === 'string' && n !== '' && installedNow[n] !== undefined,
              )
              if (clashName !== undefined) {
                logEvent('warn', 'install-rejected', `${entry.name}: name collision with installed ${clashName} (${installedNow[clashName]}) from a different source`)
                sendJson(response, 400, {
                  error: `同名冲突：已安装的「${clashName}」来自其他来源，两个同名插件无法共存于一个 profile，请先卸载再安装 / name conflict: an installed plugin already uses the name "${clashName}" but comes from a different source; two plugins with the same name cannot coexist in one profile — uninstall it first`,
                })
                return
              }
            }
            // Rename guard (#1012): the package this entry used to publish
            // under may still be in the profile, and a rename re-registers the
            // same loader rows — installing the successor beside it registers
            // them twice and bricks the next start (#122). The market does not
            // answer that with "uninstall, then install": when the old copy is
            // a registry dependency the migration replaces it in place and
            // carries switches, groups and notes across, so the response names
            // both ends and the client continues straight into that
            // transaction. A Git or path copy cannot be moved by that
            // transaction, so it is named without promising the dialog.
            const predecessor = await renamePredecessor(entry, installedNow, routesFor(region).npmRegistry)
            if (predecessor !== null && typeof entry.npm === 'string') {
              const movable = isRegistryRangeSpec(String(installedNow[predecessor] ?? ''))
              logEvent('warn', 'install-rejected', `${entry.name}: predecessor ${predecessor} is installed — ${movable ? 'migration replaces it' : 'not a registry dependency, cannot be migrated here'}`)
              sendJson(response, 409, {
                error: movable
                  ? `「${predecessor}」是这个插件改名前用的名字，已经装在 profile 里。装新名字会把同一个插件装成两份、下次启动可能失败；改用迁移把它换过来，开关、分组和备注都会保留。 / "${predecessor}" is already installed under this plugin's former package name. Installing the new name would put two copies of one plugin in the profile and can break the next start — migrate it instead; switches, groups and notes come along.`
                  : `「${predecessor}」是这个插件改名前用的名字，已经装在 profile 里，而它是从 Git 或本地路径装的。装新名字会把同一个插件装成两份、下次启动可能失败；请先把旧的那份换成 npm 包（「已安装」里会给出可用的移动方式）。 / "${predecessor}" is already installed under this plugin's former package name, and it comes from a Git or local path. Installing the new name would put two copies of one plugin in the profile and can break the next start — move the old copy to the npm package first (the installed list shows what can be moved).`,
                ...(movable ? { migration: { kind: 'npm-rename', from: predecessor, target: entry.npm } } : {}),
              })
              return
            }
            // Fresh installs ask the host requirement too (#404/#473: the
            // update route refuses a declared-incompatible release before
            // installing; an unguarded fresh install would hit exactly the
            // same "装上才炸" wall. Same derivation and same cache as the
            // update route: only a CONFIRMED mismatch stops an install;
            // undeclared, unreadable, and unknown host versions all pass
            // (absence of a claim is not a verdict). force is the escape
            // hatch for a bundled host that misreports its version.
            const npmName = typeof entry.npm === 'string' && NPM_NAME_RE.test(entry.npm) ? entry.npm : null
            // Judged on the release being installed: passing null here would
            // re-read `latest`'s manifest and refuse the very version the
            // dialog just found for this host — a loop with the user in it.
            if (npmName !== null && await refuseHostIncompatible(npmName, entry.name, requestedVersion, force, response, region, 'install-compat')) return
            // #1260: a package that re-declares a row the host owns installs
            // cleanly and then cannot be switched off or uninstalled. Judged
            // on the artifact pnpm is about to install; an unreadable one
            // proceeds (see refuseProtectedRowConflict).
            if (npmName !== null && await refuseProtectedRowConflict(npmName, pinnedTarget, entry.name, region, response)) return
            if (await refuseWorkspaceRoot(target, entry.name, response)) return
            const beforeSpecs = readInstalled(config.profile, activeProfileDir)
            const before = new Set(Object.keys(beforeSpecs))
            if (retryAlias !== null) before.delete(retryAlias)
            if (drainCall !== undefined) {
              // Only a deferred operation needs an immutable target. The
              // inline path runs immediately, exactly like an ordinary
              // install, so a registry that cannot pin a version must not
              // turn into a refusal there.
              if (drainCall.role === 'probe' || drainCall.expected !== null) {
                const exact = NPM_NAME_RE.test(plainTarget)
                  ? requestedVersion !== null || registryLatest !== null
                  : /^https?:|^file:/i.test(target)
                    || githubCommitOfTarget(target) !== null
                    || gitCommitOfTarget(target) !== null
                if (!exact) {
                  sendJson(response, 409, {
                    targetChanged: true,
                    error: '无法确认这次要装的精确版本，因此不会在等待后执行。请刷新市场后重新选择。 / The exact release could not be verified, so it will not run after waiting. Refresh the market and choose again.',
                  })
                  return
                }
              }
              const intent: DrainIntent = { kind: 'install', name: entry.name, url, expected: { target } }
              if (drainCall.role === 'probe') {
                drainCall.onIntent(intent)
                sendJson(response, 200, { ok: true, drainPreflight: true })
                return
              }
              if (drainCall.expected !== null && !drainIntentMatches(drainCall.expected, intent)) {
                sendJson(response, 409, {
                  targetChanged: true,
                  error: '等待期间要安装的版本或来源变了，没有执行安装。请重新确认后再试。 / The release or source to install changed while waiting; nothing was installed. Confirm it again and retry.',
                })
                return
              }
            }
            pendingRollbacks.clear()
            const compatibilityBefore = assessProfile(config.profile, activeProfileDir)
            // pnpm re-extracts the whole tree on any operation, so a plugin
            // nobody touched can come back pristine-and-broken, or lose a
            // patch that was holding it together (#222). Only what THIS run
            // broke is attributable to it, so the profile is swept before as
            // well as after.
            const bundlesBefore = brokenClientBundles(config.profile, activeProfileDir)
            // Exact manifest snapshot for failure rollback (#65, #339): the
            // host writes dependencies and dsh.profile.bundles before the
            // build-script check / registry fetches run. Either residue can
            // break every later operation or the next boot. Cancelled runs
            // keep their partial state on purpose (the user sees the diff
            // and decides).
            const manifestBefore = readProfileManifestSnapshot(config.profile, activeProfileDir)
            // The lockfile too (#701): pnpm writes it before it links, so a
            // run that dies in between — a native crash, a kill — leaves a
            // lock that names a package the manifest never got. The update
            // route has always restored both; a fresh install restored only
            // the manifest and left the half for the next pnpm run to trip on.
            const lockfileBefore = captureProfileLockfile()
            const pinned = target === pinnedTarget && pinnedTarget !== plainTarget
            if (!assertDrainMutation(request, response)) return
            let result = await (pinned ? runPluginKeepingReleaseAge : runPlugin)(config.profile, ['add', target])
            // Set when the profile's own minimumReleaseAge is what kept this
            // install off the newest release (#635). The install SUCCEEDS —
            // an older version is installed and works — so this travels as
            // extra information, not as a failure.
            let heldByAge = false
            // Two ways a pinned add can fail that a bare add would not, and
            // both go back to the bare name once, with the reason logged.
            // Any other failure keeps its own diagnosis.
            // A bare-name retry can install a different version. Only the automatic
            // latest selection may fall back, never a requested tag, release or policy pin.
            if (requestedVersion === null && pinned && (result.exitCode !== 0 || result.timedOut) && !result.cancelled) {
              const failure = classifyPnpmFailure(`${result.stderr}\n${result.stdout}`, result.exitCode)
              const aboutThisPackage = failure?.pkg === undefined || failure.pkg === plainTarget
              // The profile's minimumReleaseAge, set on purpose, holds the
              // pinned release back: let it pick the mature one as before,
              // and leave the newer one for the update check to offer.
              const heldBack = failure?.code === 'release-age-violation'
              // The pin was resolved on the market's registry; pnpm resolves
              // on the profile's, which can be a mirror that has not synced
              // the newest release (NO_MATCHING_VERSION) or its tarball yet
              // (a 404 for this package's own download: the classifier names
              // the last path segment, the tarball file for that URL form).
              const ownTarball = `${plainTarget.slice(plainTarget.lastIndexOf('/') + 1)}-${String(registryLatest)}.tgz`
              // `exact-version-missing` (#927) is the same lag shape with a
              // clearer sentence; install still falls back to the bare name
              // after withHoistRecovery's one same-argv retry loses.
              const notOnMirror = (
                (failure?.code === 'no-matching-version' || failure?.code === 'exact-version-missing')
                && aboutThisPackage
              )
                || (failure?.code === 'fetch-404' && (failure.pkg === plainTarget || failure.pkg === ownTarball))
              if (heldBack || notOnMirror) {
                // The user asked for the young release anyway. That request is
                // the intent the fresh path otherwise refuses to assume it has
                // (#594): the bypass is safe to use HERE because it is no
                // longer the market's idea — it is what was clicked (#635).
                // The bypass is an option this host may not accept (#732). Where
                // it is not expressible the request falls to the same place as
                // a refused bypass below: the bare name, with `heldByAge` set
                // so the row says the profile's own age policy is why.
                const bypass = heldBack && force && marketFlags
                logEvent('warn', 'install', bypass
                  ? `${entry.name}: ${String(registryLatest)} is younger than this profile's minimumReleaseAge — installing it anyway, as asked, with ${RELEASE_AGE_OVERRIDE}`
                  : heldBack
                    ? `${entry.name}: ${String(registryLatest)} is younger than this profile's minimumReleaseAge — installing the version pnpm admits instead; the update check will offer ${String(registryLatest)} once it is old enough`
                    : `${entry.name}: the profile's registry could not resolve ${String(registryLatest)} (a mirror behind the registry that answered latest) — retrying with the bare name`)
                restoreProfileManifest(config.profile, manifestBefore, activeProfileDir)
                if (bypass) {
                  if (!assertDrainMutation(request, response)) return
                  result = await runPlugin(config.profile, ['add', RELEASE_AGE_OVERRIDE, pinnedTarget])
                }
                if (!bypass || result.exitCode !== 0 || result.timedOut || result.cancelled) {
                  // Either the hold is the profile's to keep, or the bypass
                  // was asked for and did not deliver. Both end on the bare
                  // name, which is the version pnpm admits.
                  if (heldBack) heldByAge = true
                  target = plainTarget
                  if (!assertDrainMutation(request, response)) return
                  result = await runPlugin(config.profile, ['add', target])
                }
              }
            }
            // A prebuilt release tarball that pnpm cannot verify (#797). pnpm
            // 11.0-11.8 writes no `integrity` for a bare release-asset URL
            // under the hoisted linker every DSH profile uses, so the install
            // fails before anything is linked — for the ~330 catalog entries
            // that carry a `tarball`. The same entry installs from its own
            // GitHub source on that pnpm, so go there ONCE, and only for this
            // exact failure on this exact target: any other failure keeps its
            // own diagnosis, and a target that was never the entry's verified
            // tarball (an npm name, or already `github:`) is left alone.
            // A deferred drain operation approved one exact artifact. Falling
            // back to the repository source would install a different one
            // after the wait. An inline drain (no Agent was running) is the
            // ordinary install path and keeps the fallback.
            const deferredArtifact = drainCall?.role === 'execute' && drainCall.expected !== null
            if ((result.exitCode !== 0 || result.timedOut) && !result.cancelled && !deferredArtifact) {
              const sourceTarget = sourceFallbackFor(entry, target)
              const failure = sourceTarget === null
                ? null
                : classifyPnpmFailure(`${result.stderr}\n${result.stdout}`, result.exitCode)
              if (sourceTarget !== null && failure?.code === 'missing-tarball-integrity') {
                logEvent('warn', 'install', `${entry.name}: pnpm could not verify the prebuilt release archive (no integrity recorded) — installing from the GitHub source instead (#797)`)
                restoreProfileManifest(config.profile, manifestBefore, activeProfileDir)
                if (lockfileBefore.ok) restoreProfileLockfile(lockfileBefore.snapshot)
                target = await acceleratedTarget(sourceTarget, region)
                if (await refuseWorkspaceRoot(target, entry.name, response)) return
                if (!assertDrainMutation(request, response)) return
                result = await runPlugin(config.profile, ['add', target])
              }
            }
            drainPhaseOf(request)?.('verifying')
            const cancelled = result.cancelled
            const portCollisionLanded = !cancelled
              && isHostPortCollision(result)
              && installApplied(config.profile, before, activeProfileDir)
            if ((result.exitCode !== 0 || result.timedOut) && !cancelled && !portCollisionLanded) {
              const rolledBack = restoreProfileManifest(config.profile, manifestBefore, activeProfileDir)
              if (rolledBack.length > 0) logEvent('warn', 'install', `${target}: rolled back manifest residue of the failed run: ${rolledBack.join(', ')}`)
              if (lockfileBefore.ok) {
                const lock = restoreProfileLockfile(lockfileBefore.snapshot)
                if (!lock.ok) logEvent('warn', 'install', `${target}: could not restore pnpm-lock.yaml after the failed run: ${lock.detail ?? 'unknown'}`)
              }
            }
            let ok = (result.exitCode === 0 && !result.timedOut && !cancelled) || portCollisionLanded
            if (portCollisionLanded && result.exitCode !== 0) {
              logEvent('info', 'install', `${target}: command exited after the host port was already in use; the new plugin is on disk, treating as success (#975)`)
            }
            const cancelDiff = cancelled ? changedSince(beforeSpecs) : null
            if (ok) invalidateUpdates()
            if (ok) {
              // Collection repos (e.g. skin monorepos) install as a junk
              // fileset with no root package.json; retarget to the real
              // plugin subdirectories via pnpm's #path: selector.
              if (!assertDrainMutation(request, response)) return
              ok = await retargetCollections(runPlugin, config.profile, before, target, activeProfileDir)
            }
            // Fake-success guard (#18): a clean exit that added nothing
            // installable must not read as success. Runs even when
            // retargeting partially failed — a broken piece that slipped in
            // must never survive to brick the next boot.
            let notAPlugin = false
            // pnpm exited 0 and the profile did not change at all — a
            // different failure from "what it added was unusable" (#258).
            let addedNothing = false
            let removedBroken: string[] = []
            let conflicts: { name: string; id: string; owner: string }[] = []
            let specReinstalled: string[] = []
            if ((result.exitCode === 0 || portCollisionLanded) && !cancelled) {
              if (!assertDrainMutation(request, response)) return
              const validated = await validateAddedPlugins(runPlugin, config.profile, before, activeProfileDir)
              removedBroken = validated.removedBroken
              conflicts = validated.conflicts
              if (removedBroken.length > 0) {
                logEvent('warn', 'install', `${target}: removed uninstallable pieces (no dsh manifest or missing build artifacts): ${removedBroken.join(', ')}`)
              }
              if (validated.keep.length === 0) {
                // A renamed GitHub repository (or a source switch from file:/npm
                // to git+https) can resolve to a package name already present in
                // `before`: pnpm exits 0 and rewrites its dependency spec in
                // package.json without adding a brand-new package key (#1474).
                // Accept it when an existing installed package's spec changed
                // and the package on disk is still a loadable DSH plugin.
                const currentInstalled = readInstalled(config.profile, activeProfileDir)
                const changedExisting = validated.added.length === 0
                  ? changedSince(beforeSpecs).changed.filter(name =>
                      before.has(name)
                      && currentInstalled[name] !== undefined
                      && hasDshManifest(join(activeProfileDir, 'node_modules', name))
                      && hasLoadableEntry(activeProfileDir, name),
                    )
                  : []
                if (changedExisting.length > 0) {
                  specReinstalled = changedExisting
                  ok = true
                  logEvent('info', 'install', `${target}: updated existing installed package spec (${changedExisting.join(', ')})`)
                } else {
                  ok = false
                  notAPlugin = true
                  addedNothing = validated.added.length === 0
                  logEvent('error', 'install', addedNothing
                    ? `${target}: the plugin command reported success but added nothing to the profile`
                    : `${target}: nothing installable survived validation (added: ${validated.added.join(', ')})`)
                }
              } else {
                // Partial success across a collection still counts as success.
                ok = true
              }
            }
            const conflictGroups = groupConflictsByOwner(conflicts)
            const installed = readInstalled(config.profile, activeProfileDir)
            let hot = false
            let activation: Record<string, ReturnType<typeof verifyActivation>> | undefined
            let compatibility: {
              code: 'soft-incompatible'
              risks: CompatibilityRisk[]
              shadowedNames?: DuplicateName[]
              brokenBundles?: Array<{ name: string; reason: string }>
              rollbackId?: string
              rollbackUnavailable?: string
            } | undefined
            let addedPackages: string[] = []
            let newlyAddedPackages: string[] = []
            if (ok) {
              installLanded = true
              const added = Object.keys(installed).filter(name => !before.has(name))
              newlyAddedPackages = added
              const landed = added.length > 0 ? added : specReinstalled
              addedPackages = landed
              if (landed.length > 0) {
                // When the market installed them (#1142): the only moment it
                // knows a real install time, since nothing on disk carries
                // one (`node_modules` mtime is rewritten by pnpm).
                if (added.length > 0) recordInstalled(activeProfileDir, added)
                // Fresh installs start enabled: drop any stale disable flag
                // (e.g. reinstall after an uninstall while this process kept
                // running) and persist before the activation loop.
                for (const name of landed) disabled.delete(name)
                writeMarketState(activeProfileDir, { disabled, groups, groupOrder })
                // Theme installs auto-activate (and deactivate the previous
                // theme) so the result is visible right after the refresh.
                const themeFailures = new Map<string, string>()
                if (hostActivation) {
                  // The host's watcher owns the entire composition. Waiting
                  // for its replay gives the market a real live/fail verdict
                  // without creating the second loader entry that races it
                  // and double-registers the plugin's routes.
                  const result = await hostActivation.activate()
                  hot = result.ok
                  if (!result.ok) logEvent('warn', 'host-activation', `${landed.join(', ')}: ${result.error}`)
                } else {
                  hot = true
                  for (const name of landed) {
                    // Some hosts activate the install themselves — a
                    // composition watcher replays the profile the moment the
                    // manifest lands, so the install command can return AFTER
                    // the plugin is already mounted. Hot-mounting again would
                    // insert a second loader entry for an id the live
                    // composition already serves. An entry whose fiber is
                    // already up is ADOPTED, not re-mounted: the loader
                    // inventory is the only evidence that the HOST mounted
                    // anything. `liveNames()` also carries the market's own
                    // hot-mount records, and a stale one made this adopt a
                    // loader entry that was not there — `hot=true`, no entry,
                    // and nothing that would ever mount one (#1317).
                    const isAdopted = (): boolean => {
                      const names = loaderLiveNames()
                      return names.has(name)
                        || names.has(`#${name}`)
                        || bundlePatchInsertedIds(join(activeProfileDir, 'node_modules', name))
                          .some(id => names.has(`#${id}`))
                    }
                    let adopted = isAdopted()
                    // The replay lands after pnpm returns, not before (#814):
                    // give a host that replays on its own the time to do it.
                    // The profile watcher replays only what the manifest lists
                    // as a bundle, so a client-only package is not waited for.
                    const replayWaitMs = config.hostReplayWaitMs
                      ?? (declaresBundle(activeProfileDir, name) && liveNames().has(PROFILE_HMR_ENTRY) ? PROFILE_HMR_REPLAY_WAIT_MS : 0)
                    const waitUntil = Date.now() + replayWaitMs
                    while (!disposed && !adopted && Date.now() < waitUntil) {
                      await new Promise(resolve => setTimeout(resolve, 250))
                      if (disposed) break
                      adopted = isAdopted()
                    }
                    if (adopted && replayWaitMs > 0) {
                      logEvent('info', 'install', `${name}: the host's own replay activated it; adopted instead of mounting a second copy (#814, #827)`)
                    }
                    let live = adopted
                    if (!adopted && !pluginCategories(entry).includes('theme')) {
                      // #758: this fallback hot-mount bypasses the host's own
                      // boot gate, which would skip a peer-incompatible
                      // plugin on every boot. Check the same gate first and
                      // leave it unmounted when it would bite; the activation
                      // report below then reads incompatible. Client-only
                      // plugins never load in the host process, so the cap
                      // cannot bite — skip the gate for them (#758 review),
                      // matching what verifyActivation does outside bundles.
                      const gate = hasHostHalf(config.profile, name, activeProfileDir)
                        ? hostPeerGate(activeProfileDir, name, defaultHostRuntimeFacts(activeProfileDir))
                        : null
                      if (gate !== null) {
                        logEvent('warn', 'install', `${name}: ${gate.peer} ${gate.range} excludes runtime ${gate.runtimeVersion}; leaving it unmounted for the next boot to skip (#757)`)
                        live = false
                      } else {
                        live = (await hotMount(host, activeProfileDir, name)).ok
                      }
                    } else if (!adopted) {
                      const result = await themes.activateTheme(name)
                      live = result.ok
                      if (result.reason !== undefined) themeFailures.set(name, result.reason)
                    }
                    if (!live) hot = false
                  }
                }
                activation = {}
                const live = liveNames()
                // Same facts the mount decision above used, so the verdict
                // cannot disagree with it within one request.
                const hostFacts = defaultHostRuntimeFacts(activeProfileDir)
                for (const name of landed) {
                  const result = verifyActivation(config.profile, name, live, activeProfileDir, disabled.has(name), hostFacts)
                  const failure = themeFailures.get(name)
                  activation[name] = failure === undefined
                    ? result
                    : { ...result, state: 'failed', hot: false, reasons: [failure] }
                }
              }
            }
            if (ok && addedPackages.length > 0) {
              const after = assessProfile(config.profile, activeProfileDir)
              const risks = introducedRisks(compatibilityBefore, after)
              // Cross-layer name shadowing this install introduced (#230).
              // Shares the rollback id with the peer risks when both fire:
              // one operation, one thing to undo.
              const shadowed = introducedDuplicateNames(compatibilityBefore, after)
              // A client bundle that no longer parses (#222): pnpm can leave
              // one half-written or patch-mangled, and today that surfaces
              // as a blank settings page long after the install reported
              // success, with nothing connecting the two.
              const brokenBundles = newlyBrokenBundles(
                bundlesBefore,
                [
                  ...addedPackages
                    .map(pkg => ({ name: pkg, check: checkClientBundle(config.profile, pkg, activeProfileDir) }))
                    .filter(entry => !entry.check.ok)
                    .map(entry => ({ name: entry.name, reason: entry.check.reason ?? 'parse failed' })),
                  ...brokenClientBundles(config.profile, activeProfileDir),
                ].filter((entry, index, all) => all.findIndex(other => other.name === entry.name) === index),
              )
              const needsRollback = risks.length > 0 || brokenBundles.length > 0
              if (needsRollback || shadowed.length > 0) {
                const rollbackId = needsRollback && newlyAddedPackages.length > 0
                  ? savePendingRollback({ kind: 'install', names: newlyAddedPackages })
                  : null
                compatibility = {
                  code: 'soft-incompatible',
                  risks,
                  shadowedNames: shadowed.length > 0 ? shadowed : undefined,
                  brokenBundles: brokenBundles.length > 0 ? brokenBundles : undefined,
                  ...(needsRollback
                    ? rollbackId !== null
                      ? { rollbackId }
                      : { rollbackUnavailable: '安装完成后无法安全捕获 profile 状态，因此自动回滚不可用；需要时请手工卸载新安装的插件。 / The post-install profile state could not be captured safely, so automatic rollback is unavailable. Remove the newly installed plugin manually if needed.' }
                    : {}),
                }
                if (brokenBundles.length > 0) {
                  logEvent('error', 'install-bundle', `${brokenBundles.map(entry => `${entry.name}: ${entry.reason}`).join('; ')}`)
                }
                if (risks.length > 0) {
                  logEvent('warn', 'install-compat', `${addedPackages.join(', ')}: introduced host-compatibility risks — ${risks.map(risk => `${risk.peer}@${risk.range} vs ${risk.resolved}`).join('; ')}`)
                }
                if (shadowed.length > 0) {
                  logEvent('warn', 'install-shadow', `${addedPackages.join(', ')}: introduced cross-layer duplicate loader names — ${shadowed.map(entry => `${entry.name} (${entry.layers.join(' + ')})`).join('; ')}`)
                }
              }
            }
            // #1164: brokenPlugins is keyed by the PROFILE DEPENDENCY name —
            // the update path drops the declaration and records `name` there,
            // so the notice can be found by the package the user actually has.
            // A catalog entry is not that key: `entry.name` is the DISPLAY
            // name (the GitHub repo's casing, e.g. "DSH-better-sidebar") while
            // the package it installs is `entry.npm`. Clearing by the display
            // name was a silent no-op for every entry whose two differ, so the
            // spent notice outlived reloads, restarts and market upgrades
            // until the user dismissed it by hand. Clear by what this run
            // actually put into the profile, plus the entry's own package name
            // (a git-source entry has no `npm`, and `addedPackages` is empty
            // when the recovery path re-added a name the snapshot already had).
            if (ok) {
              const reinstalled = new Set<string>(addedPackages)
              if (npmName !== null) reinstalled.add(npmName)
              for (const pkg of reinstalled) clearBrokenPlugin(pkg)
            }
            const installTargets = new Set<string>(addedPackages)
            if (npmName !== null) installTargets.add(npmName)
            const droppedBundles = reportDroppedBundles('install', target, manifestBefore, installTargets)
            logEvent(ok || cancelled ? 'info' : 'error', 'install',
              `${target} exit=${String(result.exitCode)}${result.timedOut ? ' TIMEOUT' : ''}${cancelled ? ' CANCELLED' : ''}${ok ? ` hot=${String(hot)}` : cancelled ? '' : ` err=${failureDetail(result)}`}`)
            // On success a skipped build is a notice (#6); after a FAILURE the
            // list is what offers the approve-and-retry banner, so it is sent
            // only when the blocked build IS why the run failed (#754).
            const ignoredBuilds = ok || cancelled || failedOnBlockedBuilds(result) ? blockedBuilds(result) : undefined
            sendJson(response, ok || cancelled ? 200 : result.busy === true ? 409 : 502, {
              ok,
              cancelled: cancelled || undefined,
              busy: result.busy || undefined,
              hot,
              // A held release is not a failure (#635): the plugin is
              // installed and works, it is simply not the newest one, and the
              // profile's own minimumReleaseAge is why. Named here so the row
              // can say both things and offer the version the hold refused.
              heldRelease: heldByAge && ok
                ? {
                    latest: String(registryLatest),
                    installed: readInstalledVersion(config.profile, entry.name, activeProfileDir),
                    because: 'minimumReleaseAge',
                  }
                : undefined,
              partial: cancelDiff?.partial,
              changed: cancelDiff?.changed,
              activation,
              compatibility,
              ignoredBuilds,
              // Named here rather than left for the next restart to find
              // (#339). Empty on every healthy operation, so the client only
              // ever sees this when something really is unbootable.
              ...(() => { const orphans = orphanBundles(); return orphans.length > 0 ? { orphanBundles: orphans } : {} })(),
              ...(droppedBundles.length > 0 ? { droppedBundles } : {}),
              // Only on a failure, and only for a subpath target: a stale
              // catalog entry produces a pnpm error that reads like the
              // user's fault (#346).
              ...(ok || cancelled ? {} : await (async () => {
                const stale = await staleSubpath(plainTarget ?? '')
                return stale === null ? {} : { staleEntry: stale }
              })()),
              // Blocked build scripts are expected (pnpm >= 10 blocks them by
              // default): surface the approve-builds banner instead of scaring
              // the user with pnpm's raw stack.
              // A loader-id clash is the most actionable failure of all: the
              // plugin is fine, it just cannot coexist with this profile (#122).
              // The UI renders `conflictGroups`; this string is the fallback
              // for logs and non-UI callers. It attributes each id to the
              // owner that actually declares it — a candidate can clash with
              // several installed plugins at once, and naming only the first
              // owner while listing every id blamed one plugin for another's
              // ids.
              conflictGroups: conflictGroups.length > 0 ? conflictGroups : undefined,
              error: conflictGroups.length > 0
                ? `「${conflicts[0].name}」与已安装的 ${conflictGroups.map(group => `「${group.owner}」（${group.ids.join('、')}）`).join('、')} 占用相同的 loader 条目 id，无法在同一环境中共存——保留会导致 DeepSeek Harness 下次启动失败，因此已自动移除。 / "${conflicts[0].name}" declares the same loader entry id(s) as the installed ${conflictGroups.map(group => `"${group.owner}" (${group.ids.join(', ')})`).join(', ')}; they cannot coexist in one environment — keeping it would stop DeepSeek Harness from starting, so it was removed.`
                : addedNothing
                  // Blaming allowBuilds here sent a reporter chasing a build
                  // step for a plugin that ships a complete lib/ (#258). If
                  // the profile did not change, the plugin is not the thing
                  // that failed — the command that should have installed it
                  // is.
                  ? '安装命令报告成功，但 profile 没有任何变化——插件本身没问题，是执行安装的通道没有真正运行。若使用桌面端，请改用命令行 dsh plugin add 验证，并把导出日志附在 issue 中 / the install command reported success but the profile did not change — the plugin is not at fault, the channel that should have installed it did not actually run. On a desktop build, verify with `dsh plugin add` from a terminal and attach the exported log'
                  : notAPlugin
                    ? 'nothing installable: the plugin(s) need a build step (blocked by default, see allowBuilds) or ship no prebuilt artifacts / 没有可安装的内容：插件需要构建授权（allowBuilds，默认拦截）或未附带构建产物，详见导出日志'
                  : Array.isArray(ignoredBuilds) && ignoredBuilds.length > 0
                  // Names the button but NOT where it is: it was "above",
                  // and this sentence is read inside the operations panel
                  // where the button is not (#314). The panel now carries
                  // the action on this very row, so the text can just say
                  // what to press.
                  // #1034: pnpm reports every undecided build in the
                  // workspace, not only the ones this operation needed — an
                  // entry left from an earlier install shows up here too, and
                  // saying "this install needs dsh-purge approved" was wrong
                  // for a plugin that never depended on it. Name them as
                  // decisions, with where the decision is written.
                  ? `pnpm 要求先决定这些依赖能否运行构建脚本（${ignoredBuilds.join(', ')}）：有的是这次安装带进来的，也可能是之前留下的未决定条目。点「放行构建脚本并重试」会把它们写进 pnpm-workspace.yaml 的 allowBuilds，然后重新安装 / pnpm wants a decision on these packages before it runs their build scripts (${ignoredBuilds.join(', ')}); some came in with this install, and some may be entries an earlier one left undecided. "Allow build scripts and retry" writes them into allowBuilds in pnpm-workspace.yaml and installs again`
                  // Same last resort as the update route (#848), and on THIS
                  // route too: a recognized failure like an expired
                  // `patchedDependencies` key had no branch here either.
                  : pnpmFailureMessage(result, activeProfileDir),
              exitCode: result.exitCode,
              timedOut: result.timedOut,
              stdout: result.stdout,
              stderr: result.stderr,
              installed,
            })
          }, request)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          warnHost(`[dsh-market] install failed: ${message}`)
          logEvent('error', 'install', `route error: ${routeErrorLogDetail(error)}`)
          // A plugin that brings its own host half can make the host reload the
          // market while this request is still checking the result. The old
          // instance is gone, so what it throws now says nothing about the
          // install: the package landed, and the new instance reports the
          // real state of the plugin on the next refresh.
          if (installLanded && (disposed || isInactiveContextError(error))) {
            sendJson(response, 200, { ok: true, hot: true, marketReloaded: true })
            return
          }
          sendJson(response, 500, { error: message })
        }
      },
    })),
  ]

  /**
   * Undo the module-level state and timers created before the route table.
   *
   * `buildRouteTable()` throws when another plugin already owns a path, and the
   * host then treats this mount as failed: it never calls the disposer below.
   * Anything set up in the body before the table therefore has to be released
   * here too, or it outlives a market that never finished starting (#1364).
   */
  const releasePreamble = (): void => {
    updateNotifications.dispose()
    // Release Agent maintenance holds before the routes disappear. This is the
    // disposer half of the single-finally + disposer guarantee (#411): an
    // unloaded market must never leave an Agent parked behind a hold.
    drainCoordinator.dispose()
    setBuildEnvSource(previousBuildEnvSource)
    releasePersistentLog()
  }

  let disposers: (() => void)[]
  try {
    disposers = buildRouteTable()
  } catch (error) {
    // A path another plugin already owns throws out of `webServer.register`.
    // Without this, the routes registered before it stay live on the host
    // after the market is stopped (answering 401 instead of 404), and the
    // next start collides with the market's own leftovers — only a host
    // restart cleared it (#1309).
    //
    // The routes are not the only thing that stays live: the background update
    // check keeps its 30s timer (it went on querying and writing to the
    // profile's `log.ndjson` past DISPOSED, once a minute, until the host
    // exited) and the persistent log stayed bound to this profile, so the next
    // mount inherited a log owned by a market that had already failed. Both
    // are released by the same code the disposer runs, not a second copy of it
    // that can drift (#1364).
    releasePreamble()
    for (const dispose of [...settledRoutes].reverse()) dispose()
    void Promise.all([discoveryManifests.dispose(), githubDiscoveryManifests.dispose()])
    throw error
  }

  const actionCardBridge: ActionCardBridge = {
    readInstalled: () => readInstalled(config.profile, activeProfileDir),
    installByUrl: async (url: string) => {
      const syntheticSource = {
        headers: { host: '127.0.0.1', origin: 'http://127.0.0.1' },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage
      const { status, payload } = await invokeLegacy('/dsh-market/install', syntheticSource, 'POST', { url })
      const body = (payload !== null && typeof payload === 'object' ? payload : {}) as {
        ok?: unknown; hot?: unknown; restartRequired?: unknown; error?: unknown
      }
      if (status >= 200 && status < 300 && body.ok === true) {
        return {
          ok: true,
          hot: body.hot === true,
          restartRequired: body.restartRequired === true || body.hot === false,
        }
      }
      return {
        ok: false,
        error: typeof body.error === 'string' && body.error !== '' ? body.error : `HTTP ${status}`,
      }
    },
  }
  setActionCardBridge(actionCardBridge)
  startCheckoutRepair()
  const stopHeartbeat = startHeartbeat(telemetryOptions)
  const stopSponsorsRefresh = startSponsorsRefresh({ version: marketVersion() })
  instanceClaim = claimInstance(marketVersion())
  return async () => {
    disposed = true
    if (currentActionCardBridge() === actionCardBridge) setActionCardBridge(null)
    instanceClaim?.release()
    if (swappingSelf) forgetMarketVersion()
    resetHotState()
    stopHeartbeat()
    stopSponsorsRefresh()
    checkoutRepairRound = undefined
    if (checkoutRepairTimer !== undefined) clearTimeout(checkoutRepairTimer)
    releasePreamble()
    for (const dispose of disposers) dispose()
    await Promise.all([discoveryManifests.dispose(), githubDiscoveryManifests.dispose()])
  }
}

