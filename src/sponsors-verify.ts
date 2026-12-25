/**
 * Schema validation, SVG/image checks, Beijing-time expiry, and pure Ed25519
 * signature verification for dynamic sponsor payloads (Spec v1.0 §3, §4).
 *
 * Pure module: performs zero network requests and zero filesystem I/O.
 */

import { createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { isIP } from 'node:net'

export const SPONSORS_SCHEMA_ID = 'dsh-market/sponsors/v1'
export const SPONSORS_SIG_PREFIX = Buffer.from('dsh-market/sponsors/v1\0')
export const MIN_REVISION = 1
export const MAX_REVISION = 2_147_483_647
export const MIN_APPLY_PERCENT = 0
export const MAX_APPLY_PERCENT = 100
export const MAX_PAYLOAD_BYTES = 256 * 1024
export const MAX_IMAGE_DATA_URL_LENGTH = 32_800
export const MAX_IMAGE_DECODED_BYTES = 24 * 1024
export const MAX_SPONSORS_PER_LIST = 12
export const MAX_PINNED_PER_LIST = 8
export const MIN_PINNED_ITEM_LENGTH = 1
export const MAX_PINNED_ITEM_LENGTH = 512
export const MAX_PLUGINS_PER_SPONSOR = 5
export const MIN_PLUGIN_ITEM_LENGTH = 1
export const MAX_PLUGIN_ITEM_LENGTH = 214
export const MAX_URL_LENGTH = 512
export const MIN_MARK_WIDTH = 16
export const MAX_MARK_WIDTH = 160
export const MAX_REVOKED_KEYS = 8
export const MAX_CANARY_WINDOW_MS = 30 * 86_400_000
export const MAX_NAME_GRAPHEMES = 24
export const MAX_SCOPE_ZH_GRAPHEMES = 40
export const MAX_SCOPE_EN_GRAPHEMES = 64

export type SponsorLabel = { zh: string; en: string; [locale: string]: string }

export interface VerifiedSponsor {
  id: string
  name: SponsorLabel
  scope: SponsorLabel
  url: string
  pluginUrl: string
  plugins: string[]
  mark: string
  markDark?: string
  markWidth?: number
  pluginLogo?: string
  until: string | null
}

export interface VerifiedSponsorList {
  sponsors: VerifiedSponsor[]
  pinned: string[]
}

export interface VerifiedCanaryList extends VerifiedSponsorList {
  rolloutId: string
  percent: number
  until: string
}

export interface VerifiedSponsorsPayload {
  schema: typeof SPONSORS_SCHEMA_ID
  revision: number
  issuedAt: string
  control: { applyPercent: number }
  revokedKeys: string[]
  stable: VerifiedSponsorList
  canary: VerifiedCanaryList | null
}

export interface SponsorsSignature {
  alg: 'ed25519'
  keyId: string
  sig: string
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

export const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/u
export const KEY_ID_RE = /^k[0-9]{1,3}$/u
export const ROLLOUT_ID_RE = /^[a-z0-9][a-z0-9.-]{2,63}$/u
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u
const DATA_IMAGE_RE = /^data:image\/(png|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/u
// C0/C1 control characters and Unicode bidi overrides/isolates/marks.
// eslint-disable-next-line no-control-regex
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu

const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null

/**
 * Exact millisecond timestamp when a sponsor's `until` date ("YYYY-MM-DD")
 * expires: 23:59:59.999 Asia/Shanghai (exclusive bound = next day 00:00+08:00,
 * i.e. 16:00:00.000Z of that date).
 */
export function sponsorEndsAt(until: string): number {
  return Date.parse(`${until}T00:00:00+08:00`) + 86_400_000
}

/** Whether a sponsor with `until` is active at `now` (epoch ms). */
export function isSponsorActive(until: string | null, now = Date.now()): boolean {
  if (until === null) return true
  const end = sponsorEndsAt(until)
  return !Number.isNaN(end) && now < end
}

export function stripControlAndBidi(text: string): string {
  return text.replace(CONTROL_AND_BIDI_RE, '')
}

export function countGraphemes(text: string): number {
  if (graphemeSegmenter !== null) {
    let count = 0
    for (const _ of graphemeSegmenter.segment(text)) count += 1
    return count
  }
  return [...text].length
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidCalendarDate(dateText: string): boolean {
  if (!DATE_RE.test(dateText)) return false
  const [y, m, d] = dateText.split('-').map(Number)
  if (y === undefined || m === undefined || d === undefined) return false
  const parsed = new Date(Date.UTC(y, m - 1, d))
  return parsed.getUTCFullYear() === y
    && parsed.getUTCMonth() === m - 1
    && parsed.getUTCDate() === d
}

function parseIsoDateTime(value: unknown, field: string): ValidationResult<{ iso: string; ms: number }> {
  if (typeof value !== 'string' || !ISO_DATETIME_RE.test(value)) {
    return { ok: false, error: `${field} must be an ISO-8601 date-time with timezone` }
  }
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) return { ok: false, error: `${field} is not a valid date-time` }
  return { ok: true, value: { iso: value, ms } }
}

function checkSvgForbiddenConstructs(text: string): string | null {
  if (/<!\[CDATA\[/iu.test(text)) return 'svg must not contain <![CDATA[ sections'
  if (/<(?:[a-z_][\w.-]*:)?script\b/iu.test(text)) return 'svg must not contain <script>'
  if (/<(?:[a-z_][\w.-]*:)?foreignObject\b/iu.test(text)) return 'svg must not contain <foreignObject>'
  if (/<!ENTITY\b/iu.test(text) || /<!DOCTYPE\b/iu.test(text)) {
    return 'svg must not contain <!DOCTYPE> or <!ENTITY>'
  }
  if (/\son[a-z]+\s*=/iu.test(text)) return 'svg must not contain inline event handlers (on*=)'
  // External href / xlink:href: allow only fragment references (#id).
  const hrefPattern = /\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu
  for (const match of text.matchAll(hrefPattern)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (raw !== '' && !raw.startsWith('#')) {
      return `svg must not contain external href (${raw.slice(0, 32)})`
    }
  }
  // External url(...) references: allow only local fragment url(#id).
  const urlPattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/giu
  for (const match of text.matchAll(urlPattern)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (raw !== '' && !raw.startsWith('#')) {
      return `svg must not contain external url() (${raw.slice(0, 32)})`
    }
  }
  if (/@import\b/iu.test(text)) return 'svg must not contain @import'
  return null
}

/**
 * Check SVG text against forbidden active/external constructs per Spec §3.3.
 * Checks the raw unstripped input first (preventing CDATA/comment smuggling
 * such as `<![CDATA[<!--]]><script>...</script><![CDATA[-->]]>`), then strips
 * XML comments and re-checks the cleaned output so comment-splitting attacks
 * (`<scr<!--x-->ipt>`) are also rejected.
 */
export function sanitizeSvgText(svgText: string): ValidationResult<string> {
  const rawViolation = checkSvgForbiddenConstructs(svgText)
  if (rawViolation !== null) return { ok: false, error: rawViolation }

  const cleaned = svgText.replace(/<!--[\s\S]*?-->/gu, '').trim()
  if (!/<svg\b/iu.test(cleaned)) return { ok: false, error: 'svg image must contain an <svg> root element' }
  const cleanedViolation = checkSvgForbiddenConstructs(cleaned)
  if (cleanedViolation !== null) return { ok: false, error: cleanedViolation }
  return { ok: true, value: cleaned }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

export function validateDataImage(value: unknown, field: string): ValidationResult<string> {
  if (typeof value !== 'string') return { ok: false, error: `${field} must be a string` }
  if (value.length > MAX_IMAGE_DATA_URL_LENGTH) {
    return { ok: false, error: `${field} exceeds ${String(MAX_IMAGE_DATA_URL_LENGTH)} chars` }
  }
  const match = DATA_IMAGE_RE.exec(value)
  if (match === null) return { ok: false, error: `${field} must be a base64 png, webp, or svg+xml data URL` }
  const mime = match[1]!
  const b64 = match[2]!
  const bytes = Buffer.from(b64, 'base64')
  if (bytes.length === 0) return { ok: false, error: `${field} decoded empty` }
  if (bytes.length > MAX_IMAGE_DECODED_BYTES) {
    return { ok: false, error: `${field} exceeds ${String(MAX_IMAGE_DECODED_BYTES)} decoded bytes` }
  }
  if (mime === 'png') {
    if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
      return { ok: false, error: `${field} does not have a valid PNG header` }
    }
    return { ok: true, value }
  }
  if (mime === 'webp') {
    if (bytes.length < 12
      || bytes.subarray(0, 4).toString('ascii') !== 'RIFF'
      || bytes.subarray(8, 12).toString('ascii') !== 'WEBP') {
      return { ok: false, error: `${field} does not have a valid WebP header` }
    }
    return { ok: true, value }
  }
  const svgCheck = sanitizeSvgText(bytes.toString('utf8'))
  if (!svgCheck.ok) return { ok: false, error: `${field}: ${svgCheck.error}` }
  const cleanedBytes = Buffer.from(svgCheck.value, 'utf8')
  if (cleanedBytes.length === 0 || cleanedBytes.length > MAX_IMAGE_DECODED_BYTES) {
    return { ok: false, error: `${field} sanitized SVG exceeds ${String(MAX_IMAGE_DECODED_BYTES)} bytes` }
  }
  const sanitizedUrl = `data:image/svg+xml;base64,${cleanedBytes.toString('base64')}`
  if (sanitizedUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
    return { ok: false, error: `${field} sanitized SVG exceeds ${String(MAX_IMAGE_DATA_URL_LENGTH)} chars` }
  }
  return { ok: true, value: sanitizedUrl }
}

function isDisallowedHostname(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/\.$/u, '')
  if (bare === '' || bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local')) return true
  const unbracketed = bare.startsWith('[') && bare.endsWith(']') ? bare.slice(1, -1) : bare
  if (isIP(unbracketed) !== 0) return true
  // Reject purely numeric hostnames (e.g. decimal/hex/octal IPv4 encodings).
  if (/^(?:0x[0-9a-f]+|[0-9]+)$/iu.test(unbracketed)) return true
  return false
}

export function validateSponsorUrl(value: unknown, field: string): ValidationResult<{ href: string; hostname: string }> {
  if (typeof value !== 'string' || !value.startsWith('https://')) {
    return { ok: false, error: `${field} must start with https://` }
  }
  if (value.length > MAX_URL_LENGTH) return { ok: false, error: `${field} exceeds ${String(MAX_URL_LENGTH)} chars` }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return { ok: false, error: `${field} is not a valid URL` }
  }
  if (parsed.protocol !== 'https:') return { ok: false, error: `${field} must use https:` }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: `${field} must not include credentials` }
  }
  if (isDisallowedHostname(parsed.hostname)) {
    return { ok: false, error: `${field} host is not allowed (${parsed.hostname})` }
  }
  return { ok: true, value: { href: parsed.href, hostname: parsed.hostname.toLowerCase().replace(/\.$/u, '') } }
}

export function isSameHostOrSubdomain(pluginHost: string, urlHost: string): boolean {
  const a = pluginHost.toLowerCase().replace(/\.$/u, '')
  const b = urlHost.toLowerCase().replace(/\.$/u, '')
  return a === b || a.endsWith(`.${b}`)
}

function validateLabel(
  value: unknown,
  field: string,
  maxForLocale: (locale: string) => number,
): ValidationResult<SponsorLabel> {
  if (!isPlainObject(value)) return { ok: false, error: `${field} must be an object` }
  if (typeof value.zh !== 'string' || typeof value.en !== 'string') {
    return { ok: false, error: `${field} must include string zh and en` }
  }
  const out: Record<string, string> = {}
  for (const [locale, raw] of Object.entries(value)) {
    if (typeof raw !== 'string') return { ok: false, error: `${field}.${locale} must be a string` }
    const cleaned = stripControlAndBidi(raw).trim()
    if (cleaned.length === 0) return { ok: false, error: `${field}.${locale} must not be empty` }
    const limit = maxForLocale(locale)
    if (countGraphemes(cleaned) > limit) {
      return { ok: false, error: `${field}.${locale} exceeds ${String(limit)} graphemes` }
    }
    out[locale] = cleaned
  }
  return { ok: true, value: out as SponsorLabel }
}

function validateSponsor(value: unknown, index: number, scopePrefix: string): ValidationResult<VerifiedSponsor> {
  const where = `${scopePrefix}.sponsors[${String(index)}]`
  if (!isPlainObject(value)) return { ok: false, error: `${where} must be an object` }
  if (typeof value.id !== 'string' || !ID_RE.test(value.id)) {
    return { ok: false, error: `${where}.id must match ${ID_RE.source}` }
  }
  const name = validateLabel(value.name, `${where}.name`, () => MAX_NAME_GRAPHEMES)
  if (!name.ok) return name
  const scope = validateLabel(
    value.scope,
    `${where}.scope`,
    locale => (/^(?:zh|ja)(?:[-_]|$)/iu.test(locale) ? MAX_SCOPE_ZH_GRAPHEMES : MAX_SCOPE_EN_GRAPHEMES),
  )
  if (!scope.ok) return scope

  const url = validateSponsorUrl(value.url, `${where}.url`)
  if (!url.ok) return url
  const pluginUrl = validateSponsorUrl(value.pluginUrl, `${where}.pluginUrl`)
  if (!pluginUrl.ok) return pluginUrl
  if (!isSameHostOrSubdomain(pluginUrl.value.hostname, url.value.hostname)) {
    return {
      ok: false,
      error: `${where}.pluginUrl host (${pluginUrl.value.hostname}) must match or be a subdomain of url host (${url.value.hostname})`,
    }
  }

  if (!Array.isArray(value.plugins)) return { ok: false, error: `${where}.plugins must be an array` }
  if (value.plugins.length > MAX_PLUGINS_PER_SPONSOR) {
    return { ok: false, error: `${where}.plugins exceeds ${String(MAX_PLUGINS_PER_SPONSOR)} items` }
  }
  const plugins: string[] = []
  for (let i = 0; i < value.plugins.length; i += 1) {
    const item = value.plugins[i]
    if (typeof item !== 'string' || item.trim() === '' || item.length > MAX_PLUGIN_ITEM_LENGTH) {
      return { ok: false, error: `${where}.plugins[${String(i)}] must be a non-empty string (<= ${String(MAX_PLUGIN_ITEM_LENGTH)} chars)` }
    }
    plugins.push(item)
  }

  const mark = validateDataImage(value.mark, `${where}.mark`)
  if (!mark.ok) return mark
  let markDark: string | undefined
  if (value.markDark !== undefined) {
    const check = validateDataImage(value.markDark, `${where}.markDark`)
    if (!check.ok) return check
    markDark = check.value
  }
  let pluginLogo: string | undefined
  if (value.pluginLogo !== undefined) {
    const check = validateDataImage(value.pluginLogo, `${where}.pluginLogo`)
    if (!check.ok) return check
    pluginLogo = check.value
  }
  let markWidth: number | undefined
  if (value.markWidth !== undefined) {
    if (typeof value.markWidth !== 'number' || !Number.isInteger(value.markWidth)
      || value.markWidth < MIN_MARK_WIDTH || value.markWidth > MAX_MARK_WIDTH) {
      return { ok: false, error: `${where}.markWidth must be an integer between ${String(MIN_MARK_WIDTH)} and ${String(MAX_MARK_WIDTH)}` }
    }
    markWidth = value.markWidth
  }

  let until: string | null
  if (value.until === null) {
    until = null
  } else if (typeof value.until === 'string' && isValidCalendarDate(value.until)) {
    until = value.until
  } else {
    return { ok: false, error: `${where}.until must be null or a valid YYYY-MM-DD date` }
  }

  return {
    ok: true,
    value: {
      id: value.id,
      name: name.value,
      scope: scope.value,
      url: url.value.href,
      pluginUrl: pluginUrl.value.href,
      plugins,
      mark: mark.value,
      ...(markDark !== undefined ? { markDark } : {}),
      ...(markWidth !== undefined ? { markWidth } : {}),
      ...(pluginLogo !== undefined ? { pluginLogo } : {}),
      until,
    },
  }
}

function validateList(value: unknown, scopePrefix: string): ValidationResult<VerifiedSponsorList> {
  if (!isPlainObject(value)) return { ok: false, error: `${scopePrefix} must be an object` }
  if (!Array.isArray(value.sponsors)) return { ok: false, error: `${scopePrefix}.sponsors must be an array` }
  if (value.sponsors.length > MAX_SPONSORS_PER_LIST) {
    return { ok: false, error: `${scopePrefix}.sponsors exceeds ${String(MAX_SPONSORS_PER_LIST)} items` }
  }
  const sponsors: VerifiedSponsor[] = []
  const seenIds = new Set<string>()
  for (let i = 0; i < value.sponsors.length; i += 1) {
    const checked = validateSponsor(value.sponsors[i], i, scopePrefix)
    if (!checked.ok) return checked
    if (seenIds.has(checked.value.id)) {
      return { ok: false, error: `${scopePrefix}.sponsors contains duplicate id "${checked.value.id}"` }
    }
    seenIds.add(checked.value.id)
    sponsors.push(checked.value)
  }

  const pinned: string[] = []
  if (value.pinned !== undefined) {
    if (!Array.isArray(value.pinned)) return { ok: false, error: `${scopePrefix}.pinned must be an array` }
    if (value.pinned.length > MAX_PINNED_PER_LIST) {
      return { ok: false, error: `${scopePrefix}.pinned exceeds ${String(MAX_PINNED_PER_LIST)} items` }
    }
    for (let i = 0; i < value.pinned.length; i += 1) {
      const item = value.pinned[i]
      if (typeof item !== 'string' || item.trim() === '' || item.length > MAX_PINNED_ITEM_LENGTH) {
        return { ok: false, error: `${scopePrefix}.pinned[${String(i)}] must be a non-empty string (<= ${String(MAX_PINNED_ITEM_LENGTH)} chars)` }
      }
      pinned.push(item)
    }
  }

  return { ok: true, value: { sponsors, pinned } }
}

/**
 * Strictly validate and normalize a dynamic sponsors payload (from Buffer,
 * UTF-8 JSON string, or already-parsed object). Unknown fields are ignored.
 */
export function validateSponsorsPayload(input: Buffer | Uint8Array | string | unknown): ValidationResult<VerifiedSponsorsPayload> {
  let raw: unknown = input
  if (typeof input === 'string') {
    const byteLen = Buffer.byteLength(input, 'utf8')
    if (byteLen > MAX_PAYLOAD_BYTES) {
      return { ok: false, error: `payload exceeds ${String(MAX_PAYLOAD_BYTES)} bytes` }
    }
    try { raw = JSON.parse(input) } catch { return { ok: false, error: 'payload is not valid JSON' } }
  } else if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    if (input.byteLength > MAX_PAYLOAD_BYTES) {
      return { ok: false, error: `payload exceeds ${String(MAX_PAYLOAD_BYTES)} bytes` }
    }
    try {
      raw = JSON.parse(Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString('utf8'))
    } catch {
      return { ok: false, error: 'payload is not valid JSON' }
    }
  }

  if (!isPlainObject(raw)) return { ok: false, error: 'payload must be a JSON object' }
  if (raw.schema !== SPONSORS_SCHEMA_ID) {
    return { ok: false, error: `schema must equal "${SPONSORS_SCHEMA_ID}"` }
  }
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision)
    || raw.revision < MIN_REVISION || raw.revision > MAX_REVISION) {
    return { ok: false, error: `revision must be an integer between ${String(MIN_REVISION)} and ${String(MAX_REVISION)}` }
  }
  const issuedAt = parseIsoDateTime(raw.issuedAt, 'issuedAt')
  if (!issuedAt.ok) return issuedAt

  let applyPercent = 100
  if (raw.control !== undefined) {
    if (!isPlainObject(raw.control)) return { ok: false, error: 'control must be an object' }
    if (raw.control.applyPercent !== undefined) {
      if (typeof raw.control.applyPercent !== 'number' || !Number.isInteger(raw.control.applyPercent)
        || raw.control.applyPercent < MIN_APPLY_PERCENT || raw.control.applyPercent > MAX_APPLY_PERCENT) {
        return { ok: false, error: `control.applyPercent must be an integer between ${String(MIN_APPLY_PERCENT)} and ${String(MAX_APPLY_PERCENT)}` }
      }
      applyPercent = raw.control.applyPercent
    }
  }

  const revokedKeys: string[] = []
  if (raw.revokedKeys !== undefined) {
    if (!Array.isArray(raw.revokedKeys)) return { ok: false, error: 'revokedKeys must be an array' }
    if (raw.revokedKeys.length > MAX_REVOKED_KEYS) {
      return { ok: false, error: `revokedKeys exceeds ${String(MAX_REVOKED_KEYS)} items` }
    }
    for (let i = 0; i < raw.revokedKeys.length; i += 1) {
      const k = raw.revokedKeys[i]
      if (typeof k !== 'string' || !KEY_ID_RE.test(k)) {
        return { ok: false, error: `revokedKeys[${String(i)}] must match ${KEY_ID_RE.source}` }
      }
      if (!revokedKeys.includes(k)) revokedKeys.push(k)
    }
  }

  const stable = validateList(raw.stable, 'stable')
  if (!stable.ok) return stable

  let canary: VerifiedCanaryList | null = null
  if (raw.canary !== undefined && raw.canary !== null) {
    if (!isPlainObject(raw.canary)) return { ok: false, error: 'canary must be null or an object' }
    const list = validateList(raw.canary, 'canary')
    if (!list.ok) return list
    if (typeof raw.canary.rolloutId !== 'string' || !ROLLOUT_ID_RE.test(raw.canary.rolloutId)) {
      return { ok: false, error: `canary.rolloutId must match ${ROLLOUT_ID_RE.source}` }
    }
    if (typeof raw.canary.percent !== 'number' || !Number.isInteger(raw.canary.percent)
      || raw.canary.percent < 0 || raw.canary.percent > 100) {
      return { ok: false, error: 'canary.percent must be an integer between 0 and 100' }
    }
    const until = parseIsoDateTime(raw.canary.until, 'canary.until')
    if (!until.ok) return until
    if (until.value.ms > issuedAt.value.ms + MAX_CANARY_WINDOW_MS) {
      return { ok: false, error: 'canary.until must be within 30 days of issuedAt' }
    }
    canary = {
      rolloutId: raw.canary.rolloutId,
      percent: raw.canary.percent,
      until: until.value.iso,
      sponsors: list.value.sponsors,
      pinned: list.value.pinned,
    }
  }

  return {
    ok: true,
    value: {
      schema: SPONSORS_SCHEMA_ID,
      revision: raw.revision,
      issuedAt: issuedAt.value.iso,
      control: { applyPercent },
      revokedKeys,
      stable: stable.value,
      canary,
    },
  }
}

export function parseSponsorsSignature(input: Buffer | Uint8Array | string | unknown): ValidationResult<SponsorsSignature> {
  let raw: unknown = input
  if (typeof input === 'string') {
    try { raw = JSON.parse(input) } catch { return { ok: false, error: 'signature is not valid JSON' } }
  } else if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    try {
      raw = JSON.parse(Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString('utf8'))
    } catch {
      return { ok: false, error: 'signature is not valid JSON' }
    }
  }
  if (!isPlainObject(raw)) return { ok: false, error: 'signature must be an object' }
  if (raw.alg !== 'ed25519') return { ok: false, error: 'signature alg must be "ed25519"' }
  if (typeof raw.keyId !== 'string' || !KEY_ID_RE.test(raw.keyId)) {
    return { ok: false, error: 'signature keyId is invalid' }
  }
  if (typeof raw.sig !== 'string' || !/^[A-Za-z0-9+/=]+$/u.test(raw.sig)) {
    return { ok: false, error: 'signature sig must be base64' }
  }
  const bytes = Buffer.from(raw.sig, 'base64')
  if (bytes.length !== 64) return { ok: false, error: 'ed25519 signature must be 64 bytes' }
  return { ok: true, value: { alg: 'ed25519', keyId: raw.keyId, sig: raw.sig } }
}

/**
 * Verify an Ed25519 signature over `dsh-market/sponsors/v1\0` + `rawBytes`
 * using the supplied keyring (trying `sig.keyId` first, then any other
 * non-revoked key in `keyring`). Pure crypto, no network or disk I/O.
 */
export function verifySponsorsSignature(
  rawBytes: Buffer | Uint8Array,
  signature: unknown,
  keyring: Readonly<Record<string, string>>,
  revokedKeys: readonly string[] = [],
): ValidationResult<{ keyId: string }> {
  const parsedSig = parseSponsorsSignature(signature)
  if (!parsedSig.ok) return parsedSig
  const sigBytes = Buffer.from(parsedSig.value.sig, 'base64')
  const revoked = new Set(revokedKeys)
  const rawBuf = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
  const message = Buffer.concat([SPONSORS_SIG_PREFIX, rawBuf])

  const candidates: string[] = []
  if (Object.prototype.hasOwnProperty.call(keyring, parsedSig.value.keyId) && !revoked.has(parsedSig.value.keyId)) {
    candidates.push(parsedSig.value.keyId)
  }
  for (const keyId of Object.keys(keyring)) {
    if (!revoked.has(keyId) && !candidates.includes(keyId)) candidates.push(keyId)
  }
  if (candidates.length === 0) return { ok: false, error: 'no unrevoked public keys available' }

  for (const keyId of candidates) {
    try {
      const keyObj = createPublicKey(keyring[keyId]!)
      if (cryptoVerify(null, message, keyObj, sigBytes)) {
        return { ok: true, value: { keyId } }
      }
    } catch {
      // Try remaining unrevoked keys.
    }
  }
  return { ok: false, error: 'signature verification failed' }
}

export interface PayloadAcceptanceState {
  currentRevision?: number
  currentRawBytes?: Buffer
  currentKeyId?: string
  revokedKeys?: readonly string[]
}

export interface AcceptedPayload {
  payload: VerifiedSponsorsPayload
  keyId: string
  revokedKeys: string[]
  bypassedRevision: boolean
}

/**
 * Pure verification + anti-rollback + key-revocation check (§4.2, §4.4, R3).
 *
 * - Verifies signature against unrevoked keys in `keyring`.
 * - Strictly validates the JSON payload.
 * - Rejects a key revoking itself (must be signed by another trusted key).
 * - If signed by an unrevoked key and revokes `state.currentKeyId`, bypasses
 *   the monotonic revision check so emergency recovery works even if a leaked
 *   key signed a huge revision.
 * - Otherwise rejects `revision < currentRevision`, and rejects
 *   `revision === currentRevision` when `rawBytes` differ (R3).
 */
export function verifySignedSponsorsPayload(
  rawBytes: Buffer | Uint8Array,
  signature: unknown,
  keyring: Readonly<Record<string, string>>,
  state: PayloadAcceptanceState = {},
): ValidationResult<AcceptedPayload> {
  const rawBuf = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
  const priorRevoked = state.revokedKeys ?? []
  const sigCheck = verifySponsorsSignature(rawBuf, signature, keyring, priorRevoked)
  if (!sigCheck.ok) return sigCheck

  const payloadCheck = validateSponsorsPayload(rawBuf)
  if (!payloadCheck.ok) return payloadCheck
  const payload = payloadCheck.value

  if (payload.revokedKeys.includes(sigCheck.value.keyId)) {
    return { ok: false, error: `signing key "${sigCheck.value.keyId}" is revoked by payload` }
  }

  const revokesCurrentKey = state.currentKeyId !== undefined
    && payload.revokedKeys.includes(state.currentKeyId)
    && sigCheck.value.keyId !== state.currentKeyId

  if (!revokesCurrentKey && state.currentRevision !== undefined) {
    if (payload.revision < state.currentRevision) {
      return {
        ok: false,
        error: `revision rollback rejected (${String(payload.revision)} < ${String(state.currentRevision)})`,
      }
    }
    if (payload.revision === state.currentRevision
      && state.currentRawBytes !== undefined
      && !rawBuf.equals(state.currentRawBytes)) {
      return {
        ok: false,
        error: `revision conflict: revision ${String(payload.revision)} has different bytes`,
      }
    }
  }

  const mergedRevoked = [...new Set([...priorRevoked, ...payload.revokedKeys])]
  return {
    ok: true,
    value: {
      payload,
      keyId: sigCheck.value.keyId,
      revokedKeys: mergedRevoked,
      bypassedRevision: revokesCurrentKey,
    },
  }
}
