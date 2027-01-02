/**
 * A share code carries catalog entry URLs only. It is a request to look those
 * entries up again, never an install instruction: the receiving market resolves
 * every URL against its own current catalog before showing or installing it.
 *
 * The prefix makes a code recognizable when pasted inside a longer message.
 * zlib's checksum rejects accidental edits; the size limits keep a hostile code
 * from turning into an unbounded allocation.
 */

import { deflateSync, inflateSync } from 'node:zlib'

export const SHARE_CODE_PREFIX = 'DSHM1:'
export const MAX_SHARE_PLUGINS = 32
export const MAX_SHARE_URL_LENGTH = 2048
export const MAX_SHARE_CODE_LENGTH = 4096
export const MAX_SHARE_JSON_BYTES = 72 * 1024

export type ShareCodeErrorCode =
  | 'share-missing'
  | 'share-empty'
  | 'share-too-many'
  | 'share-too-long'
  | 'share-damaged'
  | 'share-unsupported'
  | 'share-invalid-list'

export class ShareCodeError extends Error {
  constructor(readonly code: ShareCodeErrorCode, message: string) {
    super(message)
    this.name = 'ShareCodeError'
  }
}

type SharePayload = { v: 1; p: string[] }

function checkedUrls(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ShareCodeError('share-invalid-list', 'share code has no plugin list')
  if (value.length > MAX_SHARE_PLUGINS) {
    throw new ShareCodeError('share-too-many', `a share code can contain at most ${String(MAX_SHARE_PLUGINS)} plugins`)
  }
  const seen = new Set<string>()
  const urls: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') throw new ShareCodeError('share-invalid-list', 'share code contains a non-text plugin reference')
    const url = item.trim()
    if (url === '' || Buffer.byteLength(url, 'utf8') > MAX_SHARE_URL_LENGTH) {
      throw new ShareCodeError('share-invalid-list', 'share code contains an invalid plugin reference')
    }
    if (!seen.has(url)) {
      seen.add(url)
      urls.push(url)
    }
  }
  if (urls.length === 0) throw new ShareCodeError('share-empty', 'choose at least one plugin')
  return urls
}

/** Encode the selected catalog entry URLs. Duplicates are folded together. */
export function encodeShareCode(urls: readonly unknown[]): string {
  const payload: SharePayload = { v: 1, p: checkedUrls(urls) }
  const compressed = deflateSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 })
  const code = SHARE_CODE_PREFIX + compressed.toString('base64url')
  if (code.length > MAX_SHARE_CODE_LENGTH) {
    throw new ShareCodeError('share-too-long', 'this selection is too large to share as one code')
  }
  return code
}

/**
 * Accept a bare code or a message containing one. Whitespace from wrapped
 * messages is ignored; everything outside the first code is ignored.
 */
export function decodeShareCode(input: string): string[] {
  if (typeof input !== 'string') throw new ShareCodeError('share-missing', 'paste a share code first')
  const compact = input.replace(/\s+/g, '')
  const start = compact.indexOf(SHARE_CODE_PREFIX)
  if (start === -1) throw new ShareCodeError('share-missing', 'this text does not contain a plugin share code')
  const match = /^DSHM1:([A-Za-z0-9_-]+)/.exec(compact.slice(start))
  if (match === null) throw new ShareCodeError('share-damaged', 'the share code is incomplete or was changed')
  const token = match[1]!
  if (token.length > MAX_SHARE_CODE_LENGTH) {
    throw new ShareCodeError('share-too-long', 'the share code is longer than this market can read')
  }
  let json: string
  try {
    json = inflateSync(Buffer.from(token, 'base64url'), { maxOutputLength: MAX_SHARE_JSON_BYTES }).toString('utf8')
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new ShareCodeError('share-too-long', 'the share code expands beyond the allowed size')
    }
    throw new ShareCodeError('share-damaged', 'the share code is incomplete or was changed')
  }
  let payload: unknown
  try {
    payload = JSON.parse(json)
  } catch {
    throw new ShareCodeError('share-damaged', 'the share code is incomplete or was changed')
  }
  if (typeof payload !== 'object' || payload === null || (payload as { v?: unknown }).v !== 1) {
    throw new ShareCodeError('share-unsupported', 'this share code was made by a newer market version')
  }
  return checkedUrls((payload as { p?: unknown }).p)
}
