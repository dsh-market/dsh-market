// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { nextRecentPageStop, recentPageStops } from '../../src/client/MarketTabs.tsx'

function mockRow(count: number, perPage: number, cardW = 300, gap = 8): HTMLElement {
  const row = document.createElement('div')
  const stride = cardW + gap
  const clientWidth = perPage * cardW + (perPage - 1) * gap
  const scrollWidth = count * cardW + Math.max(0, count - 1) * gap
  let scrollLeft = 0
  Object.defineProperty(row, 'clientWidth', { configurable: true, get: () => clientWidth })
  Object.defineProperty(row, 'scrollWidth', { configurable: true, get: () => scrollWidth })
  Object.defineProperty(row, 'scrollLeft', {
    configurable: true,
    get: () => scrollLeft,
    set: (v: number) => { scrollLeft = v },
  })
  for (let i = 0; i < count; i += 1) {
    const child = document.createElement('div')
    Object.defineProperty(child, 'offsetWidth', { configurable: true, get: () => cardW })
    Object.defineProperty(child, 'offsetLeft', { configurable: true, get: () => i * stride })
    row.appendChild(child)
  }
  return row
}

describe('recent strip card-aligned paging', () => {
  it('pages 9 cards by 3 in exactly 3 whole-card rounds and wraps back to 0', () => {
    const row = mockRow(9, 3, 300, 8) // stride = 308
    expect(recentPageStops(row)).toEqual([0, 3 * 308, 6 * 308])

    row.scrollLeft = 0
    const p1 = nextRecentPageStop(row, 1, true)
    expect(p1).toBe(3 * 308)
    row.scrollLeft = p1
    const p2 = nextRecentPageStop(row, 1, true)
    expect(p2).toBe(6 * 308)
    row.scrollLeft = p2
    // Wraps to first card after N/3 rounds.
    expect(nextRecentPageStop(row, 1, true)).toBe(0)
    // Manual "next" stops at the last page without wrapping.
    expect(nextRecentPageStop(row, 1, false)).toBe(6 * 308)
    // Manual "prev" steps back onto exact card boundaries.
    expect(nextRecentPageStop(row, -1, false)).toBe(3 * 308)
  })

  it('pages 8 cards by 3 in 3 flush rounds (0..2, 3..5, 5..7) without clipping any card', () => {
    const row = mockRow(8, 3, 300, 8) // max = 5 * 308 (cards 5, 6, 7 flush)
    expect(recentPageStops(row)).toEqual([0, 3 * 308, 5 * 308])

    row.scrollLeft = 5 * 308
    expect(nextRecentPageStop(row, 1, true)).toBe(0)
    expect(nextRecentPageStop(row, -1, false)).toBe(3 * 308)
  })

  it('pages 8 cards by 2 in 4 exact rounds on medium viewports', () => {
    const row = mockRow(8, 2, 320, 8) // stride = 328
    expect(recentPageStops(row)).toEqual([0, 2 * 328, 4 * 328, 6 * 328])
  })

  it('snaps forward to the next clean page when user manually scrolled mid-page', () => {
    const row = mockRow(9, 3, 300, 8)
    row.scrollLeft = 308 // card 1
    expect(nextRecentPageStop(row, 1, true)).toBe(3 * 308)
    expect(nextRecentPageStop(row, -1, false)).toBe(0)
  })
})
