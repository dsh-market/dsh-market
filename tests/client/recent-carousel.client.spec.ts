// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextRecentPageStop, RecentArrows, recentPageStops } from '../../src/client/MarketTabs.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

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

describe('recent strip hover & focus autoplay pause', () => {
  const t = (key: 'recentPrev' | 'recentNext') => key

  function mountWithRow(options: { initiallyHovered?: boolean } = {}) {
    const row = mockRow(9, 3, 300, 8) as HTMLDivElement
    const scrollCalls: number[] = []
    row.scrollTo = ((opts?: ScrollToOptions | number) => {
      const left = typeof opts === 'number' ? opts : (opts?.left ?? 0)
      scrollCalls.push(left)
      row.scrollLeft = left
    }) as typeof row.scrollTo
    if (options.initiallyHovered === true) {
      const origMatches = row.matches.bind(row)
      row.matches = (selector: string) => selector === ':hover' ? true : origMatches(selector)
    }
    const rowRef = { current: row }
    const view = render(createElement(RecentArrows, { rowRef, t }))
    return { row, scrollCalls, view }
  }

  it('pauses on row mouseenter and starts a fresh 10s wait after mouseleave', () => {
    vi.useFakeTimers()
    const { row, scrollCalls } = mountWithRow()

    // 9.5s pass, then pointer enters the strip before the tick fires.
    vi.advanceTimersByTime(9_500)
    expect(scrollCalls).toEqual([])
    fireEvent.mouseEnter(row)

    // Even after 25s hovered, autoplay never advances.
    vi.advanceTimersByTime(25_000)
    expect(scrollCalls).toEqual([])

    // Leaving restarts a full 10s wait (does NOT flip immediately at +0.5s).
    fireEvent.mouseLeave(row)
    vi.advanceTimersByTime(9_900)
    expect(scrollCalls).toEqual([])
    vi.advanceTimersByTime(150)
    expect(scrollCalls).toEqual([3 * 308])
  })

  it('pauses while pointer hovers the prev/next arrows and resets wait on leave', () => {
    vi.useFakeTimers()
    const { scrollCalls, view } = mountWithRow()
    const arrows = view.getByLabelText('recentNext').parentElement!

    vi.advanceTimersByTime(9_000)
    fireEvent.mouseEnter(arrows)
    vi.advanceTimersByTime(20_000)
    expect(scrollCalls).toEqual([])

    fireEvent.mouseLeave(arrows)
    vi.advanceTimersByTime(9_500)
    expect(scrollCalls).toEqual([])
    vi.advanceTimersByTime(600)
    expect(scrollCalls).toEqual([3 * 308])
  })

  it('does not advance if the pointer is already resting over the strip at mount (:hover)', () => {
    vi.useFakeTimers()
    const { scrollCalls } = mountWithRow({ initiallyHovered: true })

    vi.advanceTimersByTime(30_000)
    expect(scrollCalls).toEqual([])
  })

  it('pauses autoplay while scrolled out of view and resumes when back in view', () => {
    vi.useFakeTimers()
    let callback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null
    const origIO = globalThis.IntersectionObserver
    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) { callback = cb }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)
    try {
      const { scrollCalls } = mountWithRow()
      expect(callback).not.toBeNull()
      callback!([{ isIntersecting: false }])
      vi.advanceTimersByTime(30_000)
      expect(scrollCalls).toEqual([])

      callback!([{ isIntersecting: true }])
      vi.advanceTimersByTime(9_900)
      expect(scrollCalls).toEqual([])
      vi.advanceTimersByTime(200)
      expect(scrollCalls).toEqual([3 * 308])
    } finally {
      vi.stubGlobal('IntersectionObserver', origIO)
    }
  })
})
