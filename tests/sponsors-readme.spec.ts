import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { marked } from 'marked'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs build script, no types
import { isSponsorActive, linkFor, loadSponsors, readmeBlock, sponsorStripHtml } from '../scripts/sponsors.mjs'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const MAILTO = 'mailto:sponsor@dshmarket.com?subject=dsh-market%20Sponsorship'

interface SponsorFixture {
  id: string
  tier?: string
  name: { zh: string; en: string }
  url: string
  logo: string
  logoDark?: string
  readmeBox?: number
  readme?: { zh: string; en: string }
}

const renderBlock = readmeBlock as (list: SponsorFixture[], lang: 'en' | 'zh') => string

const titleSponsor: SponsorFixture = {
  id: 'acme',
  tier: 'title',
  name: { en: 'Acme AI', zh: 'Acme 智算' },
  url: 'https://acme.example/?utm_content=placeholder',
  logo: 'assets/partners/acme.svg',
  readme: {
    en: 'Thanks to <strong>Acme AI</strong>! <a href="{url}">Try it</a>',
    zh: '感谢 <strong>Acme 智算</strong>！<a href="{url}">立即体验</a>',
  },
}

const wallSponsor: SponsorFixture = {
  id: 'beta',
  tier: 'gold',
  name: { en: 'Beta Labs', zh: 'Beta 实验室' },
  url: 'https://beta.example/?utm_content=placeholder',
  logo: 'assets/partners/beta.png',
}

describe('readmeBlock (scripts/sponsors.mjs)', () => {
  it('returns an empty string when there are no active sponsors', () => {
    expect(renderBlock([], 'en')).toBe('')
    expect(renderBlock([], 'zh')).toBe('')
  })

  it('renders English sponsor section with mailto blockquote and expanded collapsible table', () => {
    const md = renderBlock([titleSponsor], 'en')
    expect(md).toContain('## Sponsors\n\n')
    expect(md).toContain(`> [Want to appear here?](${MAILTO})\n\n`)
    expect(md).toContain('<details open>\n<summary>Click to collapse</summary>\n\n<table>\n')
    expect(md).toContain('</table>\n\n</details>\n')
    expect(md).toContain('https://acme.example/?utm_content=readme')

    const html = marked.parse(md) as string
    expect(html).toContain(`<blockquote>\n<p><a href="${MAILTO}">Want to appear here?</a></p>\n</blockquote>`)
    expect(html).toContain('<details open>\n<summary>Click to collapse</summary>')
    expect(html).toContain('<table>')
    expect(html).toContain('</details>')
  })

  it('renders Chinese sponsor section with mailto blockquote and expanded collapsible table', () => {
    const md = renderBlock([titleSponsor], 'zh')
    expect(md).toContain('## 赞助商\n\n')
    expect(md).toContain(`> [想出现在这里？](${MAILTO})\n\n`)
    expect(md).toContain('<details open>\n<summary>点击折叠</summary>\n\n<table>\n')
    expect(md).toContain('</table>\n\n</details>\n')
  })

  it('keeps clean spacing inside <details open> for logo-wall and mixed tiers', () => {
    const wallOnly = renderBlock([wallSponsor], 'en')
    expect(wallOnly).toContain('<summary>Click to collapse</summary>\n\n<p align="center">\n')
    expect(wallOnly).toContain('</p>\n\n</details>\n')

    const mixed = renderBlock([titleSponsor, wallSponsor], 'en')
    expect(mixed).toContain('</table>\n\n<p align="center">\n')
    expect(mixed).toContain('</p>\n\n</details>\n')
  })
})

describe('README sponsor sections', () => {
  const cases: Array<{
    file: string
    heading: string
    cta: string
    summary: string
    removedHeading: string
  }> = [
    {
      file: 'README.md',
      heading: '## Sponsors',
      cta: `[Want to appear here?](${MAILTO})`,
      summary: '<summary>Click to collapse</summary>',
      removedHeading: '## Business inquiries',
    },
    {
      file: 'README.zh.md',
      heading: '## 赞助商',
      cta: `[想出现在这里？](${MAILTO})`,
      summary: '<summary>点击折叠</summary>',
      removedHeading: '## 商务合作',
    },
  ]

  for (const c of cases) {
    it(`${c.file} has the collapsible sponsor section with mailto CTA and no bottom commercial section`, () => {
      const text = fs.readFileSync(path.join(ROOT, c.file), 'utf8')
      const match = text.match(/<!-- sponsors:start -->\n([\s\S]*?)<!-- sponsors:end -->/)
      expect(match, `${c.file} should contain sponsors markers`).not.toBeNull()

      const block = match![1]!
      expect(block).toContain(`${c.heading}\n\n> ${c.cta}\n\n<details open>\n${c.summary}\n\n<table>\n`)
      expect(block).toContain('</table>\n\n</details>\n')
      expect(text).not.toContain(c.removedHeading)
    })
  }

  it('keeps README sponsor blocks in sync with sponsors.json and checks listed sponsor copy', () => {
    const sponsors = loadSponsors() as Array<{ id: string; urls?: Record<string, string>; plugins?: string[] }>
    // Derive the expected order from sponsors.json so adding or removing a
    // sponsor does not require updating a hardcoded id list here.
    const source = JSON.parse(fs.readFileSync(path.join(ROOT, 'sponsors.json'), 'utf8')) as {
      sponsors: Array<{ id: string; until: string | null }>
    }
    const expectedIds = source.sponsors
      .filter(entry => isSponsorActive(entry.until))
      .map(entry => entry.id)
    expect(sponsors.map(s => s.id)).toEqual(expectedIds)
    expect(new Set(expectedIds).size).toBe(expectedIds.length)

    for (const [file, lang] of [['README.md', 'en'], ['README.zh.md', 'zh']] as const) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
      const match = text.match(/<!-- sponsors:start -->\n([\s\S]*?)<!-- sponsors:end -->/)
      expect(match, file + ' should contain sponsors markers').not.toBeNull()
      expect(match![1], file + ' sponsor block should match sponsors.json').toBe(renderBlock(sponsors as SponsorFixture[], lang))
    }

    const cheso = sponsors.find(s => s.id === 'cheso')
    const subrouter = sponsors.find(s => s.id === 'subrouter')
    const enReadme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
    const zhReadme = fs.readFileSync(path.join(ROOT, 'README.zh.md'), 'utf8')
    const strip = sponsorStripHtml(sponsors, 'en') as string
    const stripZh = sponsorStripHtml(sponsors, 'zh') as string

    if (cheso) {
      expect(linkFor(cheso, 'readme')).toBe('https://cheso.ai/agent?channel=dsh-market&source=github-readme')
      expect(linkFor(cheso, 'site')).toBe('https://cheso.ai/agent?channel=dsh-market&source=website')
      expect(linkFor(cheso, 'market')).toBe('https://cheso.ai/agent?channel=dsh-market&source=market')
      expect(linkFor(cheso, 'plugin')).toBe('https://cheso.ai/agent?channel=dsh-market&source=carousel')
      expect(enReadme).toContain('srcset="assets/partners/cheso-dark.png"')
      expect(enReadme).toContain('New users get 2,000 free AI credits and 90% OFF their first month!')
      expect(zhReadme).toContain('新用户注册即可免费领取 2,000 AI 积分，首月订阅享 90% OFF！')
      if (enReadme.includes('Fenno.ai')) expect(enReadme.indexOf('Cheso')).toBeGreaterThan(enReadme.indexOf('Fenno.ai'))
      if (enReadme.includes('HuaLongAI')) expect(enReadme.indexOf('Cheso')).toBeLessThan(enReadme.indexOf('HuaLongAI'))
      expect(strip).toContain('href="https://cheso.ai/agent?channel=dsh-market&source=website"')
      expect(strip).toContain('src="assets/cheso.png"')
    }

    if (subrouter) {
      const subrouterUrl = 'https://subrouter.ai/register?aff=DXAy&lang=zh'
      expect(linkFor(subrouter, 'readme')).toBe(subrouterUrl)
      expect(linkFor(subrouter, 'site')).toBe(subrouterUrl)
      expect(linkFor(subrouter, 'market')).toBe(subrouterUrl)
      expect(subrouter.plugins ?? []).toEqual([])

      expect(enReadme).toContain(`<a href="${subrouterUrl}"><img src="assets/partners/subrouter.png" alt="SubRouter" width="150"></a>`)
      expect(enReadme).toContain(`<td>Special thanks to SubRouter: new users receive one million tokens for signing up. With a single API key, you can call hundreds of models—including Claude, GPT-6.3 Astra, Gemini, DeepSeek, and Grok—at great prices, with no expiration on your balance. Tools such as Claude Code, Cursor, and DeepSeek Harness can be integrated with one click, freeing up more time for creation.<br><a href="${subrouterUrl}">${subrouterUrl}</a></td>`)
      if (enReadme.includes('HuaLongAI')) expect(enReadme.indexOf('SubRouter')).toBeGreaterThan(enReadme.indexOf('HuaLongAI'))

      expect(zhReadme).toContain(`<a href="${subrouterUrl}"><img src="assets/partners/subrouter.png" alt="SubRouter" width="150"></a>`)
      expect(zhReadme).toContain(`<td>特别感谢 SubRouter，新用户注册就赠送百万 Token。Claude、GPT-6.3 Astra、Gemini、DeepSeek、Grok 等几百个模型，一个密钥任意调用，价格优惠、余额不过期。Claude Code、Cursor、DeepSeek Harness 等工具一键接入，把更多时间留给创造。<br><a href="${subrouterUrl}">${subrouterUrl}</a></td>`)
      if (zhReadme.includes('华龙算力')) expect(zhReadme.indexOf('SubRouter')).toBeGreaterThan(zhReadme.indexOf('华龙算力'))

      expect(strip).toContain(`href="${subrouterUrl}"`)
      expect(strip).toContain('src="assets/subrouter.png"')
      expect(strip).toContain('title="SubRouter · Claude, GPT-6.3 &amp; Gemini, one-click integration."')
      if (strip.includes('assets/hualong.png')) expect(strip.indexOf('assets/subrouter.png')).toBeGreaterThan(strip.indexOf('assets/hualong.png'))
      expect(stripZh).toContain('title="SubRouter · Claude、GPT-6.3、Gemini 一键接入。"')
    }
  })
})
