// @vitest-environment jsdom
import { useEffect } from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computeSwapWidthLock,
  SPONSOR_FADE_IN_MS,
  SPONSOR_FADE_OUT_MS,
  SponsorErrorBoundary,
  SponsorMark,
} from '../../src/client/MarketCardParts.tsx'
import { MarketSection, resetHostCompatibilityCache } from '../../src/client/MarketSection.tsx'
import { RecentStrip } from '../../src/client/MarketTabs.tsx'
import { en } from '../../src/client/locales.ts'
import type { RegistryPlugin, Translate } from '../../src/client/market-data.ts'
import { setOrgPolicy } from '../../src/client/org-policy.ts'
import {
  applySponsorSlot,
  armSponsorsApplyOnNextOpen,
  disarmSponsorsApplyOnNextOpen,
  fetchLateSponsorsUpdate,
  getSponsorsState,
  isSponsorActive,
  markSponsorsReady,
  noteSponsorsChecked,
  receiveSponsors,
  resetSponsorsStore,
  sponsorEndsAt,
  SPONSORS_RECHECK_CLIENT_MS,
  useSponsorsStore,
} from '../../src/client/sponsors-store.ts'
import { trackSponsoredCarouselClick, withSponsoredFirst } from '../../src/client/sponsored-plugins.ts'

const t = ((key: string) => key) as Translate
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function wireSponsor(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    name: { zh: id, en: id, ja: id },
    scope: { zh: '简介', en: 'Scope', ja: 'Scope' },
    url: `https://${id}.example/?utm_content=market`,
    pluginUrl: `https://${id}.example/?utm_content=carousel`,
    plugins: [`@${id}/plugin`],
    mark: TINY_PNG,
    until: null,
    ...over,
  }
}

function plugin(name: string, npm: string): RegistryPlugin {
  return {
    name,
    npm,
    url: `https://github.com/o/${name}`,
    category: 'tools',
    description: { en: '', zh: '' },
    install: npm,
  } as RegistryPlugin
}

afterEach(() => {
  cleanup()
  resetSponsorsStore()
  setOrgPolicy(undefined)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** Simulate browser completing load of newly inserted probe `<img>` elements (jsdom has no image decoder). */
function settleProbeImages(container: HTMLElement): void {
  for (const img of container.querySelectorAll('[data-sponsor-measure="true"] img')) {
    fireEvent.load(img)
  }
}

describe('sponsors-store reactive state machine (Spec §7.3, §12)', () => {
  it('does not notify subscribers or re-render when revision advances with the same hash', () => {
    let renders = 0
    function Probe() {
      renders += 1
      const state = useSponsorsStore()
      return <span data-hash={state.applied.bar.hash} />
    }

    render(<Probe />)
    expect(renders).toBe(1)

    act(() => {
      receiveSponsors({ revision: 42, hash: 'aaaa1111aaaa1111', list: [wireSponsor('alpha')], pinned: ['p1'] }, { initial: true })
    })
    expect(renders).toBe(2)

    // Higher revision, IDENTICAL hash -> silent revision bump, ZERO re-renders!
    act(() => {
      receiveSponsors({ revision: 43, hash: 'aaaa1111aaaa1111', list: [wireSponsor('alpha')], pinned: ['p1'] })
    })
    expect(getSponsorsState().latest.revision).toBe(43)
    expect(renders).toBe(2)

    // Same revision with SAME hash or strictly older revision -> ignored completely, ZERO re-renders!
    act(() => {
      receiveSponsors({ revision: 43, hash: 'aaaa1111aaaa1111', list: [wireSponsor('alpha')], pinned: ['p1'] })
      receiveSponsors({ revision: 41, hash: 'cccc3333cccc3333', list: [wireSponsor('gamma')], pinned: [] })
    })
    expect(getSponsorsState().latest.revision).toBe(43)
    expect(getSponsorsState().latest.hash).toBe('aaaa1111aaaa1111')
    expect(renders).toBe(2)

    // Higher revision with DIFFERENT hash -> enters PENDING for both slots without swapping applied!
    act(() => {
      receiveSponsors({ revision: 44, hash: 'bbbb2222bbbb2222', list: [wireSponsor('beta')], pinned: ['p2'] })
    })
    expect(renders).toBe(3)
    expect(getSponsorsState().latest.hash).toBe('bbbb2222bbbb2222')
    expect(getSponsorsState().applied.bar.hash).toBe('aaaa1111aaaa1111')
    expect(getSponsorsState().applied.strip.hash).toBe('aaaa1111aaaa1111')
    expect(getSponsorsState().pending).toEqual({ bar: true, strip: true })

    // Rollback (rev 45 back to hash A while A is still applied) -> clears pending cleanly!
    act(() => {
      receiveSponsors({ revision: 45, hash: 'aaaa1111aaaa1111', list: [wireSponsor('alpha')], pinned: ['p1'] })
    })
    expect(getSponsorsState().pending).toEqual({ bar: false, strip: false })

    // Apply slot after a real swap -> commits latest to that slot only.
    act(() => {
      receiveSponsors({ revision: 46, hash: 'bbbb2222bbbb2222', list: [wireSponsor('beta')], pinned: ['p2'] })
    })
    act(() => {
      applySponsorSlot('bar')
    })
    expect(getSponsorsState().applied.bar.hash).toBe('bbbb2222bbbb2222')
    expect(getSponsorsState().pending.bar).toBe(false)
    expect(getSponsorsState().applied.strip.hash).toBe('aaaa1111aaaa1111')
    expect(getSponsorsState().pending.strip).toBe(true)

    // Rollback after bar already swapped to B -> bar enters pending for rollback back to A!
    act(() => {
      receiveSponsors({ revision: 47, hash: 'aaaa1111aaaa1111', list: [wireSponsor('alpha')], pinned: ['p1'] })
    })
    expect(getSponsorsState().pending).toEqual({ bar: true, strip: false })
  })

  it('tracks carousel clicks strictly by latest ∩ on-screen applied list (stops immediately on rollback)', () => {
    const fetchMock = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('fetch', fetchMock)

    const stableP = plugin('stable-plug', '@stable/plugin')
    const canaryP = plugin('canary-plug', '@canary/plugin')

    // Initial load has canary + stable on screen.
    receiveSponsors({
      revision: 43,
      hash: 'canary-hash-0001',
      list: [wireSponsor('stable'), wireSponsor('canary')],
      pinned: [],
    }, { initial: true })

    expect(trackSponsoredCarouselClick(canaryP)).toBe(true)
    expect(trackSponsoredCarouselClick(stableP)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Rollback rev 44 removes canary from `latest`, while `applied.strip` still shows canary on screen!
    receiveSponsors({
      revision: 44,
      hash: 'stable-hash-0001',
      list: [wireSponsor('stable')],
      pinned: [],
    })
    expect(getSponsorsState().applied.strip.list.map(s => s.id)).toEqual(['stable', 'canary'])
    expect(getSponsorsState().latest.list.map(s => s.id)).toEqual(['stable'])

    // Canary click reporting stops IMMEDIATELY even before the strip swaps.
    expect(trackSponsoredCarouselClick(canaryP)).toBe(false)
    // Stable is in both latest and applied.strip -> still reports.
    expect(trackSponsoredCarouselClick(stableP)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('uses data-driven pinned entries without sponsors === SPONSORS identity checks', () => {
    const pA = plugin('a', '@a/plugin')
    const pPin = plugin('tokenbank', 'dsh-tokenbank-provider')
    const pRecent = plugin('recent-x', 'recent-x')

    receiveSponsors({
      revision: 10,
      hash: 'data-driven-0001',
      list: [wireSponsor('a')],
      pinned: ['dsh-tokenbank-provider'],
    }, { initial: true })

    // Default call reads applied.strip list + data-driven pinned.
    expect(withSponsoredFirst([pRecent, pPin, pA], [pRecent]).map(p => p.name)).toEqual(['a', 'tokenbank', 'recent-x'])

    // Changing pinned in applied.strip changes strip order cleanly.
    receiveSponsors({
      revision: 11,
      hash: 'data-driven-0002',
      list: [wireSponsor('a')],
      pinned: [],
    })
    applySponsorSlot('strip')
    expect(withSponsoredFirst([pRecent, pPin, pA], [pRecent]).map(p => p.name)).toEqual(['a', 'recent-x'])
  })

  it('waits for catalog readiness in SponsorMark to prevent enterprise first-paint flash', () => {
    const { container } = render(<SponsorMark lang="en" t={t} waitForCatalog />)
    // Before catalog response arrives: renders nothing (no flash!).
    expect(container.innerHTML).toBe('')

    // Enterprise policy.sponsors=false arrives alongside ready -> still renders nothing!
    act(() => {
      setOrgPolicy({ sponsors: false })
      markSponsorsReady()
    })
    expect(container.innerHTML).toBe('')

    // Ordinary user (policy allows sponsors): renders once ready.
    act(() => {
      setOrgPolicy(undefined)
    })
    expect(container.querySelectorAll('a').length).toBeGreaterThan(0)
  })

  it('evaluates sponsor until expiry using Beijing timezone (UTC 15:59:59 active, 16:00:00 expired)', () => {
    vi.useFakeTimers()
    expect(sponsorEndsAt('2026-12-31')).toBe(Date.parse('2026-12-31T16:00:00.000Z'))
    expect(isSponsorActive('2026-12-31', Date.parse('2026-12-31T15:59:59.000Z'))).toBe(true)
    expect(isSponsorActive('2026-12-31', Date.parse('2026-12-31T16:00:00.000Z'))).toBe(false)

    vi.setSystemTime(new Date('2026-12-31T15:59:59.000Z'))
    receiveSponsors({
      revision: 20,
      hash: 'tz-test-00000001',
      list: [wireSponsor('expiring', { until: '2026-12-31' })],
      pinned: [],
    }, { initial: true })

    const { container, rerender } = render(<SponsorMark lang="en" t={t} waitForCatalog />)
    expect(container.querySelectorAll('a').length).toBeGreaterThan(0)

    vi.setSystemTime(new Date('2026-12-31T16:00:00.000Z'))
    rerender(<SponsorMark lang="en" t={t} waitForCatalog />)
    expect(container.innerHTML).toBe('')
  })

  it('accepts a same-revision different-hash update (e.g. canary.until expiry) while still rejecting strictly older revisions', () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })))
    vi.stubGlobal('fetch', fetchMock)

    receiveSponsors({
      revision: 50,
      hash: 'canary-hash-0050',
      list: [wireSponsor('stable'), wireSponsor('canary')],
      pinned: [],
    }, { initial: true })

    // Strictly older revision is ignored even with a different hash.
    expect(receiveSponsors({
      revision: 49,
      hash: 'older-hash-0049',
      list: [wireSponsor('stable')],
      pinned: [],
    })).toBe(false)
    expect(getSponsorsState().latest.hash).toBe('canary-hash-0050')

    // Same revision with DIFFERENT hash (canary.until expired on host) is accepted!
    expect(receiveSponsors({
      revision: 50,
      hash: 'stable-hash-0050',
      list: [wireSponsor('stable')],
      pinned: [],
    })).toBe(true)
    expect(getSponsorsState().latest.hash).toBe('stable-hash-0050')
    expect(getSponsorsState().pending).toEqual({ bar: true, strip: true })
    // Canary click reporting stops immediately because canary is no longer in `latest`.
    expect(trackSponsoredCarouselClick(plugin('canary-p', '@canary/plugin'))).toBe(false)

    // Applying slots commits the post-expiry list cleanly.
    expect(applySponsorSlot('bar')).toBe(true)
    expect(applySponsorSlot('strip')).toBe(true)
    expect(getSponsorsState().applied.bar.hash).toBe('stable-hash-0050')
    expect(getSponsorsState().pending).toEqual({ bar: false, strip: false })
  })

  it('catches sponsor rendering errors in SponsorErrorBoundary, hides only sponsors, and posts local /dsh-market/sponsors/fault', () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })))
    vi.stubGlobal('fetch', fetchMock)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    function BrokenSponsor(): never {
      throw new Error('boom inside sponsor surface')
    }

    const { container } = render(
      <div>
        <span data-testid="market-ok">Market stays alive</span>
        <SponsorErrorBoundary>
          <BrokenSponsor />
        </SponsorErrorBoundary>
      </div>,
    )
    expect(container.textContent).toBe('Market stays alive')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toContain('/dsh-market/sponsors/fault')
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', credentials: 'same-origin' })
    errSpy.mockRestore()
  })

  it('uses plain-language diagnostics copy with no internal terms (revision/canary/bucket) across zh/en/ja/ru', async () => {
    const dicts = await import('../../src/client/locales.ts')
    const diagKeys = [
      'diagSponsorsSection',
      'diagSponsorsVersionBuiltin',
      'diagSponsorsVersionUpdated',
      'diagSponsorsEnvCanary',
      'diagSponsorsEnvStable',
      'diagSponsorsEnvFile',
      'diagSponsorsEnvOff',
      'diagSponsorsPausedFailures',
      'diagSponsorsPausedFault',
    ] as const
    for (const locale of ['zh', 'en', 'ja', 'ru'] as const) {
      for (const key of diagKeys) {
        const text = dicts[locale][key]
        expect(text, `${locale}.${key}`).toBeTruthy()
        expect(text.toLowerCase(), `${locale}.${key} must not expose internal jargon`).not.toMatch(/\b(revision|canary|bucket)\b/)
      }
    }
  })

  it('applies a newer sponsor list immediately when closing and reopening the market panel, without mid-glance hot-swapping while open', () => {
    function PanelShell() {
      useEffect(() => {
        const appliedBar = applySponsorSlot('bar')
        const appliedStrip = applySponsorSlot('strip')
        if (appliedBar || appliedStrip) disarmSponsorsApplyOnNextOpen()
        return () => { armSponsorsApplyOnNextOpen() }
      }, [])
      return <SponsorMark lang="en" t={t} waitForCatalog />
    }

    // Flow A: Mount -> rev 10 -> Unmount -> rev 11 arrives while closed -> Remount immediately renders rev 11.
    const first = render(<PanelShell />)
    act(() => {
      receiveSponsors({
        revision: 10,
        hash: 'rev10-hash-00001',
        list: [wireSponsor('alpha')],
        pinned: [],
      }, { initial: true })
    })
    expect(first.container.innerHTML).toContain('alpha')
    first.unmount()

    act(() => {
      receiveSponsors({
        revision: 11,
        hash: 'rev11-hash-00002',
        list: [wireSponsor('beta')],
        pinned: [],
      })
    })
    const second = render(<PanelShell />)
    expect(second.container.innerHTML).toContain('beta')
    expect(second.container.innerHTML).not.toContain('alpha')

    // While panel remains open, a later page-0 refresh (rev 12) does NOT hot-swap mid-glance.
    act(() => {
      receiveSponsors({
        revision: 12,
        hash: 'rev12-hash-00003',
        list: [wireSponsor('gamma')],
        pinned: [],
      }, { initial: true })
    })
    expect(second.container.innerHTML).toContain('beta')
    expect(getSponsorsState().pending).toEqual({ bar: true, strip: true })

    // Flow B: Unmount -> Remount (applies pending rev 12) -> Unmount -> Remount with nothing pending
    // -> page-0 arrives AFTER mount with rev 13 -> adopted immediately!
    second.unmount()
    const third = render(<PanelShell />)
    expect(third.container.innerHTML).toContain('gamma')
    third.unmount()

    const fourth = render(<PanelShell />)
    act(() => {
      receiveSponsors({
        revision: 13,
        hash: 'rev13-hash-00004',
        list: [wireSponsor('delta')],
        pinned: [],
      }, { initial: true })
    })
    expect(fourth.container.innerHTML).toContain('delta')
    // While fourth stays open, rev 14 stays pending (no mid-glance swap).
    act(() => {
      receiveSponsors({
        revision: 14,
        hash: 'rev14-hash-00005',
        list: [wireSponsor('epsilon')],
        pinned: [],
      }, { initial: true })
    })
    expect(fourth.container.innerHTML).toContain('delta')
    expect(getSponsorsState().pending).toEqual({ bar: true, strip: true })
    fourth.unmount()
  })

  it('hot-swaps top-right SponsorMark at safe moment (delays on hover/focus/press, pre-checks width, blocks misclicks during fade, respects reduced-motion, never swaps strip)', () => {
    vi.useFakeTimers()

    // Width lock helper prevents horizontal jitter and clamps to available slot width.
    expect(computeSwapWidthLock(180, 220, 400)).toEqual({ lockedWidth: 220, overflows: false })
    expect(computeSwapWidthLock(180, 450, 320)).toEqual({ lockedWidth: 320, overflows: true })
    expect(computeSwapWidthLock(0, 0, 320)).toEqual({ lockedWidth: null, overflows: false })

    receiveSponsors({
      revision: 60,
      hash: 'bar-old-hash-0060',
      list: [wireSponsor('alpha')],
      pinned: [],
    }, { initial: true })

    const { container } = render(<SponsorMark lang="en" t={t} waitForCatalog />)
    const wrap = container.querySelector('[data-sponsor-swap]') as HTMLElement
    expect(wrap).toBeTruthy()
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
    expect(container.innerHTML).toContain('alpha')

    // User hovers over sponsor bar before rev 61 arrives -> must NOT start swapping while hovered!
    fireEvent.mouseEnter(wrap)
    act(() => {
      receiveSponsors({
        revision: 61,
        hash: 'bar-new-hash-0061',
        list: [wireSponsor('beta')],
        pinned: [],
      })
    })
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
    expect(container.innerHTML).toContain('alpha')
    // Measurement probe renders inertly while pending.
    expect(container.querySelector('[data-sponsor-measure="true"]')).toBeTruthy()

    // Leaving hover triggers smooth fade-out once probe image finishes loading -> click-through blocked -> swap -> fade-in -> idle!
    fireEvent.mouseLeave(wrap)
    settleProbeImages(container)
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('fading-out')
    expect(wrap.getAttribute('aria-busy')).toBe('true')
    // Click during fading-out must be cancelled (click-through guard).
    const anchor = container.querySelector('a')!
    const clickEvt = new MouseEvent('click', { bubbles: true, cancelable: true })
    anchor.dispatchEvent(clickEvt)
    expect(clickEvt.defaultPrevented).toBe(true)

    act(() => { vi.advanceTimersByTime(SPONSOR_FADE_OUT_MS) })
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('fading-in')
    expect(container.innerHTML).toContain('beta')
    // CRITICAL (Phase 3 cancelled): `strip` MUST NOT hot-swap mid-session!
    expect(getSponsorsState().applied.bar.hash).toBe('bar-new-hash-0061')
    expect(getSponsorsState().applied.strip.hash).toBe('bar-old-hash-0060')
    expect(getSponsorsState().pending).toEqual({ bar: false, strip: true })

    act(() => { vi.advanceTimersByTime(SPONSOR_FADE_IN_MS) })
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
    expect(wrap.getAttribute('aria-busy')).toBeNull()

    // Focus/press also defer swap until released; under reduced-motion swaps immediately on safe moment.
    const origMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia
    try {
      fireEvent.pointerDown(wrap)
      act(() => {
        receiveSponsors({
          revision: 62,
          hash: 'bar-rm-hash-0062',
          list: [wireSponsor('gamma')],
          pinned: [],
        })
      })
      expect(getSponsorsState().applied.bar.hash).toBe('bar-new-hash-0061')
      fireEvent.pointerUp(window)
      settleProbeImages(container)
      expect(getSponsorsState().applied.bar.hash).toBe('bar-rm-hash-0062')
      expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  it('fetches GET /dsh-market/sponsors?after=&have= silently on pending:true or >=30m throttle, ignoring 204/errors without retries', async () => {
    receiveSponsors({
      revision: 70,
      hash: 'late-init-0070',
      list: [wireSponsor('alpha')],
      pinned: [],
    }, { initial: true })
    const t0 = Date.parse('2026-12-25T10:00:00Z')
    noteSponsorsChecked(t0)

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('have=late-init-0070')) {
        return new Response(JSON.stringify({
          revision: 71,
          hash: 'late-new-0071',
          list: [wireSponsor('beta')],
          pinned: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(null, { status: 204 })
    })

    // Within 30 minutes without force -> skipped (0 network calls).
    expect(await fetchLateSponsorsUpdate({ now: t0 + 10 * 60_000, fetchImpl: fetchMock as never })).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()

    // With force (pending: true) -> fires once, ingests into latest without swapping strip.
    expect(await fetchLateSponsorsUpdate({ force: true, now: t0 + 1000, fetchImpl: fetchMock as never })).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/dsh-market/sponsors?after=70&have=late-init-0070')
    expect(getSponsorsState().latest.revision).toBe(71)
    expect(getSponsorsState().applied.strip.hash).toBe('late-init-0070')

    // After >= 30 minutes -> calls again, 204 returns false cleanly.
    expect(await fetchLateSponsorsUpdate({ now: t0 + SPONSORS_RECHECK_CLIENT_MS + 2000, fetchImpl: fetchMock as never })).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Failure is silent with 0 retries, AND stamps lastCheckedAt so tab switches
    // within 30 minutes do not repeatedly hit the failing endpoint.
    const errTime = t0 + 2 * SPONSORS_RECHECK_CLIENT_MS
    const errFetch = vi.fn(async () => { throw new Error('offline') })
    expect(await fetchLateSponsorsUpdate({ force: true, now: errTime, fetchImpl: errFetch as never })).toBe(false)
    expect(errFetch).toHaveBeenCalledTimes(1)
    expect(await fetchLateSponsorsUpdate({ now: errTime + 5 * 60_000, fetchImpl: errFetch as never })).toBe(false)
    expect(errFetch).toHaveBeenCalledTimes(1)
  })

  it('aborts mid-session hot-swap when target width overflows available slot (including reduced-motion), and swaps once it fits', () => {
    vi.useFakeTimers()
    receiveSponsors({
      revision: 75,
      hash: 'ov-old-0075',
      list: [wireSponsor('narrow')],
      pinned: [],
    }, { initial: true })

    let probeWidth = 360
    const rectOf = (width: number): DOMRect => ({
      width, height: 24, top: 0, left: 0, right: width, bottom: 24, x: 0, y: 0, toJSON: () => ({}),
    })

    const { container } = render(
      <div data-testid="slot">
        <SponsorMark lang="en" t={t} waitForCatalog />
      </div>,
    )
    const slot = container.querySelector('[data-testid="slot"]') as HTMLElement
    const wrap = container.querySelector('[data-sponsor-swap]') as HTMLElement
    vi.spyOn(slot, 'getBoundingClientRect').mockImplementation(() => rectOf(240))
    vi.spyOn(wrap, 'getBoundingClientRect').mockImplementation(() => rectOf(180))

    const origGetRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === slot) return rectOf(240)
      if (this === wrap) return rectOf(180)
      if (this.getAttribute('data-sponsor-measure') === 'true') return rectOf(probeWidth)
      return origGetRect.call(this)
    })

    // 1) Target width 360 > available 240 -> refuses hot-swap, stays idle & pending!
    act(() => {
      receiveSponsors({
        revision: 76,
        hash: 'ov-wide-0076',
        list: [wireSponsor('too-wide-1'), wireSponsor('too-wide-2')],
        pinned: [],
      })
    })
    settleProbeImages(container)
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
    expect(getSponsorsState().applied.bar.hash).toBe('ov-old-0075')
    expect(getSponsorsState().pending.bar).toBe(true)

    // Reduced motion MUST also honor the overflow guard!
    const origMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia
    try {
      act(() => {
        receiveSponsors({
          revision: 77,
          hash: 'ov-wide-0077',
          list: [wireSponsor('still-too-wide')],
          pinned: [],
        })
      })
      settleProbeImages(container)
      expect(getSponsorsState().applied.bar.hash).toBe('ov-old-0075')
      expect(getSponsorsState().pending.bar).toBe(true)
    } finally {
      window.matchMedia = origMatchMedia
    }

    // 2) Now target width 210 <= available 240 -> swaps cleanly!
    probeWidth = 210
    act(() => {
      receiveSponsors({
        revision: 78,
        hash: 'ov-fits-0078',
        list: [wireSponsor('fits-cleanly')],
        pinned: [],
      })
    })
    settleProbeImages(container)
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('fading-out')
    act(() => { vi.advanceTimersByTime(SPONSOR_FADE_OUT_MS + SPONSOR_FADE_IN_MS) })
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
    expect(getSponsorsState().applied.bar.hash).toBe('ov-fits-0078')
  })

  it('cancels fade-out commit and preserves pending if keyboard focus arrives during the 140ms fade-out', () => {
    vi.useFakeTimers()
    receiveSponsors({
      revision: 85,
      hash: 'midfade-old-0085',
      list: [wireSponsor('before')],
      pinned: [],
    }, { initial: true })

    const { container } = render(<SponsorMark lang="en" t={t} waitForCatalog />)
    const wrap = container.querySelector('[data-sponsor-swap]') as HTMLElement

    act(() => {
      receiveSponsors({
        revision: 86,
        hash: 'midfade-new-0086',
        list: [wireSponsor('after')],
        pinned: [],
      })
    })
    settleProbeImages(container)
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('fading-out')

    // User tabs into the sponsor bar mid-fade-out!
    act(() => { vi.advanceTimersByTime(50) })
    fireEvent.focus(wrap)
    act(() => { vi.advanceTimersByTime(SPONSOR_FADE_OUT_MS) })

    // Swap was cancelled; old sponsor remains visible and pending is preserved.
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
    expect(getSponsorsState().applied.bar.hash).toBe('midfade-old-0085')
    expect(getSponsorsState().pending.bar).toBe(true)

    // Once focus leaves, swap proceeds cleanly.
    fireEvent.blur(wrap)
    settleProbeImages(container)
    expect(wrap.getAttribute('data-sponsor-swap')).toBe('fading-out')
    act(() => { vi.advanceTimersByTime(SPONSOR_FADE_OUT_MS + SPONSOR_FADE_IN_MS) })
    expect(getSponsorsState().applied.bar.hash).toBe('midfade-new-0086')
  })

  it('waits for new probe <img> logos to load/error before measuring width (accounting for slot horizontal padding)', () => {
    vi.useFakeTimers()
    receiveSponsors({
      revision: 90,
      hash: 'imgwait-old-0090',
      list: [wireSponsor('initial')],
      pinned: [],
    }, { initial: true })

    // Simulate newly inserted probe <img> elements starting with `complete = false`
    // (before decode/load, width is 100; after load, width grows to final value).
    let imagesLoaded = false
    let probeWidth = 100
    const completeDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete')
    Object.defineProperty(HTMLImageElement.prototype, 'complete', {
      configurable: true,
      get() {
        if ((this as HTMLElement).closest('[data-sponsor-measure="true"]') !== null) {
          return imagesLoaded
        }
        return true
      },
    })

    const rectOf = (width: number): DOMRect => ({
      width, height: 24, top: 0, left: 0, right: width, bottom: 24, x: 0, y: 0, toJSON: () => ({}),
    })

    const { container } = render(
      <div data-testid="slot-pad" style={{ paddingLeft: '10px', paddingRight: '10px' }}>
        <SponsorMark lang="en" t={t} waitForCatalog />
      </div>,
    )
    const slot = container.querySelector('[data-testid="slot-pad"]') as HTMLElement
    const wrap = container.querySelector('[data-sponsor-swap]') as HTMLElement

    const origGetRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      // Slot outer width is 260, minus 10px + 10px horizontal padding = 240 available width.
      if (this === slot) return rectOf(260)
      if (this === wrap) return rectOf(160)
      if (this.getAttribute('data-sponsor-measure') === 'true') return rectOf(probeWidth)
      return origGetRect.call(this)
    })

    try {
      // Case 1: probe starts at width 100 (<= 240) with complete=false; after `load` it expands to 360 (> 240).
      // Must WAIT for `load` and then refuse to swap (keeps pending)!
      act(() => {
        receiveSponsors({
          revision: 91,
          hash: 'imgwait-wide-0091',
          list: [wireSponsor('wide-after-load')],
          pinned: [],
        })
      })
      // Still waiting for image load — has NOT prematurely measured 100 and started fading!
      expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
      expect(getSponsorsState().applied.bar.hash).toBe('imgwait-old-0090')

      const probeImg1 = container.querySelector('[data-sponsor-measure="true"] img') as HTMLImageElement
      expect(probeImg1).toBeTruthy()
      probeWidth = 360
      imagesLoaded = true
      fireEvent.load(probeImg1)

      // Measured AFTER load -> 360 > 240 (260 - 20 padding) -> refuses swap, keeps pending!
      expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
      expect(getSponsorsState().applied.bar.hash).toBe('imgwait-old-0090')
      expect(getSponsorsState().pending.bar).toBe(true)

      // Case 2: padding-aware check — outer box is 260, inner available is 240; probe width 250 > 240 still refuses!
      imagesLoaded = false
      probeWidth = 100
      act(() => {
        receiveSponsors({
          revision: 92,
          hash: 'imgwait-pad-0092',
          list: [wireSponsor('padding-overflow')],
          pinned: [],
        })
      })
      const probeImg2 = container.querySelector('[data-sponsor-measure="true"] img') as HTMLImageElement
      probeWidth = 250
      imagesLoaded = true
      fireEvent.load(probeImg2)
      expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
      expect(getSponsorsState().applied.bar.hash).toBe('imgwait-old-0090')

      // Case 3: probe width after `load` is 200 (<= 240) -> swaps cleanly!
      imagesLoaded = false
      probeWidth = 100
      act(() => {
        receiveSponsors({
          revision: 93,
          hash: 'imgwait-fits-0093',
          list: [wireSponsor('fits-after-load')],
          pinned: [],
        })
      })
      expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
      const probeImg3 = container.querySelector('[data-sponsor-measure="true"] img') as HTMLImageElement
      probeWidth = 200
      imagesLoaded = true
      fireEvent.load(probeImg3)
      expect(wrap.getAttribute('data-sponsor-swap')).toBe('fading-out')
      act(() => { vi.advanceTimersByTime(SPONSOR_FADE_OUT_MS + SPONSOR_FADE_IN_MS) })
      expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
      expect(getSponsorsState().applied.bar.hash).toBe('imgwait-fits-0093')

      // Case 4: `error` event on probe image settles without hanging and completes swap when width fits.
      imagesLoaded = false
      probeWidth = 180
      act(() => {
        receiveSponsors({
          revision: 94,
          hash: 'imgwait-err-0094',
          list: [wireSponsor('broken-img-still-settles')],
          pinned: [],
        })
      })
      expect(wrap.getAttribute('data-sponsor-swap')).toBe('idle')
      const probeImg4 = container.querySelector('[data-sponsor-measure="true"] img') as HTMLImageElement
      fireEvent.error(probeImg4)
      expect(wrap.getAttribute('data-sponsor-swap')).toBe('fading-out')
      act(() => { vi.advanceTimersByTime(SPONSOR_FADE_OUT_MS + SPONSOR_FADE_IN_MS) })
      expect(getSponsorsState().applied.bar.hash).toBe('imgwait-err-0094')
    } finally {
      if (completeDesc !== undefined) {
        Object.defineProperty(HTMLImageElement.prototype, 'complete', completeDesc)
      } else {
        delete (HTMLImageElement.prototype as { complete?: unknown }).complete
      }
    }
  })

  it('applies pending sponsors immediately on real MarketSection close/reopen without extra fade wait', async () => {
    resetHostCompatibilityCache()
    let currentRev = 80
    let currentSponsorId = 'firstopen'
    let currentHash = 'ms-hash-0080'

    const makeRegistryResponse = () => ({
      registry: {
        version: '1.0.0',
        updated: '2026-12-25',
        count: 1,
        categories: { tools: { en: 'Tools', zh: '工具' } },
        plugins: [{
          name: 'demo-plugin',
          url: 'https://github.com/o/demo-plugin',
          category: 'tools',
          description: { en: 'Demo', zh: '演示' },
          install: 'demo-plugin',
          added: '2026-12-25',
        }],
      },
      hostVersion: '0.4.0',
      sponsors: {
        revision: currentRev,
        hash: currentHash,
        list: [wireSponsor(currentSponsorId)],
        pinned: [],
      },
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/dsh-market/registry')) {
        return new Response(JSON.stringify(makeRegistryResponse()), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/dsh-market/installed')) {
        return new Response(JSON.stringify({ profile: 'web', installed: {}, live: [] }), { status: 200 })
      }
      if (url.includes('/dsh-market/updates')) {
        return new Response(JSON.stringify({ updates: {} }), { status: 200 })
      }
      if (url.includes('/dsh-market/status')) {
        return new Response(JSON.stringify({ boot: 'b1', version: '1.88.11', hostBusy: false }), { status: 200 })
      }
      if (url.includes('/dsh-market/groups')) {
        return new Response(JSON.stringify({ groups: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }))

    const localeSnap = { active: 'en' }
    const sectionProps = {
      t: ((key: string) => (en as Record<string, string>)[key] ?? key) as Translate,
      locale: { subscribe: () => () => {}, getSnapshot: () => localeSnap },
      theme: { setTheme: () => {} },
      themeStore: { subscribe: () => () => {}, getSnapshot: () => null },
      surface: 'settings' as const,
    }

    // Open #1 -> renders rev 80 ('firstopen').
    const view1 = render(<MarketSection {...sectionProps} />)
    await waitFor(() => {
      expect(view1.container.querySelector('a[aria-label*="firstopen"]')).toBeTruthy()
    })

    // Close panel, rev 81 arrives while closed, then reopen panel -> immediately shows 'reopened' with NO fade wait!
    view1.unmount()
    currentRev = 81
    currentSponsorId = 'reopened'
    currentHash = 'ms-hash-0081'
    act(() => {
      receiveSponsors({
        revision: 81,
        hash: 'ms-hash-0081',
        list: [wireSponsor('reopened')],
        pinned: [],
      })
    })

    const view2 = render(<MarketSection {...sectionProps} />)
    // Synchronous useLayoutEffect applies both slots immediately on mount!
    expect(view2.container.querySelector('a[aria-label*="reopened"]')).toBeTruthy()
    expect(view2.container.querySelector('[data-sponsor-swap]')?.getAttribute('data-sponsor-swap')).toBe('idle')
    expect(getSponsorsState().applied.strip.hash).toBe('ms-hash-0081')
    view2.unmount()
  })

  it('isolates rendering throws inside RecentStrip via SponsorErrorBoundary, keeps Discover alive, and posts /dsh-market/sponsors/fault once', () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })))
    vi.stubGlobal('fetch', fetchMock)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rowRef = { current: null as HTMLDivElement | null }

    const { container } = render(
      <div>
        <SponsorErrorBoundary>
          <RecentStrip
            recentCollapsed={false}
            toggleRecentCollapsed={() => {}}
            recentRowRef={rowRef}
            recentPlugins={[{ id: 'bad-recent' }]}
            recentTile={() => { throw new Error('recent sponsor tile render boom') }}
            hideRecent={() => {}}
            t={t as never}
          />
        </SponsorErrorBoundary>
        <div data-testid="discover-catalog-alive">Main Discover grid survives</div>
      </div>,
    )

    expect(container.querySelector('[data-testid="discover-catalog-alive"]')?.textContent).toBe('Main Discover grid survives')
    expect(container.querySelector('#dshm-recently-added')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/dsh-market/sponsors/fault')
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', credentials: 'same-origin' })
    errSpy.mockRestore()
  })
})
