/**
 * Preview installed plugins against a chosen DSH host version (#1451).
 *
 * Uses the same on-disk manifests and deriveHostCompatibility path as the
 * Installed tab. The target version is an input — conclusions are never cached.
 */

import { compareSemver, corePackageNames, isSemver } from './check.ts'
import {
  deriveHostCompatibility,
  manifestFacts,
  type DiscoveryManifestIndex,
  type HostCompatibility,
  type NpmManifestFacts,
} from './discovery-compatibility.ts'
import { dshHostInfo } from './dsh-install.ts'
import { marketFetch } from './net.ts'
import { registryFor } from './npmrc.ts'
import { readInstalled, readInstalledManifest, readInstalledVersion } from './profile.ts'
import { activeRegion, routesFor } from './regions.ts'
import { isRegistryRangeSpec } from './source-migration.ts'
import { heldUpdateForRelease } from './updates.ts'

const DSH_PACKAGE = '@deepseek-ai/dsh'
const MAX_HOST_VERSIONS = 40
const SELF_NAMES = new Set(['dshmarket', 'dsh-market'])

export type InstalledHostPreviewPlugin = HostCompatibility & {
  installedVersion: string | null
  updateChecked: boolean
  updateVersion: string | null
  afterUpdate: HostCompatibility | null
  heldUpdate: { latest: string; until: string; estimated?: true } | null
}

export type InstalledHostPreview = {
  currentHostVersion: string | null
  targetHostVersion: string
  plugins: Record<string, InstalledHostPreviewPlugin>
}

export function pluginUpdatePreview(
  installedVersion: string | null,
  latest: NpmManifestFacts | null,
  targetHostVersion: string,
  hostPackages: ReadonlySet<string>,
): Pick<InstalledHostPreviewPlugin, 'updateChecked' | 'updateVersion' | 'afterUpdate'> {
  if (latest === null || latest.version === null || !isSemver(latest.version)) {
    return { updateChecked: false, updateVersion: null, afterUpdate: null }
  }
  if (
    installedVersion === null
    || !isSemver(installedVersion)
    || compareSemver(latest.version, installedVersion) <= 0
  ) {
    return { updateChecked: true, updateVersion: null, afterUpdate: null }
  }
  return {
    updateChecked: true,
    updateVersion: latest.version,
    afterUpdate: deriveHostCompatibility(latest, targetHostVersion, hostPackages),
  }
}

export async function previewInstalledAgainstHost(
  profile: string,
  profileDir: string,
  targetHostVersion: string,
  manifests?: DiscoveryManifestIndex,
  holdYoungReleases = false,
): Promise<InstalledHostPreview> {
  const runtime = dshHostInfo()
  const hostPackages = corePackageNames(runtime?.directory ?? null)
  const installed = readInstalled(profile, profileDir)
  const names = Object.keys(installed).filter(name => !SELF_NAMES.has(name))
  const registryNames = names.filter(name => isRegistryRangeSpec(installed[name] ?? ''))
  const registry = registryFor(DSH_PACKAGE, routesFor(activeRegion()).npmRegistry)
  const latestByName = manifests === undefined || registryNames.length === 0
    ? {}
    : await manifests.lookup(registryNames, registry, { record: false })
  const plugins: Record<string, InstalledHostPreviewPlugin> = {}
  const holds: Array<Promise<void>> = []
  for (const name of names) {
    const installedVersion = readInstalledVersion(profile, name, profileDir)
    const manifest = readInstalledManifest(profile, name, profileDir)
    const current = manifest === null
      ? { status: 'unknown' as const, basis: 'unavailable' as const, requirement: null, declarations: [] }
      : deriveHostCompatibility(manifestFacts(manifest), targetHostVersion, hostPackages)
    const update = isRegistryRangeSpec(installed[name] ?? '')
      ? pluginUpdatePreview(
        installedVersion,
        latestByName[name] ?? null,
        targetHostVersion,
        hostPackages,
      )
      : { updateChecked: false, updateVersion: null, afterUpdate: null }
    plugins[name] = { ...current, installedVersion, ...update, heldUpdate: null }
    if (holdYoungReleases && update.updateVersion !== null) {
      holds.push(heldUpdateForRelease(name, update.updateVersion, profile, profileDir).then(held => {
        plugins[name] = { ...plugins[name]!, heldUpdate: held }
      }))
    }
  }
  await Promise.all(holds)
  return {
    currentHostVersion: runtime?.version ?? null,
    targetHostVersion,
    plugins,
  }
}

export async function listHostVersions(): Promise<{
  current: string | null
  versions: string[]
  registryReached: boolean
}> {
  const current = dshHostInfo()?.version ?? null
  const versions = new Set<string>()
  if (current !== null && isSemver(current)) versions.add(current)
  let registryReached = false
  try {
    const registry = registryFor(DSH_PACKAGE, routesFor(activeRegion()).npmRegistry)
    const response = await marketFetch(`${registry}/${encodeURIComponent(DSH_PACKAGE)}`, {
      signal: AbortSignal.timeout(8000),
      headers: { accept: 'application/json', 'user-agent': 'dsh-market' },
    })
    if (response.ok) {
      registryReached = true
      const body = await response.json() as {
        versions?: Record<string, unknown>
        'dist-tags'?: Record<string, string>
      }
      for (const tag of Object.values(body['dist-tags'] ?? {})) {
        if (typeof tag === 'string' && isSemver(tag)) versions.add(tag)
      }
      for (const version of Object.keys(body.versions ?? {})) {
        if (isSemver(version)) versions.add(version)
      }
    }
  } catch {
    // Offline: the picker still offers the running host.
  }
  const sorted = [...versions].sort((a, b) => compareSemver(b, a))
  return { current, versions: sorted.slice(0, MAX_HOST_VERSIONS), registryReached }
}
