import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RegistryPlugin } from '../../src/client/market-data.ts'
import { orgPolicy, setOrgPolicy } from '../../src/client/org-policy.ts'
import { sponsorOfPlugin, trackSponsoredCarouselClick, withSponsoredFirst } from '../../src/client/sponsored-plugins.ts'
import { SPONSORS } from '../../src/client/sponsors.generated.ts'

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

  it('pins ModelGo first, Cheso second, and TokenBank third in Recently added without altering sponsors', () => {
    const modelgo = plugin('dsh-modelgo-provider', {
      npm: '@model-go/dsh-modelgo-provider',
      url: 'https://github.com/modelgo/dsh-modelgo-provider',
    })
    const cheso = plugin('dsh-cheso-design#ppt-poster-video-image', {
      npm: 'dsh-cheso-design',
      url: 'https://github.com/cheso-ai-platform/dsh-cheso-design',
    })
    const tokenbank = plugin('skillpie/dsh-plugins#dsh-tokenbank-provider', {
      npm: 'dsh-tokenbank-provider',
      url: 'https://github.com/skillpie/dsh-plugins/tree/main/dsh-tokenbank-provider',
    })
    const qqbot = plugin('dsh-qqbot')
    const tavern = plugin('dsh-tavern-v3')

    const ordered = withSponsoredFirst([qqbot, tavern, tokenbank, cheso, modelgo], [qqbot, tavern, tokenbank])
    expect(ordered.map(p => p.name)).toEqual([modelgo.name, cheso.name, tokenbank.name, 'dsh-qqbot', 'dsh-tavern-v3'])

    // Also matches by repository URL alone when npm is omitted.
    const tokenbankUrlOnly = plugin('skillpie/dsh-plugins#dsh-tokenbank-provider', {
      url: 'https://github.com/skillpie/dsh-plugins/tree/main/dsh-tokenbank-provider',
    })
    expect(withSponsoredFirst([qqbot, tokenbankUrlOnly, cheso, modelgo], [qqbot]).map(p => p.name))
      .toEqual([modelgo.name, cheso.name, tokenbankUrlOnly.name, 'dsh-qqbot'])

    // TokenBank is pinned in Recently added without being attached to ModelGo, Cheso, or any other sponsor.
    expect(sponsorOfPlugin(tokenbank)).toBeUndefined()
    expect(trackSponsoredCarouselClick(tokenbank)).toBe(false)

    // Respects orgPolicy().sponsors = false and eligible() filter.
    expect(withSponsoredFirst([qqbot, tokenbank, cheso, modelgo], [qqbot], p => p !== tokenbank).map(p => p.name))
      .toEqual([modelgo.name, cheso.name, 'dsh-qqbot'])
    setOrgPolicy({ sponsors: false })
    expect(withSponsoredFirst([qqbot, tokenbank, cheso, modelgo], [qqbot]).map(p => p.name)).toEqual(['dsh-qqbot'])
    setOrgPolicy(undefined)

    const modelgoSponsor = sponsorOfPlugin(modelgo)
    expect(modelgoSponsor?.id).toBe('modelgo')
    expect(modelgoSponsor?.pluginUrl).toBe('https://modelgo.ai/?utm_source=dsh-market&utm_medium=sponsorship&utm_content=market_first_plugin&campaign_id=dsh-market&ad_group_id=market_first_plugin')

    const chesoSponsor = sponsorOfPlugin(cheso)
    expect(chesoSponsor?.id).toBe('cheso')
    expect(chesoSponsor?.url).toBe('https://cheso.ai/agent?channel=dsh-market&source=market')
    expect(chesoSponsor?.pluginUrl).toBe('https://cheso.ai/agent?channel=dsh-market&source=carousel')
    expect(chesoSponsor?.pluginLogo).toMatch(/^data:image\/png;base64,/)

    // SubRouter sits last in the sponsor bar/popover (after HuaLongAI) and does not enter Recently added.
    expect(SPONSORS.map(s => s.id)).toEqual(['modelgo', 'qiniu', 'fenno', 'cheso', 'hualong', 'subrouter'])
    const subrouter = SPONSORS[SPONSORS.length - 1]!
    expect(subrouter.id).toBe('subrouter')
    expect(subrouter.url).toBe('https://subrouter.ai/register?aff=DXAy&lang=zh')
    expect(subrouter.scope.zh).toBe('Claude、GPT-6.3、Gemini 一键接入。')
    expect(subrouter.scope.en).toBe('Claude, GPT-6.3 & Gemini, one-click integration.')
    expect(subrouter.plugins).toEqual([])
    expect(subrouter.logo).toMatch(/^data:image\/png;base64,/)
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
