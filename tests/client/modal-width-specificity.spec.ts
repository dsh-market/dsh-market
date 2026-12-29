/**
 * A Modal wider than the host default has to out-rank the host's own width
 * rule (#1516).
 *
 * The host's primitives stylesheet is injected after this plugin's, and its
 * `.dialog{width:min(380px,100%)}` is a single class. A market override that
 * is also a single class ties on specificity and loses on source order — the
 * install confirmation stayed 380px wide. The market's wider dialogs repeat
 * their class (`.confirmModal.confirmModal`), which beats the host default
 * without `!important`.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const CSS = readFileSync(join(__dirname, '..', '..', 'src', 'client', 'Market.module.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//gu, '')

const MODAL_WIDTHS = [
  { className: 'confirmModal', width: 'min(560px,92vw)' },
  { className: 'hostPreviewModal', width: 'min(520px,92vw)' },
  { className: 'notesModalWide', width: 'min(640px,92vw)' },
] as const

const rules = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]

describe('widths of modals wider than the host default (#1516)', () => {
  for (const { className, width } of MODAL_WIDTHS) {
    it(`${className} out-ranks the host Modal's single-class width rule`, () => {
      const rule = rules.find(([, selector, body]) =>
        selector!.includes(`.${className}`)
        && body!.split(';').some(declaration => declaration.trim() === `width:${width}`))
      expect(rule, `no width rule for .${className}`).toBeDefined()

      const selector = rule![1]!
      const declarations = rule![2]!.split(';').map(declaration => declaration.trim())
      // One class ties with the host `.dialog` and loses: the host stylesheet
      // is injected after ours. Two or more class selectors win that tie.
      expect(selector.match(/\.[\w-]+/gu)?.length ?? 0).toBeGreaterThanOrEqual(2)
      expect(declarations).toContain(`max-width:${width}`)
      expect(rule![2]).not.toContain('!important')
    })
  }
})
