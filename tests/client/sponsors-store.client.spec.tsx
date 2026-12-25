// @vitest-environment jsdom
import { useEffect } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SponsorErrorBoundary, SponsorMark } from '../../src/client/MarketCardParts.tsx'
import type { RegistryPlugin, Translate } from '../../src/client/market-data.ts'
import { setOrgPolicy } from '../../src/client/org-policy.ts'
import {
  applySponsorSlot,
  armSponsorsApplyOnNextOpen,
  disarmSponsorsApplyOnNextOpen,
  getSponsorsState,
  isSponsorActive,
  markSponsorsReady,
  receiveSponsors,
  resetSponsorsStore,
  sponsorEndsAt,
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
  vi.unstubAllGlobals()
})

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
})
