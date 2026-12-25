/**
 * Reading the plugin catalog out of a published npm package.
 *
 * The catalog's own host is the thing being worked around. `plugins.json` is
 * served from GitHub Pages, and the public GitHub proxies that make GitHub
 * usable from mainland China refuse any hostname that is not github.com's
 * own — measured: the project domain comes back 403. So the file cannot be
 * carried through the same route as everything else while it lives there.
 *
 * Published to npm it can be. Every China npm mirror already carries it, it
 * is the same infrastructure the plugins themselves arrive on, and it needs
 * no service that did not already have to work. It also gains a version
 * number, which the origin never had: a catalog build that ships bad data
 * can be rolled back instead of only being fixed forwards.
 *
 * Mirrors rewrite `dist.tarball` to point at themselves, so following that
 * field is what keeps the download on the mirror rather than bouncing back
 * to the origin registry — verified against the Tencent mirror, which serves
 * its own host in that field.
 */

import { fetchBodyWhileProgressing, MAX_BODY_BYTES } from './body-progress.ts'
import { marketFetch } from './net.ts'
import { registryFor } from './npmrc.ts'
import { absoluteTarballUrl, fileFromTarball, fileFromTarballAsync, tarFileReaderAsync } from './tarball.ts'

export { absoluteTarballUrl, fileFromTarball, fileFromTarballAsync, tarFileReaderAsync }

/** Long enough for a multi-megabyte tarball on a slow link, short enough to fall back. */
const TIMEOUT_MS = 20_000

/**
 * The most the catalog package may unpack to (#1500).
 *
 * The general tarball cap is 32 MiB, sized for plugin artifacts. The
 * published catalog's tar was 170 KiB short of it in December 2026 and grows
 * every day, and one byte past it failed every mirror on every attempt.
 * The JSON source reads the same `plugins.json` up to `MAX_BODY_BYTES`, so
 * the package copy gets that ceiling too: still a bound on what a gzip bomb
 * can inflate, just sized for this file.
 */
let catalogUnpackLimit = MAX_BODY_BYTES

/** Test hook: a smaller unpack limit, so a test need not inflate 256 MB. `null` restores the default. */
export function setCatalogUnpackLimitForTests(bytes: number | null): void {
  catalogUnpackLimit = bytes ?? MAX_BODY_BYTES
}

/**
 * The catalog package unpacked past its limit.
 *
 * A type of its own because retrying cannot help: the same version is the
 * same archive on every attempt, so the caller moves on to the next source
 * instead of downloading it again (#1500).
 */
export class CatalogTooLargeError extends Error {
  constructor(pkg: string, version: string, limit: number, cause: unknown) {
    super(`${pkg}@${version} unpacks to more than ${String(limit)} bytes`, { cause })
    this.name = 'CatalogTooLargeError'
  }
}

/** What a registry says about a package's newest release. */
interface Packument {
  version?: unknown
  dist?: { tarball?: unknown }
}

/**
 * The catalog carried by a published package, and the version it came from.
 *
 * The version doubles as the cache validator — a better one than an ETag,
 * because it is meaningful to a human reading a log and it is the thing a
 * rollback would change.
 *
 * @param registry - registry base, no trailing slash.
 * @param pkg - package name.
 * @param known - a version already held, to skip re-downloading.
 * @returns the parsed JSON and its version, or `{ version, data: null }` when
 *   the published version is the one already held.
 * @throws when the package, the tarball or the file inside it cannot be read.
 */
export async function catalogFromPackage(
  registry: string,
  pkg: string,
  known?: string,
  /** The entry to extract; the catalog package carries `plugins.json`, companions theirs. */
  file = 'package/plugins.json',
): Promise<{ version: string; data: unknown | null }> {
  const metaRes = await marketFetch(`${registry}/${encodeURIComponent(pkg)}/latest`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { accept: 'application/json', 'user-agent': 'dsh-market' },
  })
  if (!metaRes.ok) throw new Error(`HTTP ${String(metaRes.status)} reading ${pkg} metadata`)
  const meta = (await metaRes.json()) as Packument
  const version = typeof meta.version === 'string' ? meta.version : null
  const tarball = typeof meta.dist?.tarball === 'string' ? meta.dist.tarball : null
  if (version === null || tarball === null) throw new Error(`${pkg} metadata names no version or tarball`)
  // Nothing changed, so nothing to download. The whole point of putting the
  // catalog on a mirror is the bytes it saves; re-fetching a package we
  // already hold would give most of them back.
  if (known !== undefined && known === version) return { version, data: null }

  // Follow `dist.tarball` rather than composing a URL. A mirror rewrites
  // this field to its own host, and composing one would send the download
  // back to the origin registry the region exists to avoid.
  //
  // The body is read under a stall watchdog rather than a total budget
  // (#1049). A 3.2 MB tarball needs 158 KB/s to clear a fixed 20s ceiling,
  // and a China mirror jittering to 17–40 KB/s cannot: both attempts died at
  // the ceiling while bytes were still arriving, and the catalog fell through
  // to a source that took longer still. TIMEOUT_MS still bounds the wait for
  // the response to start, the one thing a fixed timer is good at.
  const archive = Buffer.from(
    await fetchBodyWhileProgressing(marketFetch, absoluteTarballUrl(tarball, registry), `${pkg} tarball`),
  )
  let bytes: Buffer | null
  try {
    bytes = await fileFromTarballAsync(archive, file, catalogUnpackLimit)
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new CatalogTooLargeError(pkg, version, catalogUnpackLimit, error)
    }
    throw error
  }
  if (bytes === null) throw new Error(`${pkg}@${version} carries no ${file}`)
  return { version, data: JSON.parse(bytes.toString('utf8')) as unknown }
}

/**
 * One file out of a package's newest tarball, or null when it cannot be read
 * (#1012).
 *
 * The install route asks a package what it declares before it installs it: a
 * rename can only be detected from the rows the artifact carries, not from
 * the name it was published under. A failed read is not a verdict — the
 * caller treats null as "not declared", because a registry hiccup must never
 * become a refusal to install.
 *
 * @param registry - registry base, no trailing slash.
 * @param pkg - package name.
 * @param file - exact entry name inside the tarball (`package/cordis.patch.yml`).
 */
export async function packageFileFromRegistry(base: string, pkg: string, file: string): Promise<Buffer | null> {
  const registry = registryFor(pkg, base)
  try {
    const metaRes = await marketFetch(`${registry}/${encodeURIComponent(pkg)}/latest`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: 'application/json', 'user-agent': 'dsh-market' },
    })
    if (!metaRes.ok) return null
    const meta = (await metaRes.json()) as Packument
    const tarball = typeof meta.dist?.tarball === 'string' ? meta.dist.tarball : null
    if (tarball === null) return null
    const tarRes = await marketFetch(absoluteTarballUrl(tarball, registry), { signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!tarRes.ok) return null
    return await fileFromTarballAsync(Buffer.from(await tarRes.arrayBuffer()), file)
  } catch {
    return null
  }
}
