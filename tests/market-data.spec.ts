/**
 * Client-side installed-state matching (#15): one identity algorithm shared
 * by the discover badge, the installed tab, and the theme tab. Scenarios
 * contributed by @yanshuai2002's matching spec. Each case is built so only
 * ONE identity path can produce the match — a broken path cannot hide
 * behind a working fallback.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  desktopInstallSource,
  displayLatest, entryForDep, installCommandFor, extractReadmeImageCandidates, extractReadmeImages, formatCount, groupSwitchState, installedForCatalog, installedStateTag, isInstalled, isMarketItself, localizeBilingual, localizeBilingualList, looksTerminal, matchInstalledName, orderedCategories, pageItems, pluginCategories, pluginName, pluginScreenshotCandidates, pluginsForFavorites, previewDimensionScore, rankThemeScreenshots, releaseNotesHttpsImage, resetGithubRouting, resetScreenshotsCache, safeScreenshots, sanitizeReleaseNotesBody, staleFavoriteUrls, themePlugins, visiblePlugins, sourceLabel, sourceErrorText, loadedSources, isPublicImageHost, safeIcon, humanOutput, failureText, catalogEntryForInstalled, installedRowCompatibility, profileBlockedText, profileBlockStillHolds } from '../src/client/market-data.ts'
import { imageAllowed, orgPolicy, setOrgPolicy } from '../src/client/org-policy.ts'
import type { RegistryPlugin, ScreenshotCandidate, ScreenshotRejection } from '../src/client/market-data.ts'

function plugin(partial: Partial<RegistryPlugin>): RegistryPlugin {
  return { name: 'x', owner: 'o', url: 'https://github.com/o/x', category: 'tool', ...partial }
}

describe('profileBlockedText (#1252)', () => {
  const t = (key: string): string => ({
    profileBlockedNote: 'wait for {0} {1} until {2}',
    profileBlockedNoteUnknown: 'wait for {0} {1}, time unknown',
  } as Record<string, string>)[key] ?? key

  it('names the package, the version and the time', () => {
    const text = profileBlockedText({ name: 'dsh-mobile-plugin', version: '0.5.71', readyAt: '2999-11-19T04:56:47.000Z' }, t)
    expect(text).toMatch(/^wait for dsh-mobile-plugin 0\.5\.71 until \S/)
    expect(text).not.toContain('{')
  })

  it('says the time is unknown instead of inventing one', () => {
    expect(profileBlockedText({ name: 'a', version: '1.0.0', readyAt: null }, t)).toBe('wait for a 1.0.0, time unknown')
    expect(profileBlockedText({ name: 'a', version: '1.0.0', readyAt: 'garbage' }, t)).toBe('wait for a 1.0.0, time unknown')
  })

  it('holds until the end, and for as long as the end is unknown', () => {
    const now = Date.parse('2026-11-18T00:00:00Z')
    expect(profileBlockStillHolds({ readyAt: '2026-11-18T01:00:00Z' }, now)).toBe(true)
    expect(profileBlockStillHolds({ readyAt: '2026-11-17T23:00:00Z' }, now)).toBe(false)
    expect(profileBlockStillHolds({ readyAt: null }, now)).toBe(true)
    expect(profileBlockStillHolds(undefined, now)).toBe(false)
  })
})

describe('catalog plugin titles (#1174)', () => {
  it.each([
    ['deepseek-time#dsh', null, 'deepseek-time'],
    ['dsh-paperflight#packages/PLUGIN', null, 'dsh-paperflight'],
    ['dsh-web#packages/dsh-web-all', null, 'dsh-web-all'],
    ['workspace#plugin', '@author/tool', '@author/tool'],
    ['workspace#plugins/', null, 'workspace'],
    ['dsh', null, 'dsh'],
  ])('formats %s with npm mapping %s as %s', (name, npm, title) => {
    expect(pluginName(name, npm)).toBe(title)
  })
})

describe('looksTerminal', () => {
  it('does not label a web plugin as terminal-only when the description says a CLI is not required', () => {
    expect(looksTerminal(plugin({
      name: 'dsh-codex-subscription',
      description: { en: 'ChatGPT OAuth provider for DSH; no API key or Codex CLI required.' },
    }), 'en')).toBe(false)

    expect(looksTerminal(plugin({
      name: 'dsh-codex-subscription',
      description: { zh: '在 DSH 网页版中使用 Codex；无需 API Key 或 Codex CLI。' },
    }), 'zh')).toBe(false)
  })

  it('still warns for plugins that positively target a terminal surface', () => {
    expect(looksTerminal(plugin({ name: 'dsh-tui' }), 'en')).toBe(true)
    expect(looksTerminal(plugin({ description: { zh: '为 DSH 提供命令行界面。' } }), 'zh')).toBe(true)
    expect(looksTerminal(plugin({ description: { en: 'A terminal UI for DSH sessions.' } }), 'en')).toBe(true)
  })

  it('does not call a web plugin terminal-only because a companion CLI is mentioned (#931)', () => {
    // Reported shape: a web plugin (client platform + bundle) whose catalog
    // description also says the repository ships a CLI. The bare mention used
    // to trigger "may not work in the web app" on the install confirmation.
    expect(looksTerminal(plugin({
      name: 'dsh-plugin-compat-check',
      description: {
        en: 'Web compatibility settings panel and plugin-detail findings. The repository also ships a CLI.',
        zh: '网页兼容性设置面板与插件详情检查。仓库里另外提供了一个 CLI。',
      },
    }), 'en')).toBe(false)
    expect(looksTerminal(plugin({
      name: 'dsh-plugin-compat-check',
      description: { zh: '网页兼容性设置面板与插件详情检查。仓库里另外提供了一个 CLI。' },
    }), 'zh')).toBe(false)
  })
})

describe('installedForCatalog', () => {
  it('adds Bundle presence without replacing dependency specs', () => {
    expect(installedForCatalog(
      { managed: '^2.0.0', shared: 'workspace:*' },
      ['host-provided', 'shared'],
    )).toEqual({
      'host-provided': '*',
      shared: 'workspace:*',
      managed: '^2.0.0',
    })
  })
})

describe('matchInstalledName / isInstalled', () => {
  it('a same-named entry is matched through manifest repo evidence; the other same-named entry is not (#544)', () => {
    // @QinYupan's shape: two catalog entries named dsh-mermaid, an ordinary
    // npm install, and the installed manifest's repository naming the
    // MrmoLabs one. Without the evidence the client found two name
    // candidates and matched neither, so Discover kept showing Install on a
    // running plugin.
    const mrmolabs = plugin({ name: 'dsh-mermaid', npm: 'dsh-mermaid', url: 'https://github.com/MrmoLabs/dsh-mermaid' })
    const aks = plugin({ name: 'dsh-mermaid', url: 'https://github.com/AKS1st/dsh-mermaid' })
    const catalog = [mrmolabs, aks]
    const installed = { 'dsh-mermaid': '^0.4.0' }
    const identities = { 'dsh-mermaid': ['mrmolabs/dsh-mermaid'] }

    expect(matchInstalledName(mrmolabs, installed, identities, catalog)).toBe('dsh-mermaid')
    expect(matchInstalledName(aks, installed, identities, catalog)).toBeNull()
    // With no evidence at all — the pre-fix answer for an npm install —
    // NEITHER matches, which is exactly the reported symptom: the running
    // plugin's card keeps offering Install.
    expect(matchInstalledName(mrmolabs, installed, {}, catalog)).toBeNull()
    expect(matchInstalledName(aks, installed, {}, catalog)).toBeNull()
    // The same evidence carries into entryForDep, which the Installed tab
    // and restore dialogs use.
    expect(entryForDep(catalog, 'dsh-mermaid', '^0.4.0', identities['dsh-mermaid'])?.url).toBe(mrmolabs.url)
  })

  it('never lets a fork\'s upstream manifest claim the upstream card (#548)', () => {
    // The client half of the same boundary: even if evidence for a
    // git-installed package ever arrived, the upstream's card must not read
    // as installed. Both sides are guarded because both sides shipped the
    // hole once — the server stopped producing the evidence, and this pins
    // what would happen if it came back.
    const upstream = plugin({ name: 'dsh-plug', url: 'https://github.com/upstream/dsh-plug' })
    const fork = plugin({ name: 'dsh-plug', url: 'https://github.com/myfork/dsh-plug' })
    const installed = { 'dsh-plug': 'github:myfork/dsh-plug' }

    // With no manifest evidence — what the server now returns for a git spec
    // — the fork matches on its own spec and the upstream does not.
    expect(matchInstalledName(fork, installed, {}, [upstream, fork])).toBe('dsh-plug')
    expect(matchInstalledName(upstream, installed, {}, [upstream, fork])).toBeNull()
  })

  it('matches through each identity path exclusively; never by prefix', () => {
    // NAME path (scoped, registry npm field unset; url points elsewhere).
    expect(matchInstalledName(
      plugin({ name: '@scope/plug', url: 'https://github.com/other/elsewhere' }),
      { '@scope/plug': '^1.0.0' },
    )).toBe('@scope/plug')

    // NAME path, case-normalized (no repo/npm fallback available).
    expect(matchInstalledName(
      plugin({ name: 'Dsh-Loop', url: 'https://github.com/other/elsewhere' }),
      { 'dsh-loop': '^1.0.0' },
    )).toBe('dsh-loop')

    // REPO path, case-normalized (key and name share nothing; URL vs github: spec).
    expect(matchInstalledName(
      plugin({ name: 'entry-name', url: 'https://github.com/VLLN/Dsh-Navbar' }),
      { 'some-key': 'github:vlln/dsh-navbar#main' },
    )).toBe('some-key')

    // REPO path reached from a scoped dependency KEY (@owner/name → owner/name).
    expect(matchInstalledName(
      plugin({ name: 'pretty-name', url: 'https://github.com/scope/plug' }),
      { '@scope/plug': '^1.0.0' },
    )).toBe('@scope/plug')

    // REPO path extracted from a monorepo /tree/ url.
    expect(matchInstalledName(
      plugin({ name: 'theme-x', url: 'https://github.com/o/collection/tree/main/packages/theme-x' }),
      { 'installed-key': 'github:o/collection#path:/packages/theme-x' },
    )).toBe('installed-key')

    // Monorepo siblings never cross-match: same repo, different subpath.
    expect(isInstalled(
      plugin({ name: 'mono#plug-b', url: 'https://github.com/m/mono/tree/main/packages/plug-b' }),
      { 'plug-a': 'github:m/mono#path:/packages/plug-a' },
    )).toBe(false)

    // Identities are exact — a mere name prefix must NOT match.
    expect(isInstalled(
      plugin({ name: 'dsh-loop', url: 'https://github.com/o/dsh-loop' }),
      { 'dsh-loop-extended': '^1.0.0' },
    )).toBe(false)
  })

  it('repo evidence beats a name coincidence — same-named entries from different repos never cross-match (#66)', () => {
    // The curated registry really lists both: two distinct dsh-usage-stats.
    const installed = { 'dsh-usage-stats': 'github:Make0209/dsh-usage-stats' }
    expect(matchInstalledName(
      plugin({ name: 'dsh-usage-stats', url: 'https://github.com/Make0209/dsh-usage-stats' }), installed,
    )).toBe('dsh-usage-stats')
    // The OTHER repo's card must not read as installed, despite the equal name.
    expect(matchInstalledName(
      plugin({ name: 'dsh-usage-stats', url: 'https://github.com/Ychris12138/dsh-usage-stats' }), installed,
    )).toBeNull()
    // …and the installed dep resolves back to the repo it came from.
    const plugins = [
      plugin({ name: 'dsh-usage-stats', url: 'https://github.com/Ychris12138/dsh-usage-stats' }),
      plugin({ name: 'dsh-usage-stats', url: 'https://github.com/Make0209/dsh-usage-stats' }),
    ]
    expect(entryForDep(plugins, 'dsh-usage-stats', 'github:make0209/dsh-usage-stats')?.url)
      .toBe('https://github.com/Make0209/dsh-usage-stats')
    // An npm-installed dep carries no repo evidence — the name path stands (#15).
    expect(matchInstalledName(
      plugin({ name: 'dsh-usage-stats', url: 'https://github.com/Ychris12138/dsh-usage-stats' }),
      { 'dsh-usage-stats': '^1.0.0' },
    )).toBe('dsh-usage-stats')
  })

  it('uses local repo evidence to disambiguate same-named link installs (#141)', () => {
    const installed = { 'dsh-vision-bridge': 'link:D:/pro/dsh/dsh-vision-bridge' }
    const repoIdentities = { 'dsh-vision-bridge': ['gxx182/dsh-vision-bridge'] }
    const plugins = [
      plugin({ name: 'dsh-vision-bridge', url: 'https://github.com/GXX182/dsh-vision-bridge' }),
      plugin({ name: 'dsh-vision-bridge', url: 'https://github.com/ximengxiaolan/dsh-vision-bridge' }),
    ]

    expect(matchInstalledName(
      plugins[0]!,
      installed,
      repoIdentities,
      plugins,
    )).toBe('dsh-vision-bridge')
    expect(matchInstalledName(
      plugins[1]!,
      installed,
      repoIdentities,
      plugins,
    )).toBeNull()

    // With no strong identity the client admits ambiguity instead of marking
    // every same-named catalog entry as installed.
    expect(matchInstalledName(plugins[0]!, installed, {}, plugins)).toBeNull()
    expect(matchInstalledName(plugins[1]!, installed, {}, plugins)).toBeNull()
    expect(entryForDep(plugins, 'dsh-vision-bridge', installed['dsh-vision-bridge']!)).toBeUndefined()
  })

  it('uses a weak Git-origin hint only among duplicate candidates', () => {
    const installed = { 'dsh-vision-bridge': 'link:D:/src/dsh-vision-bridge' }
    const plugins = [
      plugin({ name: 'dsh-vision-bridge', url: 'https://github.com/gxx182/dsh-vision-bridge' }),
      plugin({ name: 'dsh-vision-bridge', url: 'https://github.com/other/dsh-vision-bridge' }),
    ]
    const hints = { 'dsh-vision-bridge': ['gxx182/dsh-vision-bridge'] }

    expect(matchInstalledName(plugins[0]!, installed, {}, plugins, hints)).toBe('dsh-vision-bridge')
    expect(matchInstalledName(plugins[1]!, installed, {}, plugins, hints)).toBeNull()
    expect(entryForDep(plugins, 'dsh-vision-bridge', installed['dsh-vision-bridge']!, [], hints['dsh-vision-bridge'])).toBe(plugins[0])
  })

  it('keeps a unique loose name match when no repository identity exists', () => {
    const installed = { 'dsh-vision-bridge': 'link:D:/src/dsh-vision-bridge' }
    const only = plugin({ name: 'dsh-vision-bridge', url: 'https://github.com/other/dsh-vision-bridge' })

    expect(matchInstalledName(only, installed, {}, [only])).toBe('dsh-vision-bridge')
    expect(entryForDep([only], 'dsh-vision-bridge', installed['dsh-vision-bridge']!)).toBe(only)
    expect(isInstalled(only, installed, {}, [only])).toBe(true)
  })

  it('refuses a discover badge when a weak hint disagrees with the only same-named row', () => {
    const installed = { 'dsh-vision-bridge': 'link:D:/src/dsh-vision-bridge' }
    const only = plugin({ name: 'dsh-vision-bridge', url: 'https://github.com/other/dsh-vision-bridge' })
    const hints = { 'dsh-vision-bridge': ['gxx182/dsh-vision-bridge'] }

    expect(matchInstalledName(only, installed, {}, [only], hints)).toBeNull()
    expect(isInstalled(only, installed, {}, [only], hints)).toBe(false)
    // entryForDep keeps the looser path for non-discover callers.
    expect(entryForDep([only], 'dsh-vision-bridge', installed['dsh-vision-bridge']!, [], hints['dsh-vision-bridge'])).toBe(only)
  })

  it('does not mark a same-named fork card installed when repo evidence disagrees (#485)', () => {
    const plugins = [
      plugin({ name: 'dsh-humanizer', owner: 'lynote-ai', url: 'https://github.com/lynote-ai/dsh-humanizer', npm: 'dsh-humanizer' }),
    ]
    const installed = { 'dsh-humanizer': 'link:../dsh-humanizer' }
    const repoIdentities = { 'dsh-humanizer': ['handsomeliu/dsh-humanizer'] }

    expect(isInstalled(plugins[0]!, installed, repoIdentities, plugins)).toBe(false)
    expect(matchInstalledName(plugins[0]!, installed, repoIdentities, plugins)).toBeNull()
  })

  it('rejects malformed repository identities from local package metadata', () => {
    const name = 'dsh-vision-bridge'
    const installed = { [name]: 'link:D:/src/dsh-vision-bridge' }
    const plugins = [
      plugin({ name, url: 'https://example.invalid/first' }),
      plugin({ name, url: 'https://example.invalid/second' }),
    ]
    const repoIdentities = { [name]: ['not a repo id', 'a/b/c/d'] }

    expect(matchInstalledName(plugins[0]!, installed, repoIdentities, plugins)).toBeNull()
    expect(entryForDep(plugins, name, installed[name]!, repoIdentities[name])).toBeUndefined()
  })

  it('rejects repository identities with traversal segments', () => {
    const name = 'dsh-vision-bridge'
    const installed = { [name]: 'link:D:/src/dsh-vision-bridge' }
    const plugins = [
      plugin({ name, url: 'https://example.invalid/first' }),
      plugin({ name, url: 'https://example.invalid/second' }),
    ]
    const repoIdentities = { [name]: ['owner/repo#path:/../../x'] }

    expect(matchInstalledName(plugins[0]!, installed, repoIdentities, plugins)).toBeNull()
    expect(entryForDep(plugins, name, installed[name]!, repoIdentities[name])).toBeUndefined()
  })

  it('matches local monorepo evidence the same way as a github:#path spec', () => {
    const root = plugin({ name: 'collection', url: 'https://github.com/o/collection' })
    const exact = plugin({
      name: 'plugin-a',
      url: 'https://github.com/o/collection/tree/main/packages/plugin-a',
    })
    const sibling = plugin({
      name: 'plugin-b',
      url: 'https://github.com/o/collection/tree/main/packages/plugin-b',
    })
    const installed = { 'plugin-a': 'link:D:/src/collection/packages/plugin-a' }
    const repoIdentities = {
      'plugin-a': ['o/collection', 'o/collection#path:/packages/plugin-a'],
    }

    const plugins = [root, exact, sibling]

    expect(matchInstalledName(root, installed, repoIdentities, plugins)).toBeNull()
    expect(matchInstalledName(exact, installed, repoIdentities, plugins)).toBe('plugin-a')
    expect(matchInstalledName(sibling, installed, repoIdentities, plugins)).toBeNull()

    const sha = 'b0e6c57ebeeb4796017864f5cd5c66e6ba0899ec'
    const pinned = { 'plugin-a': `github:o/collection#${sha}&path:/packages/plugin-a` }
    expect(matchInstalledName(root, pinned)).toBe('plugin-a')
    expect(matchInstalledName(exact, pinned)).toBe('plugin-a')
    expect(matchInstalledName(sibling, pinned)).toBeNull()
  })

  it('reads an npm-installed monorepo subpackage through the bare root its manifest publishes (#605)', () => {
    // The shape the ecosystem usually publishes: `repository` names the
    // collection while `repository.directory` is absent, so the server's
    // evidence is the bare root alone — the case the test above does not
    // cover, because it feeds root AND #path together, which is what
    // githubRepoIdentities returns only when a directory IS declared.
    //
    // entryIdentities still carries the entry's npm name here, but
    // sameSourceConflict() read root-vs-#path:/sub as two different sources
    // and returned before any identity was compared, so the strongest
    // evidence available never got a chance to match and Discover kept
    // offering Install on a running plugin.
    const entry = plugin({
      name: 'dsh-web#packages/dsh-task-board',
      npm: '@linxin666/dsh-client-ui-task-board',
      url: 'https://github.com/zhu1090093659/dsh-web/tree/main/packages/dsh-task-board',
    })
    const installed = { '@linxin666/dsh-client-ui-task-board': '^0.3.22' }
    const repoIdentities = { '@linxin666/dsh-client-ui-task-board': ['zhu1090093659/dsh-web'] }

    expect(matchInstalledName(entry, installed, repoIdentities, [entry]))
      .toBe('@linxin666/dsh-client-ui-task-board')
  })

  it('keeps bare-root evidence from claiming a sibling subpackage of the same monorepo (#605)', () => {
    // Root evidence says which repository, never which package inside it. The
    // fix must not be "let the bare root satisfy entryIdentities" — that would
    // hand the whole collection to whichever sibling the catalog lists first.
    const sibling = plugin({
      name: 'dsh-web#packages/dsh-git-graph',
      url: 'https://github.com/zhu1090093659/dsh-web/tree/main/packages/dsh-git-graph',
    })
    const installed = { '@linxin666/dsh-client-ui-task-board': '^0.3.22' }
    const repoIdentities = { '@linxin666/dsh-client-ui-task-board': ['zhu1090093659/dsh-web'] }

    expect(matchInstalledName(sibling, installed, repoIdentities, [sibling])).toBeNull()

    // The collection's own root entry, by contrast, has always identified the
    // subpackage it contains (#170) — relaxing the conflict check must leave
    // that working.
    const root = plugin({ name: 'dsh-web', url: 'https://github.com/zhu1090093659/dsh-web' })
    expect(matchInstalledName(root, installed, repoIdentities, [root]))
      .toBe('@linxin666/dsh-client-ui-task-board')
  })

  it('picks the same-named catalog row a Release archive install came from (#1147)', () => {
    // A plugin distributed only as a GitHub Release tarball installs as a bare
    // https spec: it names no `github:` repo, so depRepoIds() reads nothing
    // from the spec itself. With two catalog rows sharing the package name,
    // the identity the server derived from that URL is the only thing that can
    // choose between them — and while it was missing both rows fell back to
    // the ambiguous-name rule and claimed nothing (#1147).
    const spec = 'https://github.com/StarWind97/dsh-fatfish-notes/releases/download/v0.6.0/dsh-fatfish-notes-0.6.0.tgz'
    const mine = plugin({ name: 'dsh-fatfish-notes', owner: 'StarWind97', url: 'https://github.com/StarWind97/dsh-fatfish-notes' })
    const other = plugin({ name: 'dsh-fatfish-notes', owner: 'someone-else', url: 'https://github.com/someone-else/dsh-fatfish-notes' })
    const plugins = [other, mine]
    const installed = { 'dsh-fatfish-notes': spec }
    const repoIdentities = { 'dsh-fatfish-notes': ['starwind97/dsh-fatfish-notes'] }

    expect(entryForDep(plugins, 'dsh-fatfish-notes', spec, repoIdentities['dsh-fatfish-notes'])?.owner)
      .toBe('StarWind97')
    expect(isInstalled(mine, installed, repoIdentities, plugins)).toBe(true)
    expect(isInstalled(other, installed, repoIdentities, plugins)).toBe(false)
    // The evidence is what decides: without it the name is ambiguous and
    // neither row may claim the install.
    expect(entryForDep(plugins, 'dsh-fatfish-notes', spec)).toBeUndefined()
    expect(isInstalled(mine, installed, {}, plugins)).toBe(false)
  })
})

describe('entryForDep', () => {
  it('resolves an installed dependency back to its registry entry (npm and github-spec paths)', () => {
    const plugins = [
      plugin({ name: 'a', url: 'https://github.com/o/a' }),
      plugin({ name: 'b', url: 'https://github.com/o/b', npm: 'b-npm' }),
    ]
    expect(entryForDep(plugins, 'b-npm', '^1.0.0')?.name).toBe('b')
    expect(entryForDep(plugins, 'anything', 'github:o/a#main')?.name).toBe('a')
    expect(entryForDep(plugins, 'unknown', '^1.0.0')).toBeUndefined()
  })
})

describe('catalogEntryForInstalled', () => {
  it('refuses a local link whose repo evidence disagrees with the only same-named catalog row', () => {
    const plugins = [
      plugin({ name: 'dsh-humanizer', owner: 'lynote-ai', url: 'https://github.com/lynote-ai/dsh-humanizer', npm: 'dsh-humanizer' }),
    ]
    expect(catalogEntryForInstalled(
      plugins,
      'dsh-humanizer',
      'link:../dsh-humanizer',
      ['handsomeliu/dsh-humanizer'],
    )).toBeUndefined()
    expect(catalogEntryForInstalled(
      plugins,
      'dsh-humanizer',
      'link:../dsh-humanizer',
      ['lynote-ai/dsh-humanizer'],
    )?.owner).toBe('lynote-ai')
  })
})

describe('discover list (visiblePlugins)', () => {
  const CATALOG: RegistryPlugin[] = [
    plugin({ name: 'dsh-loop', owner: 'alice', category: ['tool', 'skill', 'tool'], stars: 50, added: '2026-08-01', description: { zh: '循环执行任务', en: 'Loop task runner' } }),
    plugin({ name: 'dsh-notify', owner: 'bob', category: 'tool', stars: 120, added: '2026-08-10', description: { zh: '桌面通知', en: 'Desktop notifications' } }),
    plugin({ name: 'whale-skin', owner: 'carol', category: 'theme', stars: 80, added: '2026-08-14', description: { zh: '鲸鱼主题', en: 'Whale theme' } }),
    plugin({ name: 'no-stars', owner: 'dave', category: 'memory', added: '2026-07-01', description: { en: 'Vector memory store' } }),
  ]

  it('searches package identities, owners, and every localized description case-insensitively', () => {
    expect(visiblePlugins(CATALOG, { category: 'all', query: 'LOOP', lang: 'en', sort: 'x' }).map(p => p.name)).toEqual(['dsh-loop'])
    expect(visiblePlugins(CATALOG, { category: 'all', query: 'carol', lang: 'en', sort: 'x' }).map(p => p.name)).toEqual(['whale-skin'])
    // The current locale ranks higher, but other translations remain searchable.
    expect(visiblePlugins(CATALOG, { category: 'all', query: '通知', lang: 'zh', sort: 'x' }).map(p => p.name)).toEqual(['dsh-notify'])
    expect(visiblePlugins(CATALOG, { category: 'all', query: '循环', lang: 'en', sort: 'x' }).map(p => p.name)).toEqual(['dsh-loop'])
    expect(visiblePlugins(CATALOG, { category: 'all', query: 'vector', lang: 'zh', sort: 'x' }).map(p => p.name)).toEqual(['no-stars'])
    expect(visiblePlugins([
      plugin({ name: 'friendly-title', npm: '@scope/dsh-mcp-tools' }),
    ], { category: 'all', query: 'mcp tools', lang: 'en', sort: 'x' }).map(p => p.name)).toEqual(['friendly-title'])
    // Empty query = everything, registry order preserved.
    expect(visiblePlugins(CATALOG, { category: 'all', query: '  ', lang: 'en', sort: 'x' })).toHaveLength(4)
  })

  it('ranks package-name relevance before popularity and uses the selected sort as a tie-breaker', () => {
    const rows: RegistryPlugin[] = [
      plugin({ name: 'popular-agent', downloads: 500_000, description: { en: 'MCP integration for agents' } }),
      plugin({ name: 'dsh-mcp-panel', downloads: 50 }),
      plugin({ name: 'dsh-mcp-connector', downloads: 3_200 }),
    ]
    expect(visiblePlugins(rows, {
      category: 'all', query: 'mcp', lang: 'en', sort: 'downloads-desc',
    }).map(p => p.name)).toEqual([
      'dsh-mcp-connector',
      'dsh-mcp-panel',
      'popular-agent',
    ])
  })

  it('lets the selected sort order names that start with the query and names that contain it (#815)', () => {
    // The reporter's search: both names hold `computer-use` as a phrase; only
    // the less popular one happens to start with it.
    const rows: RegistryPlugin[] = [
      plugin({ name: 'computer-use-vision', downloads: 355, stars: 1 }),
      plugin({ name: 'dsh-computer-use', downloads: 3_600, stars: 53 }),
    ]
    const names = (sort: string) => visiblePlugins(rows, {
      category: 'all', query: 'computer-use', lang: 'zh', sort,
    }).map(p => p.name)
    expect(names('downloads-desc')).toEqual(['dsh-computer-use', 'computer-use-vision'])
    expect(names('stars-desc')).toEqual(['dsh-computer-use', 'computer-use-vision'])
    expect(names('downloads-asc')).toEqual(['computer-use-vision', 'dsh-computer-use'])
  })

  it('normalizes punctuation and keeps exact package names ahead of longer prefixes', () => {
    const rows: RegistryPlugin[] = [
      plugin({ name: 'dsh-mcp-connector-guide', downloads: 50_000 }),
      plugin({ name: 'dsh-mcp-connector', downloads: 10 }),
    ]
    expect(visiblePlugins(rows, {
      category: 'all', query: 'DSH MCP connector', lang: 'en', sort: 'downloads-desc',
    }).map(p => p.name)).toEqual(['dsh-mcp-connector', 'dsh-mcp-connector-guide'])
  })

  it('treats adjacent Han and Latin terms like their space-separated forms', () => {
    const rows: RegistryPlugin[] = [
      plugin({ name: 'compact-panel', downloads: 1, description: { zh: 'MCP面板' } }),
      plugin({ name: 'expanded-panel', downloads: 100_000, description: { zh: 'MCP 运行状态面板' } }),
      plugin({ name: 'market-tools', downloads: 80_000, description: { zh: 'MCP Server 市场' } }),
    ]
    const names = (query: string) => visiblePlugins(rows, {
      category: 'all', query, lang: 'zh', sort: 'downloads-desc',
    }).map(p => p.name)

    // The compact field is an exact match and remains ahead of the much more
    // popular expanded description. Both query spellings return the same set
    // in the same order, so the rule applies to indexed fields and queries.
    expect(names('MCP面板')).toEqual(['compact-panel', 'expanded-panel'])
    expect(names('MCP 面板')).toEqual(names('MCP面板'))
    expect(names('MCP市场')).toEqual(['market-tools'])
    expect(names('MCP 市场')).toEqual(names('MCP市场'))
  })

  it('recognizes Han-to-Latin and number-to-Han boundaries without crossing fields', () => {
    const rows: RegistryPlugin[] = [
      plugin({ name: 'compact-reverse', downloads: 1, description: { zh: '管理API' } }),
      plugin({ name: 'expanded-reverse', downloads: 90_000, description: { zh: '统一管理 API 服务' } }),
      plugin({ name: 'oauth-guide', description: { zh: 'OAuth2授权指南' } }),
      // `API` and `管理` exist, but not in the same field. Boundary splitting
      // must not weaken the existing same-field requirement.
      plugin({ name: 'split-fields', owner: 'API team', description: { zh: '统一管理' } }),
    ]
    const names = (query: string) => visiblePlugins(rows, {
      category: 'all', query, lang: 'zh', sort: 'downloads-desc',
    }).map(p => p.name)

    expect(names('管理API')).toEqual(['compact-reverse', 'expanded-reverse'])
    expect(names('管理 API')).toEqual(names('管理API'))
    expect(names('OAuth2授权')).toEqual(['oauth-guide'])
    expect(names('OAuth2 授权')).toEqual(names('OAuth2授权'))
    expect(names('API管理')).not.toContain('split-fields')
  })

  it('treats punctuation-only input as no search and keeps multi-word matches within one field', () => {
    const rows: RegistryPlugin[] = [
      plugin({ name: 'task-helper', description: { en: 'Runner utilities' } }),
      plugin({ name: 'workflow-loop', description: { en: 'Task runner for projects' } }),
    ]
    expect(visiblePlugins(rows, {
      category: 'all', query: '---', lang: 'en', sort: 'x',
    })).toHaveLength(2)
    expect(visiblePlugins(rows, {
      category: 'all', query: 'task runner', lang: 'en', sort: 'x',
    }).map(p => p.name)).toEqual(['workflow-loop'])
  })

  it('filters by any category and keeps legacy string categories working', () => {
    expect(pluginCategories(CATALOG[0]!)).toEqual(['tool', 'skill'])
    expect(pluginCategories(CATALOG[1]!)).toEqual(['tool'])
    expect(visiblePlugins(CATALOG, { category: 'tool', query: '', lang: 'en', sort: 'x' }).map(p => p.name)).toEqual(['dsh-loop', 'dsh-notify'])
    expect(visiblePlugins(CATALOG, { category: 'skill', query: '', lang: 'en', sort: 'x' }).map(p => p.name)).toEqual(['dsh-loop'])
    expect(visiblePlugins(CATALOG, { category: 'tool', query: 'notify', lang: 'en', sort: 'x' }).map(p => p.name)).toEqual(['dsh-notify'])
    expect(visiblePlugins(CATALOG, { category: 'ghost-cat', query: '', lang: 'en', sort: 'x' })).toEqual([])
  })

  it('searches category ids and every localized category label', () => {
    const categories = { skill: { en: 'Skills', zh: '技能包' } }
    expect(visiblePlugins(CATALOG, { category: 'all', query: 'skill', lang: 'en', categories, sort: 'x' }).map(p => p.name)).toEqual(['dsh-loop'])
    expect(visiblePlugins(CATALOG, { category: 'all', query: 'Skills', lang: 'en', categories, sort: 'x' }).map(p => p.name)).toEqual(['dsh-loop'])
    expect(visiblePlugins(CATALOG, { category: 'all', query: '技能包', lang: 'en', categories, sort: 'x' }).map(p => p.name)).toEqual(['dsh-loop'])
  })

  it('sorts by stars or publish date, ascending and descending', () => {
    expect(visiblePlugins(CATALOG, { category: 'all', query: '', lang: 'en', sort: 'stars-desc' }).map(p => p.name))
      .toEqual(['dsh-notify', 'whale-skin', 'dsh-loop', 'no-stars'])
    expect(visiblePlugins(CATALOG, { category: 'all', query: '', lang: 'en', sort: 'stars-asc' }).map(p => p.name))
      .toEqual(['no-stars', 'dsh-loop', 'whale-skin', 'dsh-notify'])
    expect(visiblePlugins(CATALOG, { category: 'all', query: '', lang: 'en', sort: 'added-desc' }).map(p => p.name))
      .toEqual(['whale-skin', 'dsh-notify', 'dsh-loop', 'no-stars'])
    expect(visiblePlugins(CATALOG, { category: 'all', query: '', lang: 'en', sort: 'added-asc' }).map(p => p.name))
      .toEqual(['no-stars', 'dsh-loop', 'dsh-notify', 'whale-skin'])
  })

  it('sorts by npm downloads, with no-npm entries falling back to stars', () => {
    // Mixed on purpose: some entries have a real download count, some have
    // none at all (no npm package — awesome-dsh-plugin publishes `null` for
    // those, never a fabricated 0). A github:-only plugin must never read as
    // "less popular than a package with genuinely 0 downloads" — it sinks
    // below every entry WITH a count, in both directions, and among itself
    // and other no-download entries falls back to star count, the only
    // signal that exists for them.
    // Array order deliberately disagrees with the expected result on both
    // axes (the no-download pair is listed fewer-stars-first, the opposite
    // of the star order the fallback must produce) — a mutant that quietly
    // stops re-sorting and just keeps original array order would otherwise
    // pass by coincidence.
    const mixed: RegistryPlugin[] = [
      plugin({ name: 'no-npm-fewer-stars', stars: 20 }), // downloads absent
      plugin({ name: 'few-downloads', stars: 900, downloads: 50 }),
      plugin({ name: 'no-npm-more-stars', stars: 300 }), // downloads absent
      plugin({ name: 'many-downloads', stars: 10, downloads: 5000 }),
    ]
    expect(visiblePlugins(mixed, { category: 'all', query: '', lang: 'en', sort: 'downloads-desc' }).map(p => p.name))
      .toEqual(['many-downloads', 'few-downloads', 'no-npm-more-stars', 'no-npm-fewer-stars'])
    expect(visiblePlugins(mixed, { category: 'all', query: '', lang: 'en', sort: 'downloads-asc' }).map(p => p.name))
      .toEqual(['few-downloads', 'many-downloads', 'no-npm-fewer-stars', 'no-npm-more-stars'])
  })

  it('treats an npm package with genuinely zero downloads as real data, not as absent', () => {
    // 0 is a fact this month taught us, not a coverage gap — it must rank
    // BELOW a package with any real downloads, but still ABOVE a github:-only
    // entry that was never eligible for a count at all.
    // zero-downloads is given FEWER stars than no-npm-package on purpose: if
    // 0 were ever treated as "no data" and fell back to the star ordering
    // alongside no-npm-package, the higher-star no-npm-package would rank
    // first — the opposite of what real data (even a real zero) must do.
    const rows: RegistryPlugin[] = [
      plugin({ name: 'has-downloads', stars: 1, downloads: 5 }),
      plugin({ name: 'zero-downloads', stars: 10, downloads: 0 }),
      plugin({ name: 'no-npm-package', stars: 500 }),
    ]
    expect(visiblePlugins(rows, { category: 'all', query: '', lang: 'en', sort: 'downloads-desc' }).map(p => p.name))
      .toEqual(['has-downloads', 'zero-downloads', 'no-npm-package'])
  })

  it('themePlugins lists only themes, most-starred first', () => {
    const themes = themePlugins([...CATALOG, plugin({ name: 'starless-theme', category: 'theme' })])
    expect(themes.map(p => p.name)).toEqual(['whale-skin', 'starless-theme'])
  })

  it('pluginsForFavorites keeps only bookmarked catalog entries', () => {
    const rows = [
      plugin({ name: 'dsh-loop', url: 'https://github.com/o/dsh-loop' }),
      plugin({ name: 'dsh-notify', url: 'https://github.com/o/dsh-notify' }),
    ]
    const urls = new Set(['https://github.com/o/dsh-loop', 'https://github.com/ghost/gone'])
    const listed = pluginsForFavorites(rows, urls, { query: '', lang: 'en', sort: 'stars-desc' })
    expect(listed.map(p => p.name)).toEqual(['dsh-loop'])
  })

  it('staleFavoriteUrls lists bookmarks with no catalog row', () => {
    const rows = [plugin({ name: 'dsh-loop', url: 'https://github.com/o/dsh-loop' })]
    expect(staleFavoriteUrls(
      ['https://github.com/o/dsh-loop', 'https://github.com/ghost/gone'],
      rows,
    )).toEqual(['https://github.com/ghost/gone'])
  })

  it('orderedCategories pulls the active chip forward only while collapsed', () => {
    const cats = ['tool', 'theme', 'memory']
    // No visibleCount given: the conservative default, as if nothing had
    // been measured yet.
    expect(orderedCategories(cats, 'memory', false)).toEqual(['memory', 'tool', 'theme'])
    expect(orderedCategories(cats, 'memory', true)).toEqual(cats)
    expect(orderedCategories(cats, 'all', false)).toEqual(cats)
  })

  it('orderedCategories leaves an already-visible chip exactly where it was', () => {
    // Reported as "点了某个分类，标签就跑到前面来了，好奇怪": picking a
    // category that the two-row clip already shows still reshuffled it (and
    // every chip after it) for nothing — nothing was ever going to be
    // hidden. visibleCount=3 means the clip fits 3 chips total, one of them
    // the 'all' pill, leaving a budget of 2 real categories.
    const cats = ['tool', 'theme', 'memory']
    expect(orderedCategories(cats, 'tool', false, 3)).toEqual(cats) // index 0, in budget
    expect(orderedCategories(cats, 'theme', false, 3)).toEqual(cats) // index 1, in budget
  })

  it('orderedCategories still rescues a chip the clip would hide', () => {
    // 'memory' sits at natural index 2, outside a budget of 2 — without the
    // rescue it would be invisible after collapsing, which is the whole
    // reason this function exists.
    const cats = ['tool', 'theme', 'memory']
    expect(orderedCategories(cats, 'memory', false, 3)).toEqual(['memory', 'tool', 'theme'])
  })

  it('orderedCategories treats a zero or negative budget as fully clipped', () => {
    // visibleCount of 0 or 1 leaves no room for any real category (the
    // budget is visibleCount - 1, for the 'all' pill) — every pick must
    // still be rescued to the front, never silently left off-screen.
    const cats = ['tool', 'theme', 'memory']
    expect(orderedCategories(cats, 'tool', false, 0)).toEqual(['tool', 'theme', 'memory'])
    expect(orderedCategories(cats, 'tool', false, 1)).toEqual(['tool', 'theme', 'memory'])
  })

  it('filters by the published-within window', () => {
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10)
    const list = [
      plugin({ name: 'recent', added: daysAgo(3) }),
      plugin({ name: 'week-old', added: daysAgo(10) }),
      plugin({ name: 'month-old', added: daysAgo(45) }),
      plugin({ name: 'no-date' }),
    ]
    // 7-day window keeps only the 3-day-old plugin.
    expect(visiblePlugins(list, { category: 'all', query: '', lang: 'en', sort: 'x', sinceDays: 7 }).map(p => p.name))
      .toEqual(['recent'])
    // 30-day window keeps 3 and 10 days; the 45-day-old and dateless drop out.
    expect(visiblePlugins(list, { category: 'all', query: '', lang: 'en', sort: 'x', sinceDays: 30 }).map(p => p.name))
      .toEqual(['recent', 'week-old'])
    // No window keeps everything, including the dateless entry.
    expect(visiblePlugins(list, { category: 'all', query: '', lang: 'en', sort: 'x' }).map(p => p.name))
      .toEqual(['recent', 'week-old', 'month-old', 'no-date'])
  })

  it('host filtering removes only confirmed mismatches and keeps unknown entries visible', () => {
    const rows = [
      plugin({ name: 'matches', npm: 'matches' }),
      plugin({ name: 'mismatch', npm: 'mismatch' }),
      plugin({ name: 'undeclared', npm: 'undeclared' }),
      plugin({ name: 'not-loaded-yet', npm: 'not-loaded-yet' }),
      plugin({ name: 'github-only', npm: null }),
    ]
    const base = { basis: 'manifest' as const, requirement: '^0.1.2-alpha.2', declarations: [] }
    const hostCompatibility = {
      matches: { ...base, status: 'compatible' as const },
      mismatch: { ...base, status: 'incompatible' as const },
      undeclared: { status: 'unknown' as const, basis: 'undeclared' as const, requirement: null, declarations: [] },
    }

    expect(visiblePlugins(rows, {
      category: 'all', query: '', lang: 'en', sort: 'x', hostCompatibility, compatibleWithHost: false,
    }).map(plugin => plugin.name)).toEqual(rows.map(plugin => plugin.name))
    expect(visiblePlugins(rows, {
      category: 'all', query: '', lang: 'en', sort: 'x', hostCompatibility, compatibleWithHost: true,
    }).map(plugin => plugin.name)).toEqual(['matches', 'undeclared', 'not-loaded-yet', 'github-only'])
  })
})

describe('discover pager (pageItems)', () => {
  it('lists every page when few enough to show without ellipses', () => {
    expect(pageItems(1, 1)).toEqual([1])
    expect(pageItems(3, 7)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it('windows around the current page with leading/trailing ellipses', () => {
    // The window is capped at five numbered buttons (current ± 1) so the
    // pager fits one line in the settings dialog; 1 and N are always shown.
    expect(pageItems(1, 17)).toEqual([1, 2, '…', 17])
    expect(pageItems(9, 17)).toEqual([1, '…', 8, 9, 10, '…', 17])
    expect(pageItems(17, 17)).toEqual([1, '…', 16, 17])
  })
})

describe('group switch derivation (#60)', () => {
  it('derives on/off/mixed/empty from members vs the disable list', () => {
    expect(groupSwitchState([], new Set())).toBe('empty')
    expect(groupSwitchState(undefined, new Set(['a']))).toBe('empty')
    expect(groupSwitchState(['a', 'b'], new Set())).toBe('on')
    expect(groupSwitchState(['a', 'b'], new Set(['a', 'b']))).toBe('off')
    expect(groupSwitchState(['a', 'b'], new Set(['a']))).toBe('mixed')
  })
})

describe('installed row tag vs availability (#1278)', () => {
  it('reports the disable list for a package that is on disk', () => {
    expect(installedStateTag(false, 'live')).toBe('on')
    expect(installedStateTag(true, 'disabled')).toBe('off')
    // No activation row yet (still resolving): the list is all there is.
    expect(installedStateTag(false, undefined)).toBe('on')
  })

  it('claims nothing for a package that is not on disk', () => {
    // The row must not read as a running plugin just because the name is
    // absent from the disable list -- that is the whole bug.
    expect(installedStateTag(false, 'missing')).toBeNull()
    // Even when it is also in the list, the availability is the louder fact.
    expect(installedStateTag(true, 'missing')).toBeNull()
  })
})

describe('screenshots (#61)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    resetScreenshotsCache()
    resetGithubRouting()
  })

  it('safeScreenshots keeps only https GitHub-hosted raster images, deduped and capped', () => {
    expect(safeScreenshots([
      'https://raw.githubusercontent.com/o/r/main/a.png',
      'https://raw.githubusercontent.com/o/r/main/a.png', // dupe
      'https://user-images.githubusercontent.com/1/shot.gif',
      'https://evil.example/track.png',                    // host not allowlisted
      'http://raw.githubusercontent.com/o/r/main/b.png',   // not https
      'https://raw.githubusercontent.com/o/r/main/logo.svg', // svg = logo/badge noise
      42,
    ])).toEqual([
      'https://raw.githubusercontent.com/o/r/main/a.png',
      'https://user-images.githubusercontent.com/1/shot.gif',
    ])
    expect(safeScreenshots(undefined)).toEqual([])
    // capped at 6
    const many = Array.from({ length: 9 }, (_, i) => `https://raw.githubusercontent.com/o/r/main/s${i}.png`)
    expect(safeScreenshots(many)).toHaveLength(6)
  })

  it('reports each refused candidate with its reason, and refuses exactly the same values', () => {
    const png = 'https://raw.githubusercontent.com/o/r/main/a.png'
    const svg = 'https://raw.githubusercontent.com/o/r/main/logo.svg'
    const badHost = 'https://evil.example/track.png'
    const notHttps = 'http://raw.githubusercontent.com/o/r/main/b.png'
    const unparseable = 'not a url'
    const rejected: ScreenshotRejection[] = []

    // The accepted list is byte-for-byte the old one — 42 included.
    expect(safeScreenshots(
      [png, svg, badHost, notHttps, unparseable, 42, png],
      { onReject: rejection => { rejected.push(rejection) } },
    )).toEqual([png])
    expect(rejected).toEqual([
      { value: svg, reason: 'svg is not rendered' },
      { value: badHost, reason: 'host not allowlisted (evil.example)' },
      { value: notHttps, reason: 'not https' },
      { value: unparseable, reason: 'not a parseable URL' },
      { value: 42, reason: 'not a string' },
    ])
  })

  it('warns once per catalog entry whose declared screenshots are all refused, and still falls back to README', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const svg = 'https://raw.githubusercontent.com/o/r/HEAD/docs/preview.svg'
    const fromReadme = 'https://raw.githubusercontent.com/o/r/HEAD/docs/readme-preview.png'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      `## Screenshots / 截图\n![full preview](${fromReadme})\n`,
      { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } },
    )))
    const entry = plugin({ name: 'svg-only-entry', url: 'https://github.com/o/r', screenshots: [svg, svg] })

    // Every declared shot is refused, so the README fallback is what renders —
    // and that is worth one line, because nothing else says why.
    expect((await pluginScreenshotCandidates(entry)).map(candidate => candidate.src)).toEqual([fromReadme])
    await pluginScreenshotCandidates(entry)
    expect(warn).toHaveBeenCalledTimes(1)
    const line = String(warn.mock.calls[0]![0])
    expect(line).toContain('svg-only-entry')
    expect(line).toContain(svg)
    expect(line).toContain('svg is not rendered')
  })

  it('sanitizeReleaseNotesBody drops pasted HTML images and other tags without eating prose', () => {
    const body = [
      'Open the Context tab from the chat stats line.',
      '<img width="999" height="148" alt="image" src="https://github.com/user-attachments/assets/d732b30f-2649-4758-bc7a-c57a1cac6e14" />',
      '',
      'More <strong>detail</strong> with an <a href="https://example.com">label</a>.',
      '![ok](https://github.com/user-attachments/assets/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee)',
    ].join('\n')
    const cleaned = sanitizeReleaseNotesBody(body)
    expect(cleaned).not.toContain('<img')
    expect(cleaned).not.toContain('<strong>')
    expect(cleaned).toContain('Open the Context tab from the chat stats line.')
    expect(cleaned).toContain('More detail with an label.')
    expect(cleaned).toContain('![ok](https://github.com/user-attachments/assets/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee)')
  })

  it('releaseNotesHttpsImage accepts allowlisted https markdown images only', () => {
    expect(releaseNotesHttpsImage(
      '![shot](https://github.com/user-attachments/assets/d732b30f-2649-4758-bc7a-c57a1cac6e14)',
    )).toEqual({
      alt: 'shot',
      src: 'https://github.com/user-attachments/assets/d732b30f-2649-4758-bc7a-c57a1cac6e14',
    })
    expect(releaseNotesHttpsImage('![x](https://evil.example/a.png)')).toBeNull()
    expect(releaseNotesHttpsImage('![x](assets/local.png)')).toBeNull()
    expect(releaseNotesHttpsImage('not an image')).toBeNull()
  })

  it('extractReadmeImages ranks screenshot evidence ahead of title logos and keeps scanning past six images', () => {
    const md = [
      '# my-plugin',
      '[![npm](https://img.shields.io/npm/v/x)](https://npmjs.com/x)', // badge → host filtered
      ...Array.from({ length: 7 }, (_, i) => `![project logo](assets/logo-${i}.png)`),
      '## Screenshots / 截图',
      '<img src="./assets/settings-fragment.png" alt="settings screenshot" width="420" height="900">',
      '![Full theme preview](/docs/full-preview.png "Showcase")',
      '![Conversation screen](https://user-images.githubusercontent.com/1/conversation.png)',
    ].join('\n')
    expect(extractReadmeImages(md, 'o', 'r', null)).toEqual([
      'https://raw.githubusercontent.com/o/r/HEAD/docs/full-preview.png',
      'https://user-images.githubusercontent.com/1/conversation.png',
    ])
    expect(extractReadmeImageCandidates(md, 'o', 'r', null).every(candidate => !candidate.src.includes('logo'))).toBe(true)
    // Monorepo subpath README: relative paths resolve against the subdir.
    expect(extractReadmeImages('![s](shot.png)', 'o', 'r', 'packages/plug-a')).toEqual([
      'https://raw.githubusercontent.com/o/r/HEAD/packages/plug-a/shot.png',
    ])
    expect(extractReadmeImages('no images here', 'o', 'r', null)).toEqual([])
  })

  it('dimension ranking rejects logos, portrait fragments, tiny images, and panoramic strips', () => {
    const candidates: ScreenshotCandidate[] = [
      { src: 'portrait', semanticScore: 150, order: 0, curated: false },
      { src: 'logo', semanticScore: 140, order: 1, curated: false },
      { src: 'strip', semanticScore: 130, order: 2, curated: false },
      { src: 'full', semanticScore: 90, order: 3, curated: false },
      { src: 'full-43', semanticScore: 70, order: 4, curated: false },
      { src: 'tiny', semanticScore: 200, order: 5, curated: false },
    ]
    const ranked = rankThemeScreenshots(candidates, [
      { src: 'portrait', width: 180, height: 240 },
      { src: 'logo', width: 240, height: 240 },
      { src: 'strip', width: 640, height: 150 },
      { src: 'full', width: 427, height: 240 },
      { src: 'full-43', width: 320, height: 240 },
      { src: 'tiny', width: 260, height: 146 },
    ])
    expect(ranked).toEqual(['full', 'full-43'])
    expect(previewDimensionScore(427, 240)).not.toBeNull()
    expect(previewDimensionScore(240, 240)).toBeNull()
  })
})

/**
 * A failed install's user-visible text. pnpm's ndjson reporter emits one
 * JSON object per progress tick, so a large `github:` download produces
 * thousands; when the failure matches no known signature there is no
 * diagnosis to show and the UI falls back to the tail of the output —
 * handing the user 600 characters of `{"name":"pnpm:fetching-progress"}`
 * at the one moment they need a sentence (#148, same shape behind #161).
 */
describe('humanOutput', () => {
  it('drops pnpm progress chatter', () => {
    const raw = [
      'Progress: resolved 1, reused 0',
      '{"time":1786951840209,"name":"pnpm:fetching-progress","downloaded":45573678,"status":"in_progress"}',
      '{"time":1786951840710,"name":"pnpm:fetching-progress","downloaded":45596968,"status":"in_progress"}',
      'ERR_PNPM_SOMETHING  the thing that actually went wrong',
    ].join('\n')
    expect(humanOutput(raw)).toBe('Progress: resolved 1, reused 0\nERR_PNPM_SOMETHING  the thing that actually went wrong')
  })

  it('keeps JSON that carries a diagnosis', () => {
    // An unrecognized failure is exactly when discarding information costs
    // the most, so only pure progress objects are dropped.
    const raw = [
      '{"name":"pnpm:fetching-progress","downloaded":1}',
      '{"name":"pnpm:error","err":{"code":"ERR_PNPM_FETCH_404"}}',
      '{"level":"error","message":"tarball not found"}',
    ].join('\n')
    const out = humanOutput(raw)
    expect(out).toContain('ERR_PNPM_FETCH_404')
    expect(out).toContain('tarball not found')
    expect(out).not.toContain('fetching-progress')
  })

  it('leaves ordinary output and malformed lines alone', () => {
    expect(humanOutput('plain error\n{not json\n')).toBe('plain error\n{not json')
    expect(humanOutput('')).toBe('')
  })
})

describe('failureText', () => {
  it('keeps the market\'s own sentence whole, and clips only pnpm\'s output (#848)', () => {
    // The sentences the routes write are bilingual — Chinese first, then
    // English — so keeping the last 600 characters kept the English and threw
    // the Chinese away. Every one of them is bounded by construction; pnpm's
    // output is the unbounded one.
    const sentence = `${'中'.repeat(400)} / ${'en'.repeat(400)}`
    expect(sentence.length).toBeGreaterThan(600)
    const shown = failureText({ error: sentence, stderr: 'IGNORED', stdout: '', exitCode: 1 })
    expect(shown).toBe(sentence)
    expect(shown.startsWith('中')).toBe(true)
  })

  it('falls back to the tail of pnpm\'s output, dropping progress chatter', () => {
    const shown = failureText({
      stderr: [
        '{"name":"pnpm:fetching-progress","downloaded":1}',
        `ERR_PNPM_SOMETHING  ${'x'.repeat(700)}`,
      ].join('\n'),
      stdout: '',
      exitCode: 1,
    })
    expect(shown.length).toBe(600)
    expect(shown).not.toContain('fetching-progress')
    expect(shown.endsWith('x'.repeat(10))).toBe(true)
  })

  it('honours the caller\'s window and its own fallback', () => {
    // The uninstall path wants a shorter line and asks for it; the two
    // callers that show 'error' rather than "exit undefined" say so.
    expect(failureText({ stderr: 'y'.repeat(500) }, { tail: 400 }).length).toBe(400)
    expect(failureText({ stderr: '', stdout: '', exitCode: '' }, { fallback: 'error' })).toBe('error')
    expect(failureText({ stderr: '', stdout: '', exitCode: 3 })).toBe('exit 3')
  })

  it('reads a route field that arrived as an object with text', () => {
    expect(failureText({ error: { text: 'the cause', other: 1 } })).toBe('the cause')
    expect(failureText({ error: { code: 7 } })).toBe('{"code":7}')
  })
})

describe('localizeBilingual', () => {
  it('picks the Chinese half of a zh-first activation reason', () => {
    const text = '未声明 dsh.bundle,已作为普通依赖安装,不会成为 profile 层 / no dsh.bundle — installed as a plain dependency, never a profile-layer plugin'
    expect(localizeBilingual(text, 'zh')).toBe('未声明 dsh.bundle,已作为普通依赖安装,不会成为 profile 层')
    expect(localizeBilingual(text, 'en')).toBe('no dsh.bundle — installed as a plain dependency, never a profile-layer plugin')
  })

  it('picks the Chinese half when English comes first', () => {
    const text = 'JSON body is required / 需要 JSON body'
    expect(localizeBilingual(text, 'zh')).toBe('需要 JSON body')
    expect(localizeBilingual(text, 'en')).toBe('JSON body is required')
  })

  it('splits on the language join when the English half contains an em-dash', () => {
    const text = 'theme activation failed — restart required / 主题启用失败，需要重启'
    expect(localizeBilingual(text, 'zh')).toBe('主题启用失败，需要重启')
    expect(localizeBilingual(text, 'en')).toBe('theme activation failed — restart required')
  })

  it('leaves monolingual and ambiguous strings alone', () => {
    expect(localizeBilingual('already localized', 'zh')).toBe('already localized')
    expect(localizeBilingual('left / right', 'en')).toBe('left / right')
  })

  it('localizes multiline warnings line by line', () => {
    const text = '第一行中文 / first line\n第二行中文 / second line'
    expect(localizeBilingual(text, 'zh')).toBe('第一行中文\n第二行中文')
    expect(localizeBilingual(text, 'en')).toBe('first line\nsecond line')
  })

  it('joins multiple reasons without reusing the bilingual separator', () => {
    const reasons = [
      '未声明 dsh.bundle / no dsh.bundle',
      '需要重启 / restart required',
    ]
    expect(localizeBilingualList(reasons, 'zh')).toBe('未声明 dsh.bundle；需要重启')
    expect(localizeBilingualList(reasons, 'en')).toBe('no dsh.bundle; restart required')
  })
})

describe('formatCount', () => {
  it('shows the exact number under 1000, where precision is the point', () => {
    expect(formatCount(0)).toBe('0')
    expect(formatCount(999)).toBe('999')
  })

  it('abbreviates 1000 and above to one decimal, dropping a trailing .0', () => {
    expect(formatCount(1000)).toBe('1k')
    expect(formatCount(1086)).toBe('1.1k')
    expect(formatCount(11862)).toBe('11.9k')
    expect(formatCount(20006)).toBe('20k')
    expect(formatCount(999_949)).toBe('999.9k')
  })

  it('counts in millions once the thousands would round up to 1000k', () => {
    // 3742.4k reads as noise, and 999,999 used to print as "1000k".
    expect(formatCount(999_950)).toBe('1M')
    expect(formatCount(999_999)).toBe('1M')
    expect(formatCount(1_000_000)).toBe('1M')
    expect(formatCount(1_250_000)).toBe('1.3M')
    expect(formatCount(3_742_400)).toBe('3.7M')
    expect(formatCount(12_000_000)).toBe('12M')
  })
})

describe('isMarketItself / visiblePlugins excludes the market from Discover', () => {
  it('matches the market by catalog name or npm package, not by owner or category', () => {
    expect(isMarketItself(plugin({ name: 'dsh-market', npm: undefined }))).toBe(true)
    expect(isMarketItself(plugin({ name: 'anything', npm: 'dshmarket' }))).toBe(true)
    expect(isMarketItself(plugin({ name: 'dsh-market-clone', npm: 'not-dshmarket' }))).toBe(false)
  })

  it('never appears in the discover list, even with no filter applied at all', () => {
    const withSelf = [
      plugin({ name: 'dsh-market', npm: 'dshmarket', category: 'market' }),
      plugin({ name: 'dsh-loop', category: 'tool' }),
    ]
    // A store has no reason to sell itself to someone already standing in
    // it — this holds regardless of category/search, so no query is needed
    // to prove it; the plain, unfiltered listing already excludes it.
    expect(visiblePlugins(withSelf, { category: 'all', query: '', lang: 'en', sort: 'x' }).map(p => p.name))
      .toEqual(['dsh-loop'])
  })
})

describe('installed-state matching stays cheap as the catalog grows (#262)', () => {
  // "插件页面非常卡". A profile from the reporter put looseMatchCount at 2.9
  // seconds — 28% of the whole trace. It answers "how many catalog entries
  // could this installed dependency be?", which depends only on the catalog
  // and the name, yet it ran once per installed dependency PER RENDERED
  // CARD, each time scanning every entry. cards × installed × catalog, on
  // every render.
  const catalog = (n: number): RegistryPlugin[] =>
    Array.from({ length: n }, (_, i) => plugin({
      name: `pkg-${i}`, npm: `pkg-${i}`, url: `https://github.com/o${i}/pkg-${i}`,
    }))

  it('makes a RE-render cheap, which is what scrolling actually costs', () => {
    // The property to pin is not "fast" (a wall-clock budget would flake on
    // a slow box) but "the catalog is scanned once, not once per render".
    // Scrolling re-renders the list repeatedly; before the memo every one of
    // those repeated the full cards × installed × catalog scan, so a second
    // render cost exactly as much as the first.
    //
    // Sized and sampled for a noisy CI machine: a big catalog so the first
    // render's work dwarfs fixed overhead, and the FASTEST of several warm
    // renders, so one unlucky GC pause cannot decide the verdict. A first
    // attempt at 2000 entries and a single sample measured 50x locally and
    // 4.7x on CI — the signal was real, the sampling was not.
    const plugins = catalog(8000)
    const installed: Record<string, string> = {}
    for (let i = 0; i < 24; i++) installed[`pkg-${i}`] = '^1.0.0'
    const render = (): number => {
      const t0 = performance.now()
      for (const p of plugins.slice(0, 48)) isInstalled(p, installed, {}, plugins, {})
      return performance.now() - t0
    }
    const first = render()
    let warm = Infinity
    for (let i = 0; i < 5; i++) warm = Math.min(warm, render())
    // Real ratio is in the hundreds; anything under 10x means the
    // per-render catalog scan is back.
    expect(first / Math.max(warm, 0.001)).toBeGreaterThan(10)
  })

  it('still answers identically for an ambiguous name, memo or not', () => {
    // The memo must not change WHAT is matched — two entries share the
    // `shared` identity, so the ambiguity guard must still refuse to guess.
    const plugins = [
      plugin({ name: 'shared', npm: 'shared', url: 'https://github.com/a/shared' }),
      plugin({ name: 'shared-too', npm: 'shared', url: 'https://github.com/b/shared-too' }),
    ]
    const installed = { shared: '^1.0.0' }
    // Repeated calls exercise the cached path; the verdict must not drift.
    for (let i = 0; i < 3; i++) {
      expect(isInstalled(plugins[0]!, installed, {}, plugins, {})).toBe(false)
      expect(isInstalled(plugins[1]!, installed, {}, plugins, {})).toBe(false)
    }
    // ...and a repo hint still resolves it, from the cached path too.
    expect(isInstalled(plugins[0]!, installed, {}, plugins, { shared: ['a/shared'] })).toBe(true)
  })

  it('does not leak a count between two different catalogs', () => {
    // Keyed on the array identity: a refetched catalog is a new array, so a
    // stale count from the previous one must never be reused.
    const before = [plugin({ name: 'solo', npm: 'solo', url: 'https://github.com/a/solo' })]
    const installed = { solo: '^1.0.0' }
    expect(isInstalled(before[0]!, installed, {}, before, {})).toBe(true)
    const after = [
      plugin({ name: 'solo', npm: 'solo', url: 'https://github.com/a/solo' }),
      plugin({ name: 'solo-two', npm: 'solo', url: 'https://github.com/b/solo-two' }),
    ]
    // Now ambiguous in the NEW catalog — the old count of 1 must not survive.
    expect(isInstalled(after[0]!, installed, {}, after, {})).toBe(false)
  })
})

describe('local link:/file: matching stays cheap as the catalog grows (#589)', () => {
  // The branch #262 left behind. A version-pinned dependency goes through
  // looseMatchCount and its memo; a `link:` or `file:` one goes through
  // findCatalogEntryForLocal, which had none — so the reporter measured
  // ~300ms per repaint with a single local dependency against a 3,627-entry
  // catalog, where the version-pinned path cost 1.1ms.
  const catalog = (n: number): RegistryPlugin[] =>
    Array.from({ length: n }, (_, i) => plugin({
      name: `pkg-${i}`, npm: `pkg-${i}`, url: `https://github.com/o${i}/pkg-${i}`,
    }))

  it('makes a RE-render cheap, which is what typing in the search box costs', () => {
    // Same property as #262, checked deterministically instead of via a wall-clock
    // ratio: #1338's inverted index made the FIRST render 24x faster too (one
    // scan of the catalog instead of installed × catalog), which shrunk the
    // first/warm ratio into CI noise. Counting element reads proves both
    // invariants without timing flakes: cold render scans the catalog once,
    // and warm re-renders scan zero catalog elements.
    const raw = catalog(8000)
    let elementReads = 0
    const plugins = new Proxy(raw, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) elementReads += 1
        return Reflect.get(target, prop, receiver)
      },
    })
    const installed: Record<string, string> = {}
    for (let i = 0; i < 24; i++) installed[`pkg-${i}`] = `link:../pkg-${i}`
    const cards = raw.slice(0, 48)
    const render = (): boolean[] => cards.map(p => isInstalled(p, installed, {}, plugins, {}))

    const firstMatches = render()
    expect(firstMatches.slice(0, 24).every(Boolean)).toBe(true)
    expect(firstMatches.slice(24).every(matched => !matched)).toBe(true)
    expect(elementReads).toBe(raw.length)

    elementReads = 0
    for (let i = 0; i < 5; i++) expect(render()).toEqual(firstMatches)
    expect(elementReads).toBe(0)
  })

  it('answers the post-install question, not the pre-install one (#485)', () => {
    // The reason the key carries the evidence. Installing a plugin gives the
    // next render a fresh identities array while the catalog array stays the
    // same; a name-only key would hand back the verdict reached when the
    // checkout still had no declared repo, which is how a different author's
    // same-named plugin gets marked as installed.
    const plugins = [
      plugin({ name: 'dsh-humanizer', owner: 'lynote-ai', url: 'https://github.com/lynote-ai/dsh-humanizer', npm: 'dsh-humanizer' }),
    ]
    const spec = 'link:../dsh-humanizer'
    expect(catalogEntryForInstalled(plugins, 'dsh-humanizer', spec)?.owner).toBe('lynote-ai')
    // Same name, same catalog, evidence now says it is a fork.
    expect(catalogEntryForInstalled(plugins, 'dsh-humanizer', spec, ['handsomeliu/dsh-humanizer'])).toBeUndefined()
    // And back again, to prove neither answer poisoned the other.
    expect(catalogEntryForInstalled(plugins, 'dsh-humanizer', spec, ['lynote-ai/dsh-humanizer'])?.owner).toBe('lynote-ai')
    expect(catalogEntryForInstalled(plugins, 'dsh-humanizer', spec)?.owner).toBe('lynote-ai')
  })

  it('never lets a hint stand in for an identity', () => {
    // The two are not interchangeable, so the key cannot treat them as one
    // field. An identity is searched against the whole catalog; a hint only
    // disambiguates rows that already matched by name. A local checkout the
    // developer renamed, whose git origin still points at the catalog repo,
    // matches on the identity and matches nothing on the hint.
    const plugins = [plugin({ name: 'dsh-foo', npm: 'dsh-foo', url: 'https://github.com/x/dsh-foo' })]
    const spec = 'link:../renamed'
    expect(catalogEntryForInstalled(plugins, 'my-renamed-plugin', spec, [], ['x/dsh-foo'])).toBeUndefined()
    expect(catalogEntryForInstalled(plugins, 'my-renamed-plugin', spec, ['x/dsh-foo'])?.url).toBe('https://github.com/x/dsh-foo')
  })

  it('does not leak a match between two different catalogs', () => {
    // Keyed on the array identity, like looseMatchCountCache: a refetched
    // catalog is a new array, so a verdict from the previous one cannot
    // survive into it.
    const before = [plugin({ name: 'solo', npm: 'solo', url: 'https://github.com/a/solo' })]
    expect(catalogEntryForInstalled(before, 'solo', 'link:../solo')?.url).toBe('https://github.com/a/solo')
    const after = [
      plugin({ name: 'solo', npm: 'solo', url: 'https://github.com/a/solo' }),
      plugin({ name: 'solo-two', npm: 'solo', url: 'https://github.com/b/solo-two' }),
    ]
    // Ambiguous in the NEW catalog, and with no evidence the matcher refuses.
    expect(catalogEntryForInstalled(after, 'solo', 'link:../solo')).toBeUndefined()
  })

  it('caches a miss, instead of re-scanning to prove the absence again', () => {
    // "No catalog row" costs the same full scan to establish as a hit does,
    // so a miss is cached as null. Asserting only that it stays undefined
    // would pass with no cache at all, and would not notice `if (hit)` in
    // place of `if (hit !== undefined)` — which serves every cached null
    // back as a fresh scan. So this is a ratio test like the one above, on
    // a name the catalog does not have.
    const plugins = catalog(8000)
    const render = (): number => {
      const t0 = performance.now()
      for (let i = 0; i < 48; i++) catalogEntryForInstalled(plugins, 'absent', 'link:../absent')
      return performance.now() - t0
    }
    const first = render()
    let warm = Infinity
    for (let i = 0; i < 5; i++) warm = Math.min(warm, render())
    expect(first / Math.max(warm, 0.001)).toBeGreaterThan(10)
    // ...and it is still a miss, however often it is asked.
    expect(catalogEntryForInstalled(plugins, 'absent', 'link:../absent')).toBeUndefined()
  })

  it('tells an absent identity list from a present-but-empty one', () => {
    // `[].join(sep)` and `[''].join(sep)` are the same string, and these are
    // opposite questions: an empty-but-present list has size 1, enters the
    // evidence branch, and refuses to guess; an absent one falls through to
    // the unique-name match. A key built by joining answered both with
    // whichever was asked first.
    const plugins = [plugin({ name: 'solo', npm: 'solo', url: 'https://github.com/a/solo' })]
    const spec = 'link:../solo'
    expect(catalogEntryForInstalled(plugins, 'solo', spec, [], [])?.url).toBe('https://github.com/a/solo')
    expect(catalogEntryForInstalled(plugins, 'solo', spec, [''], [])).toBeUndefined()
    expect(catalogEntryForInstalled(plugins, 'solo', spec, [], [''])).toBeUndefined()
    // Re-ask in the other order: the cached answers must not have merged.
    expect(catalogEntryForInstalled(plugins, 'solo', spec, [], [])?.url).toBe('https://github.com/a/solo')
  })
})

describe('installCommandFor (#872)', () => {
  const catalog = 'dsh plugin --profile web add dsh-answer-reviewer'

  it('names the profile this page actually runs in', () => {
    // awesome-dsh-plugin writes the command once, for `web`. On any other
    // profile — and the report's was `desktop` — copying it verbatim
    // installed into the wrong place or nowhere at all.
    expect(installCommandFor(catalog, 'work').command).toBe('dsh plugin --profile work add dsh-answer-reviewer')
    expect(installCommandFor(catalog, 'web').command).toBe(catalog)
  })

  it('offers no command at all on a desktop profile, because none can work', () => {
    // The DSH CLI refuses a profile by that name, so the command as printed
    // cannot install anything there — handing it over would be worse than
    // handing over nothing.
    expect(installCommandFor(catalog, 'desktop')).toEqual({ command: null, unusable: true })
    expect(installCommandFor(catalog, 'Desktop')).toEqual({ command: null, unusable: true })
  })

  it('leaves a command with no --profile token alone', () => {
    const bare = 'dsh plugin add dsh-answer-reviewer'
    expect(installCommandFor(bare, 'work')).toEqual({ command: bare, unusable: false })
    expect(installCommandFor(bare, 'desktop')).toEqual({ command: bare, unusable: false })
  })

  it('keeps the catalog text when the profile is unknown', () => {
    expect(installCommandFor(catalog, null).command).toBe(catalog)
    expect(installCommandFor(catalog, '').command).toBe(catalog)
    expect(installCommandFor(undefined, 'work')).toEqual({ command: null, unusable: false })
    expect(installCommandFor('', 'work')).toEqual({ command: null, unusable: false })
  })

  it('handles the --profile=name spelling', () => {
    expect(installCommandFor('dsh plugin --profile=web add x', 'work').command)
      .toBe('dsh plugin --profile work add x')
  })
})

describe('entryForDep answers a monorepo subpackage with its own row', () => {
  // Registry order is the collection root first, then the subpackages — the
  // order the Installed tab walks. A subpackage manifest states the parent
  // repository plus a directory, so its identities carry the bare repo as
  // well as repo#path:/sub; the bare half used to match the root row first,
  // and the subpackage card then showed the root plugin's description.
  const catalog = [
    plugin({
      name: 'dsh-subagent-control',
      npm: 'dsh-subagent-control',
      url: 'https://github.com/SpaceRelay/dsh-subagent-control',
    }),
    plugin({
      name: 'dsh-subagent-control#human-wait',
      npm: 'dsh-human-wait',
      url: 'https://github.com/SpaceRelay/dsh-subagent-control/tree/main/human-wait',
    }),
    plugin({
      name: 'dsh-subagent-control#team-limits',
      npm: 'dsh-team-limits',
      url: 'https://github.com/SpaceRelay/dsh-subagent-control/tree/main/team-limits',
    }),
  ]

  it('picks the subpackage row, not the collection root', () => {
    expect(entryForDep(catalog, 'dsh-human-wait', '0.2.1', [
      'spacerelay/dsh-subagent-control',
      'spacerelay/dsh-subagent-control#path:/human-wait',
    ])?.npm).toBe('dsh-human-wait')
    expect(entryForDep(catalog, 'dsh-team-limits', '1.3.6', [
      'spacerelay/dsh-subagent-control',
      'spacerelay/dsh-subagent-control#path:/team-limits',
    ])?.npm).toBe('dsh-team-limits')
  })

  it('still answers the root package from the bare repo identity', () => {
    expect(entryForDep(catalog, 'dsh-subagent-control', '1.0.6', [
      'spacerelay/dsh-subagent-control',
    ])?.npm).toBe('dsh-subagent-control')
  })
})

describe('Desktop Add plugin sources', () => {
  const url = 'https://github.com/o/collection/tree/main/plugins/dsh'
  const tarball = 'https://github.com/o/collection/releases/download/dsh-v1.0.2/dsh-tool-1.0.2.tgz'
  const row = plugin({ name: 'collection#dsh', url, npm: null, tarball })

  it('uses the verified public package with an exact version, respecting organization pins', () => {
    const npm = { ...row, npm: '@o/dsh-tool', version: '1.0.2' }
    expect(desktopInstallSource(npm, 'desktop')).toBe('@o/dsh-tool@1.0.2')
    expect(desktopInstallSource({ ...npm, pinned: '1.0.1-rc.2' }, 'Desktop')).toBe('@o/dsh-tool@1.0.1-rc.2')
    for (const version of [null, 'latest', '^1.0.0', '1.0.2 --flag']) {
      expect(desktopInstallSource({ ...npm, version }, 'desktop')).toBeNull()
    }
    expect(desktopInstallSource({ ...npm, source: { id: 'local', label: {} } }, 'desktop')).toBeNull()
  })

  it('copies only the catalog release, never a guessed name or repository root', () => {
    expect(desktopInstallSource(row, 'desktop')).toBe(tarball)
    for (const invalid of [null, tarball + '?extra', tarball.replace('/o/', '/fork/'), url]) {
      expect(desktopInstallSource({ ...row, tarball: invalid }, 'desktop')).toBeNull()
    }
    expect(desktopInstallSource(row, 'web')).toBeNull()
    expect(desktopInstallSource(row, null)).toBeNull()
  })
})

describe('Discover badges for GitHub Release archives', () => {
  const pinned = 'https://github.com/o/collection/releases/download/dsh-v1.0.2/dsh-tool-1.0.2.tgz'
  const row = plugin({
    name: 'collection#dsh', npm: null, url: 'https://github.com/o/collection/tree/main/plugins/dsh', tarball: pinned,
  })
  const other = plugin({ name: 'dsh-tool', url: 'https://github.com/o/collection/tree/main/plugins/other' })
  const dep = { 'dsh-tool': pinned }

  it('uses the exact pinned release before a sibling with the installed package name', () => {
    const plugins = [other, row]
    for (const ids of [[], ['o/collection'], ['o/collection', 'o/collection#path:/plugins/dsh']]) {
      const evidence = { 'dsh-tool': ids }
      expect(matchInstalledName(row, dep, evidence, plugins)).toBe('dsh-tool')
      expect(matchInstalledName(other, dep, evidence, plugins)).toBeNull()
      expect(entryForDep(plugins, 'dsh-tool', pinned, ids)).toBe(row)
      expect(catalogEntryForInstalled(plugins, 'dsh-tool', pinned, ids)).toBe(row)
    }
    for (const ids of [['fork/collection'], ['o/collection', 'o/collection#path:/plugins/other']]) {
      expect(matchInstalledName(row, dep, { 'dsh-tool': ids }, plugins)).toBeNull()
      expect(entryForDep(plugins, 'dsh-tool', pinned, ids)).toBeUndefined()
    }
  })

  it('does not guess between two owners of a pinned release or claim another tag', () => {
    const duplicate = { ...other, tarball: pinned }
    const plugins = [duplicate, row]
    expect(isInstalled(row, dep, {}, plugins)).toBe(false)
    expect(isInstalled(duplicate, dep, {}, plugins)).toBe(false)
    expect(entryForDep(plugins, 'dsh-tool', pinned)).toBeUndefined()
    expect(isInstalled(row, { 'dsh-tool': pinned.replace('v1.0.2', 'v1.0.3') }, {}, [row])).toBe(false)
  })

  const base = 'https://github.com/Owner/Repo/releases/'
  const host = plugin({
    name: 'WhaleMaid', url: 'https://github.com/Owner/Repo/tree/main/packages/host',
    tarball: base + 'latest/download/dsh-whalemaid-full.tgz',
  })
  const sibling = plugin({
    name: 'Other', url: 'https://github.com/Owner/Repo/tree/main/packages/other',
    tarball: base + 'latest/download/other.tgz',
  })
  const name = 'dsh-whalemaid'
  // The archive identifies only the repository. Neither the title nor the
  // subdirectory identity alone matches the installed package.
  const repos = { [name]: ['owner/repo'] }
  const catalog = [sibling, host]

  it.each([
    base + 'latest/download/dsh-whalemaid-full.tgz',
    base + 'download/v1.7.0/dsh-whalemaid-full.tgz',
    base + 'download/v1.6.7/dsh-whalemaid-full-1.6.7.tgz',
  ])('agrees with the Installed tab for %s', spec => {
    const installed = { [name]: spec }
    expect(catalogEntryForInstalled(catalog, name, spec, repos[name])).toBe(host)
    expect(matchInstalledName(host, installed, repos, catalog)).toBe(name)
    expect(isInstalled(sibling, installed, repos, catalog)).toBe(false)
  })

  it('requires a unique catalog owner, and reevaluates after a catalog refresh', () => {
    const spec = base + 'latest/download/dsh-whalemaid-full.tgz'
    const installed = { [name]: spec }
    const copy = { ...sibling, tarball: spec }
    const ambiguous = [host, copy]
    expect(isInstalled(host, installed, repos, ambiguous)).toBe(false)
    expect(isInstalled(copy, installed, repos, ambiguous)).toBe(false)
    expect(isInstalled(host, installed, repos)).toBe(false)
    expect(isInstalled(host, installed, repos, [host])).toBe(true)
  })

  it('does not transfer a cached match to a conflicting fork or another asset', () => {
    const spec = base + 'latest/download/dsh-whalemaid-full.tgz'
    const installed = { [name]: spec }
    expect(isInstalled(host, installed, repos, catalog)).toBe(true)
    expect(isInstalled(host, installed, { [name]: ['other/repo'] }, catalog)).toBe(false)
    expect(isInstalled(host, { [name]: base + 'latest/download/other.tgz' }, repos, catalog)).toBe(false)
    expect(isInstalled(host, { [name]: spec + '?v=1' }, repos, catalog)).toBe(false)
  })
})

describe('catalogEntryForInstalled: Release archives match only the approved repo + asset', () => {
  const entry = {
    name: 'x', url: 'https://github.com/Owner/Repo',
    tarball: 'https://github.com/Owner/Repo/releases/latest/download/x.tgz',
  } as unknown as RegistryPlugin
  const base = 'https://github.com/Owner/Repo/releases/'
  it.each([
    base + 'latest/download/x.tgz',
    base + 'download/v1.2.3/x-1.2.3.tgz',
    'https://github.com/owner/repo/releases/latest/download/x.tgz',
  ])('matches %s even when the installed package name differs', spec => {
    expect(catalogEntryForInstalled([entry], 'other-name', spec, [], [])).toBe(entry)
  })
  it.each([
    'https://github.com/Owner/Repo2/releases/latest/download/x.tgz',
    'https://github.com/Owner/Repo-fork/releases/latest/download/x.tgz',
    'https://github.com/Other/Repo/releases/latest/download/x.tgz',
    'https://github.com.evil.com/Owner/Repo/releases/latest/download/x.tgz',
    'https://user@github.com/Owner/Repo/releases/latest/download/x.tgz',
    'http://github.com/Owner/Repo/releases/latest/download/x.tgz',
    base + 'latest/download/x.tgz?a=1',
    base + 'latest/download/x.tgz#f',
    base + 'latest/download/x.tgz/extra',
    base + 'download/v1.2.3/y.tgz',
    base + 'download/v1.2.3/x-1.2.4.tgz',
    'https://github.com/Owner/Repo.git/releases/latest/download/x.tgz',
  ])('does not match look-alike %s', spec => {
    expect(catalogEntryForInstalled([entry], 'other-name', spec, [], [])).toBeUndefined()
  })
})

describe('catalog sources on the client', () => {
  const acme = { id: 'acme', label: { en: 'Acme', zh: 'Acme 内部' } }
  const LIST = [
    plugin({ name: 'pub', url: 'https://github.com/o/pub' }),
    plugin({ name: 'priv', url: 'https://repo.acme/priv', source: acme }),
    plugin({ name: 'mine', url: 'https://repo.mine/mine', source: { id: 'user-1', label: { en: 'Mine' } } }),
  ]

  it('narrows the discover list to one catalog, "public" meaning the entries with no source', () => {
    const query = { category: 'all', query: '', lang: 'en', sort: 'x' }
    expect(visiblePlugins(LIST, query).map(p => p.name)).toEqual(['pub', 'priv', 'mine'])
    expect(visiblePlugins(LIST, { ...query, source: 'all' }).map(p => p.name)).toEqual(['pub', 'priv', 'mine'])
    expect(visiblePlugins(LIST, { ...query, source: 'acme' }).map(p => p.name)).toEqual(['priv'])
    expect(visiblePlugins(LIST, { ...query, source: 'public' }).map(p => p.name)).toEqual(['pub'])
    expect(visiblePlugins(LIST, { ...query, source: 'nope' })).toEqual([])
  })

  it('names a source in the reader\'s language, then English, then anything', () => {
    expect(sourceLabel(acme.label, 'zh')).toBe('Acme 内部')
    expect(sourceLabel(acme.label, 'ja')).toBe('Acme')
    expect(sourceLabel({ zh: '只有中文' }, 'en')).toBe('只有中文')
    expect(sourceLabel(undefined, 'en')).toBe('')
  })

  it('words each failure code, filling in the detail', () => {
    const t = (key: string): string => ({ srcErrAuth: 'refused ({0})', srcErrNetwork: 'no connection' } as Record<string, string>)[key] ?? key
    expect(sourceErrorText({ code: 'auth', detail: '401' }, t)).toBe('refused (401)')
    expect(sourceErrorText({ code: 'network', detail: 'x' }, t)).toBe('no connection')
    expect(sourceErrorText({ code: 'file', detail: '' }, t)).toBe('srcErrFile')
    expect(sourceErrorText(undefined, t)).toBe('no connection')
  })

  it('offers a filter only over catalogs that loaded', () => {
    const base = { id: 'x', kind: 'user' as const, label: {}, where: '', count: 1, skipped: 0, locked: false }
    expect(loadedSources(null)).toEqual([])
    expect(loadedSources({})).toEqual([])
    expect(loadedSources({ sources: [{ ...base, id: 'a', status: 'ok' }, { ...base, id: 'b', status: 'failed' }, { ...base, id: 'c', status: 'off' }] }).map(s => s.id)).toEqual(['a'])
  })
})

describe('images under the organization\'s policy', () => {
  afterEach(() => { setOrgPolicy(null) })

  it('lets an entry from an added catalog show images from its own hosts, and nobody else', () => {
    const own = ['https://img.acme.internal/a.png', 'https://github.com/o/r/raw/main/b.png', 'http://insecure.example/c.png', 'https://img.acme.internal/d.svg']
    expect(safeScreenshots(own)).toEqual(['https://github.com/o/r/raw/main/b.png'])
    expect(safeScreenshots(own, { anyHost: true })).toEqual(['https://img.acme.internal/a.png', 'https://github.com/o/r/raw/main/b.png'])
    expect(safeIcon('https://img.acme.internal/i.png')).toBeNull()
    expect(safeIcon('https://img.acme.internal/i.png', true)).toBe('https://img.acme.internal/i.png')
  })

  it('knows which hosts a public resizing service may be handed', () => {
    expect(isPublicImageHost('https://raw.githubusercontent.com/o/r/HEAD/a.png')).toBe(true)
    expect(isPublicImageHost('https://img.acme.internal/a.png')).toBe(false)
    expect(isPublicImageHost('nonsense')).toBe(false)
  })

  it('shows no outside image at all once externalImages is off — public, private, and the icon', () => {
    setOrgPolicy({ externalImages: false })
    const reasons: string[] = []
    const urls = ['https://raw.githubusercontent.com/o/r/HEAD/a.png', 'https://img.acme.internal/a.png', 'http://localhost/elsewhere.png']
    expect(safeScreenshots(urls, { anyHost: true, onReject: rejection => { reasons.push(rejection.reason) } })).toEqual([])
    expect(reasons).toEqual(['blocked by your organization', 'blocked by your organization', 'blocked by your organization'])
    expect(safeIcon('https://raw.githubusercontent.com/o/r/HEAD/i.png', true)).toBeNull()
  })

  it('still shows an image from the page\'s own origin, which is no outside contact', () => {
    vi.stubGlobal('location', new URL('http://127.0.0.1:3080/market'))
    setOrgPolicy({ externalImages: false })
    expect(safeScreenshots(['http://127.0.0.1:3080/assets/a.png', '/assets/b.png', 'http://127.0.0.1:9999/other.png'])).toEqual(['http://127.0.0.1:3080/assets/a.png', '/assets/b.png'])
    expect(safeScreenshots(['/assets/c.svg'])).toEqual([])
    vi.unstubAllGlobals()
  })

  it('asks GitHub for no README to find images in, when outside images are off', async () => {
    const fetcher = vi.fn(async () => new Response('# readme\n![shot](shot.png)'))
    vi.stubGlobal('fetch', fetcher)
    try {
      setOrgPolicy({ externalImages: false })
      expect(await pluginScreenshotCandidates({ name: 'p', owner: 'o', url: 'https://github.com/o/p-offline-test', category: 'x' })).toEqual([])
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('treats an absent policy as no restriction', () => {
    setOrgPolicy(undefined)
    expect(orgPolicy()).toEqual({ externalImages: true, comments: true, sponsors: true, selfUpdate: true, submitUrl: null })
    setOrgPolicy({ comments: false })
    expect(orgPolicy()).toEqual({ externalImages: true, comments: false, sponsors: true, selfUpdate: true, submitUrl: null })
    expect(imageAllowed('https://anywhere.example/a.png')).toBe(true)
  })
})

describe('installedRowCompatibility (#1406)', () => {
  const scanVerdict = {
    status: 'incompatible' as const, basis: 'manifest' as const,
    requirement: '>=0.2.0-rc.1 <0.3.0-0', declarations: [],
  }
  const diskVerdict = {
    status: 'compatible' as const, basis: 'manifest' as const,
    requirement: '>=0.2.0-rc.1 || >=0.3.0-0', declarations: [],
  }

  it('answers with the manifest on disk, not the catalog entry that lagged behind', () => {
    // The reported shape: 1.9.114 is installed while the catalog still lists
    // 1.9.112, so the scan judged the older range and the row went red on a
    // release that declares itself compatible (#1406).
    expect(installedRowCompatibility(
      { 'cost-meter': diskVerdict }, 'cost-meter', 'cost-meter', { 'cost-meter': scanVerdict },
    )).toBe(diskVerdict)
  })

  it('keeps the scan as the answer for a row with nothing on disk', () => {
    expect(installedRowCompatibility({}, 'ghost', 'ghost', { ghost: scanVerdict })).toBe(scanVerdict)
    expect(installedRowCompatibility(undefined, 'ghost', 'ghost', { ghost: scanVerdict })).toBe(scanVerdict)
  })

  it('draws nothing when neither source knows the package', () => {
    expect(installedRowCompatibility({}, 'ghost', null, {})).toBeUndefined()
    // A verdict for some other package is not this row's answer.
    expect(installedRowCompatibility({ other: diskVerdict }, 'ghost', null, { other: scanVerdict })).toBeUndefined()
  })
})

describe('displayLatest (#1449)', () => {
  it('shortens commit SHAs even when they begin with a digit', () => {
    expect(displayLatest('8e64111000a34cbf507aba881681e0a3acfaa02a')).toBe('8e64111')
    expect(displayLatest('deadbeefcafe')).toBe('deadbee')
    expect(displayLatest('0123456789ab')).toBe('0123456')
  })

  it('prefixes numeric semver versions with v and leaves pre-prefixed or named strings alone', () => {
    expect(displayLatest('0.2.4')).toBe('v0.2.4')
    expect(displayLatest('0.2.4-rc.1')).toBe('v0.2.4-rc.1')
    expect(displayLatest('v1.2.3')).toBe('v1.2.3')
    expect(displayLatest('main')).toBe('main')
  })
})
