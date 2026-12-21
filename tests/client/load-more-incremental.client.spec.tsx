// @vitest-environment jsdom
/**
 * Incremental Masonry append & auto-LoadMore verification:
 * - Appending a new chunk freezes every previously rendered card's DOM node,
 *   column index, and slot index (zero full-page reshuffle / remount).
 * - Only newly appended cards receive the `.cardEnter` entrance animation with
 *   capped stagger; earlier batches stay untouched.
 * - `LoadMore` auto-triggers via IntersectionObserver while keeping its manual
 *   button fallback intact.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Masonry } from '../../src/client/MarketLayout.tsx'
import { LoadMore } from '../../src/client/MarketListControls.tsx'
import { balanceColumns } from '../../src/client/market-data.ts'
import css from '../../src/client/Market.module.css'

interface FakeCard {
  id: string
  height: number
}

function makeCards(start: number, count: number): FakeCard[] {
  // Varied heights (110–340px) guarantee balanceColumns diverges from index % columns.
  const heights = [110, 320, 140, 290, 120, 340, 150, 260, 130, 310, 170, 240]
  return Array.from({ length: count }, (_, offset) => ({
    id: `card-${start + offset}`,
    height: heights[(start + offset) % heights.length]!,
  }))
}

function mockLayoutHeights(container: HTMLElement, byId: Map<string, number>): void {
  const root = container.firstElementChild as HTMLElement
  Object.defineProperty(root, 'clientWidth', { configurable: true, value: 960 })
  for (const el of container.querySelectorAll<HTMLElement>('[data-card-id]')) {
    const h = byId.get(el.dataset.cardId!) ?? 160
    el.getBoundingClientRect = () => ({
      width: 300, height: h, top: 0, left: 0, right: 300, bottom: h, x: 0, y: 0, toJSON() { return {} },
    })
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('incremental Masonry append (Load more)', () => {
  it('preserves DOM nodes, columns, and slots of existing cards while appending and animating only new cards', () => {
    const batch1 = makeCards(0, 24)
    const batch2 = makeCards(24, 24)
    const batch3 = makeCards(48, 24)
    const heightMap = new Map([...batch1, ...batch2, ...batch3].map(c => [c.id, c.height]))

    const renderCard = (card: FakeCard) => (
      <div
        key={card.id}
        data-card-id={card.id}
        className={css.card}
        ref={el => {
          if (el === null) return
          const h = heightMap.get(card.id) ?? 160
          el.getBoundingClientRect = () => ({
            width: 300, height: h, top: 0, left: 0, right: 300, bottom: h, x: 0, y: 0, toJSON() { return {} },
          })
        }}
      >{card.id}</div>
    )

    const { container, rerender } = render(<Masonry items={batch1} render={renderCard} maxColumns={3} minColumns={2} balance />)
    mockLayoutHeights(container, heightMap)
    // Trigger initial balanced measurement with clientWidth=960 (3 columns).
    rerender(<Masonry items={[...batch1]} render={renderCard} maxColumns={3} minColumns={2} balance />)

    const snapshotPositions = () => {
      const cols = [...container.firstElementChild!.children]
      const map = new Map<string, { node: HTMLElement; col: number; slot: number }>()
      cols.forEach((colEl, col) => {
        ;[...colEl.children].forEach((child, slot) => {
          const el = child as HTMLElement
          map.set(el.dataset.cardId!, { node: el, col, slot })
        })
      })
      return map
    }

    const beforeAppend = snapshotPositions()
    expect(beforeAppend.size).toBe(24)
    // Confirm the initial 24 cards were actually balanced (not bare index % 3) and have no entrance class.
    const rawMod = batch1.every((c, idx) => beforeAppend.get(c.id)!.col === idx % 3)
    expect(rawMod).toBe(false)
    for (const card of batch1) {
      expect(beforeAppend.get(card.id)!.node.className).not.toContain(css.cardEnter)
    }

    // Append batch 2 (24 -> 48).
    const grown1 = [...batch1, ...batch2]
    rerender(<Masonry items={grown1} render={renderCard} maxColumns={3} minColumns={2} balance />)
    const afterBatch2 = snapshotPositions()
    expect(afterBatch2.size).toBe(48)

    // Every original card keeps exact DOM identity, column, slot, and no entrance animation.
    for (const card of batch1) {
      const prev = beforeAppend.get(card.id)!
      const next = afterBatch2.get(card.id)!
      expect(next.node, `${card.id} DOM node must not be recreated`).toBe(prev.node)
      expect(next.col, `${card.id} must not move columns`).toBe(prev.col)
      expect(next.slot, `${card.id} must not shift slots`).toBe(prev.slot)
      expect(next.node.className).not.toContain(css.cardEnter)
    }

    // Every newly appended card receives `.cardEnter` with stagger capped at 8.
    for (let i = 0; i < batch2.length; i += 1) {
      const card = batch2[i]!
      const el = afterBatch2.get(card.id)!.node
      expect(el.className).toContain(css.cardEnter)
      expect(el.style.getPropertyValue('--dshm-stagger')).toBe(String(Math.min(i, 8)))
    }

    // Append batch 3 (48 -> 72): both batch1 and batch2 stay frozen in place.
    const grown2 = [...grown1, ...batch3]
    rerender(<Masonry items={grown2} render={renderCard} maxColumns={3} minColumns={2} balance />)
    const afterBatch3 = snapshotPositions()
    expect(afterBatch3.size).toBe(72)
    for (const card of grown1) {
      const prev = afterBatch2.get(card.id)!
      const next = afterBatch3.get(card.id)!
      expect(next.node).toBe(prev.node)
      expect(next.col).toBe(prev.col)
      expect(next.slot).toBe(prev.slot)
    }
    for (const card of batch3) {
      expect(afterBatch3.get(card.id)!.node.className).toContain(css.cardEnter)
    }
  })

  it('balances appended chunk on top of existing column depths via initialDepths', () => {
    // Column 0 already much taller than column 1: new cards must favour column 1 first.
    const placed = balanceColumns([150, 150, 150], 2, 10, [600, 100])
    expect(placed).toEqual([1, 1, 1])
  })
})

describe('LoadMore auto-load via IntersectionObserver + manual button fallback', () => {
  const t = ((key: string) => key) as unknown as Parameters<typeof LoadMore>[0]['t']

  it('auto-loads once per chunk when intersecting and re-arms after more shrinks', () => {
    let cb: ((entries: Array<{ isIntersecting: boolean; boundingClientRect: { height: number } }>) => void) | null = null
    class MockIO {
      constructor(callback: typeof cb) { cb = callback }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('IntersectionObserver', MockIO)
    const onLoad = vi.fn()

    const { rerender, getByRole } = render(<LoadMore more={48} onLoad={onLoad} t={t} />)
    expect(cb).not.toBeNull()

    // Layoutless / zero-height sentinel must not trigger runaway loads.
    cb!([{ isIntersecting: true, boundingClientRect: { height: 0 } }])
    expect(onLoad).not.toHaveBeenCalled()

    // Visible sentinel approaching bottom triggers exactly once for more=48.
    cb!([{ isIntersecting: true, boundingClientRect: { height: 32 } }])
    cb!([{ isIntersecting: true, boundingClientRect: { height: 32 } }])
    expect(onLoad).toHaveBeenCalledTimes(1)

    // After chunk appends (more shrinks to 24), observer re-arms for next scroll.
    rerender(<LoadMore more={24} onLoad={onLoad} t={t} />)
    cb!([{ isIntersecting: true, boundingClientRect: { height: 32 } }])
    expect(onLoad).toHaveBeenCalledTimes(2)

    // Manual button click remains available as fallback.
    fireEvent.click(getByRole('button', { name: 'loadMore' }))
    expect(onLoad).toHaveBeenCalledTimes(3)

    // Disappears once no more items remain.
    rerender(<LoadMore more={0} onLoad={onLoad} t={t} />)
    expect(() => getByRole('button', { name: 'loadMore' })).toThrow()
  })
})
