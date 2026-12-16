/**
 * Linux CI and macOS emit different Rolldown chunk markers into the
 * committed client bundle. Without collapsing them, `git diff client/` on
 * ubuntu fails even when src/client matches — the #1423 PR's second CI red.
 */

import { describe, expect, it } from 'vitest'
import { normalizeChunkComments } from '../scripts/normalize-chunk-comments.mjs'

describe('normalizeChunkComments', () => {
  it('turns Linux region markers into the macOS // path form and drops endregion', () => {
    const linux = [
      '\t\t}',
      '\t\t//#endregion',
      '\t\t//#region src/client/MarketHead.tsx',
      '\t\tfunction MarketHead() {}',
      '\t\t//#endregion',
      '\t\t//#region src/client/model-settings.ts',
      '\t\tconst x = 1',
      '',
    ].join('\n')
    const mac = [
      '\t\t}',
      '\t\t// src/client/MarketHead.tsx',
      '\t\tfunction MarketHead() {}',
      '\t\t// src/client/model-settings.ts',
      '\t\tconst x = 1',
      '',
    ].join('\n')
    expect(normalizeChunkComments(linux)).toBe(mac)
  })

  it('is a no-op on an already-canonical macOS build', () => {
    const mac = '\t\t// src/client/MarketHead.tsx\n\t\tconst x = 1\n'
    expect(normalizeChunkComments(mac)).toBe(mac)
  })

  it('round-trips a linux-shaped rewrite of a macOS chunk list', () => {
    const mac = [
      '\t\t// \\0rolldown/runtime.js',
      '\t\tconst runtime = 0',
      '\t\t// src/client/MarketHead.tsx',
      '\t\tconst head = 1',
      '',
    ].join('\n')
    const linuxShaped = [
      '\t\t//#region \\0rolldown/runtime.js',
      '\t\tconst runtime = 0',
      '\t\t//#endregion',
      '\t\t//#region src/client/MarketHead.tsx',
      '\t\tconst head = 1',
      '',
    ].join('\n')
    expect(normalizeChunkComments(linuxShaped)).toBe(mac)
  })
})
