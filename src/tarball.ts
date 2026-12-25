/**
 * Pure Node-builtin helpers for resolving npm tarball URLs and extracting
 * entries from gzipped POSIX tar archives.
 *
 * Kept dependency-free (only `node:util` and `node:zlib`) so standalone CLI
 * scripts and signing jobs can import it without installing `node_modules`.
 */

import { promisify } from 'node:util'
import { gunzip, gunzipSync } from 'node:zlib'

const gunzipAsync = promisify(gunzip)

/**
 * `dist.tarball` as an absolute URL.
 *
 * A registry behind a path prefix — Nexus, Verdaccio, a reverse proxy — may
 * answer that field as a relative path (`/dsh-plugin-catalog/-/…`). pnpm
 * resolves it against the registry; passing it straight to `fetch` threw
 * "Failed to parse URL" instead, the npm source dropped out of the list, and
 * the market read the catalog from somewhere else without saying so (#1117).
 *
 * Relative resolution follows the URL rules: a value starting with `/` is
 * root-relative and a bare path is relative to the registry's own directory,
 * which is where the registry serves it from. Nothing is rewritten when the
 * field is already absolute.
 */
export function absoluteTarballUrl(tarball: string, registry: string): string {
  try {
    return new URL(tarball).href
  } catch {
    // Not absolute — resolve below, and keep the raw value if even that fails
    // so the error still names what the registry answered.
  }
  try {
    return new URL(tarball, `${registry.replace(/\/+$/u, '')}/`).href
  } catch {
    return tarball
  }
}

/**
 * A tar entry header, as far as this needs to read one.
 *
 * Written out rather than pulled from a dependency: the format is 512-byte
 * headers with the name at offset 0 and an octal size at 124, and a reader
 * for one known filename is shorter than the argument for adding a package
 * to a plugin's runtime.
 */
const NAME_OFFSET = 0
const NAME_LENGTH = 100
const SIZE_OFFSET = 124
const SIZE_LENGTH = 12
const TYPE_OFFSET = 156
const BLOCK = 512

function extractFileFromTar(buf: Buffer, wanted: string): Buffer | null {
  let offset = 0
  while (offset + BLOCK <= buf.length) {
    const name = buf.toString('utf8', offset + NAME_OFFSET, offset + NAME_OFFSET + NAME_LENGTH).replace(/\0.*$/s, '')
    // Two consecutive empty headers end a tar; one is enough to stop here.
    if (name === '') break
    const rawSize = buf.toString('ascii', offset + SIZE_OFFSET, offset + SIZE_OFFSET + SIZE_LENGTH).replace(/\0.*$/s, '').trim()
    const size = Number.parseInt(rawSize, 8)
    if (!Number.isFinite(size) || size < 0) break
    const type = String.fromCharCode(buf[offset + TYPE_OFFSET] ?? 0)
    offset += BLOCK
    // '0' and NUL both mean a regular file; anything else (directories,
    // links, pax headers) is skipped rather than mistaken for content.
    if ((type === '0' || type === '\0') && name === wanted) {
      return buf.subarray(offset, offset + size)
    }
    offset += Math.ceil(size / BLOCK) * BLOCK
  }
  return null
}

/**
 * One file's bytes from a gzipped tar, or null when it is not in there.
 *
 * @param gz - the gzipped tarball.
 * @param wanted - the exact entry name, npm-style (`package/plugins.json`).
 */
export function fileFromTarball(gz: Buffer, wanted: string): Buffer | null {
  return extractFileFromTar(gunzipSync(gz), wanted)
}

/**
 * Async variant that decompresses on libuv's worker pool so a multi-megabyte
 * catalog tarball does not stall the host Node event loop (#1338).
 */
export async function fileFromTarballAsync(gz: Buffer, wanted: string): Promise<Buffer | null> {
  return extractFileFromTar(await gunzipAsync(gz), wanted)
}

/**
 * A reader over one decompressed tarball, for callers that need several
 * entries out of the same download (#1260).
 *
 * The row-id precheck reads the package manifest and then the patch files the
 * manifest names; calling `fileFromTarballAsync` per file would gunzip the
 * same multi-megabyte artifact several times. Decompressing once and asking
 * for entries afterwards keeps the check off the install's critical path.
 *
 * @param gz - the gzipped tarball.
 * @returns a lookup: exact entry name → bytes, or null when absent.
 */
export async function tarFileReaderAsync(gz: Buffer): Promise<(wanted: string) => Buffer | null> {
  const tar = await gunzipAsync(gz)
  return (wanted: string): Buffer | null => extractFileFromTar(tar, wanted)
}
