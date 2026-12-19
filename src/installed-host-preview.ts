/**
 * Preview installed plugins against a chosen DSH host version (#1451).
 *
 * Uses the same on-disk manifests and deriveHostCompatibility path as the
 * Installed tab. The target version is an input — conclusions are never cached.
 */

import { compareSemver, corePackageNames, isSemver } from './check.ts'
import { deriveHostCompatibility, manifestFacts, type HostCompatibility } from './discovery-compatibility.ts'
import { dshHostInfo } from './dsh-install.ts'
import { marketFetch } from './net.ts'
import { registryFor } from './npmrc.ts'
import { readInstalled, readInstalledManifest } from './profile.ts'
import { activeRegion, routesFor } from './regions.ts'

const DSH_PACKAGE = '@deepseek-ai/dsh'
const MAX_HOST_VERSIONS = 40

export type InstalledHostPreview = {
  currentHostVersion: string | null
  targetHostVersion: string
  plugins: Record<string, HostCompatibility>
}

export function previewInstalledAgainstHost(
  profile: string,
  profileDir: string,
  targetHostVersion: string,
): InstalledHostPreview {
  const runtime = dshHostInfo()
  const hostPackages = corePackageNames(runtime?.directory ?? null)
  const installed = readInstalled(profile, profileDir)
  const plugins: Record<string, HostCompatibility> = {}
  for (const name of Object.keys(installed)) {
    const manifest = readInstalledManifest(profile, name, profileDir)
    if (manifest === null) {
      plugins[name] = { status: 'unknown', basis: 'unavailable', requirement: null, declarations: [] }
      continue
    }
    plugins[name] = deriveHostCompatibility(manifestFacts(manifest), targetHostVersion, hostPackages)
  }
  return {
    currentHostVersion: runtime?.version ?? null,
    targetHostVersion,
    plugins,
  }
}

export async function listHostVersions(): Promise<{ current: string | null; versions: string[] }> {
  const current = dshHostInfo()?.version ?? null
  const versions = new Set<string>()
  if (current !== null && isSemver(current)) versions.add(current)
  try {
    const registry = registryFor(DSH_PACKAGE, routesFor(activeRegion()).npmRegistry)
    const response = await marketFetch(`${registry}/${encodeURIComponent(DSH_PACKAGE)}`, {
      signal: AbortSignal.timeout(8000),
      headers: { accept: 'application/json', 'user-agent': 'dsh-market' },
    })
    if (response.ok) {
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
  return { current, versions: sorted.slice(0, MAX_HOST_VERSIONS) }
}
