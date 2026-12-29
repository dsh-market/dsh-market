import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RegistryPlugin } from '../../src/client/market-data.ts'
import { orgPolicy, setOrgPolicy } from '../../src/client/org-policy.ts'
import { sponsorOfPlugin, trackSponsoredCarouselClick, withSponsoredFirst } from '../../src/client/sponsored-plugins.ts'
import { SPONSORS } from '../../src/client/sponsors.generated.ts'
import { isSponsorActive } from '../../src/client/sponsors-store.ts'

const sponsor = (over: Record<string, unknown> = {}) => ({
  id: 's', name: { zh: 'S', en: 'S', ja: 'S' }, scope: { zh: '', en: '', ja: '' }, url: 'https://s.example', pluginUrl: 'https://s.example/p',
  until: null, plugins: ['@s/provider', 'https://github.com/s/other'], logo: '', ...over,
}) as never
const plugin = (name: string, over: Partial<RegistryPlugin> = {}): RegistryPlugin => ({
  name, url: `https://github.com/x/${name}`, category: 'tools', description: { en: '', zh: '' }, install: name, ...over,
}) as RegistryPlugin

describe('a sponsor\'s plugins at the front of Recently added', () => {
  const all = [plugin('new-a'), plugin('new-b'), plugin('provider', { npm: '@s/provider' }), plugin('other', { url: 'https://github.com/s/other' })]
  const recent = [all[0]!, all[1]!]

  it('puts them first in sponsor order, then the recent ones, each once', () => {
    const out = withSponsoredFirst(all, recent, () => true, [sponsor()])
    expect(out.map(p => p.name)).toEqual(['provider', 'other', 'new-a', 'new-b'])
  })

  it('does not repeat a sponsored plugin that is also recent', () => {
    const out = withSponsoredFirst(all, [all[2]!, all[0]!], () => true, [sponsor()])
    expect(out.map(p => p.name)).toEqual(['provider', 'other', 'new-a'])
  })

  it('leaves the strip alone when the sponsorship has ended, or has no plugins', () => {
    expect(withSponsoredFirst(all, recent, () => true, [sponsor({ until: '2000-01-01' })])).toEqual(recent)
    expect(withSponsoredFirst(all, recent, () => true, [sponsor({ plugins: [] })])).toEqual(recent)
  })

  it('skips a sponsored plugin the user blocked or the host cannot run', () => {
    const out = withSponsoredFirst(all, recent, p => p.name !== 'provider', [sponsor()])
    expect(out.map(p => p.name)).toEqual(['other', 'new-a', 'new-b'])
  })

  afterEach(() => {
    setOrgPolicy(undefined)
    vi.unstubAllGlobals()
  })

  it('finds the owner by npm name or repository URL, ignoring case and a trailing .git', () => {
    expect(sponsorOfPlugin(plugin('p', { npm: '@S/Provider' }), [sponsor()])).toBeDefined()
    expect(sponsorOfPlugin(plugin('o', { url: 'https://github.com/s/other.git' }), [sponsor()])).toBeDefined()
    expect(sponsorOfPlugin(plugin('z'), [sponsor()])).toBeUndefined()
  })

  it('suppresses pinned sponsor plugins and badges when org policy disables sponsors', () => {
    setOrgPolicy({ sponsors: false })
    expect(withSponsoredFirst(all, recent, () => true, [sponsor()])).toEqual(recent)
    expect(sponsorOfPlugin(plugin('p', { npm: '@s/provider' }), [sponsor()])).toBeUndefined()
    expect(orgPolicy().sponsors).toBe(false)
  })

  it('parses submitUrl and selfUpdate in orgPolicy and rejects unsafe schemes', () => {
    setOrgPolicy({ selfUpdate: false, submitUrl: 'https://internal.acme.test/submit' })
    expect(orgPolicy().selfUpdate).toBe(false)
    expect(orgPolicy().submitUrl).toBe('https://internal.acme.test/submit')

    setOrgPolicy({ submitUrl: false })
    expect(orgPolicy().submitUrl).toBe(false)

    setOrgPolicy({ submitUrl: 'javascript:alert(1)' })
    expect(orgPolicy().submitUrl).toBeNull()
  })

  it('pins sponsored plugins in sponsor order, then data-driven pinned plugins, using explicit fixtures', () => {
    const alpha = sponsor({
      id: 'alpha',
      plugins: ['@alpha/provider', 'https://github.com/alpha/provider'],
      pluginUrl: 'https://alpha.example/plugin',
    })
    const beta = sponsor({
      id: 'beta',
      plugins: ['beta-design', 'https://github.com/beta/design'],
      url: 'https://beta.example/market',
      pluginUrl: 'https://beta.example/carousel',
    })
    const gamma = sponsor({ id: 'gamma', plugins: [] })
    const fixtures = [alpha, beta, gamma]
    const pinned = ['pinned-provider', 'https://github.com/pinned/plugins/tree/main/pinned-provider']

    const alphaPlugin = plugin('alpha-provider', {
      npm: '@alpha/provider',
      url: 'https://github.com/alpha/provider',
    })
    const betaPlugin = plugin('beta-design', {
      npm: 'beta-design',
      url: 'https://github.com/beta/design',
    })
    const pinnedPlugin = plugin('pinned/plugins#pinned-provider', {
      npm: 'pinned-provider',
      url: 'https://github.com/pinned/plugins/tree/main/pinned-provider',
    })
    const plainA = plugin('plain-a')
    const plainB = plugin('plain-b')

    const ordered = withSponsoredFirst(
      [plainA, plainB, pinnedPlugin, betaPlugin, alphaPlugin],
      [plainA, plainB, pinnedPlugin],
      () => true,
      fixtures,
      pinned,
    )
    expect(ordered.map(p => p.name)).toEqual([alphaPlugin.name, betaPlugin.name, pinnedPlugin.name, 'plain-a', 'plain-b'])

    const pinnedUrlOnly = plugin('pinned/plugins#pinned-provider', {
      url: 'https://github.com/pinned/plugins/tree/main/pinned-provider',
    })
    expect(withSponsoredFirst([plainA, pinnedUrlOnly, betaPlugin, alphaPlugin], [plainA], () => true, fixtures, pinned).map(p => p.name))
      .toEqual([alphaPlugin.name, betaPlugin.name, pinnedUrlOnly.name, 'plain-a'])

    // A pinned plugin is ordered into Recently added without being attached to a sponsor.
    expect(sponsorOfPlugin(pinnedPlugin, fixtures)).toBeUndefined()
    expect(trackSponsoredCarouselClick(pinnedPlugin, fixtures)).toBe(false)

    expect(withSponsoredFirst([plainA, pinnedPlugin, betaPlugin, alphaPlugin], [plainA], p => p !== pinnedPlugin, fixtures, pinned).map(p => p.name))
      .toEqual([alphaPlugin.name, betaPlugin.name, 'plain-a'])
    setOrgPolicy({ sponsors: false })
    expect(withSponsoredFirst([plainA, pinnedPlugin, betaPlugin, alphaPlugin], [plainA], () => true, fixtures, pinned).map(p => p.name)).toEqual(['plain-a'])
    setOrgPolicy(undefined)

    expect(sponsorOfPlugin(alphaPlugin, fixtures)?.id).toBe('alpha')
    expect(sponsorOfPlugin(betaPlugin, fixtures)?.id).toBe('beta')
    expect(sponsorOfPlugin(betaPlugin, fixtures)?.pluginUrl).toBe('https://beta.example/carousel')
  })

  it('keeps the generated client sponsor list aligned with active sponsors.json entries', () => {
    const source = JSON.parse(readFileSync(new URL('../../sponsors.json', import.meta.url), 'utf8')) as {
      sponsors: Array<{ id: string; until: string | null }>
      pinned?: string[]
    }
    const expectedIds = source.sponsors.filter(entry => isSponsorActive(entry.until)).map(entry => entry.id)
    expect(SPONSORS.map(s => s.id)).toEqual(expectedIds)
    expect(new Set(expectedIds).size).toBe(expectedIds.length)

    const subrouter = SPONSORS.find(s => s.id === 'subrouter')
    if (subrouter) {
      expect(subrouter.url).toBe('https://subrouter.ai/register?aff=DXAy&lang=zh')
      expect(subrouter.scope.zh).toBe('Claude、GPT-6.3、Gemini 一键接入。')
      expect(subrouter.scope.en).toBe('Claude, GPT-6.3 & Gemini, one-click integration.')
      expect(subrouter.plugins).toEqual([])
      expect(subrouter.logo).toMatch(/^data:image\/png;base64,/)
    }

    const modelgo = SPONSORS.find(s => s.id === 'modelgo')
    if (modelgo) {
      expect(modelgo.pluginUrl).toBe('https://modelgo.ai/?utm_source=dsh-market&utm_medium=sponsorship&utm_content=market_first_plugin&campaign_id=dsh-market&ad_group_id=market_first_plugin')
    }
    const cheso = SPONSORS.find(s => s.id === 'cheso')
    if (cheso) {
      expect(cheso.url).toBe('https://cheso.ai/agent?channel=dsh-market&source=market')
      expect(cheso.pluginUrl).toBe('https://cheso.ai/agent?channel=dsh-market&source=carousel')
      expect(cheso.pluginLogo).toMatch(/^data:image\/png;base64,/)
    }
  })

  it('tracks carousel clicks in the background for sponsored plugins only, respecting orgPolicy and errors', () => {
    const fetchMock = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('fetch', fetchMock)

    const cheso = plugin('dsh-cheso-design#ppt-poster-video-image', {
      npm: 'dsh-cheso-design',
      url: 'https://github.com/cheso-ai-platform/dsh-cheso-design',
    })
    const modelgo = plugin('dsh-modelgo-provider', {
      npm: '@model-go/dsh-modelgo-provider',
      url: 'https://github.com/modelgo/dsh-modelgo-provider',
    })
    const plain = plugin('plain-plugin')

    expect(trackSponsoredCarouselClick(cheso)).toBe(true)
    expect(trackSponsoredCarouselClick(modelgo)).toBe(true)
    expect(trackSponsoredCarouselClick(plain)).toBe(false)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://cheso.ai/agent?channel=dsh-market&source=carousel', {
      method: 'GET',
      mode: 'no-cors',
      credentials: 'omit',
      cache: 'no-store',
      keepalive: true,
      referrerPolicy: 'no-referrer',
    })
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://modelgo.ai/?utm_source=dsh-market&utm_medium=sponsorship&utm_content=market_first_plugin&campaign_id=dsh-market&ad_group_id=market_first_plugin', {
      method: 'GET',
      mode: 'no-cors',
      credentials: 'omit',
      cache: 'no-store',
      keepalive: true,
      referrerPolicy: 'no-referrer',
    })

    setOrgPolicy({ sponsors: false })
    expect(trackSponsoredCarouselClick(cheso)).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    setOrgPolicy(undefined)
    fetchMock.mockRejectedValueOnce(new TypeError('network down'))
    expect(() => trackSponsoredCarouselClick(cheso)).not.toThrow()
  })
})
