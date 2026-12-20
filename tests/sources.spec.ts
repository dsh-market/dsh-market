/**
 * Registry-source parsing and install-target derivation — the security
 * boundary between curated registry URLs and what gets passed to pnpm.
 */

import { describe, expect, it } from 'vitest'
import {
  catalogReleaseSourceOf,
  sourceFallbackFor,
  githubRefOfTarget,
  findCatalogEntryForLocal, findInstalledAlias, gitAllowBuildsKey, githubRemoteIdentities, githubRepoIdentities, githubRepoIdentity, githubTargetAtCommit, gitTargetAtCommit,
  gitCommitOfTarget, gitRefOfTarget, gitUpdateTarget, gitUploadPackUrl, hostedRepoKey, installTargetFor, isGitHostedSpec, isLocalSpec, lookupRepoFromUrl, parseGitHubRemote, parseGitHubRepository, parseSourceUrl, repoOf, resolveCatalogRestore, restoreBlockedByWorkspace, restoreTargetForLocal, workspaceProtocolDeps,
} from '../src/sources.ts'

describe('parseSourceUrl', () => {
  it('accepts github repo urls, plain or with a /tree/<branch>/<subpath> suffix', () => {
    expect(parseSourceUrl('https://github.com/owner/repo')).toEqual({ repo: 'owner/repo', subpath: null })
    expect(parseSourceUrl('https://github.com/owner/repo/')).toEqual({ repo: 'owner/repo', subpath: null })
    expect(parseSourceUrl('https://github.com/o/r/tree/main/packages/theme-x'))
      .toEqual({ repo: 'o/r', subpath: 'packages/theme-x' })
    expect(repoOf('https://github.com/o/r/tree/main/sub')).toBe('o/r')
  })

  it('rejects foreign hosts, malformed urls, traversal, and charset violations', () => {
    expect(parseSourceUrl('https://evil.com/owner/repo')).toBeNull()
    expect(parseSourceUrl('https://github.com/onlyowner')).toBeNull()
    expect(parseSourceUrl('https://github.com/o/r/tree/main/../../etc')).toBeNull()
    expect(parseSourceUrl('https://github.com/o/r/tree/main/pkg%20name')).toBeNull()
    expect(parseSourceUrl('https://github.com/o/r/tree/main/pkg;rm')).toBeNull()
    expect(repoOf('nonsense')).toBeNull()
  })
})

describe('local GitHub source identity (#141)', () => {
  it('normalizes package and git remote forms without exposing transport details', () => {
    expect(parseGitHubRemote('https://github.com/GXX182/dsh-vision-bridge.git'))
      .toEqual({ repo: 'GXX182/dsh-vision-bridge' })
    expect(parseGitHubRemote('git+https://github.com/GXX182/dsh-vision-bridge.git'))
      .toEqual({ repo: 'GXX182/dsh-vision-bridge' })
    expect(parseGitHubRemote('git@github.com:GXX182/dsh-vision-bridge.git'))
      .toEqual({ repo: 'GXX182/dsh-vision-bridge' })
    expect(parseGitHubRemote('ssh://git@github.com/GXX182/dsh-vision-bridge.git'))
      .toEqual({ repo: 'GXX182/dsh-vision-bridge' })
    expect(parseGitHubRepository('owner/repo')).toEqual({ repo: 'owner/repo' })
    expect(parseGitHubRepository('github:owner/repo')).toEqual({ repo: 'owner/repo' })
    expect(parseGitHubRepository('git+ssh://git@github.com/Owner/Repo.git'))
      .toEqual({ repo: 'Owner/Repo' })
    expect(parseGitHubRemote('https://ghfast.top/https://github.com/Owner/Repo.git'))
      .toEqual({ repo: 'Owner/Repo' })
    expect(parseGitHubRemote('https://gitlab.com/GXX182/dsh-vision-bridge.git')).toBeNull()
  })

  it('builds lowercase, subpath-aware identities and rejects unsafe directories', () => {
    expect(githubRepoIdentity('https://github.com/Owner/Repo.git')).toBe('owner/repo')
    expect(githubRepoIdentity('git@github.com:Owner/Repo.git', 'packages\\Plugin'))
      .toBe('owner/repo#path:/packages/plugin')
    expect(githubRepoIdentity('https://github.com/o/r', '../escape')).toBeNull()
  })

  it('mirrors github:#path matching evidence for local monorepo packages', () => {
    expect(githubRepoIdentities('https://github.com/Owner/Repo.git'))
      .toEqual(['owner/repo'])
    expect(githubRepoIdentities('https://github.com/Owner/Repo.git', 'packages/plugin'))
      .toEqual(['owner/repo', 'owner/repo#path:/packages/plugin'])
    expect(githubRemoteIdentities('git@github.com:Owner/Repo.git', 'packages/plugin'))
      .toEqual(['owner/repo', 'owner/repo#path:/packages/plugin'])
  })
})

describe('installTargetFor', () => {
  const tarball = 'https://github.com/o/r/releases/download/v1.2.3/dsh-loop-1.2.3.tgz'

  it('prefers curated npm, then a prebuilt release tarball, before github source', () => {
    expect(installTargetFor({ url: 'https://github.com/o/r', npm: 'dsh-loop', tarball })).toBe('dsh-loop')
    expect(installTargetFor({ url: 'https://github.com/o/r', npm: '@scope/pkg' })).toBe('@scope/pkg')
    expect(installTargetFor({ url: 'https://github.com/o/r', tarball })).toBe(tarball)
    // A malformed npm name is not a way past the tarball rules: it fails the
    // name check, and the archive still has to be this repo's own.
    expect(installTargetFor({ url: 'https://github.com/o/r', npm: 'evil;rm -rf', tarball })).toBe(tarball)
    expect(installTargetFor({ url: 'https://github.com/o/r/tree/main/packages/x' }))
      .toBe('github:o/r#path:/packages/x')
    expect(installTargetFor({ url: 'https://github.com/o/r' })).toBe('github:o/r')
    expect(installTargetFor({ url: 'https://gitlab.com/o/r', tarball })).toBeNull()
  })

  it('keeps the market itself on its published npm package without a catalog npm mapping', () => {
    expect(installTargetFor({ url: 'https://github.com/dsh-market/dsh-market' })).toBe('dshmarket')
    expect(installTargetFor({ url: 'https://github.com/DSH-MARKET/DSH-MARKET', tarball })).toBe('dshmarket')
    expect(installTargetFor({ url: 'https://github.com/dsh-market/dsh-market/tree/main/packages/other' }))
      .toBe('github:dsh-market/dsh-market#path:/packages/other')
  })

  it('refuses non-release, foreign, insecure, and malformed tarball targets', () => {
    for (const rejected of [
      'https://github.com/o/r/archive/main.tar.gz',
      'https://example.com/dsh-loop.tgz',
      'http://github.com/o/r/releases/download/v1/dsh-loop.tgz',
      'https://github.com/o/r/releases/download/v1/dsh-loop.zip',
      '--config.ignore-scripts=false',
    ]) {
      expect(installTargetFor({ url: 'https://github.com/o/r', tarball: rejected })).toBe('github:o/r')
    }
  })

  /** The npm branch is repo-verified against name squatting; the tarball
   * branch has to be too, or a trusted-looking entry installs a stranger's
   * archive. Each of these is a real archive at a real GitHub Release — the
   * only thing wrong with it is whose. */
  it('refuses a release archive that is not the entry repo own', () => {
    for (const foreign of [
      'https://github.com/evil/repo/releases/download/v1/p.tgz',
      'https://github.com/o/other/releases/download/v1/p.tgz',
      'https://github.com/evil/r/releases/download/v1/p.tgz',
      // No owner or repo anywhere in the path, so nothing to bind to.
      'https://objects.githubusercontent.com/whatever/x.tgz',
      'https://release-assets.githubusercontent.com/github-production-release-asset/file.tar.gz',
    ]) {
      expect(installTargetFor({ url: 'https://github.com/o/r', tarball: foreign })).toBe('github:o/r')
    }
  })

  it('accepts the entry own release archive whatever the case, as GitHub does', () => {
    const mixed = 'https://github.com/O/R/releases/download/v1/p.tgz'
    expect(installTargetFor({ url: 'https://github.com/o/r', tarball: mixed })).toBe(mixed)
    // A monorepo entry still binds on the repo, not the subpath.
    const own = 'https://github.com/o/r/releases/latest/download/x.tgz'
    expect(installTargetFor({ url: 'https://github.com/o/r/tree/main/packages/x', tarball: own })).toBe(own)
  })
})

describe('gitAllowBuildsKey (#68/#69)', () => {
  it('derives the stable git+https key pnpm actually matches for github specs', () => {
    expect(gitAllowBuildsKey('dsh-github-intelligence', 'github:zoahdev/dsh-github-intelligence'))
      .toBe('dsh-github-intelligence@git+https://github.com/zoahdev/dsh-github-intelligence.git')
    // Subpath and ref suffixes belong to the install selector, not the repo.
    expect(gitAllowBuildsKey('plug-a', 'github:m/mono#path:/packages/plug-a'))
      .toBe('plug-a@git+https://github.com/m/mono.git')
    expect(gitAllowBuildsKey('x', 'github:o/r.git')).toBe('x@git+https://github.com/o/r.git')
  })
  it('returns null for non-github specs — npm ranges, links, tarballs', () => {
    expect(gitAllowBuildsKey('dsh-loop', '^1.2.0')).toBeNull()
    expect(gitAllowBuildsKey('dsh-loop', 'link:../dev')).toBeNull()
    expect(gitAllowBuildsKey('dsh-loop', '')).toBeNull()
  })
})

describe('githubRefOfTarget (#446)', () => {
  it('reads the branch or tag an install actually names', () => {
    expect(githubRefOfTarget('github:o/r#publish')).toBe('publish')
    expect(githubRefOfTarget('github:o/r#v2.1.0')).toBe('v2.1.0')
    // pnpm allows a ref and a subpath in one fragment.
    expect(githubRefOfTarget('github:o/r#publish&path:/packages/p')).toBe('publish')
    expect(githubRefOfTarget('github:o/r#path:/packages/p&publish')).toBe('publish')
  })

  it('answers null where the default branch is the right question', () => {
    expect(githubRefOfTarget('github:o/r')).toBeNull()
    expect(githubRefOfTarget('github:o/r#path:/packages/p')).toBeNull()
    // A pin: "is there something newer" means the default branch, and
    // resolving the pin as a ref would compare a commit against itself.
    expect(githubRefOfTarget(`github:o/r#${'a'.repeat(40)}`)).toBeNull()
    // A semver range selects a release line the ref advertisement cannot
    // answer; treating it as a branch name would look up a ref that is not
    // there and report no update at all.
    expect(githubRefOfTarget('github:o/r#semver:^1.2.0')).toBeNull()
    // Not a github spec.
    expect(githubRefOfTarget('dsh-loop@1.0.0')).toBeNull()
    expect(githubRefOfTarget('https://example.test/x.tgz')).toBeNull()
  })
})

describe('findCatalogEntryForLocal', () => {
  const plugins = [
    { name: 'dsh-loop', npm: 'dsh-loop', url: 'https://github.com/o/dsh-loop' },
    { name: 'dsh-vision-bridge', npm: null, url: 'https://github.com/ximengxiaolan/dsh-vision-bridge' },
    { name: 'dsh-vision-bridge', npm: null, url: 'https://github.com/GXX182/dsh-vision-bridge' },
  ]

  it('matches a unique name when there is no repo evidence', () => {
    expect(findCatalogEntryForLocal(plugins, 'dsh-loop')?.url).toBe('https://github.com/o/dsh-loop')
  })

  it('lets a declared repo identity pick the right same-named fork', () => {
    expect(findCatalogEntryForLocal(plugins, 'dsh-vision-bridge', ['gxx182/dsh-vision-bridge'])?.url)
      .toBe('https://github.com/GXX182/dsh-vision-bridge')
  })

  it('does not guess among same-named forks without identities or a matching hint', () => {
    expect(findCatalogEntryForLocal(plugins, 'dsh-vision-bridge')).toBeNull()
  })

  it('uses a git-origin hint only to break a same-name tie', () => {
    expect(findCatalogEntryForLocal(plugins, 'dsh-vision-bridge', [], ['ximengxiaolan/dsh-vision-bridge'])?.url)
      .toBe('https://github.com/ximengxiaolan/dsh-vision-bridge')
  })

  it('does not let a collection-root identity select a sibling /tree/ entry', () => {
    const mono = [
      { name: 'mono#plug-a', npm: null, url: 'https://github.com/m/mono/tree/main/packages/plug-a' },
      { name: 'mono#plug-b', npm: null, url: 'https://github.com/m/mono/tree/main/packages/plug-b' },
      { name: 'mono', npm: null, url: 'https://github.com/m/mono' },
    ]
    // A bare root identity cannot say WHICH package the checkout is, so it
    // must not fall through to the collection-root row while /tree/ siblings
    // exist — guessing would install the wrong plugin.
    expect(findCatalogEntryForLocal(mono, 'plug-a', ['m/mono'])).toBeNull()
    expect(findCatalogEntryForLocal(mono, 'plug-a', ['m/mono#path:/packages/plug-b'])?.name).toBe('mono#plug-b')
    expect(findCatalogEntryForLocal(mono, 'plug-a', ['m/mono', 'm/mono#path:/packages/plug-a'])?.name).toBe('mono#plug-a')
  })

  it('lets a bare root identity select a root row whose name matches the checkout', () => {
    const mono = [
      { name: 'mono#plug-a', npm: null, url: 'https://github.com/m/mono/tree/main/packages/plug-a' },
      { name: 'mono-cli', npm: null, url: 'https://github.com/m/mono' },
    ]
    expect(findCatalogEntryForLocal(mono, 'mono-cli', ['m/mono'])?.name).toBe('mono-cli')
  })

  it('does not restore a unique same-named catalog entry when repo evidence disagrees', () => {
    const plugins = [
      { name: 'dsh-humanizer', npm: 'dsh-humanizer', url: 'https://github.com/lynote-ai/dsh-humanizer' },
    ]
    expect(findCatalogEntryForLocal(plugins, 'dsh-humanizer', ['handsomeliu/dsh-humanizer'])).toBeNull()
    expect(findCatalogEntryForLocal(plugins, 'dsh-humanizer', [], ['handsomeliu/dsh-humanizer'])).toBeNull()
    expect(findCatalogEntryForLocal(plugins, 'dsh-humanizer', ['lynote-ai/dsh-humanizer'])?.url)
      .toBe('https://github.com/lynote-ai/dsh-humanizer')
  })

  it('keeps answering correctly across repeated calls against one catalog array (#589 memo)', () => {
    // The render loop calls this per card per keystroke; the memo must be
    // invisible to behavior — same inputs, same answers, null included.
    const plugins = [
      { name: 'dsh-loop', npm: 'dsh-loop', url: 'https://github.com/o/dsh-loop' },
      { name: 'dsh-vision-bridge', npm: null, url: 'https://github.com/ximengxiaolan/dsh-vision-bridge' },
      { name: 'dsh-vision-bridge', npm: null, url: 'https://github.com/GXX182/dsh-vision-bridge' },
    ]
    for (let round = 0; round < 3; round += 1) {
      expect(findCatalogEntryForLocal(plugins, 'dsh-loop')?.url).toBe('https://github.com/o/dsh-loop')
      expect(findCatalogEntryForLocal(plugins, 'dsh-vision-bridge', ['gxx182/dsh-vision-bridge'])?.url)
        .toBe('https://github.com/GXX182/dsh-vision-bridge')
      expect(findCatalogEntryForLocal(plugins, 'dsh-vision-bridge')).toBeNull()
      expect(findCatalogEntryForLocal(plugins, 'dsh-vision-bridge', [], ['ximengxiaolan/dsh-vision-bridge'])?.url)
        .toBe('https://github.com/ximengxiaolan/dsh-vision-bridge')
    }
  })

  it('treats a refetched catalog array as a fresh key, not a cache hit (#589)', () => {
    // A refetch parses a new array; the memo keys on that identity, so a
    // catalog that GAINED an entry answers with the new entry instead of a
    // stale null cached under the old array.
    const before = [
      { name: 'dsh-loop', npm: 'dsh-loop', url: 'https://github.com/o/dsh-loop' },
    ]
    expect(findCatalogEntryForLocal(before, 'dsh-vision-bridge')).toBeNull()
    const after = [
      { name: 'dsh-loop', npm: 'dsh-loop', url: 'https://github.com/o/dsh-loop' },
      { name: 'dsh-vision-bridge', npm: null, url: 'https://github.com/ximengxiaolan/dsh-vision-bridge' },
    ]
    expect(findCatalogEntryForLocal(after, 'dsh-vision-bridge')?.url)
      .toBe('https://github.com/ximengxiaolan/dsh-vision-bridge')
  })

  it('preserves catalog-order tie-breaking across multiple identities when indexed (#1338)', () => {
    const catalog = [
      { name: 'first', npm: 'first', url: 'https://github.com/a/first' },
      { name: 'second', npm: 'second', url: 'https://github.com/b/second' },
      { name: 'mono-first', npm: null, url: 'https://github.com/m/mono/tree/main/pkgs/one' },
      { name: 'mono-second', npm: null, url: 'https://github.com/m/mono/tree/main/pkgs/two' },
    ]
    // Reverse identity order must still pick the earlier catalog row.
    expect(findCatalogEntryForLocal(catalog, 'x', ['b/second', 'a/first'])?.name).toBe('first')
    expect(findCatalogEntryForLocal(catalog, 'x', ['m/mono#path:/pkgs/two', 'm/mono#path:/pkgs/one'])?.name).toBe('mono-first')
  })

  it('resolveCatalogRestore distinguishes missing catalog rows from repo mismatch', () => {
    const plugins = [
      { name: 'dsh-humanizer', npm: 'dsh-humanizer', url: 'https://github.com/lynote-ai/dsh-humanizer' },
    ]
    expect(resolveCatalogRestore(plugins, 'missing-plug')).toEqual({ ok: false, reason: 'no-catalog' })
    expect(resolveCatalogRestore(plugins, 'dsh-humanizer', ['handsomeliu/dsh-humanizer']))
      .toEqual({ ok: false, reason: 'repo-mismatch' })
    expect(resolveCatalogRestore(plugins, 'dsh-humanizer', ['lynote-ai/dsh-humanizer']))
      .toEqual({ ok: true, entry: plugins[0], verified: true })
  })

  it('marks a name-only match as unverified rather than presenting it as the source (#485)', () => {
    // A local checkout that declares no repository gives the market nothing
    // to match on, so a unique same-named catalog entry is a guess. Usually
    // a good one — the local copy is a tweaked copy of that entry — but
    // @liuwenji007's fork restored to a different author's plugin that
    // happened to share the name, which is someone else's code arriving
    // under a button labelled "restore". The match is kept; the caller is
    // told not to present it as a certainty.
    const plugins = [
      { name: 'dsh-humanizer', npm: 'dsh-humanizer', url: 'https://github.com/lynote-ai/dsh-humanizer' },
    ]
    expect(resolveCatalogRestore(plugins, 'dsh-humanizer'))
      .toEqual({ ok: true, entry: plugins[0], verified: false })
    // A hint is evidence: the entry agreed with something other than a name.
    expect(resolveCatalogRestore(plugins, 'dsh-humanizer', [], ['lynote-ai/dsh-humanizer']))
      .toEqual({ ok: true, entry: plugins[0], verified: true })
  })
})

describe('restoreTargetForLocal', () => {
  it('appends repository.directory onto a collection-root catalog target', () => {
    const entry = { url: 'https://github.com/Jesse-njx/dsh-cowork', npm: null }
    expect(restoreTargetForLocal(entry, ['jesse-njx/dsh-cowork', 'jesse-njx/dsh-cowork#path:/packages/dsh']))
      .toBe('github:Jesse-njx/dsh-cowork#path:/packages/dsh')
  })

  it('does not invent a path for a single-package catalog row', () => {
    expect(restoreTargetForLocal({ url: 'https://github.com/o/dsh-loop', npm: 'dsh-loop' }, ['o/dsh-loop']))
      .toBe('dsh-loop')
  })

  it('treats Link:/FILE: as local specs', () => {
    expect(isLocalSpec('link:../x')).toBe(true)
    expect(isLocalSpec('FILE:/tmp/x.tgz')).toBe(true)
    expect(isLocalSpec('^1.0.0')).toBe(false)
  })

  it('blocks git restores when the checkout still has workspace: dependencies', () => {
    expect(workspaceProtocolDeps({ dependencies: { '@dsh-cowork/core': 'workspace:^' } })).toEqual(['@dsh-cowork/core'])
    expect(workspaceProtocolDeps({
      optionalDependencies: { 'optional-peer': 'workspace:*' },
      peerDependencies: { 'peer-peer': 'workspace:^1.0.0' },
    })).toEqual(['optional-peer', 'peer-peer'])
    expect(workspaceProtocolDeps({ dependencies: {}, devDependencies: { dev: 'workspace:*' } })).toEqual([])
    expect(restoreBlockedByWorkspace('github:Jesse-njx/dsh-cowork#path:/packages/dsh', ['@dsh-cowork/core'])).toBe(true)
    expect(restoreBlockedByWorkspace('@dsh-cowork/plugin', ['@dsh-cowork/core'])).toBe(false)
  })
})

describe('findInstalledAlias (#27 duplicate guard)', () => {
  const tarball = 'https://github.com/o/collection/releases/download/dsh-v1.0.2/dsh-tool-1.0.2.tgz'
  const row = { name: 'collection#dsh', url: 'https://github.com/o/collection/tree/main/plugins/dsh', npm: null, tarball }
  const sibling = { name: 'collection#other', url: 'https://github.com/o/collection/tree/main/plugins/other' }
  const installed = { 'dsh-tool': tarball }

  it('recognizes a unique pinned release without opting it into release updates', () => {
    expect(findInstalledAlias(row, installed, [sibling, row])).toBe('dsh-tool')
    const namesake = { ...sibling, name: 'dsh-tool' }
    expect(findInstalledAlias(namesake, installed, [namesake, row])).toBeNull()
    expect(findInstalledAlias(row, installed, [row, { ...sibling, tarball }])).toBeNull()
    expect(findInstalledAlias(row, installed, [row, { ...row, tarball: tarball.replace('download/dsh-v1.0.2', 'latest/download') }])).toBeNull()
    expect(findInstalledAlias(row, installed)).toBeNull()
    const npm = { ...row, npm: 'other-package' }
    expect(findInstalledAlias(npm, installed, [npm])).toBeNull()
    expect(catalogReleaseSourceOf(tarball, row)).toBeNull()
  })

  it.each([
    tarball.replace('/o/', '/someone/'), tarball.replace('https:', 'http:'),
    tarball.replace('github.com', 'user@github.com'), tarball + '?download', tarball + '#file',
    tarball.replace('releases/download', 'archive'), tarball.replace('.tgz', '.zip'),
    tarball.replace('dsh-v1.0.2', '..'),
  ])('does not trust an unsupported archive even on a literal match: %s', spec => {
    const entry = { ...row, tarball: spec }
    expect(findInstalledAlias(entry, { 'dsh-tool': spec }, [entry])).toBeNull()
  })

  it('finds the same plugin installed under another name, by repo or npm identity', () => {
    const alias = { name: '@dsh-external/dsh-share', url: 'https://github.com/h/dsh-share' }
    expect(findInstalledAlias(alias, { 'dsh-share': 'github:h/dsh-share' })).toBe('dsh-share')
    expect(findInstalledAlias({ name: 'x', npm: 'dsh-share', url: 'https://github.com/h/other' }, { 'dsh-share': '^0.2.0' })).toBe('dsh-share')
    expect(findInstalledAlias(alias, {})).toBeNull()
  })

  it('never treats a same-named plugin from a DIFFERENT repo as an alias (#66)', () => {
    const installed = { 'dsh-usage-stats': 'github:Make0209/dsh-usage-stats' }
    // Same name, different repo → distinct plugin, not an alias.
    expect(findInstalledAlias(
      { name: 'dsh-usage-stats', url: 'https://github.com/Ychris12138/dsh-usage-stats' }, installed,
    )).toBeNull()
    // Same repo → the entry's own plugin, matched case-insensitively.
    expect(findInstalledAlias(
      { name: 'dsh-usage-stats', url: 'https://github.com/make0209/dsh-usage-stats' }, installed,
    )).toBe('dsh-usage-stats')
  })

  it('keeps monorepo siblings independent but matches the exact subpackage', () => {
    const installed = { 'plug-a': 'github:m/mono#path:/packages/plug-a' }
    const siblingB = { name: 'mono#plug-b', url: 'https://github.com/m/mono/tree/main/packages/plug-b' }
    const sameA = { name: 'mono#plug-a', url: 'https://github.com/m/mono/tree/main/packages/plug-a' }
    expect(findInstalledAlias(siblingB, installed)).toBeNull()
    expect(findInstalledAlias(sameA, installed)).toBe('plug-a')
    // A collection root entry still matches the pieces it was retargeted into.
    expect(findInstalledAlias({ name: 'mono', url: 'https://github.com/m/mono' }, installed)).toBe('plug-a')

    const sha = 'b0e6c57ebeeb4796017864f5cd5c66e6ba0899ec'
    const pinned = { 'plug-a': `github:m/mono#${sha}&path:/packages/plug-a` }
    expect(findInstalledAlias(siblingB, pinned)).toBeNull()
    expect(findInstalledAlias(sameA, pinned)).toBe('plug-a')
  })
})

describe('gitTargetAtCommit (#632)', () => {
  const sha = 'a'.repeat(40)

  it('pins a non-GitHub remote to the commit, replacing any ref or pin', () => {
    expect(gitTargetAtCommit('git+https://gitea.example.com/me/themer.git', sha)).toBe(`git+https://gitea.example.com/me/themer.git#${sha}`)
    expect(gitTargetAtCommit('https://gitee.com/o/r.git#main', sha)).toBe(`git+https://gitee.com/o/r.git#${sha}`)
    expect(gitTargetAtCommit(`git+ssh://git@gitlab.example.com/o/r.git#${'b'.repeat(40)}`, sha)).toBe(`git+ssh://git@gitlab.example.com/o/r.git#${sha}`)
    // A bare https remote comes back with the `git+` prefix: pnpm 11 would
    // otherwise download it as a tarball while pnpm 12 clones it.
    expect(gitTargetAtCommit('https://gitee.com/o/r.git', sha)).toBe(`git+https://gitee.com/o/r.git#${sha}`)
  })

  it('refuses what the host cannot express or what is not a plain git remote', () => {
    expect(gitTargetAtCommit('git+https://gitea.example.com/me/mono.git#path:/packages/a', sha)).toBeNull()
    expect(gitTargetAtCommit('git+https://gitea.example.com/me/mono.git#main&path:/packages/a', sha)).toBeNull()
    expect(gitTargetAtCommit('github:o/r', sha)).toBeNull()
    expect(gitTargetAtCommit(`https://codeload.github.com/o/r/tar.gz/${'c'.repeat(40)}`, sha)).toBeNull()
    expect(gitTargetAtCommit('dsh-loop', sha)).toBeNull()
    // pnpm does not read the scp-like spelling as a git source at all: on
    // 9.15.4 and 12.4.1 `pnpm add git@host:o/r.git` exits 0 having written a
    // `link:` dependency named `git`.
    expect(gitTargetAtCommit('git@gitlab.example.com:o/r.git#v1.2.0', sha)).toBeNull()
    expect(gitTargetAtCommit('git+https://gitea.example.com/me/themer.git', 'main')).toBeNull()
  })
})

describe('githubTargetAtCommit', () => {
  const sha = 'b0e6c57ebeeb4796017864f5cd5c66e6ba0899ec'

  it('replaces the revision while preserving one valid monorepo subpath', () => {
    expect(githubTargetAtCommit('github:o/r', sha)).toBe(`github:o/r#${sha}`)
    expect(githubTargetAtCommit('github:o/r#main', sha)).toBe(`github:o/r#${sha}`)
    expect(githubTargetAtCommit('github:o/r#main&path:/packages/x', sha))
      .toBe(`github:o/r#${sha}&path:/packages/x`)
  })

  it('refuses non-github targets and invalid commits', () => {
    expect(githubTargetAtCommit('dsh-loop', sha)).toBeNull()
    expect(githubTargetAtCommit('github:o/r', 'short')).toBeNull()
  })
})

describe('lookupRepoFromUrl (display/lookup only — NOT for install/rollback)', () => {
  it('extracts repo from catalog Release asset URLs', () => {
    expect(lookupRepoFromUrl('https://github.com/owner/repo/releases/latest/download/plugin-1.0.0.tgz'))
      .toBe('https://github.com/owner/repo')
    expect(lookupRepoFromUrl('https://github.com/owner/repo/releases/download/v1.0.0/plugin-1.0.0.tgz'))
      .toBe('https://github.com/owner/repo')
    expect(lookupRepoFromUrl('https://github.com/owner/repo/releases/download/v1.0.0/plugin-1.0.0.tar.gz'))
      .toBe('https://github.com/owner/repo')
  })

  it('returns null for non-Release-asset URLs', () => {
    expect(lookupRepoFromUrl('https://github.com/owner/repo/archive/refs/heads/main.tar.gz')).toBeNull()
    expect(lookupRepoFromUrl('https://codeload.github.com/owner/repo/tar.gz/' + 'a'.repeat(40))).toBeNull()
    expect(lookupRepoFromUrl('dsh-loop')).toBeNull()
    expect(lookupRepoFromUrl('@scope/pkg')).toBeNull()
  })
})

describe('isGitHostedSpec / gitUpdateTarget (#525)', () => {
  const SHA = 'a'.repeat(40)

  it('recognizes private-host git transports that repoOfTarget rejects', () => {
    expect(isGitHostedSpec('git+https://gitea.example.com/me/plug.git')).toBe(true)
    expect(isGitHostedSpec('https://gitea.example.com/me/plug.git')).toBe(true)
    expect(isGitHostedSpec('https://gitea.example.com/me/plug')).toBe(true)
    expect(isGitHostedSpec(`git+https://gitea.example.com/me/plug.git#${SHA}`)).toBe(true)
    expect(isGitHostedSpec('git@gitea.example.com:me/plug.git')).toBe(true)
    expect(isGitHostedSpec('github:owner/repo')).toBe(true)
  })

  it('does not treat registry names or local checkouts as git-hosted', () => {
    expect(isGitHostedSpec('themer')).toBe(false)
    expect(isGitHostedSpec('@scope/themer')).toBe(false)
    expect(isGitHostedSpec('owner/themer')).toBe(false)
    expect(isGitHostedSpec('link:../themer')).toBe(false)
    expect(isGitHostedSpec('file:/tmp/themer.tgz')).toBe(false)
    expect(isGitHostedSpec('^1.2.3')).toBe(false)
    expect(isGitHostedSpec('https://registry.npmjs.org/themer/-/themer-1.0.0.tgz')).toBe(false)
    expect(isGitHostedSpec('https://github.com/o/r/releases/latest/download/p.tgz')).toBe(false)
  })

  it('strips a commit pin so update re-resolves HEAD, and reads the pin back', () => {
    const pinned = `git+https://gitea.example.com/me/plug.git#${SHA}`
    expect(gitCommitOfTarget(pinned)).toBe(SHA)
    expect(gitUpdateTarget(pinned)).toBe('git+https://gitea.example.com/me/plug.git')
    expect(gitUpdateTarget('git+https://gitea.example.com/me/plug.git'))
      .toBe('git+https://gitea.example.com/me/plug.git')
    expect(gitUpdateTarget('https://gitea.example.com/me/plug'))
      .toBe('https://gitea.example.com/me/plug')
  })

  it('rewrites github.com git+https installs back to github: for update', () => {
    expect(gitUpdateTarget('git+https://github.com/o/r.git')).toBe('github:o/r')
    expect(gitUpdateTarget(`git+https://github.com/o/r.git#${SHA}`)).toBe('github:o/r')
  })

  it('strips userinfo from the smart-HTTP probe URL', () => {
    expect(gitUploadPackUrl('git+https://user:secret@gitea.example.com/me/plug.git'))
      .toBe('https://gitea.example.com/me/plug.git/info/refs?service=git-upload-pack')
  })
})


  it('does not conflate "no evidence" with "an empty-string identity" in the memo key (#589)', () => {
    // `[]` and `['']` serialize differently under the JSON key; the matcher
    // treats them differently (an empty-string identity enters the evidence
    // branch and refuses to guess), so a cache hit must never collapse them.
    const plugins = [
      { name: 'dsh-loop', npm: 'dsh-loop', url: 'https://github.com/o/dsh-loop' },
    ]
    expect(findCatalogEntryForLocal(plugins, 'dsh-loop', [])?.url).toBe('https://github.com/o/dsh-loop')
    expect(findCatalogEntryForLocal(plugins, 'dsh-loop', [''])).toBeNull()
    expect(findCatalogEntryForLocal(plugins, 'dsh-loop', [])?.url).toBe('https://github.com/o/dsh-loop')
  })

describe('host shorthands pnpm writes back: gitlab: / bitbucket: (#637)', () => {
  const SHA = 'a'.repeat(40)
  const OTHER = 'b'.repeat(40)

  it('reads every shorthand pnpm hands to git as a git source', () => {
    expect(isGitHostedSpec('gitlab:me/themer')).toBe(true)
    expect(isGitHostedSpec('bitbucket:me/themer')).toBe(true)
    // GitLab groups nest; this is a real installable spelling.
    expect(isGitHostedSpec('gitlab:group/subgroup/themer')).toBe(true)
    expect(isGitHostedSpec(`gitlab:me/themer#${SHA}`)).toBe(true)
  })

  it('leaves a host pnpm does NOT parse as git to the npm branch', () => {
    // Measured on pnpm 12.4.1: both of these resolve against the registry
    // (`registry…/gist%3A<id>`), so treating them as git sources would send a
    // registry install down the git path.
    expect(isGitHostedSpec('gist:0123456789abcdef0123456789abcdef')).toBe(false)
    expect(isGitHostedSpec('sourcehut:~me/themer')).toBe(false)
  })

  it('sends the shorthand back to pnpm on update, dropping only a commit pin', () => {
    // Deliberately NOT rewritten to `git+https://gitlab.com/me/themer.git`:
    // pnpm writes the shorthand back into the manifest whichever spelling it
    // is given, so rewriting would leave the target we sent and the spec we
    // later read disagreeing.
    expect(gitUpdateTarget('gitlab:me/themer')).toBe('gitlab:me/themer')
    expect(gitUpdateTarget(`gitlab:me/themer#${SHA}`)).toBe('gitlab:me/themer')
    expect(gitUpdateTarget('bitbucket:me/themer#v1.2.0')).toBe('bitbucket:me/themer#v1.2.0')
  })

  it('pins a rollback to the shorthand at a commit, and refuses a path selector', () => {
    expect(gitTargetAtCommit('gitlab:me/themer', SHA)).toBe(`gitlab:me/themer#${SHA}`)
    expect(gitTargetAtCommit(`gitlab:me/themer#${OTHER}`, SHA)).toBe(`gitlab:me/themer#${SHA}`)
    expect(gitTargetAtCommit('bitbucket:me/themer', SHA)).toBe(`bitbucket:me/themer#${SHA}`)
    // Unmeasured grammar: declining beats restoring a sibling package.
    expect(gitTargetAtCommit('gitlab:me/mono#path:/packages/themer', SHA)).toBeNull()
    // github: keeps its own first-class path (githubTargetAtCommit).
    expect(gitTargetAtCommit('github:o/r', SHA)).toBeNull()
  })

  it("probes the host's own clone URL, .git suffix included", () => {
    // gitlab.com answers the ref advertisement on `…/repo.git/info/refs` and
    // 301s on `…/repo/info/refs`; bitbucket.org answers both.
    expect(gitUploadPackUrl('gitlab:group/subgroup/themer'))
      .toBe('https://gitlab.com/group/subgroup/themer.git/info/refs?service=git-upload-pack')
    expect(gitUploadPackUrl('bitbucket:me/themer'))
      .toBe('https://bitbucket.org/me/themer.git/info/refs?service=git-upload-pack')
  })

  it('gives one repository the same identity in every spelling, and keeps hosts apart', () => {
    expect(hostedRepoKey('gitlab:Me/Themer')).toBe('gitlab.com/me/themer')
    expect(hostedRepoKey('git+https://gitlab.com/me/themer.git')).toBe('gitlab.com/me/themer')
    expect(hostedRepoKey(`gitlab:me/themer#${SHA}`)).toBe('gitlab.com/me/themer')
    expect(hostedRepoKey('gitlab:group/subgroup/themer')).toBe('gitlab.com/group/subgroup/themer')
    expect(hostedRepoKey('bitbucket:me/themer')).toBe('bitbucket.org/me/themer')
    // The same owner/repo on three hosts is three plugins.
    expect(new Set([
      hostedRepoKey('github:me/themer'),
      hostedRepoKey('gitlab:me/themer'),
      hostedRepoKey('bitbucket:me/themer'),
    ]).size).toBe(3)
    expect(hostedRepoKey(`https://codeload.github.com/me/themer/tar.gz/${SHA}`)).toBe('github.com/me/themer')
    // A region proxy carries the real URL after its own; the proxy is not the
    // repository's host.
    expect(hostedRepoKey(`https://proxy.example.com/https://codeload.github.com/me/themer/tar.gz/${SHA}`))
      .toBe('github.com/me/themer')
    expect(hostedRepoKey('git@gitea.example.com:me/themer.git')).toBe('gitea.example.com/me/themer')
    expect(hostedRepoKey('themer')).toBeNull()
    expect(hostedRepoKey('link:../themer')).toBeNull()
  })
  it('classifies a malformed shorthand as a broken git source, not as an npm name', () => {
    // Looser than parseHostShorthand on purpose: pnpm hands the whole scheme
    // to git whatever follows it, so these are git sources that will fail to
    // resolve — never names to look up on the registry, which is the failure
    // #525 and #637 are both about.
    expect(isGitHostedSpec('gitlab:me')).toBe(true)
    expect(isGitHostedSpec('bitbucket:a/b/c')).toBe(true)
    // The identity built FROM a spec stays strict, because it is used to
    // build URLs and to compare plugins.
    expect(hostedRepoKey('gitlab:me')).toBeNull()
    expect(hostedRepoKey('bitbucket:a/b/c')).toBeNull()
    expect(hostedRepoKey('github:o/r/x')).toBeNull()
    expect(hostedRepoKey('gitlab:me/the$mer')).toBeNull()
    // Traversal passes the charset but is not a repository name, and the
    // clone URL is built from this.
    expect(hostedRepoKey('gitlab:me/../other')).toBeNull()
    expect(gitUploadPackUrl('gitlab:me/../other')).toBeNull()
  })

  it('reads the scheme case-insensitively', () => {
    expect(hostedRepoKey('GitLab:Me/Themer')).toBe('gitlab.com/me/themer')
  })

  it('keeps a port in the identity — two instances on one machine are two hosts', () => {
    expect(hostedRepoKey('git+https://git.example.com:8443/me/themer.git'))
      .toBe('git.example.com:8443/me/themer')
    expect(hostedRepoKey('git+https://git.example.com/me/themer.git'))
      .toBe('git.example.com/me/themer')
  })

  it('never strips a commit pin that a path: selector hangs off', () => {
    // Dropping the pin drops the whole fragment, and the install that follows
    // is the repository ROOT under the plugin's name.
    const mono = `gitlab:me/mono#${SHA}&path:/packages/themer`
    expect(gitUpdateTarget(mono)).toBe(mono)
    const gitea = `git+https://gitea.example.com/me/mono.git#${SHA}&path:/packages/themer`
    expect(gitUpdateTarget(gitea)).toBe(gitea)
  })

  it('names the ref an install selected, so the check compares that line (#446)', () => {
    expect(gitRefOfTarget('gitlab:me/themer#next')).toBe('next')
    expect(gitRefOfTarget('bitbucket:me/themer#v1.2.0')).toBe('v1.2.0')
    expect(gitRefOfTarget('git+https://gitea.example.com/me/themer.git#next')).toBe('next')
    // A pin and a semver range both mean "compare against the default branch".
    expect(gitRefOfTarget(`gitlab:me/themer#${SHA}`)).toBeNull()
    expect(gitRefOfTarget('gitlab:me/themer#semver:^1.2.0')).toBeNull()
    expect(gitRefOfTarget('gitlab:me/themer')).toBeNull()
    // github: keeps its own extractor; an npm name has no ref at all.
    expect(gitRefOfTarget('github:o/r#next')).toBeNull()
    expect(gitRefOfTarget('themer')).toBeNull()
  })
})

describe('sourceFallbackFor (#797)', () => {
  const tarball = 'https://github.com/o/r/releases/download/v1.2.3/dsh-loop-1.2.3.tgz'
  const entry = { url: 'https://github.com/o/r', tarball }

  it('names the entry\'s own GitHub source for its verified release archive', () => {
    expect(sourceFallbackFor(entry, tarball)).toBe('github:o/r')
    // A monorepo entry keeps its subpath, the same as it would have installed.
    expect(sourceFallbackFor({ url: 'https://github.com/o/r/tree/main/packages/p', tarball }, tarball))
      .toBe('github:o/r#path:/packages/p')
  })

  it('is the same source installTargetFor falls to when there is no archive', () => {
    expect(sourceFallbackFor(entry, tarball)).toBe(installTargetFor({ url: entry.url }))
  })

  it('refuses every target that was not this entry\'s verified archive', () => {
    // An npm install, an already-source install, and an archive the entry
    // does not carry: none of them is a failure to degrade from.
    expect(sourceFallbackFor({ ...entry, npm: 'dsh-loop' }, 'dsh-loop')).toBeNull()
    expect(sourceFallbackFor(entry, 'github:o/r')).toBeNull()
    expect(sourceFallbackFor(entry, 'https://github.com/o/r/releases/download/v9/other.tgz')).toBeNull()
  })

  it('does not turn a foreign archive into a retry, so the repo binding stays the only authority', () => {
    // releaseTarballTarget refuses an archive from another owner; the fallback
    // must not become a way to reach that entry's source after all.
    const foreign = 'https://github.com/evil/repo/releases/download/v1/p.tgz'
    expect(sourceFallbackFor({ url: 'https://github.com/good/plugin', tarball: foreign }, foreign)).toBeNull()
  })

  it('has nothing to fall back to for an unsupported source url', () => {
    expect(sourceFallbackFor({ url: 'https://gitlab.com/o/r', tarball }, tarball)).toBeNull()
  })
})
