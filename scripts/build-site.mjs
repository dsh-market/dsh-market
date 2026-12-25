#!/usr/bin/env node
/**
 * Build dshmarket.com from the published catalog.
 *
 * Data comes from awesome-dsh-plugin, which is the list's home and stays that
 * way: `data/registry-snapshot.json` is its /plugins.json, and
 * `data/readmes-snapshot.json` is its /readmes.json. Both are refreshed by
 * `npm run snapshot`. Nothing here re-probes GitHub — one probe, one copy of
 * the truth, no drift between the two sites.
 *
 * Output is docs/, which is generated in full and git-ignored: a from-scratch
 * build on an empty docs/ produces the complete site.
 *
 * Usage: node scripts/build-site.mjs
 */
import fs from 'node:fs'
import { loadSponsors, sponsorStripHtml } from './sponsors.mjs'
import { getSponsorPublicKeys, hasRealSponsorPublicKeys } from '../src/sponsors-keys.ts'
import { validateSponsorsPayload, verifySignedSponsorsPayload } from '../src/sponsors-verify.ts'
const sponsors = loadSponsors()
import path from 'node:path'
import LOCALES from '../site/locales.mjs'
import { FEATURED_GUIDE_SLUGS, GUIDES, PAGE_UPDATED, UI, CAP_NAMES, guideBody, reportBody } from './site-content.mjs'
import { GUIDE_FAQS, faqJsonLd, faqSectionHtml, hostCompatTableHtml, shareBarHtml } from './site-geo.mjs'
import { CAT_UI, MIN_PER_CATEGORY, categoryBody, categoryItemListLd } from './site-category.mjs'
import { TESTED_UI, loadTested, testedBody } from './site-tested.mjs'

const ORIGIN = 'https://dshmarket.com'
const CATALOG = 'https://awesome-dsh-plugin.com'
const REGISTRY_FILE = 'data/registry-snapshot.json'
const OUT = 'docs'

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const ldSafe = (s) => s.replaceAll('<', '\\u003c')

// ── advertising ─────────────────────────────────────────────────────────────
// Auto Ads are intentionally disabled site-wide while AdSense review prep is
// underway. Do not re-enable until scheduled by the AdSense review owner.
const adHead = () => ''
const AD_HEAD_TOKEN = '__AD_HEAD__\n'

if (!fs.existsSync(REGISTRY_FILE)) {
  console.error(`${REGISTRY_FILE} is missing — run \`npm run snapshot\` first`)
  process.exit(1)
}
const registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'))
const plugins = registry.plugins ?? []
if (!plugins.length) {
  console.error(`${REGISTRY_FILE} lists no plugins — refusing to build an empty site`)
  process.exit(1)
}
// Category order and names come from the registry too, so a category added
// upstream appears here without a code change on this side.
const CATS = Object.keys(registry.categories ?? {})
const catName = (id, loc) => registry.categories?.[id]?.[loc.code] ?? id

// Slug matches awesome-dsh-plugin's, derived from the same repo path. Keeping
// them identical means /p/<slug>/ on either host is the same plugin — which is
// what makes a cross-domain canonical (or, later, a redirect) a pure host swap
// with nothing to map.
function slugOf(p) {
  const repoPath = p.url.replace('https://github.com/', '')
  const repo = repoPath.split('/').slice(0, 2).join('/')
  const sub = repoPath.includes('/tree/') ? repoPath.split('/tree/')[1].replace(/^[^/]+\//, '') : null
  return sub ? `${repo}--${sub.replaceAll('/', '-')}` : repo
}
for (const p of plugins) {
  p.slug = slugOf(p)
  p.displayName = p.owner ? `${p.owner}/${p.name}` : p.name
}

fs.mkdirSync(OUT, { recursive: true })
for (const f of fs.readdirSync('site/assets')) {
  fs.mkdirSync(`${OUT}/assets`, { recursive: true })
  fs.copyFileSync(`site/assets/${f}`, `${OUT}/assets/${f}`)
}
for (const f of ['CNAME', 'robots.txt', 'ads.txt']) fs.copyFileSync(`site/${f}`, `${OUT}/${f}`)

// A plugin's screenshots come from the catalog, and an <img> is a request the
// visitor's browser makes to a host we do not control. Same allowlist the
// catalog site uses: GitHub's own hosting, which these pages already rely on.
const IMG_HOSTS = new Set([
  'raw.githubusercontent.com',
  'user-images.githubusercontent.com',
  'camo.githubusercontent.com',
  'github.com',
])
const imgAllowed = (href) => {
  if (/^data:/i.test(href)) return true
  try { return IMG_HOSTS.has(new URL(href).hostname) } catch { return false }
}

// ── shared page furniture ───────────────────────────────────────────────────
const applyStrings = (page, loc) => {
  for (const [k, v] of Object.entries(loc.strings)) page = page.replaceAll(`__T_${k}__`, () => v)
  return page
}
const localeLinks = (loc, pathFor) => LOCALES.filter((l) => l.code !== loc.code)
  .map((l) => `<a href="${pathFor(l)}" hreflang="${l.code}" rel="alternate">${l.label}</a>`).join('\n  ')
const hreflangs = (pathFor) => [
  ...LOCALES.map((l) => `<link rel="alternate" hreflang="${l.code}" href="${ORIGIN}${pathFor(l)}">`),
  `<link rel="alternate" hreflang="x-default" href="${ORIGIN}${pathFor(LOCALES[0])}">`,
].join('\n')
const write = (urlPath, html) => {
  const dir = path.join(OUT, urlPath.replace(/^\//, '').replace(/\/$/, ''))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'index.html'), html)
}

// Plugin pages live on the catalog site; every link from this site goes there.
const pluginPath = (loc, slug) => `${CATALOG}${loc.urlPath}p/${slug}/`

// Original-content pages (guides, ecosystem report): see scripts/site-content.mjs.
const guidesPath = (loc) => `${loc.urlPath}guides/`
const guidePath = (loc, slug) => `${loc.urlPath}guides/${slug}/`
const reportPath = (loc) => `${loc.urlPath}report/`
const testedPath = (loc) => `${loc.urlPath}tested/`
const TESTED = loadTested()
const categoryPath = (loc, id) => `${loc.urlPath}categories/${id}/`
const CATEGORY_IDS = Object.keys(registry.categories ?? {}).filter((id) => plugins.filter((p) => p.category === id).length >= MIN_PER_CATEGORY)
const CATEGORY_ID_SET = new Set(CATEGORY_IDS)
// All category pages stay live (200 OK) for visitors with noindex, follow and
// no ad script so the sitemap stays focused on original editorial guides, data
// reports, and policy pages rather than templated outbound-link tables.
const INDEXED_CATEGORY_IDS = new Set()

// ── landing-page catalog ────────────────────────────────────────────────────
// Curated preview of the catalog alongside our original guides and reports,
// keeping outbound card links balanced while /browse/ stays available as the
// complete flat index.
const POPULAR_N = 12
const SHOTS_N = 6
const FRESH_N = 12
// Our own listing tops the download chart. Ranking ourselves first on our own
// site reads as self-promotion rather than data, so it sits out both grids.
const SELF_URL = 'https://github.com/dsh-market/dsh-market'

const num = (n) => new Intl.NumberFormat('en-US').format(n)
const descOf = (p, loc) => esc(p.description?.[loc.code] ?? p.description?.en ?? '')

const metaRow = (p, loc) => {
  const bits = []
  if (p.stars) bits.push(`<span>★ ${num(p.stars)}</span>`)
  if (p.downloads) bits.push(`<span>${num(p.downloads)}${esc(loc.strings.HOME_WEEK)}</span>`)
  bits.push(`<span class="pc">${esc(catName(p.category, loc))}</span>`)
  return `<div class="pmeta">${bits.join('')}</div>`
}

const textCard = (p, loc) =>
  `    <li class="pcard"><a class="pname" href="${pluginPath(loc, p.slug)}"><span class="owner">${esc(p.owner)}/</span>${esc(p.name)}</a><p>${descOf(p, loc)}</p>${metaRow(p, loc)}</li>`

// Screenshots are third-party URLs from the catalog, so they go through the
// same allowlist the README images do. aspect-ratio reserves the box before
// the image lands, which is why these cards carry no width/height: the source
// dimensions are unknown and vary per plugin.
const shotCard = (p, loc) => {
  const src = (p.screenshots ?? []).find(imgAllowed)
  return `    <li class="scard"><a href="${pluginPath(loc, p.slug)}"><span class="shot"><img src="${esc(src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"></span><span class="pname"><span class="owner">${esc(p.owner)}/</span>${esc(p.name)}</span></a><p>${descOf(p, loc)}</p>${metaRow(p, loc)}</li>`
}

const homeSection = (id, title, lead, cls, cards) => `<section class="hs" id="${id}">
  <h2>${esc(title)}</h2>
  <p class="lead">${esc(lead)}</p>
  <ul class="${cls}">
${cards.join('\n')}
  </ul>
</section>`

function homeCatalog(loc) {
  const s = loc.strings
  const counts = CATS
    .map((id) => ({ id, name: catName(id, loc), n: plugins.filter((p) => p.category === id).length }))
    .filter((c) => c.n)

  const popular = plugins
    .filter((p) => p.downloads && p.url !== SELF_URL)
    .sort((a, b) => b.downloads - a.downloads)
    .slice(0, POPULAR_N)
  const shots = plugins
    .filter((p) => p.url !== SELF_URL && (p.screenshots ?? []).some(imgAllowed))
    .sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0))
    .slice(0, SHOTS_N)
  const fresh = [...plugins]
    .sort((a, b) => String(b.added ?? '').localeCompare(String(a.added ?? '')))
    .slice(0, FRESH_N)

  const out = []
  // Focused "Common questions & guides" section directly after the hero,
  // linking straight to /tested/, /report/, and the 6 core guides ahead of
  // category filters and outbound catalog cards.
  const ui = UI[loc.code]
  const guideBySlug = new Map(GUIDES.map((g) => [g.slug, g]))
  const featuredGuides = FEATURED_GUIDE_SLUGS.map((slug) => guideBySlug.get(slug)).filter(Boolean)
  const guideCards = [
    ...(TESTED ? [`    <li class="pcard"><a class="pname" href="${testedPath(loc)}">${esc(TESTED_UI[loc.code].h1)}</a><p>${esc(TESTED_UI[loc.code].desc)}</p></li>`] : []),
    `    <li class="pcard"><a class="pname" href="${reportPath(loc)}">${esc(ui.reportTitle.replace(/ — dsh-market$/, ''))}</a><p>${esc(ui.reportDesc)}</p></li>`,
    ...featuredGuides.map((g) => `    <li class="pcard"><a class="pname" href="${guidePath(loc, g.slug)}">${esc(g[loc.code].title)}</a><p>${esc(g[loc.code].desc)}</p></li>`),
  ]
  out.push(`${homeSection('guides', ui.homeGuidesHeading, ui.guidesLede, 'cards', guideCards)}
<p class="allmore"><a href="${guidesPath(loc)}">${esc(ui.homeGuidesAll.replace('{N}', String(GUIDES.length)))}</a></p>`)
  out.push(`<nav class="cats" aria-label="${esc(s.HOME_CATS)}">${counts
    .map((c) => `<a href="${CATEGORY_ID_SET.has(c.id) ? categoryPath(loc, c.id) : `${loc.browsePath}#${c.id}`}">${esc(c.name)}<small>${c.n}</small></a>`)
    .join('')}</nav>`)
  // Every section is conditional on having rows. `downloads` and `screenshots`
  // are newer catalog fields, and a snapshot that predates either one (or a
  // catalog that stops publishing them) should drop the section rather than
  // render a heading over an empty list.
  if (popular.length) out.push(homeSection('popular', s.HOME_POPULAR, s.HOME_POPULAR_LEAD, 'cards', popular.map((p) => textCard(p, loc))))
  // A gallery only looks like one when every card has an image; 228 of 1,733
  // plugins ship screenshots, so this is its own section rather than a ragged
  // mix inside the grid above.
  if (shots.length) out.push(homeSection('shots', s.HOME_SHOTS, s.HOME_SHOTS_LEAD, 'shots', shots.map((p) => shotCard(p, loc))))
  if (fresh.length) out.push(homeSection('fresh', s.HOME_NEW, s.HOME_NEW_LEAD, 'cards', fresh.map((p) => textCard(p, loc))))
  out.push(`<p class="allmore"><a href="${loc.browsePath}">${esc(s.HOME_ALL.replace('{N}', num(plugins.length)))}</a></p>`)
  return out.join('\n')
}

const homeCss = () => `<style>
/* The base sheet only clears underlines on header/footer links, so every new
   link here has to opt out explicitly. */
.cats a,.pcard a,.scard a,.allmore a{text-decoration:none;color:inherit}
.cats{display:flex;flex-wrap:wrap;gap:.4rem;margin:.6rem 0 0}
.cats a{display:inline-flex;align-items:baseline;gap:.35rem;font-size:.82rem;color:var(--ink2);background:var(--card);border:1px solid var(--line);border-radius:999px;padding:.3rem .8rem}
.cats a:hover{border-color:var(--accent);color:var(--accent)}
.cats small{color:var(--ink3);font-size:.72rem}
.hs{margin-top:2.4rem}
.hs h2{font-size:1.15rem;margin:0}
.hs .lead{color:var(--ink2);font-size:.88rem;margin:.25rem 0 1rem}
ul.cards,ul.shots{list-style:none;padding:0;margin:0;display:grid;gap:.85rem}
ul.cards{grid-template-columns:repeat(auto-fill,minmax(17rem,1fr))}
ul.shots{grid-template-columns:repeat(auto-fill,minmax(20rem,1fr))}
.pcard,.scard{background:var(--card);border:1px solid var(--line);border-radius:10px}
.pcard{padding:.85rem .95rem}
.scard{overflow:hidden}
.pname{font-weight:650;font-size:.92rem}
.pcard a.pname:hover,.scard a:hover .pname{color:var(--accent)}
.owner{color:var(--ink3);font-weight:400}
.pcard p,.scard p{color:var(--ink2);font-size:.84rem;line-height:1.45}
.pcard p{margin:.35rem 0 .5rem}
.scard .shot{display:block;aspect-ratio:16/9;background:var(--bg);overflow:hidden}
.scard .shot img{width:100%;height:100%;object-fit:cover;display:block}
.scard .pname{display:block;padding:.7rem .95rem 0}
.scard p{margin:.3rem 0 .5rem;padding:0 .95rem}
.pmeta{display:flex;flex-wrap:wrap;gap:.5rem;font-size:.75rem;color:var(--ink3)}
.scard .pmeta{padding:0 .95rem .85rem}
.pmeta .pc{color:var(--accent)}
.allmore{margin-top:1.6rem;font-weight:600}
.allmore a{color:var(--accent)}
</style>`

// ── landing + privacy pages (hand-written, copied with the count synced) ────
for (const loc of LOCALES) {
  for (const [src, urlPath] of [[loc.index, loc.urlPath], [loc.privacy, loc.privacyPath]]) {
    if (!fs.existsSync(src)) { console.error(`${src} is missing`); process.exit(1) }
    // The privacy page carries no catalog and no ad — it is the page that
    // describes what the other pages load, so it stays plain. Resolving the
    // tokens to '' there (rather than leaving them unhandled) means a token
    // pasted into it by mistake renders as nothing instead of an ad.
    const landing = src === loc.index
    let page = fs.readFileSync(src, 'utf8')
      .replaceAll('__COUNT__', () => String(plugins.length))
      .replaceAll('__BROWSE__', () => loc.browsePath)
      .replaceAll('__HOME_CSS__', () => (landing ? homeCss() : ''))
      .replaceAll('__HOME_CATALOG__', () => (landing ? homeCatalog(loc) : ''))
      .replaceAll('__SPONSORS__', () => (landing ? sponsorStripHtml(sponsors, loc.index.includes('.zh.') ? 'zh' : 'en') : ''))
      .replaceAll(AD_HEAD_TOKEN, () => (landing ? adHead() : ''))
    page = applyStrings(page, loc)
    if (urlPath === '/') fs.writeFileSync(`${OUT}/index.html`, page)
    else write(urlPath, page)
  }
}

// ── install page ────────────────────────────────────────────────────────────
// Instructions, not a second catalog: the plugin pages carry each plugin, and
// this page answers the one question they cannot — what to do with the command
// they show, and what the four common failures mean. The body is per-locale
// HTML, the way index and privacy are.
for (const loc of LOCALES) {
  if (!fs.existsSync(loc.install)) { console.error(`${loc.install} is missing`); process.exit(1) }
  const ui = UI[loc.code]
  const url = ORIGIN + loc.installPath
  let page = fs.readFileSync(loc.install, 'utf8')
    .replaceAll('__URL__', () => url)
    .replaceAll('__HREFLANGS__', () => hreflangs((l) => l.installPath))
    .replaceAll('__BROWSE__', () => loc.browsePath)
    .replaceAll('__GUIDES__', () => guidesPath(loc))
    .replaceAll('__REPORT__', () => reportPath(loc))
    .replaceAll('__NAV_GUIDES__', () => esc(ui.navGuides))
    .replaceAll('__NAV_REPORT__', () => esc(ui.navReport))
    .replaceAll('__HOME__', () => loc.urlPath)
    .replaceAll('__ABOUT__', () => loc.aboutPath)
    .replaceAll('__CONTACT__', () => loc.contactPath)
    .replaceAll('__TERMS__', () => loc.termsPath)
    .replaceAll('__PRIVACY__', () => loc.privacyPath)
    .replaceAll('__LOCALE_LINKS__', () => localeLinks(loc, (l) => l.installPath))
    .replaceAll(AD_HEAD_TOKEN, () => adHead())
  write(loc.installPath, applyStrings(page, loc))
}

// ── browse index ────────────────────────────────────────────────────────────
for (const loc of LOCALES) {
  const byCat = CATS.map((id) => ({
    id,
    name: catName(id, loc),
    items: plugins.filter((p) => p.category === id).sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1)),
  })).filter((c) => c.items.length)

  const jump = byCat.map((c) => `<a href="#${c.id}">${esc(c.name)}<small>${c.items.length}</small></a>`).join('\n    ')
  const sections = byCat.map((c) => `<section class="cat" id="${c.id}">
  <h2>${esc(c.name)}<small>${c.items.length}</small></h2>
  <ul class="list">
${c.items.map((p) => `    <li><a href="${pluginPath(loc, p.slug)}"><span class="owner">${esc(p.owner)}/</span>${esc(p.name)}</a></li>`).join('\n')}
  </ul>
</section>`).join('\n')

  let page = fs.readFileSync('site/browse-template.html', 'utf8')
    .replaceAll('__LANG__', () => loc.htmlLang)
    .replaceAll('__TITLE__', () => esc(loc.BROWSE_TITLE.replaceAll('{N}', plugins.length)))
    .replaceAll('__DESC__', () => esc(loc.BROWSE_DESC.replaceAll('{N}', plugins.length)))
    .replaceAll('__URL__', () => ORIGIN + loc.browsePath)
    .replaceAll('__HREFLANGS__', () => hreflangs((l) => l.browsePath))
    .replaceAll('__OG_IMAGE__', () => `${ORIGIN}/assets/demo-${loc.code}.png`)
    .replaceAll('__HOME__', () => loc.urlPath)
    .replaceAll('__INSTALL__', () => loc.installPath)
    .replaceAll('__ABOUT__', () => loc.aboutPath)
    .replaceAll('__CONTACT__', () => loc.contactPath)
    .replaceAll('__TERMS__', () => loc.termsPath)
    .replaceAll('__PRIVACY__', () => loc.privacyPath)
    .replaceAll('__LOCALE_LINKS__', () => localeLinks(loc, (l) => l.browsePath))
    .replaceAll('__JUMP__', () => jump)
    .replaceAll('__SECTIONS__', () => sections)
  write(loc.browsePath, applyStrings(page, loc))
}

// ── guides and the ecosystem report ─────────────────────────────────────────
// The original-content pages (see scripts/site-content.mjs). Guides are
// hand-written per locale; the report is computed from the catalog snapshot.

function articlePage(loc, { title, desc, urlPath, pathFor, body, type = 'Article', extraLd = [], noindex = false, ads = true, dateModified = null }) {
  const ui = UI[loc.code]
  const url = ORIGIN + urlPath
  const resolved = body
    .replaceAll('__HOME__', () => loc.urlPath)
    .replaceAll('__GUIDES__', () => guidesPath(loc))
    .replaceAll('__REPORT__', () => reportPath(loc))
    .replaceAll('__TESTED__', () => testedPath(loc))
    .replaceAll('__ABOUT__', () => loc.aboutPath)
    .replaceAll('__CONTACT__', () => loc.contactPath)
    .replaceAll('__TERMS__', () => loc.termsPath)
    .replaceAll('__PRIVACY__', () => loc.privacyPath)
    .replace(/__GUIDE_([a-z-]+)__/g, (_, slug) => guidePath(loc, slug))
  const mainLd = {
    '@context': 'https://schema.org', '@type': type, headline: title, description: desc,
    inLanguage: loc.htmlLang, url, mainEntityOfPage: url,
    ...(dateModified ? { dateModified } : {}),
    publisher: { '@type': 'Organization', name: 'dsh-market', url: ORIGIN },
  }
  const ld = ldSafe(JSON.stringify(extraLd.length ? [mainLd, ...extraLd] : mainLd))
  const page = fs.readFileSync('site/page-template.html', 'utf8')
    .replaceAll('__LANG__', () => loc.htmlLang)
    .replaceAll('__TITLE__', () => esc(title))
    .replaceAll('__DESC__', () => esc(desc))
    .replaceAll('__URL__', () => url)
    .replaceAll('__ROBOTS__\n', () => (noindex ? '<meta name="robots" content="noindex, follow">\n' : ''))
    .replaceAll('__HREFLANGS__', () => hreflangs(pathFor))
    .replaceAll('__OG_IMAGE__', () => `${ORIGIN}/assets/demo-${loc.code}.png`)
    .replaceAll('__LD__', () => ld)
    .replaceAll('__HOME__', () => loc.urlPath)
    .replaceAll('__BROWSE__', () => loc.browsePath)
    .replaceAll('__INSTALL__', () => loc.installPath)
    .replaceAll('__GUIDES__', () => guidesPath(loc))
    .replaceAll('__REPORT__', () => reportPath(loc))
    .replaceAll('__TESTED__', () => testedPath(loc))
    .replaceAll('__NAV_GUIDES__', () => esc(ui.navGuides))
    .replaceAll('__NAV_REPORT__', () => esc(ui.navReport))
    .replaceAll('__ABOUT__', () => loc.aboutPath)
    .replaceAll('__CONTACT__', () => loc.contactPath)
    .replaceAll('__TERMS__', () => loc.termsPath)
    .replaceAll('__PRIVACY__', () => loc.privacyPath)
    .replaceAll('__LOCALE_LINKS__', () => localeLinks(loc, pathFor))
    .replaceAll(AD_HEAD_TOKEN, () => (ads && !noindex ? adHead() : ''))
    .replaceAll('__BODY__', () => resolved)
  write(urlPath, applyStrings(page, loc))
}

const guideBySlug = new Map(GUIDES.map((g) => [g.slug, g]))
const guidesIndexUpdated = GUIDES.reduce((max, g) => (g.updated > max ? g.updated : max), '2026-11-01')
const testedUpdated = TESTED?.testedAt ?? PAGE_UPDATED.report

function relatedGuidesHtml(loc, guide) {
  const ui = UI[loc.code]
  const items = (guide.related ?? []).map((slug) => guideBySlug.get(slug)).filter(Boolean)
  if (!items.length) return ''
  const cards = items.map((r) => `<li><a href="${guidePath(loc, r.slug)}">${esc(r[loc.code].title)}</a><p>${esc(r[loc.code].desc)}</p></li>`).join('\n')
  return `\n<section class="related-guides"><h2>${esc(ui.relatedHeading)}</h2><ul class="cards">\n${cards}\n</ul><p><a href="${guidesPath(loc)}">${esc(ui.relatedAll)}</a></p></section>`
}

for (const loc of LOCALES) {
  const ui = UI[loc.code]
  const cards = GUIDES.map((g) => `<li><a href="${guidePath(loc, g.slug)}">${esc(g[loc.code].title)}</a><p>${esc(g[loc.code].desc)}</p></li>`).join('\n')
  const extras = [
    ...(TESTED ? [`<li><a href="${testedPath(loc)}">${esc(TESTED_UI[loc.code].h1)}</a><p>${esc(TESTED_UI[loc.code].desc)}</p></li>`] : []),
    `<li><a href="${reportPath(loc)}">${esc(ui.reportTitle.replace(/ — dsh-market$/, ''))}</a><p>${esc(ui.reportDesc)}</p></li>`,
  ].join('\n')
  articlePage(loc, {
    title: ui.guidesTitle, desc: ui.guidesDesc, urlPath: guidesPath(loc), pathFor: guidesPath, type: 'CollectionPage',
    dateModified: guidesIndexUpdated,
    body: `<h1>${esc(ui.guidesH1)}</h1><p class="lede">${esc(ui.guidesLede)}</p><ul class="cards">\n${cards}\n</ul><h2>${esc(ui.guidesExtrasHeading)}</h2><ul class="cards">\n${extras}\n</ul>`,
  })
  for (const g of GUIDES) {
    const gUrl = ORIGIN + guidePath(loc, g.slug)
    const faqs = GUIDE_FAQS[g.slug]?.[loc.code] ?? []
    const faqLd = faqJsonLd(faqs)
    const compatHtml = g.slug === 'desktop-vs-web' ? hostCompatTableHtml(loc, esc) : ''
    const body = guideBody(g.slug, loc)
      + compatHtml
      + faqSectionHtml(loc, faqs, esc)
      + relatedGuidesHtml(loc, g)
      + shareBarHtml(loc, gUrl, 'Copy shareable guide link', '复制本指南分享链接', esc)
    articlePage(loc, {
      title: `${g[loc.code].title} — dsh-market`, desc: g[loc.code].desc,
      urlPath: guidePath(loc, g.slug), pathFor: (l) => guidePath(l, g.slug), body,
      dateModified: g.updated,
      extraLd: [
        {
          '@context': 'https://schema.org',
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: ui.home, item: `${ORIGIN}${loc.urlPath}` },
            { '@type': 'ListItem', position: 2, name: ui.navGuides, item: `${ORIGIN}${guidesPath(loc)}` },
            { '@type': 'ListItem', position: 3, name: g[loc.code].title, item: gUrl },
          ],
        },
        ...(faqLd ? [faqLd] : []),
      ],
    })
  }
  const rUrl = ORIGIN + reportPath(loc)
  articlePage(loc, {
    title: ui.reportTitle, desc: ui.reportDesc, urlPath: reportPath(loc), pathFor: reportPath,
    dateModified: PAGE_UPDATED.report,
    body: reportBody(loc, { plugins, registry, catName, esc, pluginPath, catalog: CATALOG, categoryPath })
      + hostCompatTableHtml(loc, esc)
      + shareBarHtml(loc, rUrl, 'Copy shareable report link', '复制生态报告分享链接', esc),
  })
  if (!fs.existsSync(loc.about)) { console.error(`${loc.about} is missing`); process.exit(1) }
  articlePage(loc, {
    title: ui.aboutTitle, desc: ui.aboutDesc, urlPath: loc.aboutPath, pathFor: (l) => l.aboutPath,
    type: 'AboutPage',
    ads: false,
    dateModified: PAGE_UPDATED.about,
    body: fs.readFileSync(loc.about, 'utf8'),
  })
  if (!fs.existsSync(loc.contact)) { console.error(`${loc.contact} is missing`); process.exit(1) }
  articlePage(loc, {
    title: ui.contactTitle, desc: ui.contactDesc, urlPath: loc.contactPath, pathFor: (l) => l.contactPath,
    type: 'ContactPage',
    ads: false,
    dateModified: PAGE_UPDATED.contact,
    body: fs.readFileSync(loc.contact, 'utf8'),
  })
  if (!fs.existsSync(loc.terms)) { console.error(`${loc.terms} is missing`); process.exit(1) }
  articlePage(loc, {
    title: ui.termsTitle, desc: ui.termsDesc, urlPath: loc.termsPath, pathFor: (l) => l.termsPath,
    type: 'WebPage',
    ads: false,
    dateModified: PAGE_UPDATED.terms,
    body: fs.readFileSync(loc.terms, 'utf8'),
  })
  for (const id of CATEGORY_IDS) {
    const cu = CAT_UI[loc.code]
    const name = catName(id, loc)
    const n = plugins.filter((p) => p.category === id).length
    const cUrl = ORIGIN + categoryPath(loc, id)
    const indexed = INDEXED_CATEGORY_IDS.has(id)
    articlePage(loc, {
      title: cu.title(name), desc: cu.desc(name, n), urlPath: categoryPath(loc, id), pathFor: (l) => categoryPath(l, id), type: 'CollectionPage',
      noindex: !indexed,
      ads: indexed,
      dateModified: registry.updated ?? null,
      body: categoryBody(loc, { id, plugins, registry, catName, esc, pluginPath, tested: TESTED, capNames: CAP_NAMES[loc.code] }),
      extraLd: [
        categoryItemListLd(loc, { id, plugins, catName, pluginPath, url: cUrl }),
        {
          '@context': 'https://schema.org',
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: ui.home, item: `${ORIGIN}${loc.urlPath}` },
            { '@type': 'ListItem', position: 2, name: ui.navReport, item: `${ORIGIN}${reportPath(loc)}` },
            { '@type': 'ListItem', position: 3, name, item: cUrl },
          ],
        },
      ],
    })
  }
  if (TESTED) {
    articlePage(loc, {
      title: TESTED_UI[loc.code].title, desc: TESTED_UI[loc.code].desc, urlPath: testedPath(loc), pathFor: testedPath,
      dateModified: testedUpdated,
      body: testedBody(loc, { data: TESTED, plugins, esc, pluginPath }),
    })
  }
}

// ── plugin redirects ────────────────────────────────────────────────────────
// Legacy /p/* and /zh/p/* URLs are now served via Cloudflare HTTP 301 Redirect
// Rules directly to https://awesome-dsh-plugin.com, so we no longer emit
// 30,000+ HTTP-200 meta-refresh HTML stub files into docs/.

// ── sitemap ─────────────────────────────────────────────────────────────────
// lastmod is the date the underlying data last changed, not the date this file
// was written: a lastmod that moves nightly without the page changing teaches a
// crawler to stop believing every lastmod on the site.
const alt = (pathFor) => [
  ...LOCALES.map((l) => `      <xhtml:link rel="alternate" hreflang="${l.code}" href="${ORIGIN}${pathFor(l)}"/>`),
  `      <xhtml:link rel="alternate" hreflang="x-default" href="${ORIGIN}${pathFor(LOCALES[0])}"/>`,
].join('\n')
const urlEntry = (pathFor, lastmod, freq) => LOCALES.map((l) => `  <url>
    <loc>${ORIGIN}${pathFor(l)}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>${freq}</changefreq>
${alt(pathFor)}
  </url>`).join('\n')

// Only original editorial guides, data reports, install docs, about/privacy,
// and flagship categories belong in the sitemap. /browse/ and long-tail
// categories carry noindex; /p/* redirects via HTTP 301 at Cloudflare.
// Each editorial page carries its own content last-modified date rather than
// moving nightly with the catalog snapshot.
const updated = registry.updated ?? new Date().toISOString().slice(0, 10)
const indexedCategories = CATEGORY_IDS.filter((id) => INDEXED_CATEGORY_IDS.has(id))
fs.writeFileSync(`${OUT}/sitemap.xml`, `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${urlEntry((l) => l.urlPath, updated, 'weekly')}
${urlEntry((l) => l.installPath, PAGE_UPDATED.install, 'monthly')}
${urlEntry(guidesPath, guidesIndexUpdated, 'monthly')}
${GUIDES.map((g) => urlEntry((l) => guidePath(l, g.slug), g.updated, 'monthly')).join('\n')}
${urlEntry(reportPath, PAGE_UPDATED.report, 'weekly')}
${TESTED ? urlEntry(testedPath, testedUpdated, 'monthly') : ''}
${indexedCategories.map((id) => urlEntry((l) => categoryPath(l, id), updated, 'weekly')).join('\n')}
${urlEntry((l) => l.aboutPath, PAGE_UPDATED.about, 'yearly')}
${urlEntry((l) => l.contactPath, PAGE_UPDATED.contact, 'yearly')}
${urlEntry((l) => l.termsPath, PAGE_UPDATED.terms, 'yearly')}
${urlEntry((l) => l.privacyPath, PAGE_UPDATED.privacy, 'yearly')}
</urlset>
`)

// The plugin market index, mirrored so dshmarket.com answers the same URL as
// the list it comes from. One source of truth: the document is generated and
// validated upstream (awesome-dsh-plugin.com/index.json) and copied here at
// build time — this site never derives a second one. A deploy without it (the
// fetch failed, or the upstream was mid-rebuild) still ships the pages; it
// just does not claim an index it does not have.
const INDEX_FILE = 'data/market-index.json'
let indexMirrored = false
if (fs.existsSync(INDEX_FILE)) {
  try {
    // Written back verbatim, not re-serialized: the document is fetched by a
    // host whose fetch budget is fixed (15 s), and upstream already ships it
    // minified for that reason. Pretty-printing here added 20% to the wire.
    const raw = fs.readFileSync(INDEX_FILE, 'utf8')
    const mirrored = JSON.parse(raw)
    if (mirrored?.format === 1 && Array.isArray(mirrored.plugins) && mirrored.plugins.length > 0) {
      fs.writeFileSync(`${OUT}/index.json`, raw.endsWith('\n') ? raw : `${raw}\n`)
      indexMirrored = true
      console.log(`index mirrored: ${mirrored.plugins.length} plugins`)
    } else {
      console.log('index not mirrored: upstream document is empty or not format 1')
    }
  } catch (error) {
    console.log(`index not mirrored: ${error instanceof Error ? error.message : String(error)}`)
  }
} else {
  console.log('index not mirrored: data/market-index.json was not fetched')
}

// Signed dynamic sponsors fallback snapshot (Spec §4.1, §4.4):
// Copied verbatim from the already-signed `dsh-market-sponsors` npm artifact
// (`data/sponsors-market.json` + `.sig`). Never re-built or re-serialized here
// because re-serializing would change `issuedAt` and create two different raw
// byte sequences for the same revision.
const SPONSORS_JSON_FILE = 'data/sponsors-market.json'
const SPONSORS_SIG_FILE = 'data/sponsors-market.json.sig'
const requireSignedSponsors = process.env.SPONSORS_SIGNED_REQUIRED === '1'
if (fs.existsSync(SPONSORS_JSON_FILE) && fs.existsSync(SPONSORS_SIG_FILE)) {
  const rawBytes = fs.readFileSync(SPONSORS_JSON_FILE)
  const sigBytes = fs.readFileSync(SPONSORS_SIG_FILE)
  const checked = validateSponsorsPayload(rawBytes)
  if (!checked.ok) {
    console.error(`signed sponsors snapshot invalid: ${checked.error}`)
    process.exit(1)
  }
  const keyring = getSponsorPublicKeys()
  if (hasRealSponsorPublicKeys(keyring)) {
    let sigObj
    try {
      sigObj = JSON.parse(sigBytes.toString('utf8'))
    } catch {
      console.error('signed sponsors .sig file is not valid JSON')
      process.exit(1)
    }
    const verified = verifySignedSponsorsPayload(rawBytes, sigObj, keyring)
    if (!verified.ok) {
      console.error(`signed sponsors signature verification failed: ${verified.error}`)
      process.exit(1)
    }
  }
  fs.writeFileSync(`${OUT}/sponsors-market.json`, rawBytes)
  fs.writeFileSync(`${OUT}/sponsors-market.json.sig`, sigBytes)
  console.log(`sponsors snapshot mirrored: rev ${checked.value.revision} (${rawBytes.byteLength} bytes)`)
} else if (requireSignedSponsors) {
  console.error('SPONSORS_SIGNED_REQUIRED=1 but data/sponsors-market.json(.sig) is missing')
  process.exit(1)
} else {
  console.log('sponsors snapshot not mirrored: data/sponsors-market.json(.sig) was not fetched')
}

// Real pages only: the stubs are redirects, not content, and counting them as
// pages is how the deploy looked four times larger than it is.
const pages = LOCALES.length * (7 + 2 + GUIDES.length + (TESTED ? 1 : 0) + CATEGORY_IDS.length) // index, browse, install, about, contact, terms, privacy, guides index, report, guides, tested, categories
console.log(`site built: ${pages} pages (${indexedCategories.length * LOCALES.length} indexed category pages, 0 redirect stubs — /p/* handled via Cloudflare 301)`)
