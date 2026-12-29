/**
 * Motion & frame-rate performance guardrails for the market client stylesheet
 * and website templates.
 *
 * Every animation in dsh-market must stay restrained and compositor-friendly:
 * - `@keyframes` may animate only `transform` and `opacity`.
 * - `transition` declarations may not animate layout-triggering geometry
 *   (`width`, `height`, `left`, `top`, `margin`, `padding`, ...) or expensive
 *   paint properties (`box-shadow`, `background-image`, `filter`, `all`).
 * - List/card classes may not hold permanent `will-change` hints that explode
 *   GPU memory across large catalogs, and must isolate layout/style via
 *   `contain: layout style`.
 * - `@media (prefers-reduced-motion: reduce)` must collapse motion tokens and
 *   suppress entrance/displacement animations while keeping clear state cues.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..')
const RAW_CSS = readFileSync(join(ROOT, 'src', 'client', 'Market.module.css'), 'utf8')
const CSS = RAW_CSS.replace(/\/\*[\s\S]*?\*\//gu, '')

const ALLOWED_KEYFRAME_PROPS = new Set(['transform', 'opacity'])
const ALLOWED_TRANSITION_PROPS = new Set([
  'transform',
  'opacity',
  'color',
  'background-color',
  'border-color',
  'visibility',
  'none',
])

/** Extract every `@keyframes name { ... }` block with balanced braces. */
function extractKeyframes(css: string): Array<{ name: string; body: string }> {
  const out: Array<{ name: string; body: string }> = []
  const re = /@keyframes\s+([A-Za-z0-9_-]+)\s*\{/gu
  for (const match of css.matchAll(re)) {
    const start = match.index! + match[0].length
    let depth = 1
    let i = start
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1
      else if (css[i] === '}') depth -= 1
      i += 1
    }
    out.push({ name: match[1]!, body: css.slice(start, i - 1) })
  }
  return out
}

/** Extract every property name referenced by a CSS `transition:` value. */
function transitionProperties(value: string): string[] {
  // Split top-level commas (ignore commas inside cubic-bezier(...) / var(...)).
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (ch === ',' && depth === 0) {
      parts.push(value.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(value.slice(start).trim())
  return parts
    .filter(Boolean)
    .map(segment => segment.split(/\s+/u)[0]!.toLowerCase())
}

describe('motion tokens and compositor-only performance guardrails', () => {
  it('defines unified, restrained motion tokens (120–280ms) on .root', () => {
    const rootBlock = CSS.match(/\.root\{([^}]*)\}/u)?.[1] ?? ''
    for (const token of [
      '--dshm-dur-instant',
      '--dshm-dur-fast',
      '--dshm-dur-base',
      '--dshm-dur-slow',
      '--dshm-ease-out',
      '--dshm-ease-std',
    ]) {
      expect(rootBlock, `missing ${token} on .root`).toContain(`${token}:`)
    }
    for (const match of rootBlock.matchAll(/--dshm-dur-[a-z]+:(\d+)ms/gu)) {
      const ms = Number(match[1])
      expect(ms).toBeGreaterThanOrEqual(100)
      expect(ms).toBeLessThanOrEqual(300)
    }
  })

  it('animates only compositor properties (transform / opacity) inside @keyframes', () => {
    const blocks = extractKeyframes(CSS)
    expect(blocks.length).toBeGreaterThanOrEqual(8)
    const violations: string[] = []
    for (const { name, body } of blocks) {
      for (const stop of body.matchAll(/\{([^{}]*)\}/gu)) {
        for (const decl of stop[1]!.split(';')) {
          const prop = decl.split(':')[0]?.trim().toLowerCase()
          if (prop && !ALLOWED_KEYFRAME_PROPS.has(prop)) {
            violations.push(`@keyframes ${name}: ${prop}`)
          }
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('forbids layout-thrashing or heavy-paint properties in CSS transitions', () => {
    const violations: string[] = []
    for (const match of CSS.matchAll(/\btransition\s*:\s*([^;}]+)/gu)) {
      const props = transitionProperties(match[1]!)
      for (const prop of props) {
        if (!ALLOWED_TRANSITION_PROPS.has(prop)) {
          violations.push(`transition:${match[1]!.trim()} (disallowed: ${prop})`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('avoids permanent will-change hints that cause GPU layer explosion', () => {
    expect(CSS).not.toMatch(/\bwill-change\s*:/u)
  })

  it('applies layout/style containment to repeating card containers', () => {
    for (const selector of ['card', 'irow', 'themeCard', 'recentTile']) {
      const matches = [...CSS.matchAll(new RegExp(`\\.${selector}\\{([^}]*)\\}`, 'gu'))]
      const combined = matches.map(m => m[1]!).join(';')
      expect(combined, `.${selector} should isolate layout & style`).toMatch(/contain\s*:\s*layout\s+style/u)
    }
  })

  it('provides full prefers-reduced-motion degradation for tokens, entrances, and progress wave', () => {
    const reducedBlocks: string[] = []
    const re = /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{/gu
    for (const match of CSS.matchAll(re)) {
      const start = match.index! + match[0].length
      let depth = 1
      let i = start
      while (i < CSS.length && depth > 0) {
        if (CSS[i] === '{') depth += 1
        else if (CSS[i] === '}') depth -= 1
        i += 1
      }
      reducedBlocks.push(CSS.slice(start, i - 1))
    }
    const reduced = reducedBlocks.join('\n')
    expect(reduced).toContain('--dshm-dur-instant:0.01ms')
    expect(reduced).toContain('.opPanel')
    expect(reduced).toContain('.lightboxImg')
    expect(reduced).toContain('.lightboxImgReady')
    expect(reduced).toContain('.lightboxThumb')
    expect(reduced).toContain('.lightboxStatus')
    expect(reduced).toContain('.fpDialog')
    expect(reduced).toContain('.top')
    expect(reduced).toContain('.cardEnter')
    expect(reduced).toContain('.barWave')
    expect(reduced).toContain('dshmPlugFade')
  })

  it('keeps website inline button transitions compositor-safe with reduced-motion guards', () => {
    for (const file of [
      'site/index.en.html',
      'site/index.zh.html',
      'site/page-template.html',
      'site/install.en.html',
      'site/install.zh.html',
    ]) {
      const html = readFileSync(join(ROOT, file), 'utf8')
      expect(html, `${file} missing prefers-reduced-motion guard`).toContain('prefers-reduced-motion:reduce')
      for (const match of html.matchAll(/\btransition\s*:\s*([^;}"]+)/gu)) {
        for (const prop of transitionProperties(match[1]!)) {
          expect(ALLOWED_TRANSITION_PROPS.has(prop), `${file}: disallowed transition prop ${prop}`).toBe(true)
        }
      }
    }
  })

  it('keeps .head above sibling .body stacking contexts so the Tasks popover is never occluded (#1473)', () => {
    const headMatch = CSS.match(/^\.head\{([^}]*)\}/mu)
    expect(headMatch, '.head rule not found').not.toBeNull()
    expect(headMatch![1]).toMatch(/position\s*:\s*relative/u)
    const headZ = headMatch![1]!.match(/z-index\s*:\s*(\d+)/u)
    expect(headZ, '.head must establish a positive z-index above .panelHost .body').not.toBeNull()
    expect(Number(headZ![1])).toBeGreaterThan(20)
    // Newly appended cards must not retain a permanent transform stacking context after entering.
    const cardEnter = CSS.match(/^\.cardEnter\{([^}]*)\}/mu)
    expect(cardEnter, '.cardEnter rule not found').not.toBeNull()
    expect(cardEnter![1]).toMatch(/\bbackwards\b/u)
    expect(cardEnter![1]).not.toMatch(/\b(?:both|forwards)\b/u)
  })
})

describe('selectors that make the host page restyle', () => {
  // `dialog:has(root) > div` keeps applying while Settings is closed. Its
  // subject is a bare tag, so Chromium cannot narrow what a DOM change
  // affects; next to other plugins' :has() rules every streamed message row
  // restyled hundreds of elements. Put :has() on the subject instead.
  it('never puts :has() on an ancestor of a bare tag', () => {
    const selectors = CSS
      .split(/[{}]/u)
      .map(part => part.trim())
      .filter(part => part.includes(':has('))
    expect(selectors.length).toBeGreaterThan(0)
    expect(selectors.filter(selector => /:has\([^>]*\)\s*[>~ ]\s*[a-z]+$/u.test(selector))).toEqual([])
  })
})
