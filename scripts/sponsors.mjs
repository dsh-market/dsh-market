#!/usr/bin/env node
/**
 * One list of sponsors (sponsors.json) feeds every place they appear:
 *   - README.md / README.zh.md          — the block between the sponsors markers
 *   - src/client/sponsors.generated.ts  — browser built-in snapshot (logos inlined)
 *   - src/sponsors-builtin.generated.ts — server built-in snapshot (logos inlined)
 *   - the site strip, via sponsorStripHtml() used by build-site.mjs
 *
 * The order of the list is the display order everywhere (highest sponsorship
 * first); amounts never go in this file.
 * `pinned` (top-level): additional plugins pinned after active sponsors' own
 * plugins in "Recently added", without attaching any sponsor's branding.
 * `until` (YYYY-MM-DD or null): required on every entry; expires at 23:59:59
 * Asia/Shanghai (exclusive bound = next day 00:00+08:00, i.e. 16:00:00Z).
 * SPONSORS_FILE=other.json builds from a different list (previews).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isSponsorActive,
  MAX_PINNED_ITEM_LENGTH,
  MAX_REVISION,
  MIN_REVISION,
  sanitizeSvgText,
  sponsorEndsAt,
  SPONSORS_SCHEMA_ID,
  validateSponsorsPayload,
} from '../src/sponsors-verify.ts'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SPONSOR_MAILTO = 'mailto:sponsor@dshmarket.com?subject=dsh-market%20Sponsorship'
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const esc = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

export { isSponsorActive, sponsorEndsAt }

function isValidCalendarDate(dateText) {
  if (!DATE_RE.test(dateText)) return false
  const [y, m, d] = dateText.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/**
 * Validate and clean SVG markup before inlining as a data URL (Spec §3.3).
 * Uses the exact same validator as `src/sponsors-verify.ts` (rejects CDATA and
 * checks raw unstripped input before stripping comments).
 */
export function sanitizeSvg(svgText, sourceLabel = 'svg') {
  const checked = sanitizeSvgText(String(svgText))
  if (!checked.ok) throw new Error(`${sourceLabel}: ${checked.error}`)
  return checked.value
}

function assertUntilPresent(entry) {
  if (!Object.prototype.hasOwnProperty.call(entry, 'until') || entry.until === undefined) {
    throw new Error(`sponsors.json: entry "${entry?.id ?? '?'}" is missing required field "until" (use null or "YYYY-MM-DD")`)
  }
  if (entry.until !== null && (typeof entry.until !== 'string' || !isValidCalendarDate(entry.until))) {
    throw new Error(`sponsors.json: entry "${entry?.id ?? '?'}" has invalid "until" (${String(entry.until)})`)
  }
}

function resolveNowMs(nowOrDate) {
  if (typeof nowOrDate === 'number') return nowOrDate
  if (typeof nowOrDate === 'string' && DATE_RE.test(nowOrDate)) {
    return Date.parse(`${nowOrDate}T00:00:00+08:00`)
  }
  return Date.now()
}

export function loadSponsorsConfig(file = process.env.SPONSORS_FILE ?? 'sponsors.json', nowOrDate = Date.now()) {
  const fullPath = path.isAbsolute(file) ? file : path.join(ROOT, file)
  const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'))
  const isLegacyArray = Array.isArray(parsed)
  const rawList = isLegacyArray ? parsed : parsed?.sponsors
  if (!Array.isArray(rawList)) throw new Error(`${file}: expected an array or an object with a "sponsors" array`)

  let revision = 1
  let pinned = []
  if (!isLegacyArray) {
    if (typeof parsed.revision !== 'number' || !Number.isInteger(parsed.revision)
      || parsed.revision < MIN_REVISION || parsed.revision > MAX_REVISION) {
      throw new Error(`${file}: "revision" must be an integer between ${MIN_REVISION} and ${MAX_REVISION}`)
    }
    revision = parsed.revision

    if (parsed.pinned !== undefined) {
      if (!Array.isArray(parsed.pinned)) {
        throw new Error(`${file}: "pinned" must be an array of non-empty strings`)
      }
      for (let i = 0; i < parsed.pinned.length; i += 1) {
        const item = parsed.pinned[i]
        if (typeof item !== 'string' || item.trim() === '' || item.length > MAX_PINNED_ITEM_LENGTH) {
          throw new Error(`${file}: pinned[${i}] must be a non-empty string (<= ${MAX_PINNED_ITEM_LENGTH} chars)`)
        }
      }
      pinned = [...parsed.pinned]
    }
  }

  const nowMs = resolveNowMs(nowOrDate)
  for (const entry of rawList) assertUntilPresent(entry)
  const sponsors = rawList.filter(s => isSponsorActive(s.until, nowMs))
  return { revision, pinned, sponsors }
}

export function loadSponsors(file = process.env.SPONSORS_FILE ?? 'sponsors.json', nowOrDate = Date.now()) {
  return loadSponsorsConfig(file, nowOrDate).sponsors
}

const logoName = s => path.basename(s.site ?? s.logo)
/** Each place gets its own tracking URL: explicit per-place `urls` win, else rewrite utm_content / ad_group_id. */
export const linkFor = (s, place) => {
  if (typeof s.urls?.[place] === 'string' && s.urls[place] !== '') return s.urls[place]
  // A sponsor may name its own tag for a place (`utm: { site: 'website' }`).
  const where = s.utm?.[place] ?? place
  return s.url
    .replace(/([?&]utm_content=)[^&]*/, `$1${where}`)
    // Some sponsors also track the placement in ad_group_id; keep it in step.
    .replace(/([?&]ad_group_id=)[^&]*/, `$1${where}`)
}

/** Title sponsors get a row with a paragraph; the rest share a logo wall. */
export function readmeBlock(list, lang) {
  if (list.length === 0) return ''
  const zh = lang === 'zh'
  const title = list.filter(s => s.tier === 'title')
  const rest = list.filter(s => s.tier !== 'title')
  let out = `## ${zh ? '赞助商' : 'Sponsors'}\n\n`
  out += `> [${zh ? '想出现在这里？' : 'Want to appear here?'}](${SPONSOR_MAILTO})\n\n`
  out += `<details open>\n<summary>${zh ? '点击折叠' : 'Click to collapse'}</summary>\n\n`
  if (title.length > 0) {
    out += '<table>\n'
    for (const s of title) {
      const name = zh ? s.name.zh : s.name.en
      const url = linkFor(s, 'readme')
      // `readmeBox`: a wide logo gets a square box as tall as the others'; the
      // image keeps its own proportions inside it (scaled, never stretched).
      const box = s.readmeBox ? ` height="${Number(s.readmeBox)}"` : ''
      const img = s.logoDark
        ? `<picture><source media="(prefers-color-scheme: dark)" srcset="${s.logoDark}"><img src="${s.logo}" alt="${esc(name)}" width="150"${box}></picture>`
        : `<img src="${s.logo}" alt="${esc(name)}" width="150"${box}>`
      const body = s.readme ? (zh ? s.readme.zh : s.readme.en).replaceAll('{url}', url) : name
      out += `<tr>\n<td width="180" align="center"><a href="${url}">${img}</a></td>\n<td>${body}</td>\n</tr>\n`
    }
    out += '</table>\n'
  }
  if (rest.length > 0) {
    if (title.length > 0) out += '\n'
    out += `<p align="center">\n`
    for (const s of rest) {
      const name = zh ? s.name.zh : s.name.en
      out += `  <a href="${linkFor(s, 'readme')}" title="${esc(name)}"><img src="${s.logo}" alt="${esc(name)}" height="40"></a>&nbsp;&nbsp;\n`
    }
    out += '</p>\n'
  }
  out += '\n</details>\n'
  return out
}

export function sponsorStripHtml(list, lang) {
  if (list.length === 0) return ''
  const zh = lang === 'zh'
  const items = list.map(s => {
    const name = zh ? s.name.zh : s.name.en
    const scope = zh ? s.scope.zh : s.scope.en
    return `<a href="${linkFor(s, 'site')}" rel="sponsored noopener" title="${esc(name)} · ${esc(scope)}"><img src="${zh ? '../' : ''}assets/${logoName(s)}" alt="${esc(name)}"${s.siteWidth ? ` style="max-width:${Number(s.siteWidth)}px"` : ''} loading="lazy"></a>`
  }).join('')
  return `<div class="sponsor"><div class="wrap"><span class="sponsorLabel">${zh ? '赞助商' : 'Sponsors'}</span>${items}</div></div>\n`
}

export function inlineImage(relFile) {
  const full = path.isAbsolute(relFile) ? relFile : path.join(ROOT, relFile)
  const lower = relFile.toLowerCase()
  if (lower.endsWith('.svg')) {
    const cleaned = sanitizeSvg(fs.readFileSync(full, 'utf8'), relFile)
    return `data:image/svg+xml;base64,${Buffer.from(cleaned, 'utf8').toString('base64')}`
  }
  if (lower.endsWith('.png')) {
    return `data:image/png;base64,${fs.readFileSync(full).toString('base64')}`
  }
  if (lower.endsWith('.webp')) {
    return `data:image/webp;base64,${fs.readFileSync(full).toString('base64')}`
  }
  throw new Error(`${relFile}: unsupported sponsor image format (only .png, .webp, and .svg are allowed)`)
}

export function buildMarketRows(list) {
  return list.map(s => ({
    id: s.id,
    name: s.name,
    scope: s.scope,
    url: new URL(linkFor(s, 'market')).href,
    until: s.until ?? null,
    plugins: s.plugins ?? [],
    pluginUrl: new URL(linkFor(s, 'plugin')).href,
    ...(s.markWidth ? { markWidth: Number(s.markWidth) } : {}),
    mark: inlineImage(s.mark ?? s.logo),
    ...(s.markDark ? { markDark: inlineImage(s.markDark) } : {}),
    ...(s.pluginLogo ? { pluginLogo: inlineImage(s.pluginLogo) } : {}),
  }))
}

/**
 * Assemble a complete `dsh-market/sponsors/v1` payload from `config` and run
 * `validateSponsorsPayload` before any generated artifacts are written.
 */
export function buildAndValidatePayload(config, issuedAt = new Date().toISOString()) {
  const rows = buildMarketRows(config.sponsors)
  const rawPayload = {
    schema: SPONSORS_SCHEMA_ID,
    revision: config.revision,
    issuedAt,
    control: { applyPercent: 100 },
    revokedKeys: [],
    stable: {
      sponsors: rows,
      pinned: config.pinned,
    },
    canary: null,
  }
  const checked = validateSponsorsPayload(JSON.stringify(rawPayload))
  if (!checked.ok) {
    throw new Error(`sponsors payload validation failed: ${checked.error}`)
  }
  return checked.value
}

function clientModule(validated) {
  const rows = validated.stable.sponsors
  return `// Generated by scripts/sponsors.mjs from sponsors.json — do not edit.
export interface GeneratedSponsor {
  id: string
  name: Record<'zh' | 'en', string> & Record<string, string>
  scope: Record<'zh' | 'en', string> & Record<string, string>
  url: string
  until: string | null
  plugins: string[]
  pluginUrl: string
  markWidth?: number
  mark: string
  markDark?: string
  /** Alias of \`mark\` kept for callers and tests that read \`.logo\`. */
  logo: string
  pluginLogo?: string
}

export const SPONSORS_REVISION = ${String(validated.revision)}
export const SPONSORS_PINNED: readonly string[] = ${JSON.stringify(validated.stable.pinned, null, 2)}

const RAW_SPONSORS: ReadonlyArray<Omit<GeneratedSponsor, 'logo'>> = ${JSON.stringify(rows, null, 2)}

export const SPONSORS: ReadonlyArray<GeneratedSponsor> = RAW_SPONSORS.map(sponsor => ({
  ...sponsor,
  logo: sponsor.mark,
}))
`
}

function serverBuiltinModule(validated) {
  return `// Generated by scripts/sponsors.mjs from sponsors.json — do not edit.
import type { VerifiedSponsor } from './sponsors-verify.ts'

export const BUILTIN_SPONSORS_REVISION = ${String(validated.revision)}
export const BUILTIN_SPONSORS_PINNED: readonly string[] = ${JSON.stringify(validated.stable.pinned, null, 2)}
export const BUILTIN_SPONSORS: ReadonlyArray<VerifiedSponsor> = ${JSON.stringify(validated.stable.sponsors, null, 2)}
`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadSponsorsConfig()
  // Validate complete sponsors-v1 payload BEFORE writing any output files.
  const validated = buildAndValidatePayload(config)
  for (const [file, lang] of [['README.md', 'en'], ['README.zh.md', 'zh']]) {
    const p = path.join(ROOT, file)
    let s = fs.readFileSync(p, 'utf8')
    const block = `<!-- sponsors:start -->\n${readmeBlock(config.sponsors, lang)}<!-- sponsors:end -->`
    s = /<!-- sponsors:start -->[\s\S]*<!-- sponsors:end -->/.test(s)
      ? s.replace(/<!-- sponsors:start -->[\s\S]*<!-- sponsors:end -->/, () => block)
      : s.replace(/\n## (Install|安装)\n/, (m) => `\n${block}\n${m}`)
    fs.writeFileSync(p, s)
  }
  fs.writeFileSync(path.join(ROOT, 'src/client/sponsors.generated.ts'), clientModule(validated))
  fs.writeFileSync(path.join(ROOT, 'src/sponsors-builtin.generated.ts'), serverBuiltinModule(validated))
  console.log(`sponsors: ${validated.stable.sponsors.length} active (rev ${validated.revision}, pinned ${validated.stable.pinned.length})`)
}
