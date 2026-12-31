/**
 * UI flow tests: exercise the full browser-driven journeys — browse,
 * install, update-check, update, theme switch, uninstall — through the REAL
 * route/orchestration/profile layers, with only the process and network
 * boundaries replaced:
 *
 * - dsh-cli.ts   → FakeDsh: a programmable executor that performs real
 *                  filesystem effects on a tmp profile (package.json +
 *                  node_modules), with scriptable npm state ("latest is
 *                  1.2.0"), minimumReleaseAge silent-stale mode, and
 *                  hoist-drift failure injection. This is what lets CI test
 *                  the update logic WITHOUT publishing npm versions.
 * - registry.ts  → fixed curated registry (with a theme category)
 * - hot.ts       → in-memory mount table
 * - global fetch → fake npm/github APIs; a request no stub answers is
 *                  refused, never sent
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { load } from 'js-yaml'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { localizeBilingual } from '../src/client/market-data.ts'

// ---------------------------------------------------------------- FakeDsh
// Mutable per-test state driving the fake executor and fake npm API.
const fake = vi.hoisted(() => ({
  profileDir: '',
  /** name → { versions: v→{manifest, artifacts}, latest } */
  npm: {} as Record<string, { versions: Record<string, { manifest: unknown; artifacts?: string[]; artifactContents?: Record<string, string> }>; latest: string }>,
  /** github:owner/repo target → packages it installs (or a junk collection) */
  repos: {} as Record<string, { name: string; manifest: unknown; artifacts?: string[]; junkChildren?: string[]; lockCommit?: string; byCommit?: Record<string, { manifest: unknown; artifacts?: string[] }> }>,
  /** Prebuilt Release archive URL → the package it installs (#250). A third
   * target shape beside npm names and github: shortcuts, and the only one
   * that must never have a dist-tag appended to it. */
  tarballs: {} as Record<string, { name: string; manifest: unknown; artifacts?: string[]; artifactContents?: Record<string, string> }>,
  /**
   * pnpm 11.0-11.8 under `nodeLinker: hoisted` records no `integrity` for a
   * bare release-asset URL and refuses it before linking anything (#797,
   * measured on 11.7.0 and 11.8.0). Every http(s) add fails that way while
   * set; `github:` targets are unaffected, as they are on those versions.
   */
  tarballWithoutIntegrity: false,
  /**
   * After the next successful npm add, remove this package from
   * `dsh.profile.bundles` while leaving it in `dependencies` — the host's own
   * reconcile losing a row (#720). Consumed once.
   */
  dropBundleRowAfterAdd: null as string | null,
  /**
   * After the next successful remove, drop this bystander package from
   * `dsh.profile.bundles` while leaving it in `dependencies` (#1384). Consumed once.
   */
  dropBundleRowAfterRemove: null as string | null,
  /** Answer every http(s) add with this stderr instead (a failure that is NOT the integrity one). */
  tarballFailsWith: '',
  /** Simulate pnpm minimumReleaseAge: adds resolve to the ALREADY INSTALLED version, exit 0. */
  staleUpdates: false,
  /**
   * pnpm's fresh-release hold on a FRESH install (#594): a bare name or
   * dist-tag resolves to this mature version, exit 0, and says nothing. The
   * exact young `latest` is modelled as the explicit-minimumReleaseAge case:
   * refused with NO_MATURE_MATCHING_VERSION until the one-shot bypass is
   * passed. (A profile on pnpm's default policy installs the exact version
   * outright and records it in minimumReleaseAgeExclude.)
   */
  /**
   * pnpm's fresh-release hold on a FRESH install (#594). A bare name or
   * dist-tag resolves to `mature`, exit 0, and says nothing. The exact young
   * `latest` depends on the profile: with minimumReleaseAge left at pnpm's
   * default (`strict: false`) it installs and pnpm records an exclusion; set
   * explicitly (`strict: true`) it is refused with NO_MATURE_MATCHING_VERSION
   * unless the one-shot bypass is passed.
   */
  releaseHold: null as { mature: string; strict: boolean } | null,
  /** Resolve the next npm add to this version even though the dist-tag points elsewhere. */
  resolvedNpmVersionOnce: null as string | null,
  /** Fail the next N mutating commands with the hoist-pattern drift error. */
  hoistDiffTimes: 0,
  /** Simulate a too-young release in the lockfile (#39): every mutation
   * fails pnpm's supply-chain verification unless the one-shot
   * --config.minimum-release-age=0 override is passed — the spelling every
   * pnpm major honours; the native CLI from 12.3.0 ignores the camelCase
   * one (#600). Real pnpm behavior is pinned in
   * tests/pnpm-behavior.compat.spec.ts. */
  youngLockfile: false,
  /** When set, every command awaits this before acting (concurrency tests). */
  gate: null as Promise<void> | null,
  /** Set by the mocked cancelActive: the in-flight command resolves cancelled. */
  cancelNext: false,
  /**
   * With cancelNext: the cancel lands while pnpm is swapping this package's
   * directory (#663). pnpm empties the target before retrying the rename, so
   * the listed files of the old build are already gone when it stops.
   */
  cancelClears: null as { name: string; cleared: string[] } | null,
  /**
   * Fail the next remove AFTER deleting node_modules but WITHOUT saving
   * package.json — pnpm's real half-uninstall shape (#65's mirror image:
   * files are gone, the manifest entry survives, the next boot's loader
   * misses its modules and the profile dies to activate).
   */
  failNextRemoveHalfGone: false,
  /** stderr for failNextRemoveHalfGone; default is the EPERM half-unlink. */
  failNextRemoveHalfGoneStderr: '',
  /**
   * Fail the next remove with exit 1 and this stderr, touching nothing —
   * a non-retryable pnpm failure (EPERM etc.) with the package intact.
   */
  failNextRemoveOnce: '',
  /** Appended to the next add's stdout (e.g. pnpm's Ignored build scripts line). */
  buildScriptOutputOnce: '',
/** Fail the next add with exit 1 and this stderr (e.g. ERR_PNPM_IGNORED_BUILDS, #68/#69). */
  failNextAddStderrOnce: '',
  /**
   * How many consecutive adds `failNextAddStderrOnce` applies to before it
   * clears. Default 1. Set to 2 for #927's same-argv retry then the route's
   * bare-name fallback (#594).
   */
  failNextAddStderrTimes: 1,
  /** Written to pnpm-lock.yaml just before failNextAddStderrOnce fails the add (#701). */
  lockOnFailure: null as string | null,
  /**
   * Fail the next npm add with exit 1 and this stderr AFTER writing
   * package.json/node_modules — pnpm's real order (#65, #69): the manifest
   * is written before registry fetches and the build-script check run.
   */
  failAfterWriteStderrOnce: '',
  /** Keep the dependency spec unchanged while the next npm add replaces its
   * package files, matching a range that already admits the new version. */
  preserveManifestOnNextAdd: false,
  /** Override only the next npm add's extracted bytes, then return to the
   * canonical package definition. Models pnpm replacing bytes before a later
   * hard failure while the resolved version and lock identity stay equal. */
  artifactContentsOnNextAdd: null as Record<string, string> | null,
  /** Fail one exact add target after writing, without affecting the update attempt before it. */
  failAddTargetOnce: null as { target: string; stderr: string } | null,
  /**
   * The running host holds this package's files open (#608): every npm add
   * of it writes package.json the way the host does before pnpm runs (#65)
   * and pnpm-lock.yaml the way pnpm does before it links, clears the listed
   * files of the old build (pnpm removes what it can of the target directory
   * before retrying the rename), then fails the rename with EPERM. The rest
   * of node_modules stays as it was. Persists like the handle does, so a
   * rollback add hits it too.
   */
  hostHoldsOpen: null as { name: string; cleared?: string[] } | null,
  /**
   * Make the lockfile un-RESTORABLE during that same locked failure (#663
   * review): the capture before the run succeeded (it was a readable file),
   * and pnpm then left something the market cannot put back. A directory is
   * the portable way to say that — renaming a file over it is refused.
   */
  wreckLockOnLockedFailure: false,
  /** Simulate dsh adding a profile bundle before that same add later fails (#339). */
  profileBundleOnNextAdd: null as string | null,
  /** Make restore's bulk install fail so its per-plugin fallback is exercised. */
  failInstallOnce: false,
  captureBundlesOnNextAdd: false,
  bundlesBeforeFallbackAdd: null as string[] | null,
  /** True while a fake command is in flight (mirrors the real activeChild). */
  running: false,
  calls: [] as string[][],
}))

vi.mock('../src/dsh-cli.ts', async (importOriginal) => {
  const { acceptsManagedAddTarget } = await importOriginal<typeof import('../src/dsh-cli.ts')>()
  function writePkg(name: string, manifest: unknown, artifacts: string[] = [], artifactContents: Record<string, string> = {}): void {
    const root = join(fake.profileDir, 'node_modules', name)
    // Replace, do not merge: pnpm swaps the package directory when the
    // version changes, so files the NEW version does not ship must be gone.
    // Merging let a stale artifact from the previous version stand in for a
    // missing one and hid #159 from this suite entirely.
    rmSync(root, { recursive: true, force: true })
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest))
    for (const rel of artifacts) {
      mkdirSync(join(root, rel, '..'), { recursive: true })
      writeFileSync(join(root, rel), artifactContents[rel] ?? '')
    }
  }
  function readManifest(): {
    dependencies?: Record<string, string>
    dsh?: { profile?: { bundles?: string[] } }
  } {
    return JSON.parse(readFileSync(join(fake.profileDir, 'package.json'), 'utf8'))
  }
  function writeLockCommit(repo: string, commit: string): void {
    const path = join(fake.profileDir, 'pnpm-lock.yaml')
    const existing = existsSync(path) ? readFileSync(path, 'utf8') : ''
    const replaced = existing.includes('codeload.github.com')
      ? existing.replace(/codeload\.github\.com\/([^/\s]+\/[^/\s]+)\/tar\.gz\/[0-9a-f]{40}/g, `codeload.github.com/${repo}/tar.gz/${commit}`)
      : `lockfileVersion: 9\n  resolution: {tarball: https://codeload.github.com/${repo}/tar.gz/${commit}}\n`
    writeFileSync(path, replaced)
  }
  // pnpm resolves a gitlab.com / bitbucket.org install to that host's archive
  // tarball — the commit is inside the URL and there is no `type: git` entry
  // (measured on 12.4.1, #637).
  function writeArchiveLockCommit(scheme: string, path: string, commit: string): void {
    const file = join(fake.profileDir, 'pnpm-lock.yaml')
    const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const repoName = path.split('/').pop()!
    const url = scheme === 'gitlab'
      ? `https://gitlab.com/${path}/-/archive/${commit}/${repoName}-${commit}.tar.gz`
      : `https://bitbucket.org/${path}/get/${commit}.tar.gz`
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const own = new RegExp(
      `https://(?:gitlab\\.com|bitbucket\\.org)/${escaped}/(?:-/archive/[0-9a-f]{40}/[^\\s,}]+|get/[0-9a-f]{40}\\.tar\\.gz)`,
      'g',
    )
    const replaced = existing.replace(own, url)
    writeFileSync(file, replaced !== existing
      ? replaced
      : `${existing === '' ? 'lockfileVersion: 9\n' : existing}  resolution: {gitHosted: true, tarball: ${url}}\n`)
  }
  // pnpm records a non-codeload git install as `resolution: {commit, repo, type: git}`.
  // A subpath install additionally carries `path:`, and pnpm writes it between
  // the commit and the repo (measured on 11.7.0 and 12.4.1) — the identity
  // reads match on it, so the fake has to write it or a monorepo subpath
  // install cannot be identified at all.
  function writeGitLockCommit(repo: string, commit: string, subpath?: string): void {
    const path = join(fake.profileDir, 'pnpm-lock.yaml')
    const existing = existsSync(path) ? readFileSync(path, 'utf8') : ''
    const selector = subpath === undefined ? '' : `path: ${subpath}, `
    const line = `  resolution: {commit: ${commit}, ${selector}repo: ${repo}, type: git}`
    const own = new RegExp(`  resolution: \\{commit: [0-9a-f]{40}, (?:path: [^,]+, )?repo: ${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, type: git\\}`)
    writeFileSync(path, own.test(existing)
      ? existing.replace(own, line)
      : `${existing === '' ? 'lockfileVersion: 9\n' : existing}${line}\n`)
  }
  function writeNpmLock(name: string, spec: string, version: string): void {
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      `      ${name}:`,
      `        specifier: ${spec}`,
      `        version: ${version}`,
      'packages:',
      `  ${name}@${version}: {}`,
      'snapshots:',
      `  ${name}@${version}: {}`,
      '',
    ].join('\n'))
  }
  function lockedNpmVersion(name: string): string | null {
    const path = join(fake.profileDir, 'pnpm-lock.yaml')
    if (!existsSync(path)) return null
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`\\n\\s{6}${escaped}:\\r?\\n\\s{8}specifier:[^\\n]*\\r?\\n\\s{8}version:\\s*([^\\s(]+)`)
      .exec(readFileSync(path, 'utf8'))?.[1] ?? null
  }
  function writeDep(name: string, spec: string): void {
    const manifest = readManifest()
    manifest.dependencies = { ...manifest.dependencies, [name]: spec }
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
  }
  function appendProfileBundle(name: string): void {
    const manifest = readManifest()
    manifest.dsh ??= {}
    manifest.dsh.profile ??= {}
    const bundles = manifest.dsh.profile.bundles ?? []
    if (!bundles.includes(name)) manifest.dsh.profile.bundles = [...bundles, name]
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
  }
  function removeDep(name: string): void {
    const manifest = readManifest()
    if (manifest.dependencies) delete manifest.dependencies[name]
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
    rmSync(join(fake.profileDir, 'node_modules', name), { recursive: true, force: true })
  }
  async function runDshPlugin(_profile: string, args: string[]): Promise<unknown> {
    fake.calls.push(args)
    fake.running = true
    try {
      return await execute(args)
    } finally {
      fake.running = false
    }
  }
  // Build-env source, same live-source contract as the real module (#336):
  // the routes set it at mount and restore the previous source at teardown.
  let buildEnvSource: () => Readonly<Record<string, string>> = () => ({})
  function setBuildEnvSource(source: () => Readonly<Record<string, string>>): () => Readonly<Record<string, string>> {
    const previous = buildEnvSource
    buildEnvSource = source
    hot.buildEnvSource = source
    return previous
  }
  async function execute(args: string[]): Promise<unknown> {
    if (fake.gate !== null) await fake.gate
    if (fake.cancelNext) {
      fake.cancelNext = false
      if (fake.cancelClears !== null) {
        for (const rel of fake.cancelClears.cleared) rmSync(join(fake.profileDir, 'node_modules', fake.cancelClears.name, rel), { force: true })
        fake.cancelClears = null
      }
      return { exitCode: null, timedOut: false, stdout: '', stderr: '', cancelled: true }
    }
    const positional = args.filter(a => !a.startsWith('-'))
    const cmd = positional[0]
    const ok = { exitCode: 0, timedOut: false, stdout: '', stderr: '', cancelled: false }
    if (fake.youngLockfile && !args.includes('--config.minimum-release-age=0')) {
      return {
        exitCode: 1, timedOut: false, stdout: '', cancelled: false,
        stderr: '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n  dsh-loop@1.0.0 was published at 2026-08-15T00:00:00.000Z, within the minimumReleaseAge cutoff',
      }
    }
    if (cmd === 'install') {
      if (fake.failInstallOnce) {
        fake.failInstallOnce = false
        return { ...ok, exitCode: 1, stderr: 'dsh: pnpm failed in profile directory' }
      }
      // pnpm install rematerializes whatever package.json currently pins,
      // independent of the registry's latest dist-tag.
      const manifest = readManifest()
      for (const [depName, spec] of Object.entries(manifest.dependencies ?? {})) {
        const pkg = fake.npm[depName]
        if (pkg === undefined) continue
        const match = /^\^?(\d+\.\d+\.\d+)$/.exec(spec)
        if (match === null) continue
        const version = match[1]
        const def = pkg.versions[version]
        if (def === undefined) continue
        writePkg(depName, { version, ...(def.manifest as object) }, def.artifacts, def.artifactContents)
      }
      return ok
    }
    if (cmd === 'add' && fake.captureBundlesOnNextAdd) {
      fake.captureBundlesOnNextAdd = false
      const manifest = readManifest() as { dsh?: { profile?: { bundles?: string[] } } }
      fake.bundlesBeforeFallbackAdd = [...(manifest.dsh?.profile?.bundles ?? [])]
    }
    if (fake.hoistDiffTimes > 0) {
      fake.hoistDiffTimes--
      return { exitCode: 1, timedOut: false, stdout: '', stderr: 'ERR_PNPM_PUBLIC_HOIST_PATTERN_DIFF  Run "pnpm install" to recreate the modules directory.', cancelled: false }
    }
    let target = positional[positional.length - 1]
    if (cmd === 'update') {
      // `pnpm update <name>` re-resolves the named dependency inside the
      // specifier the manifest already carries. FakeDsh replays that as an
      // add of the current spec, so a floating git spec lands on the repo's
      // current commit and every add-side fault flag still applies (#562).
      const spec = readManifest().dependencies?.[target]
      if (spec === undefined) return { exitCode: 1, timedOut: false, stdout: '', stderr: `fake dsh: ${target} is not installed`, cancelled: false }
      // The shorthands belong in this list for the same reason they belong
      // in isGitHostedSpec: `gitlab:me/themer` is a source, not the version
      // half of `themer@…` (#637).
      target = /^(github:|gitlab:|bitbucket:|git\+|git@|https?:)/.test(spec) ? spec : `${target}@${spec}`
    }
    if (cmd === 'remove') {
      if (fake.failNextRemoveOnce !== '') {
        const stderr = fake.failNextRemoveOnce
        fake.failNextRemoveOnce = ''
        return { exitCode: 1, timedOut: false, stdout: '', stderr, cancelled: false }
      }
      if (fake.failNextRemoveHalfGone) {
        fake.failNextRemoveHalfGone = false
        rmSync(join(fake.profileDir, 'node_modules', target), { recursive: true, force: true })
        const stderr = fake.failNextRemoveHalfGoneStderr !== ''
          ? fake.failNextRemoveHalfGoneStderr
          : 'EPERM: operation not permitted, unlink …\\node_modules\\dsh-loop\\package.json'
        fake.failNextRemoveHalfGoneStderr = ''
        return { exitCode: 1, timedOut: false, stdout: '', cancelled: false, stderr }
      }
      removeDep(target)
      if (fake.dropBundleRowAfterRemove !== null) {
        const manifest = readManifest()
        const bundles = manifest.dsh?.profile?.bundles ?? []
        manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: bundles.filter(row => row !== fake.dropBundleRowAfterRemove) } }
        writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
        fake.dropBundleRowAfterRemove = null
      }
      return ok
    }
    // cmd === 'add'
    if (fake.failNextAddStderrOnce !== '') {
      const stderr = fake.failNextAddStderrOnce
      fake.failNextAddStderrTimes -= 1
      if (fake.failNextAddStderrTimes <= 0) {
        fake.failNextAddStderrOnce = ''
        fake.failNextAddStderrTimes = 1
      }
      // pnpm writes the lockfile before it links; a crash between the two
      // leaves the new lock behind a package.json that never got the entry.
      if (fake.lockOnFailure !== null) writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), fake.lockOnFailure)
      return { exitCode: 1, timedOut: false, stdout: '', stderr, cancelled: false }
    }
    if (target.startsWith('github:')) {
      const hash = target.indexOf('#')
      const repoKey = hash === -1 ? target : target.slice(0, hash)
      const selectors = hash === -1 ? [] : target.slice(hash + 1).split('&')
      const commit = selectors.find(selector => /^[0-9a-f]{40}$/.test(selector))
      const subpath = selectors.find(selector => selector.startsWith('path:/'))?.slice('path:'.length)
      const repo = fake.repos[target] ?? (hash === -1 ? undefined : fake.repos[repoKey])
      if (repo === undefined) return { exitCode: 1, timedOut: false, stdout: '', stderr: `fake dsh: unknown repo ${target}`, cancelled: false }
      const def = commit !== undefined ? repo.byCommit?.[commit] : undefined
      // Real pnpm keeps the SPELLING already in the manifest for a floating git
      // dependency: on 11.7.0 a profile whose dependency reads
      // `git+https://owner/repo.git` gets that same value back after
      // `pnpm add github:owner/repo` (#803's report, re-measured here), with the
      // commit in the lockfile rather than the specifier. That unchanged
      // specifier is exactly what made the desktop manager's before/after diff
      // empty and the run fail as `ambiguous-install`. A URL spelling is
      // therefore written back as it stands, minus any full-SHA fragment; a
      // fresh add and every other spelling keep the target.
      const existing = readManifest().dependencies?.[repo.name]
      const existingUrl = typeof existing === 'string' && /^git\+/.test(existing)
        ? existing.split('#')[0]
        : null
      writeDep(repo.name, existingUrl ?? target)
      writePkg(repo.name, def?.manifest ?? repo.manifest, def?.artifacts ?? repo.artifacts)
      const nextCommit = commit ?? repo.lockCommit
      if (nextCommit !== undefined) {
        const repo = repoKey.slice('github:'.length)
        if (subpath === undefined) writeLockCommit(repo, nextCommit)
        else writeGitLockCommit(`https://github.com/${repo}.git`, nextCommit, subpath)
      }
      // `dsh plugin add` writes the bundle row on this path too — that is
      // where #339 came from, a github-sourced install whose build was
      // blocked. Consuming the flag only in the npm branch below let the
      // regression test pass without ever creating the orphan it asserts on.
      if (fake.profileBundleOnNextAdd !== null) {
        appendProfileBundle(fake.profileBundleOnNextAdd)
        fake.profileBundleOnNextAdd = null
      }
      if (fake.failAfterWriteStderrOnce !== '') {
        const stderr = fake.failAfterWriteStderrOnce
        fake.failAfterWriteStderrOnce = ''
        return { exitCode: 1, timedOut: false, stdout: '', stderr, cancelled: false }
      }
      for (const child of repo.junkChildren ?? []) {
        mkdirSync(join(fake.profileDir, 'node_modules', repo.name, child), { recursive: true })
        writeFileSync(join(fake.profileDir, 'node_modules', repo.name, child, 'package.json'), '{"dsh":{}}')
      }
      return ok
    }
    // The host shorthands pnpm writes back into the manifest (#637). Same
    // write path as github:, but the lock entry is the host's archive
    // tarball, which is where the commit lives.
    const shorthand = /^(gitlab|bitbucket):([^#\s]+)(?:#(.*))?$/.exec(target)
    if (shorthand !== null) {
      const repoKey = `${shorthand[1]!}:${shorthand[2]!}`
      const repo = fake.repos[target] ?? fake.repos[repoKey]
      if (repo === undefined) {
        return { exitCode: 1, timedOut: false, stdout: '', stderr: `fake dsh: unknown repo ${target}`, cancelled: false }
      }
      const frag = (shorthand[3] ?? '').split(/[?&]/)[0] ?? ''
      const commit = /^[0-9a-f]{40}$/i.test(frag) ? frag.toLowerCase() : undefined
      const def = commit !== undefined ? repo.byCommit?.[commit] : undefined
      writeDep(repo.name, target)
      writePkg(repo.name, def?.manifest ?? repo.manifest, def?.artifacts ?? repo.artifacts)
      const nextCommit = commit ?? repo.lockCommit
      if (nextCommit !== undefined) writeArchiveLockCommit(shorthand[1]!, shorthand[2]!, nextCommit)
      if (fake.failAfterWriteStderrOnce !== '') {
        const stderr = fake.failAfterWriteStderrOnce
        fake.failAfterWriteStderrOnce = ''
        return { exitCode: 1, timedOut: false, stdout: '', stderr, cancelled: false }
      }
      return ok
    }
    // Private-host / git+https remotes (#525). Same write path as github:;
    // without this branch FakeDsh fell through to npm name parsing and the
    // update-route regression could not prove the Gitea URL was kept.
    if (/^git\+/i.test(target) || /^git@[^/\s:]+:\S+/.test(target)) {
      const bare = target.split(/[#?]/)[0]!
      const repo = fake.repos[target] ?? fake.repos[bare]
      if (repo === undefined) {
        return { exitCode: 1, timedOut: false, stdout: '', stderr: `fake dsh: unknown git remote ${target}`, cancelled: false }
      }
      // A full-SHA fragment pins the commit the way it does for github: (#632).
      const frag = target.slice(bare.length + 1).split(/[?&]/)[0] ?? ''
      const commit = /^[0-9a-f]{40}$/i.test(frag) ? frag.toLowerCase() : undefined
      const def = commit !== undefined ? repo.byCommit?.[commit] : undefined
      writeDep(repo.name, target)
      writePkg(repo.name, def?.manifest ?? repo.manifest, def?.artifacts ?? repo.artifacts)
      const nextCommit = commit ?? repo.lockCommit
      if (nextCommit !== undefined) {
        // Real pnpm resolves a github.com remote to a codeload tarball and a
        // plain remote to `type: git` (measured on 12.4.1); the rollback
        // reads whichever the host wrote.
        const github = /github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(bare.replace(/^git\+/i, ''))
        if (github !== null) writeLockCommit(github[1]!, nextCommit)
        else {
          const selector = /(?:^|&)path:([^&]*)/.exec(frag)?.[1]
          writeGitLockCommit(
            bare.replace(/^git\+/i, ''),
            nextCommit,
            selector === undefined || selector === '' ? undefined : selector,
          )
        }
      }
      if (fake.profileBundleOnNextAdd !== null) {
        appendProfileBundle(fake.profileBundleOnNextAdd)
        fake.profileBundleOnNextAdd = null
      }
      if (fake.failAfterWriteStderrOnce !== '') {
        const stderr = fake.failAfterWriteStderrOnce
        fake.failAfterWriteStderrOnce = ''
        return { exitCode: 1, timedOut: false, stdout: '', stderr, cancelled: false }
      }
      return ok
    }
    if (/^https?:/.test(target) && fake.tarballFailsWith !== '') {
      return { exitCode: 1, timedOut: false, stdout: '', cancelled: false, stderr: fake.tarballFailsWith }
    }
    if (/^https?:/.test(target) && fake.tarballWithoutIntegrity) {
      return {
        exitCode: 1, timedOut: false, stdout: '', cancelled: false,
        stderr: `[ERR_PNPM_MISSING_TARBALL_INTEGRITY] Cannot install package "dsh-prebuilt@${target}": its lockfile entry has no "integrity" field, so pnpm cannot verify the downloaded tarball.`,
      }
    }
    if (/^https?:/.test(target)) {
      const prebuilt = fake.tarballs[target]
      if (prebuilt === undefined) {
        return { exitCode: 1, timedOut: false, stdout: '', stderr: `fake dsh: unknown archive ${target}`, cancelled: false }
      }
      writeDep(prebuilt.name, target)
      writePkg(prebuilt.name, prebuilt.manifest, prebuilt.artifacts, prebuilt.artifactContents)
      const codeload = /codeload\.github\.com\/([^/]+\/[^/]+)\/tar\.gz\/([0-9a-f]{40})/.exec(target)
      if (codeload !== null) writeLockCommit(codeload[1]!, codeload[2]!)
      return ok
    }
    const name = target.replace(/@(latest|[\d^~].*)$/, '')
    const pkg = fake.npm[name]
    if (pkg === undefined) return { exitCode: 1, timedOut: false, stdout: '', stderr: `fake dsh: unknown npm package ${name}`, cancelled: false }
    const installedManifestPath = join(fake.profileDir, 'node_modules', name, 'package.json')
    if (fake.staleUpdates && existsSync(installedManifestPath)) {
      // pnpm minimumReleaseAge: "Already up to date", old version kept, exit 0.
      return ok
    }
    const exactVersion = /@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(target)?.[1] ?? null
    if (fake.releaseHold?.strict && exactVersion === pkg.latest && !args.includes(RELEASE_AGE_OVERRIDE)) {
      return {
        exitCode: 1, timedOut: false, stdout: '', cancelled: false,
        stderr: `ERR_PNPM_NO_MATURE_MATCHING_VERSION  No matching version found for ${name}@${exactVersion} that satisfies the minimumReleaseAge constraint`,
      }
    }
    const version = fake.resolvedNpmVersionOnce ?? exactVersion ?? fake.releaseHold?.mature ?? pkg.latest
    fake.resolvedNpmVersionOnce = null
    const installedVersion = existsSync(installedManifestPath)
      ? (JSON.parse(readFileSync(installedManifestPath, 'utf8')) as { version?: unknown }).version
      : undefined
    // Real pnpm treats an exact add as already satisfied when package bytes,
    // manifest, and lock all claim the same version. Only --force repairs a
    // directory whose bytes were corrupted behind that identity.
    if (exactVersion !== null
      && installedVersion === exactVersion
      && lockedNpmVersion(name) === exactVersion
      && !args.includes('--force')) {
      return ok
    }
    const previousSpec = readManifest().dependencies?.[name]
    const nextSpec = `^${version}`
    if (fake.hostHoldsOpen?.name === name) {
      writeDep(name, nextSpec)
      if (fake.wreckLockOnLockedFailure) {
        const lockPath = join(fake.profileDir, 'pnpm-lock.yaml')
        rmSync(lockPath, { force: true })
        mkdirSync(lockPath, { recursive: true })
      } else {
        writeNpmLock(name, nextSpec, version)
      }
      for (const rel of fake.hostHoldsOpen.cleared ?? []) rmSync(join(fake.profileDir, 'node_modules', name, rel), { force: true })
      return {
        exitCode: 1, timedOut: false, stdout: '', cancelled: false,
        stderr: `ERR_PNPM_EPERM  EPERM: operation not permitted, rename 'C:\\dsh\\profiles\\web\\node_modules\\${name}_tmp_15548_10' -> 'C:\\dsh\\profiles\\web\\node_modules\\${name}'`,
      }
    }
    writeDep(name, nextSpec)
    const artifactContents = fake.artifactContentsOnNextAdd ?? pkg.versions[version].artifactContents
    fake.artifactContentsOnNextAdd = null
    writePkg(name, { version, ...(pkg.versions[version].manifest as object) }, pkg.versions[version].artifacts, artifactContents)
    writeNpmLock(name, nextSpec, version)
    if (fake.dropBundleRowAfterAdd !== null) {
      const manifest = readManifest()
      const bundles = manifest.dsh?.profile?.bundles ?? []
      manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: bundles.filter(row => row !== fake.dropBundleRowAfterAdd) } }
      writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
      fake.dropBundleRowAfterAdd = null
    }
    if (fake.preserveManifestOnNextAdd) {
      fake.preserveManifestOnNextAdd = false
      if (previousSpec !== undefined) writeDep(name, previousSpec)
    }
    if (fake.failAddTargetOnce?.target === target) {
      const stderr = fake.failAddTargetOnce.stderr
      fake.failAddTargetOnce = null
      return { exitCode: 1, timedOut: false, stdout: '', stderr, cancelled: false }
    }
    if (fake.profileBundleOnNextAdd !== null) {
      appendProfileBundle(fake.profileBundleOnNextAdd)
      fake.profileBundleOnNextAdd = null
    }
    if (fake.failAfterWriteStderrOnce !== '') {
      const stderr = fake.failAfterWriteStderrOnce
      fake.failAfterWriteStderrOnce = ''
      return { exitCode: 1, timedOut: false, stdout: '', stderr, cancelled: false }
    }
    if (fake.buildScriptOutputOnce !== '') {
      const stdout = fake.buildScriptOutputOnce
      fake.buildScriptOutputOnce = ''
      return { ...ok, stdout }
    }
    return ok
  }
  return {
    TARGET_RE: /^[A-Za-z0-9@:./_#+~^=-]+$/,
    acceptsManagedAddTarget,
    BOOT_ID: 'test-boot',
    progress: {
      active: false, target: '', startedAt: 0, lastLine: '',
      phase: null, done: 0, total: null, currentPackage: null,
      downloaded: null, size: null, ndjson: false, error: null, cancelling: false,
    },
    probePnpm: () => Promise.resolve(true),
    provisionPnpm: () => Promise.resolve(true),
    killChild: () => {},
    cancelActive: () => { if (!fake.running) return false; fake.cancelNext = true; return true },
    dshArgv: () => ({ file: 'dsh', args: [], cwd: undefined, viaShell: false }),
    winCmdShim: false,
    runDshPlugin,
    // Routes point every spawn at the configured build environment (#336);
    // mirror the real "return the previous source" contract so mounting and
    // the mount's teardown both work without the fake caring about env.
    setBuildEnvSource,
  }
})

// ---------------------------------------------------------------- fake hot layer
const hot = vi.hoisted(() => ({
  mounts: [] as string[],
  disabled: new Set<string>(),
  groups: {} as Record<string, string[]>,
  groupOrder: [] as string[],
  /** Stands in for the channel line of state.json; undefined = never chosen. */
  channel: undefined as 'stable' | 'beta' | 'dev' | undefined,
  region: undefined as 'global' | 'china' | undefined,
  regionAuto: undefined as true | undefined,
  githubProxy: undefined as string | undefined,
  sidebarEntry: undefined as boolean | undefined,
  settingsSection: undefined as boolean | undefined,
  pluginsTab: undefined as boolean | undefined,
  notes: {} as Record<string, string>,
  favorites: [] as string[],
  blocked: [] as string[],
  updateExempt: [] as string[],
  brokenPlugins: undefined as Record<string, { spec: string; reason: string; at: string }> | undefined,
  /** Stands in for the buildEnv line of state.json; undefined = composition. */
  buildEnv: undefined as Record<string, string> | undefined,
  /** The live source the routes installed, so a test can read what a spawn would. */
  buildEnvSource: undefined as (() => Readonly<Record<string, string>>) | undefined,
  failNext: false,
  failStateWrite: undefined as (() => never) | undefined,
  /** The next hotMount refuses as "restart-only" (nothing was attempted). */
  deferNext: false,
}))
vi.mock('../src/hot.ts', async (importOriginal) => ({
  // The REAL module underneath, with only the harness's own overrides on top.
  // A stand-in that restates a rule drifts from it silently — this file's copy
  // of `buildEnvFromUnknown` was already missing the 4096 cap — and then the
  // test asserts the mock's behaviour instead of the shipped one (#527).
  ...await importOriginal<typeof import('../src/hot.ts')>(),
  MAX_NOTE: 200,
  MAX_FAVORITES: 500,
  MAX_BLOCKED: 500,
  cleanHotDir: () => {},
  readDisabledThemes: () => hot.disabled,
  writeDisabledThemes: (_dir: string, set: Set<string>) => { hot.disabled = new Set(set) },
  readDisabled: () => hot.disabled,
  writeDisabled: (_dir: string, set: Set<string>) => { hot.disabled = new Set(set) },
  readMarketState: () => ({
    disabled: hot.disabled, groups: hot.groups, groupOrder: hot.groupOrder,
    channel: hot.channel, region: hot.region, regionAuto: hot.regionAuto,
    githubProxy: hot.githubProxy,
    // Both answers are carried: "off" and "never chosen" are different
    // answers since the row became the only way in on a host with no
    // settings page (#846).
    ...(typeof hot.sidebarEntry === 'boolean' ? { sidebarEntry: hot.sidebarEntry } : {}),
    ...(typeof hot.settingsSection === 'boolean' ? { settingsSection: hot.settingsSection } : {}),
    ...(hot.pluginsTab === false ? { pluginsTab: false } : {}),
    notes: hot.notes, favorites: hot.favorites, blocked: hot.blocked,
    updateExempt: hot.updateExempt,
    ...(hot.brokenPlugins === undefined ? {} : { brokenPlugins: hot.brokenPlugins }),
    buildEnv: hot.buildEnv,
  }),
  // Carries `channel` because the real one does. A stand-in that silently
  // drops a field cannot fail when the code under test forgets to persist
  // it — which is exactly how the channel choice reached this suite with
  // zero coverage while four route tests passed. Same rule for `buildEnv`.
  writeMarketState: (_dir: string, state: {
    disabled: Set<string>; groups: Record<string, string[]>; groupOrder: string[]
    channel?: 'stable' | 'beta' | 'dev'; region?: 'global' | 'china'; regionAuto?: true
    githubProxy?: string
    sidebarEntry?: boolean
    settingsSection?: boolean
    pluginsTab?: boolean
    notes?: Record<string, string>; favorites?: string[]; blocked?: string[]
    updateExempt?: string[]
    brokenPlugins?: Record<string, { spec: string; reason: string; at: string }>
    buildEnv?: Record<string, string>
  }) => {
    hot.failStateWrite?.()
    if (Object.prototype.hasOwnProperty.call(state, 'sidebarEntry')) hot.sidebarEntry = state.sidebarEntry
    // `true` is the default and is not persisted, exactly like the real
    // writer: it clears the stored OFF instead of pinning today's default.
    if (Object.prototype.hasOwnProperty.call(state, 'settingsSection')) {
      hot.settingsSection = typeof state.settingsSection === 'boolean' ? state.settingsSection : undefined
    }
    if (Object.prototype.hasOwnProperty.call(state, 'pluginsTab')) {
      hot.pluginsTab = state.pluginsTab === false ? false : undefined
    }
    hot.disabled = new Set(state.disabled)
    hot.groups = state.groups
    hot.groupOrder = state.groupOrder
    hot.channel = state.channel
    hot.buildEnv = state.buildEnv
    if (Object.prototype.hasOwnProperty.call(state, 'region')) hot.region = state.region
    if (Object.prototype.hasOwnProperty.call(state, 'regionAuto')) hot.regionAuto = state.regionAuto
    if (Object.prototype.hasOwnProperty.call(state, 'githubProxy')) hot.githubProxy = state.githubProxy
    if (Object.prototype.hasOwnProperty.call(state, 'brokenPlugins')) hot.brokenPlugins = state.brokenPlugins
    if (state.notes !== undefined) hot.notes = state.notes
    if (state.favorites !== undefined) hot.favorites = state.favorites
    if (state.blocked !== undefined) hot.blocked = state.blocked
    if (state.updateExempt !== undefined) hot.updateExempt = state.updateExempt
  },
  clearBrokenPluginState: (_dir: string, name: string) => {
    if (hot.brokenPlugins?.[name] === undefined) return false
    const next = { ...hot.brokenPlugins }
    delete next[name]
    hot.brokenPlugins = Object.keys(next).length > 0 ? next : undefined
    return true
  },
  listHotMounts: () => [...hot.mounts],
  // Nothing in this fake tree can fail a child; the real tree is covered by hot-activation.spec.ts.
  listLiveHotMounts: () => [...hot.mounts],
  hotMountFailure: () => null,
  hotMount: (_ctx: unknown, _dir: string, name: string) => {
    if (hot.failNext) {
      hot.failNext = false
      return Promise.resolve({ ok: false, reason: 'test: host cannot hot-mount' })
    }
    if (hot.deferNext) {
      hot.deferNext = false
      return Promise.resolve({ ok: false, deferred: true, reason: 'test: patch is restart-only' })
    }
    hot.mounts.push(name)
    return Promise.resolve({ ok: true, reason: null })
  },
  hotUnmount: (name: string) => {
    const index = hot.mounts.indexOf(name)
    if (index !== -1) hot.mounts.splice(index, 1)
    return Promise.resolve(index !== -1)
  },
  mountClientOnlyDeps: () => Promise.resolve([]),
}))

// ---------------------------------------------------------------- fake restart scheduler
const restartCalls = vi.hoisted(() => ({ count: 0, handoff: null as null | Record<string, unknown> }))
const debuggerLatch = vi.hoisted(() => ({ value: undefined as 'inspector' | null | undefined }))
vi.mock('../src/restart.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/restart.ts')>()
  return {
    ...original,
    detectedDebugger: (...args: Parameters<typeof original.detectedDebugger>) =>
      debuggerLatch.value !== undefined ? debuggerLatch.value : original.detectedDebugger(...args),
    // The real one SIGTERMs the process — fatal inside a test worker. The
    // shape still has to match (including the recovery handoff it reports),
    // because the route logs it: a stub missing a field is a stub that turns
    // a 202 into a 500 and hides whatever it was meant to be testing.
    scheduleRestart: (_port: unknown, handoff?: Record<string, unknown>) => {
      restartCalls.count += 1
      restartCalls.handoff = handoff ?? null
      return { pid: 1, helperPid: 2, logOut: '/tmp/o', logErr: '/tmp/e', recovery: null }
    },
  }
})

// ---------------------------------------------------------------- fake registry
const REGISTRY = {
  updated: '', count: 3,
  categories: { tool: { en: 'Tools' }, theme: { en: 'Themes' } },
  plugins: [
    { name: 'dsh-loop', owner: 'o', url: 'https://github.com/o/dsh-loop', category: 'tool', npm: 'dsh-loop', description: {}, install: '', added: '' },
    { name: 'dsh-genui', owner: 'omdsh-dev', url: 'https://github.com/omdsh-dev/dsh-genui', category: 'tool', npm: '@changfenhuang/dsh-genui', description: {}, install: '', added: '' },
    // #1012 P1 shape: a package renamed on npm, declared by the catalog so the
    // market can offer the move before any update fails.
    { name: 'dsh-renamed', owner: 'o', url: 'https://github.com/o/dsh-renamed', category: 'tool', npm: 'dsh-renamed-new', previousNpm: ['dsh-renamed-old'], description: {}, install: '', added: '' },
    // The market's own entry: the release-channel specs need it installed,
    // because the channel applies to this package and no other.
    { name: 'dshmarket', owner: 'o', url: 'https://github.com/o/dshmarket', category: 'tool', npm: 'dshmarket', description: {}, install: '', added: '' },
    { name: 'theme-a', owner: 'o', url: 'https://github.com/o/theme-a', category: 'theme', npm: null, description: {}, install: '', added: '' },
    { name: 'theme-b', owner: 'o', url: 'https://github.com/o/theme-b', category: 'theme', npm: null, description: {}, install: '', added: '' },
    { name: 'skin-pack', owner: 'o', url: 'https://github.com/o/skin-pack', category: 'theme', npm: null, description: {}, install: '', added: '' },
    { name: 'dsh-excel-chat', owner: 'hccccc01333', url: 'https://github.com/hccccc01333/dsh-excel-chat', category: 'tool', npm: null, description: {}, install: '', added: '' },
    { name: 'dshmarket', owner: 'dsh-market', url: 'https://github.com/dsh-market/dsh-market', category: 'tool', npm: 'dshmarket', description: {}, install: '', added: '' },
    // #27 shape: the same repo listed twice under different names.
    { name: 'dsh-share', owner: 'h', url: 'https://github.com/h/dsh-share', category: 'tool', npm: 'dsh-share', description: {}, install: '', added: '' },
    { name: '@dsh-external/dsh-share', owner: 'h', url: 'https://github.com/h/dsh-share', category: 'tool', npm: null, description: {}, install: '', added: '' },
    { name: 'dsh-security-audit', owner: 'omdsh-dev', url: 'https://github.com/omdsh-dev/dsh-security-audit', category: 'tool', npm: null, description: {}, install: '', added: '' },
    // #66 shape: two DISTINCT plugins listed under one name (real examples:
    // dsh-usage-stats ×2, dsh-memory ×4 in the live registry).
    { name: 'dsh-usage-stats', owner: 'a1', url: 'https://github.com/a1/dsh-usage-stats', category: 'tool', npm: null, description: {}, install: '', added: '' },
    { name: 'dsh-usage-stats', owner: 'a2', url: 'https://github.com/a2/dsh-usage-stats', category: 'tool', npm: null, description: {}, install: '', added: '' },
    { name: 'dsh-blue-whale', owner: 'o', url: 'https://github.com/o/blue-whale', category: 'tool', npm: null, description: {}, install: '', added: '' },
    { name: 'dsh-patchy', owner: 'o', url: 'https://github.com/o/dsh-patchy', category: 'tool', npm: null, description: {}, install: '', added: '' },
    { name: 'dsh-crashy', owner: 'o', url: 'https://github.com/o/dsh-crashy', category: 'tool', npm: null, description: {}, install: '', added: '' },
    { name: 'dsh-swap', owner: 'o', url: 'https://github.com/o/dsh-swap', category: 'tool', npm: null, description: {}, install: '', added: '' },
    { name: 'dsh-tweaker', owner: 'o', url: 'https://github.com/o/dsh-tweaker', category: 'tool', npm: null, description: {}, install: '', added: '' },
    // Carries a prebuilt Release archive (#250): its install target is a
    // URL, not an npm name and not a github: shortcut.
    { name: 'dsh-prebuilt', owner: 'o', url: 'https://github.com/o/dsh-prebuilt', category: 'tool', npm: null, tarball: 'https://github.com/o/dsh-prebuilt/releases/download/v1.0.0/dsh-prebuilt.tgz', description: {}, install: '', added: '' },
    // Monorepo siblings: distinct plugins sharing one repo.
    { name: 'mono#plug-a', owner: 'm', url: 'https://github.com/m/mono/tree/main/packages/plug-a', category: 'tool', npm: null, description: {}, install: '', added: '' },
    { name: 'mono#plug-b', owner: 'm', url: 'https://github.com/m/mono/tree/main/packages/plug-b', category: 'tool', npm: null, description: {}, install: '', added: '' },
  ],
}
const registryModule = vi.hoisted(() => ({ loadRegistry: vi.fn(), forgetCatalog: vi.fn() }))
vi.mock('../src/registry.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/registry.ts')>(),
  ...registryModule,
}))
registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))

// No stub for `dshHostInfo` here. Most flows have no locatable host, so the
// install guard fails open on its own (`host?.version == null`) and the suite
// stays off the network exactly as before. Stubbing it to `null` file-wide
// would also blind the flat Desktop host consumers (#553) below, which build a
// real resources/app fixture and assert the real locator finds it.

// Most flow tests pin a region. These two hold the boot probe open so its
// completion can be ordered deterministically against a manual choice or
// route disposal.
const regionProbe = vi.hoisted(() => ({
  pending: null as Promise<{ region: 'global' | 'china'; probed: boolean }> | null,
}))
vi.mock('../src/region-probe.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/region-probe.ts')>()
  return {
    ...original,
    resolveRegion: (configured?: 'global' | 'china') => configured === undefined && regionProbe.pending !== null
      ? regionProbe.pending
      : original.resolveRegion(configured),
  }
})

// -------------------------------------------------- runtime gate facts (#758)
// The peer gate reads the runtime version through `defaultHostRuntimeFacts`.
// Left real, a dev machine with a locatable dsh (repo checked out inside an
// install, say) arms the gate for every fixture carrying an
// `@deepseek-ai/dsh-*` peer and flips old tests there while CI stays green.
// Pinned here the facts are a latch: null by default (the CI condition —
// the gate stands aside), a version when a test opts in.
const gateFacts = vi.hoisted(() => ({ runtimeVersion: null as string | null }))
vi.mock('../src/verify.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/verify.ts')>(),
  defaultHostRuntimeFacts: () => ({ runtimeVersion: gateFacts.runtimeVersion, exemptions: {} }),
}))

// ---------------------------------------------------------------- testbed
import { marketVersion, mountMarketRoutes } from '../src/routes.ts'
import { setLauncherInstallAnchorSource } from '../src/dsh-install.ts'
import { RELEASE_AGE_OVERRIDE } from '../src/install.ts'
import { activeReleaseBlockers } from '../src/release-blockers.ts'
import { resolveChannel } from '../src/channels.ts'
import { addProfileBundle, profileDir } from '../src/profile.ts'
import { runDshPlugin, type InstallResult, type PluginRunner } from '../src/dsh-cli.ts'
import { createOfficialDesktopRuntime } from '../src/official-desktop.ts'
import { PendingCheckoutLinks } from '../src/pending-checkout-links.ts'
import * as checkoutLocks from '../src/pending-checkout-links.ts'
import { readPersistentLog } from '../src/log.ts'
import { routesFor } from '../src/regions.ts'
import { resetPolicyCache } from '../src/policy.ts'
import { invalidateUpdates } from '../src/updates.ts'
import { setRequestGateSource, setTrustedHostsSource } from '../src/http.ts'
import * as hotModule from '../src/hot.ts'
import * as releaseUpdatesApi from '../src/release-updates.ts'
import type { AgentsServiceLike } from '../src/agents.ts'
import { FakeAgent, agentsService } from './drain-agent.ts'

type Handler = (request: unknown, response: unknown) => void | Promise<void>

interface Testbed {
  dispatch(
    method: string,
    path: string,
    body?: unknown,
    options?: {
      crossOrigin?: boolean
      remoteAddress?: string
      forwarded?: boolean
      host?: string
      origin?: string
      socket?: { remoteAddress?: string }
      chunks?: AsyncIterable<Buffer>
    },
  ): Promise<{ status: number; json: any }>
  loaderEntries: { options: { name: string; disabled?: boolean | null }; fiber?: unknown; update(o: { disabled: boolean | null }): Promise<void> }[]
  /** Every `host.plugin()` call — how a market hot mount shows itself. */
  hostPluginCalls: unknown[]
  /** Fire a host event the market subscribes to, e.g. a plugin fiber coming up. */
  emit(event: string, payload: unknown): void
  /** Mark the host context inactive so reading `host.loader` throws Cordis's inactive-context error (#1491). */
  deactivateHost(): void
  dispose(): void
}

function createTestbed(
  config: { profile?: string; allowRestart?: boolean; profileDirectory?: string; desktopHost?: boolean; region?: 'global' | 'china'; dshInstallDir?: string; hostReplayWaitMs?: number } = {},
  runtime?: Parameters<typeof mountMarketRoutes>[2],
  agents?: AgentsServiceLike,
  activation?: Parameters<typeof mountMarketRoutes>[4],
): Testbed {
  const routes = new Map<string, Handler>()
  const loaderEntries: Testbed['loaderEntries'] = []
  const hostPluginCalls: unknown[] = []
  const listeners = new Map<string, ((payload: unknown) => void)[]>()
  let hostInactive = false
  const host = {
    webServer: {
      register(route: { path: string; handler: Handler }) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    get loader() {
      if (hostInactive) throw new Error('cannot get required service "loader" in inactive context')
      return { entries: () => loaderEntries }
    },
    plugin: (plugin: unknown) => {
      // Recorded, not asserted here: `hotMount` creates its `.dsh-market`
      // loader entry through this call, so a count of these IS the count of
      // market-created entries (#551).
      hostPluginCalls.push(plugin)
      return { await: () => Promise.resolve(), dispose: () => {} }
    },
    on: (event: string, callback: (payload: unknown) => void) => {
      const list = listeners.get(event) ?? []
      list.push(callback)
      listeners.set(event, list)
      return () => { listeners.set(event, (listeners.get(event) ?? []).filter(fn => fn !== callback)) }
    },
  }
  // Pinned so no test reaches the network to decide one. An unpinned region
  // probes at mount and lands a few milliseconds later, which would make
  // every install assertion depend on which registry answered first —
  // and, as this suite proved once, would let a spec resolve a REAL commit
  // through a REAL proxy. Specs that care about the mirrors set it.
  const dispose = mountMarketRoutes(host as never, { profile: 'web', region: 'global', ...config }, runtime, () => agents, activation)
  async function dispatch(
    method: string,
    path: string,
    body?: unknown,
    options?: {
      crossOrigin?: boolean
      host?: string
      origin?: string
      desktopForwarded?: boolean
      forwarded?: boolean
      remoteAddress?: string
      socket?: { remoteAddress?: string }
      chunks?: AsyncIterable<Buffer>
    },
  ) {
    const handler = routes.get(path.split('?')[0])
    if (handler === undefined) throw new Error(`no route: ${path}`)
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    // The desktop app's document proxy forwards with neither header (#648):
    // that shape is what `desktopForwarded` reproduces.
    const headers = options?.desktopForwarded === true
      ? {}
      : {
          host: options?.host ?? 'localhost:3080',
          origin: options?.origin ?? (options?.crossOrigin ? 'https://evil.example' : 'http://localhost:3080'),
        }
    const request = {
      method, url: path,
      headers: {
        ...headers,
        ...(options?.forwarded ? { 'x-forwarded-for': '10.0.0.9' } : {}),
      },
      socket: options?.socket ?? { remoteAddress: options?.remoteAddress ?? '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (options?.chunks !== undefined) yield* options.chunks
        else yield* chunks
      },
    }
    let status = 0
    let payload = ''
    const response = {
      writeHead(code: number) { status = code },
      end(text?: string) { payload = text ?? '' },
    }
    await handler(request, response)
    let json: any = null
    try { json = JSON.parse(payload) } catch { /* non-JSON (logs route) */ }
    return { status, json, text: payload }
  }
  function emit(event: string, payload: unknown): void {
    for (const callback of listeners.get(event) ?? []) callback(payload)
  }
  function deactivateHost(): void {
    hostInactive = true
  }
  return { dispatch, loaderEntries, emit, deactivateHost, hostPluginCalls, dispose }
}

// ---------------------------------------------------------------- suite
let home: string
let bed: Testbed

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dshm-flow-'))
  process.env.DSH_HOME = home
  delete process.env.DSHM_GITHUB_PROXY
  const dir = join(home, 'profiles', 'web')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"dependencies":{}}')
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  fake.profileDir = dir
  fake.npm = {}
  fake.repos = {}
  fake.tarballs = {}
  fake.tarballWithoutIntegrity = false
  fake.dropBundleRowAfterAdd = null
  fake.dropBundleRowAfterRemove = null
  fake.tarballFailsWith = ''
  fake.staleUpdates = false
  fake.releaseHold = null
  fake.resolvedNpmVersionOnce = null
  fake.hoistDiffTimes = 0
  fake.youngLockfile = false
  fake.hostHoldsOpen = null
  fake.wreckLockOnLockedFailure = false
  fake.gate = null
  fake.cancelNext = false
  fake.cancelClears = null
  fake.buildScriptOutputOnce = ''
  fake.failNextAddStderrOnce = ''
  fake.failNextAddStderrTimes = 1
  fake.failAfterWriteStderrOnce = ''
  fake.failNextRemoveHalfGone = false
  fake.failNextRemoveHalfGoneStderr = ''
  fake.failNextRemoveOnce = ''
  fake.preserveManifestOnNextAdd = false
  fake.artifactContentsOnNextAdd = null
  fake.failAddTargetOnce = null
  fake.profileBundleOnNextAdd = null
  fake.failInstallOnce = false
  fake.captureBundlesOnNextAdd = false
  fake.bundlesBeforeFallbackAdd = null
  fake.running = false
  fake.calls = []
  restartCalls.count = 0
  debuggerLatch.value = undefined
  hot.mounts = []
  hot.disabled = new Set()
  hot.groups = {}
  hot.groupOrder = []
  hot.channel = undefined
  hot.region = undefined
  hot.regionAuto = undefined
  hot.githubProxy = undefined
  hot.sidebarEntry = undefined
  hot.settingsSection = undefined
  hot.pluginsTab = undefined
  hot.notes = {}
  hot.favorites = []
  hot.blocked = []
  hot.updateExempt = []
  hot.brokenPlugins = undefined
  hot.buildEnv = undefined
  hot.buildEnvSource = undefined
  regionProbe.pending = null
  gateFacts.runtimeVersion = null
  hot.failNext = false
  hot.failStateWrite = undefined
  bed = createTestbed()
  // The install route asks the registry for `latest` before a fresh npm add
  // (#594). Answer from the fake registry. Anything else is refused the way
  // an unreachable network refuses it, unless a test stubs it: this lane is
  // offline (vitest.config.ts). Handing the rest to the real fetch sent
  // `npm test` to registry.npmjs.org, github.com and raw.githubusercontent.com
  // from update checks and acceleration probes, so what those specs saw
  // depended on the machine's network rather than on the spec.
  vi.stubGlobal('fetch', vi.fn((input: unknown) => {
    const m = /^https:\/\/registry\.(?:npmjs\.org|npmmirror\.com)\/(.+?)\/latest$/.exec(String(input))
    if (m !== null) {
      const pkg = fake.npm[decodeURIComponent(m[1]!)]
      return Promise.resolve(pkg === undefined
        ? new Response('{"error":"Not found"}', { status: 404 })
        : new Response(JSON.stringify({ version: pkg.latest }), { status: 200 }))
    }
    return Promise.reject(new TypeError(`unit lane is offline: no stub answers ${String(input)}`))
  }))
})
afterEach(() => {
  bed.dispose()
  vi.unstubAllGlobals()
  delete process.env.DSH_HOME
  delete process.env.DSHM_GITHUB_PROXY
  rmSync(home, { recursive: true, force: true })
})

/** The profile manifest as it is on disk right now. */
function readManifestAt(profileDir: string): {
  dependencies?: Record<string, string>
  dsh?: { profile?: { bundles?: string[] } }
} {
  return JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as ReturnType<typeof readManifestAt>
}

function installedSpec(name: string): string | undefined {
  const manifest = JSON.parse(readFileSync(join(profileDir('web'), 'package.json'), 'utf8'))
  return manifest.dependencies?.[name]
}

function npmLockFixture(name: string, spec: string, version: string): string {
  return [
    "lockfileVersion: '9.0'",
    'importers:',
    '  .:',
    '    dependencies:',
    `      ${name}:`,
    `        specifier: ${spec}`,
    `        version: ${version}`,
    'packages:',
    `  ${name}@${version}: {}`,
    'snapshots:',
    `  ${name}@${version}: {}`,
    '',
  ].join('\n')
}

describe('the unit lane stays offline', () => {
  it('refuses a request no stub answers instead of sending it', async () => {
    // `.invalid` never resolves, so the old pass-through failed here too, only
    // after a DNS lookup and with the real fetch's error. The point is who
    // answers: the beforeEach stub, without anything leaving the machine.
    await expect(globalThis.fetch('https://example.invalid/unstubbed')).rejects.toThrow(/unit lane is offline/)
  })
})

describe('flat Desktop host consumers (#553)', () => {
  const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  afterEach(() => {
    vi.unstubAllEnvs()
    if (resourcesDescriptor === undefined) delete (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    else Object.defineProperty(process, 'resourcesPath', resourcesDescriptor)
  })

  it.each([false, true])('propagates host evidence through registry, discovery and update (conflict=%s)', async conflict => {
    for (const key of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'npm_config_proxy', 'npm_config_https_proxy']) {
      vi.stubEnv(key, '')
    }
    // Report-derived filesystem fixture, not a real Electron installation.
    const resources = join(home, 'resources')
    const app = join(resources, 'app')
    mkdirSync(app, { recursive: true })
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.1.0-rc.12' }))
    for (const name of ['dsh-base', 'dsh-web-app', 'dsh-web', 'dsh-settings']) {
      const dir = join(app, 'node_modules', '@deepseek-ai', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: `@deepseek-ai/${name}`, version: conflict && name === 'dsh-web' ? '0.1.1-rc.2' : '0.1.0-rc.12',
      }))
    }
    Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true })
    const expectedVersion = conflict ? 'unknown' : '0.1.0-rc.12'
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })).status).toBe(200)
    fake.npm['dsh-loop'].latest = '2.0.0'
    fake.npm['dsh-loop'].versions['2.0.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      name: 'dsh-loop', version: '2.0.0', engines: { dsh: '>=0.1.1-rc.2' },
      'dist-tags': { latest: '2.0.0' },
    }), { status: 200 }))

    const registry = await bed.dispatch('GET', '/dsh-market/registry')
    expect(registry.json.hostVersion).toBe(expectedVersion)
    const logs = await bed.dispatch('GET', '/dsh-market/logs')
    expect(logs.status).toBe(200)
    expect(logs.text).toContain(`dsh host: ${expectedVersion} (`)
    expect(logs.text).not.toContain('dsh host: not locatable')
    const discovery = await bed.dispatch('POST', '/dsh-market/discovery-compatibility', { packages: ['dsh-loop'] })
    expect(discovery.json.hostVersion).toBe(expectedVersion)
    expect(discovery.json.plugins['dsh-loop'].status).toBe(conflict ? 'unknown' : 'incompatible')
    const callsBeforeUpdate = fake.calls.length
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    if (conflict) {
      expect(updated.status).toBe(200)
      expect(updated.json.hostIncompatible).toBeUndefined()
    } else {
      expect(updated.status).toBe(400)
      // #923: the update dialog has no catalog entry to fall back to, so the
      // refusal must carry the npm name itself or the compatible-version
      // search never runs.
      expect(updated.json.hostIncompatible).toMatchObject({ hostVersion: expectedVersion, requirement: '>=0.1.1-rc.2', npmName: 'dsh-loop' })
      expect(fake.calls.slice(callsBeforeUpdate).filter(args => args.includes('add'))).toEqual([])
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    }
  })
})

describe('installed row host requirements (#1406)', () => {
  const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  afterEach(() => {
    if (resourcesDescriptor === undefined) delete (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    else Object.defineProperty(process, 'resourcesPath', resourcesDescriptor)
  })

  it('reads the declaration of the version on disk, not of the release the catalog still lists', async () => {
    // The catalog is rebuilt daily, so a package installed or updated outside
    // the market can be ahead of it. The scan answers for the catalog entry's
    // version; the card shows the profile's. Judging the card by the catalog
    // flagged a compatible release as incompatible (#1406).
    const resources = join(home, 'resources')
    const app = join(resources, 'app')
    mkdirSync(app, { recursive: true })
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.1.0-rc.12' }))
    for (const name of ['dsh-base', 'dsh-web-app', 'dsh-web', 'dsh-settings']) {
      const dir = join(app, 'node_modules', '@deepseek-ai', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}`, version: '0.1.0-rc.12' }))
    }
    Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true })

    const dir = fake.profileDir
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dependencies: { 'cost-meter': '1.9.114', 'stale-meter': '1.9.112', 'not-on-disk': '1.0.0' },
    }))
    const packages: Array<[string, unknown]> = [
      // Declares a range this host satisfies.
      ['cost-meter', { name: 'cost-meter', version: '1.9.114', engines: { dsh: '>=0.1.0-rc.1' } }],
      // Declares one it does not.
      ['stale-meter', { name: 'stale-meter', version: '1.9.112', engines: { dsh: '>=0.1.0-rc.20' } }],
    ]
    for (const [name, manifest] of packages) {
      const packageDir = join(dir, 'node_modules', name)
      mkdirSync(packageDir, { recursive: true })
      writeFileSync(join(packageDir, 'package.json'), JSON.stringify(manifest))
    }

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.status).toBe(200)
    expect(listed.json.installedCompatibility).toMatchObject({
      'cost-meter': { version: '1.9.114', status: 'compatible', basis: 'manifest', requirement: '>=0.1.0-rc.1' },
      'stale-meter': { version: '1.9.112', status: 'incompatible', basis: 'manifest', requirement: '>=0.1.0-rc.20' },
    })
    // Nothing on disk means no version to describe: that row keeps asking the
    // discovery scan instead of being told about a copy it does not have.
    expect(listed.json.installedCompatibility['not-on-disk']).toBeUndefined()
  })
})

describe('host-provided profile and package-operation seams', () => {
  it('mounts ordinary routes for a dotted, Unicode, spaced DSH profile name (#260)', async () => {
    bed.dispose()
    const profile = '测试 profile.011-rc.2'
    const ordinaryDir = profileDir(profile)
    mkdirSync(ordinaryDir, { recursive: true })
    writeFileSync(join(ordinaryDir, 'package.json'), '{"dependencies":{}}')
    writeFileSync(join(ordinaryDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
    fake.profileDir = ordinaryDir
    bed = createTestbed({ profile })

    const installed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(installed.status).toBe(200)
    expect(installed.json).toMatchObject({ profile, installed: {} })
  })

  it('uses the explicit profile directory and injected status/setup/cancel operations', async () => {
    bed.dispose()
    const explicitDir = join(home, 'desktop-owned-profile')
    mkdirSync(explicitDir, { recursive: true })
    writeFileSync(join(explicitDir, 'package.json'), '{"dependencies":{"desktop-only":"1.0.0"}}')
    writeFileSync(join(explicitDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
    fake.profileDir = explicitDir
    const probe = vi.fn(() => Promise.resolve(true))
    const provision = vi.fn(() => Promise.resolve({ ok: true }))
    const cancel = vi.fn(() => true)
    bed = createTestbed(
      { profile: '工作 profile', profileDirectory: explicitDir, allowRestart: false },
      { runPlugin: vi.fn() as never, probePnpm: probe, provisionPnpm: provision, cancelActive: cancel },
    )

    const installed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(installed.json).toMatchObject({
      profile: '工作 profile',
      installed: { 'desktop-only': '1.0.0' },
    })
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    const exportedManifest = exported.json.files.find((file: { path: string }) => file.path === 'package.json')
    expect(exportedManifest.json.dependencies).toEqual({ 'desktop-only': '1.0.0' })
    const status = await bed.dispatch('GET', '/dsh-market/status')
    expect(status.json).toMatchObject({
      pnpm: true, restart: false, selfManaged: false, installed: { 'desktop-only': '1.0.0' },
      // The settings-namespace answer (#677) rides every status read: this
      // harness mounts the routes without the plugin's apply, which is the
      // `pending` case — the field must be there for a reader to see it.
      settingsNamespace: 'pending',
    })
    writeFileSync(join(explicitDir, 'package.json'), '{"dependencies":{"desktop-only":"1.0.0","dshmarket":"1.26.0"}}')
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.selfManaged).toBe(true)
    expect(probe).toHaveBeenCalledTimes(2)
    expect((await bed.dispatch('POST', '/dsh-market/setup-pnpm', {})).json.ok).toBe(true)
    expect(provision).toHaveBeenCalledOnce()
    expect((await bed.dispatch('POST', '/dsh-market/cancel', {})).status).toBe(200)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('reports the desktop manager\'s own operation as busy (#1140)', async () => {
    // While the official Desktop manager runs its own install or repair, every
    // market command is refused with `busy: true`; the status has to say the
    // same or the client's queue retries into that refusal every 2s and
    // re-shows the banner each time.
    const runtime = {
      runPlugin: vi.fn(),
      probePnpm: async () => true,
      provisionPnpm: async () => ({ ok: true }),
      cancelActive: () => false,
      busy: () => true,
    }
    bed = createTestbed({ profile: 'web' }, runtime as never)
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.busy).toBe(true)
    bed.dispose()
    const idle = { ...runtime, busy: () => false }
    bed = createTestbed({ profile: 'web' }, idle as never)
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.busy).toBe(false)
  })

  it('answers a bundle’s own declared repository as its code source', async () => {
    // The detail page shows an install spec, not an address. This route answers
    // per PACKAGE, and null rather than guess when nothing declares a repository.
    const dir = fake.profileDir
    // A linked local checkout whose only source evidence is its Git origin.
    const checkoutRoot = join(dir, 'checkout')
    const linked = join(checkoutRoot, 'linked-copy')
    mkdirSync(join(checkoutRoot, '.git'), { recursive: true })
    mkdirSync(linked, { recursive: true })
    writeFileSync(join(linked, 'package.json'), JSON.stringify({ name: 'linked-plugin' }))
    writeFileSync(join(checkoutRoot, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/SomeoneElse/Other.git\n')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dependencies: {
        '@acme/widget': '1.0.0',
        'no-source': '2.0.0',
        'git-widget': 'git+https://github.com/Acme/GitWidget.git#3f2a1b4c5d6e7f8091a2b3c4d5e6f708192a3b4c',
        'gitlab-widget': 'git+https://gitlab.com/Studio/Widget.git',
        'linked-plugin': `link:${linked}`,
      },
    }))
    const packages: Array<[string, unknown]> = [
      ['@acme/widget', {
        name: '@acme/widget',
        version: '1.0.0',
        repository: { type: 'git', url: 'git+https://github.com/Acme/Widget.git' },
      }],
      ['no-source', { name: 'no-source', version: '2.0.0' }],
    ]
    for (const [name, manifest] of packages) {
      const pkgDir = join(dir, 'node_modules', name)
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest))
    }

    const widget = await bed.dispatch('GET', `/dsh-market/source-repo?name=${encodeURIComponent('@acme/widget')}`)
    expect(widget.status).toBe(200)
    expect(widget.json).toEqual({ url: 'https://github.com/acme/widget' })
    // The spelling pnpm writes back for a GitHub install (#803) is one matching
    // cannot read, so the spec has to answer — no package directory exists here.
    expect((await bed.dispatch('GET', '/dsh-market/source-repo?name=git-widget')).json)
      .toEqual({ url: 'https://github.com/Acme/GitWidget' })
    // Reading the spec is not GitHub-only; the link follows the spec's host.
    expect((await bed.dispatch('GET', '/dsh-market/source-repo?name=gitlab-widget')).json)
      .toEqual({ url: 'https://gitlab.com/Studio/Widget' })
    // A linked checkout draws nothing: its Git origin is a matching hint (#141),
    // not the package's source.
    expect((await bed.dispatch('GET', '/dsh-market/source-repo?name=linked-plugin')).json)
      .toEqual({ url: null })
    // A package declaring no repository draws no row — a guessed repository
    // would send the reader to somebody else's code.
    expect((await bed.dispatch('GET', '/dsh-market/source-repo?name=no-source')).json).toEqual({ url: null })
    // And a name that is not installed at all answers the same way.
    expect((await bed.dispatch('GET', '/dsh-market/source-repo')).json).toEqual({ url: null })
  })

  it('maps a generation-wide Desktop package-operation gate to conflict', async () => {
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: () => Promise.resolve({
        exitCode: 127,
        timedOut: false,
        stdout: '',
        stderr: 'another desktop pnpm operation is already running',
        cancelled: false,
        busy: true,
      }),
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const result = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(result.status).toBe(409)
    expect(result.json).toMatchObject({ ok: false, busy: true })
  })

  it('refuses a version that is not an exact release instead of quietly installing latest (#1404)', async () => {
    // `next`, `^0.3.0` and `*` all fail the exact-release pattern. Falling back
    // to `latest` there is silent and wrong: the caller asked for a prerelease
    // and would get a stable release recorded in the profile, with a 200.
    for (const version of ['next', '^0.3.0', '*', '1.x']) {
      const refused = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version })
      expect(refused.status, version).toBe(400)
      expect(String(refused.json.error), version).toContain('exact release')
    }
  })

  it('resolves a dist-tag to the exact release it names before installing (#1404)', async () => {
    // The other half of #1436: a name like `next` is a real thing to ask for,
    // and the registry answers `/<pkg>/<tag>` with that tag's manifest. The
    // resolved release is then pinned exactly as if the caller had typed it.
    // latest is 1.0.0 while the `next` tag points at 1.2.0: a silent fallback
    // to latest would be visible as a different installed version.
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: {
      '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
    } }
    vi.stubGlobal('fetch', vi.fn((input: unknown) => {
      const u = String(input)
      if (/\/dsh-loop\/next$/.test(u)) return Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 }))
      if (/\/latest$/.test(u)) return Promise.resolve(new Response(JSON.stringify({ version: fake.npm['dsh-loop'].latest }), { status: 200 }))
      return Promise.reject(new TypeError(`unit lane is offline: no stub answers ${u}`))
    }))
    const result = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: 'next' })
    expect(result.status).toBe(200)
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
  })

  it('does not substitute a mature release for an explicit version (#1404)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: {
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.releaseHold = { mature: '1.2.0', strict: true }
    const result = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: '1.3.0' })
    expect(result.json.ok).toBe(false)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.3.0']])
  })

  it('refuses a dist-tag the package does not publish, instead of installing latest (#1404)', async () => {
    // latest is 1.0.0 while the `next` tag points at 1.2.0: a silent fallback
    // to latest would be visible as a different installed version.
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: {
      '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
    } }
    // The registry answers 404 for a tag that does not exist. That must reach
    // the caller as a refusal: falling back to `latest` here would be the same
    // silent substitution #1436 removed, only one step further away.
    vi.stubGlobal('fetch', vi.fn((input: unknown) => {
      const u = String(input)
      if (/\/dsh-loop\/next$/.test(u)) return Promise.resolve(new Response('{"error":"version not found: next"}', { status: 404 }))
      if (/\/latest$/.test(u)) return Promise.resolve(new Response(JSON.stringify({ version: fake.npm['dsh-loop'].latest }), { status: 200 }))
      return Promise.reject(new TypeError(`unit lane is offline: no stub answers ${u}`))
    }))
    const result = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: 'next' })
    expect(result.status).toBe(400)
    expect(String(result.json.error)).toContain('dist-tag')
  })

  it('refuses a dist-tag answer that is not an exact release (#1404)', async () => {
    // latest is 1.0.0 while the `next` tag points at 1.2.0: a silent fallback
    // to latest would be visible as a different installed version.
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: {
      '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
    } }
    // A mirror or a proxy can answer with something that is not a version at
    // all. That is not a licence to install whatever `latest` is.
    vi.stubGlobal('fetch', vi.fn((input: unknown) => {
      const u = String(input)
      if (/\/dsh-loop\/next$/.test(u)) return Promise.resolve(new Response(JSON.stringify({ version: 'not-a-version' }), { status: 200 }))
      if (/\/latest$/.test(u)) return Promise.resolve(new Response(JSON.stringify({ version: fake.npm['dsh-loop'].latest }), { status: 200 }))
      return Promise.reject(new TypeError(`unit lane is offline: no stub answers ${u}`))
    }))
    const result = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: 'next' })
    expect(result.status).toBe(400)
  })

  it('suppresses dead-end self-update when dshmarket is bundled in host dsh.optionalBundles (#1439)', async () => {
    const appDir = join(home, 'dsh-next-app.asar')
    mkdirSync(appDir, { recursive: true })
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({
      name: 'dsh-desktop-next',
      version: '2.0.29-next',
      dependencies: { dshmarket: '1.88.3' },
      dsh: { optionalBundles: ['dsh-community-market', 'dshmarket'] },
    }))
    // Simulate a stale profile copy left behind in package.json + node_modules.
    const dir = profileDir('web')
    mkdirSync(join(dir, 'node_modules', 'dshmarket'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { dshmarket: '9.9.9' } }))
    writeFileSync(join(dir, 'node_modules', 'dshmarket', 'package.json'), JSON.stringify({ name: 'dshmarket', version: '9.9.9' }))
    fake.npm.dshmarket = {
      latest: '9.9.10',
      versions: {
        '9.9.10': { manifest: { name: 'dshmarket', version: '9.9.10', dsh: { bundle: {} } } },
      },
    }

    const restoreAnchor = setLauncherInstallAnchorSource(() => join(appDir, 'package.json'))
    try {
      const status = await bed.dispatch('GET', '/dsh-market/status')
      expect(status.status).toBe(200)
      expect(status.json.selfManaged).toBe(false)
      expect(status.json.selfHostBundled).toBe(true)

      const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
      expect(updates.status).toBe(200)
      const selfStatus = (updates.json.updates as Record<string, Record<string, unknown>>).dshmarket
      expect(selfStatus).toMatchObject({
        kind: 'generation',
        version: marketVersion(),
        current: marketVersion(),
        latest: null,
        updateAvailable: false,
      })

      const updateRefused = await bed.dispatch('POST', '/dsh-market/update', { name: 'dshmarket' })
      expect(updateRefused.status).toBe(400)
      expect(String(updateRefused.json.error)).toContain('bundled with the desktop app')

      const uninstallRefused = await bed.dispatch('POST', '/dsh-market/self-uninstall', { confirm: true })
      expect(uninstallRefused.status).toBe(400)
      expect(String(uninstallRefused.json.error)).toContain('bundled with the desktop app')
    } finally {
      setLauncherInstallAnchorSource(restoreAnchor)
    }
  })

  it('uses host listBundles version for installation-provided bundles and refuses dead-end updates (#1539)', async () => {
    bed.dispose()
    const desktopDir = join(home, 'desktop-1539-profile')
    const bundledPkg = '@deepseek-ai/dsh-experimental-plugin-market-bundle'
    const normalPkg = '@deepseek-ai/dsh-tencent-meeting'
    mkdirSync(join(desktopDir, 'node_modules', ...bundledPkg.split('/')), { recursive: true })
    mkdirSync(join(desktopDir, 'node_modules', ...normalPkg.split('/')), { recursive: true })
    writeFileSync(join(desktopDir, 'package.json'), JSON.stringify({
      dependencies: {
        [bundledPkg]: '0.2.2-rc.3',
        [normalPkg]: '0.4.0-rc.1',
      },
      dsh: { profile: { bundles: [bundledPkg, normalPkg] } },
    }))
    writeFileSync(join(desktopDir, 'node_modules', ...bundledPkg.split('/'), 'package.json'), JSON.stringify({
      name: bundledPkg,
      version: '0.2.2-rc.3',
      engines: { dsh: '0.2.2-rc.3' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    writeFileSync(join(desktopDir, 'node_modules', ...normalPkg.split('/'), 'package.json'), JSON.stringify({
      name: normalPkg,
      version: '0.4.0-rc.1',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    fake.npm[bundledPkg] = {
      latest: '0.4.0-rc.2',
      versions: {
        '0.4.0-rc.2': { manifest: { name: bundledPkg, version: '0.4.0-rc.2', dsh: { bundle: {} } } },
      },
    }
    fake.npm[normalPkg] = {
      latest: '0.4.0-rc.2',
      versions: {
        '0.4.0-rc.2': { manifest: { name: normalPkg, version: '0.4.0-rc.2', dsh: { bundle: {} } } },
      },
    }
    const runPlugin = vi.fn(async () => ({ exitCode: 1, timedOut: false, stdout: '', stderr: 'not-removable', cancelled: false }))
    bed = createTestbed({ profile: 'desktop', profileDirectory: desktopDir, allowRestart: false }, {
      acceptsMarketPnpmFlags: false,
      probePnpm: async () => true,
      provisionPnpm: async () => ({ ok: true }),
      cancelActive: () => false,
      runPlugin,
      listHostBundles: async () => [
        { name: bundledPkg, availability: 'installation', version: '0.4.0-rc.2', removable: false },
        { name: normalPkg, availability: 'profile', version: '0.4.0-rc.1', removable: true, update: 'registry' },
      ],
    })

    const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(updates.status).toBe(200)
    const map = updates.json.updates as Record<string, Record<string, unknown>>
    expect(map[bundledPkg]).toMatchObject({
      kind: 'generation',
      version: '0.4.0-rc.2',
      current: '0.4.0-rc.2',
      latest: null,
      updateAvailable: false,
    })
    expect(map[normalPkg]).toMatchObject({
      kind: 'npm',
      version: '0.4.0-rc.1',
      latest: '0.4.0-rc.2',
      updateAvailable: true,
    })

    const v1Summary = await bed.dispatch('GET', '/dsh-market/api/v1/updates/summary')
    expect(v1Summary.status).toBe(200)
    expect(v1Summary.json.updatable).toBe(1)
    expect((v1Summary.json.packages as Array<{ name: string }>).map(p => p.name)).toEqual([normalPkg])

    const v1Single = await bed.dispatch('GET', `/dsh-market/api/v1/updates?name=${encodeURIComponent(bundledPkg)}`)
    expect(v1Single.status).toBe(200)
    expect(v1Single.json.package).toMatchObject({
      name: bundledPkg,
      source: 'generation',
      installedVersion: '0.4.0-rc.2',
      latestVersion: null,
      updateAvailable: false,
    })

    const installed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(installed.status).toBe(200)
    expect((installed.json.installedCompatibility as Record<string, unknown>)[bundledPkg]).toBeUndefined()

    const refused = await bed.dispatch('POST', '/dsh-market/update', { name: bundledPkg })
    expect(refused.status).toBe(400)
    expect(String(refused.json.error)).toContain('0.4.0-rc.2')
    expect(String(refused.json.error)).toContain('bundled with the desktop app')
    expect(runPlugin).not.toHaveBeenCalled()
  })

  it('writes build approvals and git keys only in the host-authoritative Desktop profile', async () => {
    bed.dispose()
    const explicitDir = join(home, 'desktop-owned-profile')
    mkdirSync(join(explicitDir, 'node_modules', 'dsh-blue-whale'), { recursive: true })
    writeFileSync(join(explicitDir, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-blue-whale': 'github:o/blue-whale' },
    }))
    writeFileSync(join(explicitDir, 'node_modules', 'dsh-blue-whale', 'package.json'), '{"name":"dsh-blue-whale"}')
    writeFileSync(join(explicitDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
    fake.profileDir = explicitDir
    bed = createTestbed({ profile: '工作 profile', profileDirectory: explicitDir, allowRestart: false })

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['dsh-blue-whale'] })
    expect(approve.status).toBe(200)
    expect(approve.json.approved).toContain('dsh-blue-whale')
    expect(approve.json.approved).toContain('dsh-blue-whale@git+https://github.com/o/blue-whale.git')
    const desktopYaml = readFileSync(join(explicitDir, 'pnpm-workspace.yaml'), 'utf8')
    expect(desktopYaml).toContain('dsh-blue-whale@git+https://github.com/o/blue-whale.git: true')
    expect(readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')).not.toContain('dsh-blue-whale')
  })

  it('rolls a failed Desktop install back in the host-authoritative profile only', async () => {
    bed.dispose()
    const explicitDir = join(home, 'desktop-owned-profile')
    mkdirSync(explicitDir, { recursive: true })
    writeFileSync(join(explicitDir, 'package.json'), JSON.stringify({ dependencies: { 'desktop-only': '1.0.0' } }))
    writeFileSync(join(explicitDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
    fake.profileDir = explicitDir
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    fake.failAfterWriteStderrOnce = '[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/ghost: Not Found - 404'
    bed = createTestbed({ profile: '工作 profile', profileDirectory: explicitDir, allowRestart: false })

    const result = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(result.status).toBe(502)
    const desktopManifest = JSON.parse(readFileSync(join(explicitDir, 'package.json'), 'utf8'))
    expect(desktopManifest.dependencies).toEqual({ 'desktop-only': '1.0.0' })
    const ordinaryManifest = JSON.parse(readFileSync(join(profileDir('web'), 'package.json'), 'utf8'))
    expect(ordinaryManifest.dependencies).toEqual({})
  })

  it('restores the previous Desktop pin when an update fails after a partial manifest write', async () => {
    bed.dispose()
    const explicitDir = join(home, 'desktop-owned-profile')
    mkdirSync(join(explicitDir, 'node_modules', 'dsh-loop'), { recursive: true })
    writeFileSync(join(explicitDir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-loop': '^1.0.0' } }))
    writeFileSync(join(explicitDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
    writeFileSync(join(explicitDir, 'node_modules', 'dsh-loop', 'package.json'), JSON.stringify({
      name: 'dsh-loop', version: '1.0.0', dsh: {}, main: 'lib/index.js',
    }))
    fake.profileDir = explicitDir
    fake.npm['dsh-loop'] = {
      latest: '1.2.0',
      versions: {
        '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.failAfterWriteStderrOnce = '[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/ghost: Not Found - 404'
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))
    bed = createTestbed({ profile: '工作 profile', profileDirectory: explicitDir, allowRestart: false })

    const result = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(result.status).toBe(502)
    const desktopManifest = JSON.parse(readFileSync(join(explicitDir, 'package.json'), 'utf8'))
    expect(desktopManifest.dependencies).toEqual({ 'dsh-loop': '^1.0.0' })
    const installed = JSON.parse(readFileSync(join(explicitDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
    const ordinaryManifest = JSON.parse(readFileSync(join(profileDir('web'), 'package.json'), 'utf8'))
    expect(ordinaryManifest.dependencies).toEqual({})
  })

  it('applies the same-name different-repo guard to the host-authoritative Desktop profile', async () => {
    bed.dispose()
    const explicitDir = join(home, 'desktop-owned-profile')
    mkdirSync(explicitDir, { recursive: true })
    writeFileSync(join(explicitDir, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-usage-stats': 'github:a1/dsh-usage-stats' },
    }))
    writeFileSync(join(explicitDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
    fake.profileDir = explicitDir
    bed = createTestbed({ profile: '工作 profile', profileDirectory: explicitDir, allowRestart: false })

    const result = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/a2/dsh-usage-stats' })
    expect(result.status).toBe(400)
    expect(String(result.json.error)).toContain('同名冲突')
    expect(fake.calls).toEqual([])
    const desktopManifest = JSON.parse(readFileSync(join(explicitDir, 'package.json'), 'utf8'))
    expect(desktopManifest.dependencies['dsh-usage-stats']).toBe('github:a1/dsh-usage-stats')
  })
})

describe('backup and restore (#55)', () => {
  it('exports profile config, restores it, and reinstalls the dependency list', async () => {
    writeFileSync(join(profileDir('web'), 'cordis.patch.yml'), '- config: original')
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    expect(exported.status).toBe(200)
    expect(exported.json.format).toBe('dsh-profile-backup')
    expect(exported.json.files.some((file: { path: string }) => file.path === 'pnpm-lock.yaml')).toBe(false)

    writeFileSync(join(profileDir('web'), 'cordis.patch.yml'), '- config: changed')
    const restored = await bed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })
    expect(restored.status).toBe(200)
    expect(restored.json.ok).toBe(true)
    expect(readFileSync(join(profileDir('web'), 'cordis.patch.yml'), 'utf8')).toBe('- config: original')
    expect(fake.calls.at(-1)?.[0]).toBe('install')
  })

  /** #205: a restored composition can reference a package that is not on
   * this machine — the reporter's case was a user patch inserting @dsh-rp/*.
   * That used to surface only at the NEXT boot, as a Loader
   * ERR_MODULE_NOT_FOUND with nothing connecting it to the restore. The
   * restore still completes: undoing it halfway can leave someone worse off
   * than the state they were escaping, and naming the packages is the part
   * they cannot do themselves. */
  it('names what the restored profile still cannot boot without', async () => {
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    // A user patch that loads a package no one installed here.
    writeFileSync(
      join(profileDir('web'), 'cordis.patch.yml'),
      '- insert:\n    - id: from-the-other-machine\n      name: "@dsh-rp/missing-plugin"\n',
    )
    const restored = await bed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })

    expect(restored.status).toBe(200)
    expect(restored.json.ok, 'the restore itself still succeeds').toBe(true)
    const boot = (restored.json.bootErrors ?? []) as string[]
    expect(boot.join('\n')).toContain('@dsh-rp/missing-plugin')
    // The patch file is left exactly as restored — reported, not rewritten.
    expect(readFileSync(join(profileDir('web'), 'cordis.patch.yml'), 'utf8')).toContain('@dsh-rp/missing-plugin')
  })

  it('says nothing about booting when the restored profile is fine', async () => {
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    const restored = await bed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })
    expect(restored.status).toBe(200)
    expect(restored.json.bootErrors).toBeUndefined()
  })

  /** #341: the log buffer dies with the process, so a failure that only
   * appears after a restart exported "(no events this session)" — the class
   * of bug that most needs a log is exactly the class whose log is gone. The
   * export now also states what the profile looks like right now, which does
   * not depend on anything having been recorded. */
  it('exports the profile state even when nothing happened this session', async () => {
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dsh = { profile: { bundles: [...(manifest.dsh?.profile?.bundles ?? []), 'ghost-bundle'] } }
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const r = await bed.dispatch('GET', '/dsh-market/logs')
    expect(r.status).toBe(200)
    const text = r.text
    expect(text).toContain('## profile state')
    // The unresolvable row is called out, because that is the thing that
    // stops the next boot and a plain manifest listing does not show it.
    expect(text).toMatch(/ghost-bundle: NOT RESOLVED/)
  })

  /** REIN-280: the host version was the field investigations kept stalling
   * on. #293 ran three rounds before it emerged that the reporter's host was
   * newer than every attempt to reproduce; #404 is a plugin requiring a host
   * newer than the Desktop build it was installed on. The export never
   * carried it, so every such question had to be asked by hand. */
  it('names the host version in the export, or says plainly that it could not find one', async () => {
    const r = await bed.dispatch('GET', '/dsh-market/logs')
    expect(r.status).toBe(200)
    const line = r.text.split('\n').find(row => row.startsWith('dsh host: '))
    expect(line, `no "dsh host" line in:\n${r.text.slice(0, 400)}`).toBeDefined()
    // Under the test harness there is no locatable host package, and that
    // must read as a stated fact rather than a blank or "undefined" — an
    // empty field would look like a bug in the export itself.
    expect(line).toBe('dsh host: not locatable from this process')
    expect(r.text).not.toContain('undefined')
  })

  /** #346: a catalog entry can name a monorepo subpackage its author has
   * since moved. pnpm's failure for that is unrecognisable — the user sees a
   * resolver error with no reason to suspect the entry rather than their own
   * machine. Audited the live catalog: 8 of 224 subpath entries point at a
   * directory that is gone, 3 of them with no npm package to fall back on. */
  it('says a subpath entry is stale rather than letting pnpm look like the user fault', async () => {
    const calls: string[] = []
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: any, init: any) => {
      const href = String(url)
      if (href.includes('raw.githubusercontent.com')) {
        calls.push(href)
        return new Response('not found', { status: 404 })
      }
      return realFetch(url, init)
    }))
    try {
      fake.failNextAddStderrOnce = 'ERR_PNPM_FETCH_404 some unhelpful resolver message'
      const r = await bed.dispatch('POST', '/dsh-market/install', {
        url: 'https://github.com/m/mono/tree/main/packages/plug-a',
      })
      expect(r.status).toBe(502)
      expect(String(r.json.staleEntry)).toContain('packages/plug-a')
      // Probed only on the failure path, and only for the subpath form.
      expect(calls.some(href => href.includes('m/mono/HEAD/packages/plug-a/package.json'))).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects cross-origin restore requests', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/restore', { backup: {} }, { crossOrigin: true })).status).toBe(403)
  })

  it('remembers a WebDAV password only on request, never reports or exports it (#1058)', async () => {
    const url = 'https://dav.example/dsh/backup.json'
    expect((await bed.dispatch('GET', '/dsh-market/webdav')).json).toEqual({ remembered: false })
    expect((await bed.dispatch('POST', '/dsh-market/webdav', { action: 'remember', url, username: 'a', password: '' })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/webdav', { action: 'remember', url, username: 'a', password: 'hunter2' }, { crossOrigin: true })).status).toBe(403)
    expect((await bed.dispatch('POST', '/dsh-market/webdav', { action: 'remember', url, username: 'a', password: 'hunter2' })).status).toBe(200)

    const file = join(home, 'dsh-market', 'webdav.json')
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    // The state answer says whether and for what, never the password.
    const state = await bed.dispatch('GET', '/dsh-market/webdav')
    expect(state.json).toEqual({ remembered: true, url, username: 'a' })
    expect(JSON.stringify(state.json)).not.toContain('hunter2')
    // The password is outside the profile, so exports cannot carry it.
    expect(JSON.stringify((await bed.dispatch('GET', '/dsh-market/backup')).json)).not.toContain('hunter2')

    expect((await bed.dispatch('POST', '/dsh-market/webdav', { action: 'forget' })).status).toBe(200)
    expect(existsSync(file)).toBe(false)
    expect((await bed.dispatch('GET', '/dsh-market/webdav')).json).toEqual({ remembered: false })
  })

  it('continues with remaining plugins when one dependency fails', async () => {
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    const manifest = exported.json.files.find((file: { path: string }) => file.path === 'package.json').json
    manifest.dependencies = { missing: '^1.0.0', 'dsh-loop': '^1.0.0' }
    manifest.dsh = { profile: { bundles: ['missing', 'dsh-loop'] } }
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    fake.failInstallOnce = true
    fake.captureBundlesOnNextAdd = true

    const restored = await bed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })
    expect(restored.status).toBe(200)
    expect(restored.json.errors).toEqual([expect.objectContaining({ name: 'missing' })])
    expect(installedSpec('missing')).toBeUndefined()
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    expect(fake.bundlesBeforeFallbackAdd).toEqual([])
    const finalManifest = JSON.parse(readFileSync(join(profileDir('web'), 'package.json'), 'utf8'))
    expect(finalManifest.dsh.profile.bundles).toEqual(['dsh-loop'])
    // install fails once (store probe), add of the missing dep fails (store
    // probe again), then dsh-loop adds cleanly.
    expect(fake.calls.slice(-5).map(call => call[0])).toEqual(['install', 'store', 'add', 'store', 'add'])
  })

  it('keeps plugins installed after the backup out of the per-plugin retry', async () => {
    const dir = profileDir('web')
    const manifestPath = join(dir, 'package.json')
    writeFileSync(manifestPath, JSON.stringify({
      dependencies: { 'dsh-loop': '^1.0.0', missing: '^1.0.0' },
      dsh: { profile: { bundles: ['dsh-loop', 'missing'] } },
    }))
    const exported = await bed.dispatch('GET', '/dsh-market/backup')

    // The target has since gained two plugins and a non-bundle dependency.
    // None are available from the registry. The backed-up plugin still needs
    // installing even though its spec is unchanged in the target manifest.
    const local = { newer: 'link:../my checkout', helper: '1.0.0', private: '2.0.0' }
    writeFileSync(manifestPath, JSON.stringify({
      dependencies: { ...local, 'dsh-loop': '^1.0.0' },
      dsh: { profile: { bundles: ['private', 'newer', 'dsh-loop'] } },
    }))
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    fake.failInstallOnce = true
    fake.captureBundlesOnNextAdd = true

    const restored = await bed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })

    expect(restored.status).toBe(200)
    expect(fake.bundlesBeforeFallbackAdd).toEqual(['private', 'newer'])
    expect(fake.calls.filter(call => call[0] === 'add').map(call => call[1])).toEqual(['dsh-loop@^1.0.0', 'missing@^1.0.0'])
    expect(restored.json.errors).toEqual([expect.objectContaining({ name: 'missing' })])
    const final = readManifestAt(dir)
    expect(final.dependencies).toEqual({ ...local, 'dsh-loop': '^1.0.0' })
    expect(final.dsh?.profile?.bundles).toEqual(['private', 'newer', 'dsh-loop'])
  })

  it.each([
    { reason: 'failed install', marketFlags: true, failure: { exitCode: 1 }, status: 400 },
    { reason: 'unsupported Desktop install', marketFlags: false, failure: { exitCode: 127, wroteNothing: true }, status: 200 },
    { reason: 'disposed Desktop runtime', marketFlags: false, failure: { exitCode: 127, wroteNothing: true, runtimeDisposed: true }, status: 400 },
  ])('handles a config-only restore with no plugins to retry ($reason)', async ({ marketFlags, failure, status }) => {
    const dir = profileDir('web')
    const settings = join(dir, 'config.toml')
    writeFileSync(settings, 'value = 1')
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    writeFileSync(settings, 'value = 2')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { local: 'file:../after-backup' } }))

    bed.dispose()
    bed = createTestbed({}, {
      acceptsMarketPnpmFlags: marketFlags,
      probePnpm: async () => true,
      provisionPnpm: async () => ({ ok: true }),
      cancelActive: () => false,
      runPlugin: async () => ({ stdout: '', stderr: 'internal detail', timedOut: false, cancelled: false, ...failure }),
    })
    const restored = await bed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })

    expect(restored.status).toBe(status)
    expect(readFileSync(settings, 'utf8')).toBe(status === 200 ? 'value = 1' : 'value = 2')
    expect(installedSpec('local')).toBe('file:../after-backup')
    expect(JSON.stringify(restored.json)).not.toContain('internal detail')
  })

  /** The market is the package RUNNING the restore. Reinstalling it from the
   * backup replaces its files under the live module, and the removal path
   * takes it out of its own manifest before the retry — both end the request
   * that is doing the restoring (a restore that "crashes" and leaves the
   * profile half-written). These two tests pin the protections. */
  it('keeps the running market version instead of installing the backup\'s', async () => {
    const manifestPath = join(profileDir('web'), 'package.json')
    writeFileSync(manifestPath, JSON.stringify({
      dependencies: { dshmarket: '1.73.11' },
      dsh: { profile: { bundles: ['dshmarket'] } },
    }))
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    const backupManifest = exported.json.files.find((file: { path: string }) => file.path === 'package.json')
    backupManifest.json.dependencies.dshmarket = '1.73.12'

    const restored = await bed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })

    expect(restored.status).toBe(200)
    // Reported, because the operator's question is "why is it still the old
    // version?" — and the update flow is where that gets answered.
    expect(restored.json.pinned).toEqual([{ name: 'dshmarket', from: '1.73.12', to: '1.73.11' }])
    expect(installedSpec('dshmarket')).toBe('1.73.11')
  })

  it('keeps the running market in the manifest while the per-plugin retry runs', async () => {
    const manifestPath = join(profileDir('web'), 'package.json')
    writeFileSync(manifestPath, JSON.stringify({
      dependencies: { dshmarket: '1.73.11' },
      dsh: { profile: { bundles: ['dshmarket'] } },
    }))
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    const backupManifest = exported.json.files.find((file: { path: string }) => file.path === 'package.json')
    backupManifest.json.dependencies = { missing: '^1.0.0', 'dsh-loop': '^1.0.0' }
    backupManifest.json.dsh = { profile: { bundles: ['dshmarket', 'missing', 'dsh-loop'] } }
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    fake.failInstallOnce = true
    fake.captureBundlesOnNextAdd = true

    const restored = await bed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })

    expect(restored.status).toBe(200)
    expect(restored.json.errors).toEqual([expect.objectContaining({ name: 'missing' })])
    // Dropping it here is what unmounts the plugin answering this request.
    expect(fake.bundlesBeforeFallbackAdd).toEqual(['dshmarket'])
    const finalManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    expect(finalManifest.dependencies.dshmarket).toBe('1.73.11')
    expect(finalManifest.dependencies['dsh-loop']).toBe('^1.0.0')
    expect(finalManifest.dependencies.missing).toBeUndefined()
    expect(finalManifest.dsh.profile.bundles).toEqual(['dshmarket', 'dsh-loop'])
  })

  /** The retry deletes what failed, so the manifest it leaves behind cannot
   * answer "was any of this another machine's path?" (#205). The failure list
   * can: the generic pnpm error is the only thing an operator would otherwise
   * see for a `link:/Users/…` spec that was never satisfiable here. */
  it('names the machine-specific path among the retry failures', async () => {
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    const backupManifest = exported.json.files.find((file: { path: string }) => file.path === 'package.json')
    backupManifest.json.dependencies = { 'dev-plugin': 'link:/Users/rudy/dev/dev-plugin', 'dsh-loop': '^1.0.0' }
    backupManifest.json.dsh = { profile: { bundles: [] } }
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    fake.failInstallOnce = true

    const restored = await bed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })

    expect(restored.status).toBe(200)
    expect(restored.json.errors).toEqual([expect.objectContaining({ name: 'dev-plugin' })])
    expect(restored.json.unportable).toEqual([{ name: 'dev-plugin', spec: 'link:/Users/rudy/dev/dev-plugin' }])
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('hands off the per-plugin restore loop to a remounted runtime after HMR disposal (#1358)', async () => {
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    const backupManifest = exported.json.files.find((file: { path: string }) => file.path === 'package.json')
    backupManifest.json.dependencies = { 'dsh-one': '^1.0.0', 'dsh-two': '^1.0.0', 'dsh-three': '^1.0.0' }
    backupManifest.json.dsh = { profile: { bundles: ['dsh-one', 'dsh-two', 'dsh-three'] } }
    for (const pkg of ['dsh-one', 'dsh-two', 'dsh-three']) {
      fake.npm[pkg] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    }

    let disposed = false
    const secondRunnerCalls: string[][] = []
    const replacementRunner = async (profile: string, argv: string[]) => {
      secondRunnerCalls.push(argv)
      return await runDshPlugin(profile, argv)
    }
    const restoreBed = createTestbed({}, {
      runPlugin: async (profile, argv) => {
        if (argv[0] === 'install') return { exitCode: 127, timedOut: false, stdout: '', stderr: 'unsupported', cancelled: false, wroteNothing: true }
        if (disposed) return { exitCode: 127, timedOut: false, stdout: '', stderr: 'official desktop plugin runtime is disposed', cancelled: false, wroteNothing: true, runtimeDisposed: true }
        const res = await runDshPlugin(profile, argv)
        if (argv[1]?.startsWith('dsh-one@')) disposed = true
        return res
      },
      waitForReplacement: async () => replacementRunner,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    try {
      const restored = await restoreBed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })
      expect(restored.status).toBe(200)
      expect(restored.json.errors).toEqual([])
      expect(installedSpec('dsh-one')).toBe('^1.0.0')
      expect(installedSpec('dsh-two')).toBe('^1.0.0')
      expect(installedSpec('dsh-three')).toBe('^1.0.0')
      expect(secondRunnerCalls).toEqual([['add', 'dsh-two@^1.0.0'], ['add', 'dsh-three@^1.0.0']])
    } finally {
      restoreBed.dispose()
    }
  })

  it('aborts the restore loop cleanly with an actionable message if no replacement runtime mounts after disposal (#1358)', async () => {
    const exported = await bed.dispatch('GET', '/dsh-market/backup')
    const backupManifest = exported.json.files.find((file: { path: string }) => file.path === 'package.json')
    backupManifest.json.dependencies = { 'dsh-one': '^1.0.0', 'dsh-two': '^1.0.0', 'dsh-three': '^1.0.0' }
    backupManifest.json.dsh = { profile: { bundles: ['dsh-one', 'dsh-two', 'dsh-three'] } }
    for (const pkg of ['dsh-one', 'dsh-two', 'dsh-three']) {
      fake.npm[pkg] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    }

    let disposed = false
    const seenAdds: string[] = []
    const restoreBed = createTestbed({}, {
      runPlugin: async (profile, argv) => {
        if (argv[0] === 'install') return { exitCode: 127, timedOut: false, stdout: '', stderr: 'unsupported', cancelled: false, wroteNothing: true }
        if (argv[0] === 'add') seenAdds.push(argv[1] ?? '')
        if (disposed) return { exitCode: 127, timedOut: false, stdout: '', stderr: 'official desktop plugin runtime is disposed', cancelled: false, wroteNothing: true, runtimeDisposed: true }
        const res = await runDshPlugin(profile, argv)
        if (argv[1]?.startsWith('dsh-one@')) disposed = true
        return res
      },
      waitForReplacement: async () => null,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    try {
      const restored = await restoreBed.dispatch('POST', '/dsh-market/restore', { backup: exported.json })
      expect(restored.status).toBe(200)
      expect(installedSpec('dsh-one')).toBe('^1.0.0')
      // Stopped after hitting disposal on dsh-two: never tried dsh-three against the dead runtime.
      expect(seenAdds).toEqual(['dsh-one@^1.0.0', 'dsh-two@^1.0.0'])
      expect(restored.json.errors).toHaveLength(2)
      expect(restored.json.errors.map((e: { name: string }) => e.name)).toEqual(['dsh-two', 'dsh-three'])
      expect(restored.json.errors[0].error).toContain('2')
      expect(restored.json.errors[0].error).not.toContain('official desktop plugin runtime is disposed')
    } finally {
      restoreBed.dispose()
    }
  })
})

describe('install flow', () => {
  it('pins a fresh npm install to the registry\'s latest, so pnpm\'s hold cannot substitute an older version silently (#594)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: {
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    // 1.3.0 is inside pnpm's fresh-release window on a profile that leaves
    // minimumReleaseAge at the default: a bare `add dsh-loop` would land on
    // 1.2.0, exit 0, and write ^1.2.0; the exact target installs 1.3.0.
    fake.releaseHold = { mature: '1.2.0', strict: false }

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.3.0']])
    // FakeDsh spells every npm add with a caret; real pnpm writes the exact
    // version for an exact target. Either way the update check compares the
    // installed version, not the spec.
    expect(installedSpec('dsh-loop')).toBe('^1.3.0')
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.3.0')
  })

  it('keeps a minimumReleaseAge the profile set on purpose: no bypass, the mature version installs, and it is logged (#594)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: {
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    // An explicit minimumReleaseAge refuses the exact young target outright.
    // The update route answers that with the one-shot bypass because the
    // young package is already installed there; on a fresh install it is
    // not, and the bypass would be what installs it over the user's policy.
    fake.releaseHold = { mature: '1.2.0', strict: true }

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.3.0'], ['add', 'dsh-loop']])
    expect(fake.calls.some(call => call.includes(RELEASE_AGE_OVERRIDE))).toBe(false)
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.2.0')
  })

  it('reports the release a hold kept back instead of letting the install look complete (#635)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: {
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.releaseHold = { mature: '1.2.0', strict: true }

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    // Success, because it IS installed — the plugin works, it is simply not
    // the newest one — and the hold is named so the row can say so.
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(r.json.heldRelease).toEqual({ latest: '1.3.0', installed: '1.2.0', because: 'minimumReleaseAge' })
  })

  it('installs the held-back release when the user asks for it (#635)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: {
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.releaseHold = { mature: '1.2.0', strict: true }

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', force: true })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    // The pinned attempt fails on the hold, and the retry carries the
    // one-shot bypass — with NO fallback to the bare name. The user's click
    // is the intent the fresh path otherwise refuses to assume it has (#594),
    // which is what makes the bypass safe here.
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([
      ['add', 'dsh-loop@1.3.0'],
      ['add', RELEASE_AGE_OVERRIDE, 'dsh-loop@1.3.0'],
    ])
    expect(installedSpec('dsh-loop')).toBe('^1.3.0')
    expect(r.json.heldRelease).toBeUndefined()
  })

  it('pins a scoped package under its npm name, not the catalog display name (#594)', async () => {
    fake.npm['@changfenhuang/dsh-genui'] = { latest: '1.4.0', versions: { '1.4.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/omdsh-dev/dsh-genui' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', '@changfenhuang/dsh-genui@1.4.0']])
  })

  it('retries with the bare name when pnpm 12 wraps the package name so the classifier cannot tell whose version is missing (#594)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: {
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.releaseHold = { mature: '1.2.0', strict: false }
    // pnpm 12.4.1's report of a version the mirror has not synced, exactly as
    // it comes out of a pipe: the renderer wraps at 80 columns and breaks the
    // name at its hyphen, so the classifier leaves `pkg` undefined.
    fake.failNextAddStderrOnce = [
      'Error: ERR_PNPM_NO_MATCHING_VERSION',
      '  × adding a new package',
      '  ╰─▶ Failed to resolve dependency tree: No matching version found for dsh-',
      '      loop@1.3.0 while fetching it from https://registry.npmmirror.com/',
      '  help: The latest release of dsh-loop is "1.2.0".',
    ].join('\n')

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.json.ok).toBe(true)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.3.0'], ['add', 'dsh-loop']])
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
  })

  it('retries with the bare name when the profile registry has the release but not its tarball yet (#594)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: {
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.releaseHold = { mature: '1.2.0', strict: false }
    fake.failNextAddStderrOnce = 'ERR_PNPM_FETCH_404  GET https://registry.npmmirror.com/dsh-loop/-/dsh-loop-1.3.0.tgz: Not Found - 404'

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.json.ok).toBe(true)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.3.0'], ['add', 'dsh-loop']])
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
  })

  it.each([
    ['no matching version', 'ERR_PNPM_NO_MATCHING_VERSION  No matching version found for some-dep@^9.0.0'],
    ['a missing tarball', 'ERR_PNPM_FETCH_404  GET https://registry.npmmirror.com/some-dep/-/some-dep-9.0.0.tgz: Not Found - 404'],
  ])('does not retry with the bare name when a dependency, not the plugin, has %s (#594)', async (_what, stderr) => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    fake.failNextAddStderrOnce = stderr

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.json.ok).toBe(false)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.0.0']])
  })

  it('keeps the pinned latest when the same-argv retry finds it after a one-shot packument miss (#927)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.3.0', versions: { '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    // Lag cleared between the two attempts (the reporter's later retry).
    fake.failNextAddStderrOnce = 'ERR_PNPM_NO_MATCHING_VERSION  No matching version found for dsh-loop@1.3.0 while fetching it from https://registry.npmmirror.com/'

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([
      ['add', 'dsh-loop@1.3.0'],
      ['add', 'dsh-loop@1.3.0'],
    ])
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.3.0')
  })

  it('falls back to the bare name when the exact pin stays missing after the same-argv retry (#594, #927)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: {
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.releaseHold = { mature: '1.2.0', strict: false }
    // Pin fails, withHoistRecovery retries the same pin and loses again, then
    // the install route's notOnMirror path takes the bare name (#594).
    fake.failNextAddStderrOnce = [
      'ERR_PNPM_NO_MATCHING_VERSION  No matching version found for dsh-loop@1.3.0 while fetching it from https://registry.npmmirror.com/',
      'The latest release of dsh-loop is "1.2.0".',
    ].join('\n')
    fake.failNextAddStderrTimes = 2

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([
      ['add', 'dsh-loop@1.3.0'],
      ['add', 'dsh-loop@1.3.0'],
      ['add', 'dsh-loop'],
    ])
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.2.0')
  })

  it('leaves a non-semver latest and a github target alone (#594)', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ version: 'latest' }), { status: 200 }))))
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    const npm = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(npm.json.ok).toBe(true)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop']])

    // A github: target never asks the registry at all.
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } }
    const before = fetchMock.mock.calls.length
    fake.repos['github:o/blue-whale'] = { name: 'dsh-blue-whale', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
    const git = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/blue-whale' })
    expect(git.json.ok).toBe(true)
    expect(fetchMock.mock.calls.slice(before).map(call => String(call[0])).filter(url => url.endsWith('/latest'))).toEqual([])
    expect(fake.calls.filter(call => call[0] === 'add').at(-1)).toEqual(['add', 'github:o/blue-whale'])
  })

  it('keeps the bare name when the registry cannot say what latest is (#594)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('registry unreachable'))))

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop']])
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('installs a curated plugin end to end and reports it installed', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(r.json.installed['dsh-loop']).toBe('^1.0.0')
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    // Refresh-free activation: the new plugin was hot mounted.
    expect(r.json.hot).toBe(true)
    // P0-2: the operation response carries the per-package activation state.
    expect(r.json.activation['dsh-loop']).toMatchObject({ state: 'live', hot: true })
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.installed['dsh-loop']).toBe('^1.0.0')
    expect(listed.json.activation['dsh-loop'].state).toBe('live')
  })

  it('answers /installed when a loader row carries a numeric id (#1071)', async () => {
    // `- id: 1` in cordis.patch.yml is parsed as the NUMBER 1 and the host's
    // loader accepts it. `.split(':')` on it threw out of the handler, the
    // webserver turned that into 400 with an empty body, and the UI rendered
    // it as "no community plugins installed" — pointing the user at the wrong
    // thing entirely.
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    bed.loaderEntries.push({ options: { id: 1, name: 'dsh-qqbot' } as never, fiber: {}, update: vi.fn() })

    const listed = await bed.dispatch('GET', '/dsh-market/installed')

    expect(listed.status).toBe(200)
    expect(listed.json.installed['dsh-loop']).toBe('^1.0.0')
  })

  it('hides DSH Desktop built-ins while keeping catalog dsh-tauri-* plugins on GET /installed (#1761)', async () => {
    writeFileSync(join(profileDir('web'), 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-loop': '^1.0.0',
        'dsh-tauri': 'link:/app/resources/node_modules/dsh-tauri',
        'dsh-tauri-archive': 'link:/app/resources/node_modules/dsh-tauri-archive',
        'dsh-tauri-ui': 'link:/app/resources/node_modules/dsh-tauri-ui',
        'dsh-tauri-monitor': '^1.0.0',
        'dsh-tauri-turnrewind': '^0.2.0',
        'dsh-taiwind': 'link:/app/resources/node_modules/dsh-taiwind',
        'dsh-taurine': '^1.0.0',
      },
      dsh: { profile: { bundles: [
        'dsh-loop',
        'dsh-tauri',
        'dsh-tauri-archive',
        'dsh-tauri-monitor',
        'dsh-tauri-turnrewind',
        'dsh-tauri-ui',
        'dsh-taiwind',
      ] } },
    }))

    const listed = await bed.dispatch('GET', '/dsh-market/installed')

    expect(listed.status).toBe(200)
    expect(Object.keys(listed.json.installed).sort()).toEqual([
      'dsh-loop', 'dsh-taiwind', 'dsh-tauri-monitor', 'dsh-tauri-turnrewind', 'dsh-taurine',
    ])
    expect(listed.json.bundles).toEqual([
      'dsh-loop', 'dsh-tauri-monitor', 'dsh-tauri-turnrewind', 'dsh-taiwind',
    ])
  })

  it('treats an install as success when pnpm wrote then the host boot hit EADDRINUSE (#975)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    fake.failAfterWriteStderrOnce = [
      'webserver (required) listen EADDRINUSE: address already in use 127.0.0.1:3080',
      'Plugins waiting for services: client-hmr',
      'Full diagnostics: C:\\Users\\u\\.dsh\\logs\\startup-2026-10-22T05-05-40.541Z-37a0b6ec-b8f2-4699-82ce-c53428afc403.log',
    ].join('\n')
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    expect(r.json.hot).toBe(true)
    expect(r.json.activation['dsh-loop']).toMatchObject({ state: 'live', hot: true })
  })

  it('still rolls an install back when the failure is not a host port collision (#975)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    fake.failAfterWriteStderrOnce = '[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/ghost: Not Found - 404'
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(installedSpec('dsh-loop')).toBeUndefined()
  })

  describe('a prebuilt release archive pnpm cannot verify (#797)', () => {
    const TARBALL = 'https://github.com/o/dsh-prebuilt/releases/download/v1.0.0/dsh-prebuilt.tgz'
    const archivePackage = { name: 'dsh-prebuilt', manifest: { name: 'dsh-prebuilt', version: '1.0.0', dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }

    it('still installs from the archive where pnpm records its integrity', async () => {
      // The fast path is the point of the field; a fix that quietly stopped
      // using it would pass the next test and cost every install the speed.
      fake.tarballs[TARBALL] = archivePackage
      const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-prebuilt' })
      expect(r.json.ok).toBe(true)
      expect(installedSpec('dsh-prebuilt')).toBe(TARBALL)
      expect(fake.calls.filter(call => call[0] === 'add').map(call => call[call.length - 1])).toEqual([TARBALL])
    })

    it('installs from the entry\'s own GitHub source when pnpm refuses the archive for want of an integrity', async () => {
      // pnpm 11.0-11.8 on the hoisted linker every DSH profile uses: the same
      // URL fails before linking anything, while `github:` on the same pnpm
      // installs. ~330 catalog entries carry a tarball, so this was every
      // one of them.
      fake.tarballWithoutIntegrity = true
      fake.repos['github:o/dsh-prebuilt'] = { name: 'dsh-prebuilt', manifest: archivePackage.manifest, artifacts: ['index.js'] }

      const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-prebuilt' })

      expect(r.status).toBe(200)
      expect(r.json.ok).toBe(true)
      expect(installedSpec('dsh-prebuilt')).toBe('github:o/dsh-prebuilt')
      // Exactly one retry, and the retry is the entry's own source — not the
      // archive again, not a guessed name.
      expect(fake.calls.filter(call => call[0] === 'add').map(call => call[call.length - 1]))
        .toEqual([TARBALL, 'github:o/dsh-prebuilt'])
      // The refused attempt left nothing in the manifest.
      expect(readManifestAt(fake.profileDir).dependencies?.['dsh-prebuilt']).toBe('github:o/dsh-prebuilt')
    })

    it('keeps the GitHub-source fallback on an inline drain install (#411)', async () => {
      fake.tarballWithoutIntegrity = true
      fake.repos['github:o/dsh-prebuilt'] = { name: 'dsh-prebuilt', manifest: archivePackage.manifest, artifacts: ['index.js'] }
      // An empty inventory is still a drain-capable Host: no Agent is running,
      // so the request runs inline and must behave like an ordinary install.
      const drainBed = createTestbed({}, undefined, agentsService([]))
      try {
        const r = await drainBed.dispatch('POST', '/dsh-market/install', {
          url: 'https://github.com/o/dsh-prebuilt',
          busyPolicy: 'drain',
        })
        expect(r.status, JSON.stringify(r.json)).toBe(200)
        expect(r.json.ok).toBe(true)
        expect(installedSpec('dsh-prebuilt')).toBe('github:o/dsh-prebuilt')
        expect(fake.calls.filter(call => call[0] === 'add').map(call => call[call.length - 1]))
          .toEqual([TARBALL, 'github:o/dsh-prebuilt'])
      } finally { drainBed.dispose() }
    })

    it('does not retry a different failure from the archive — that one keeps its own diagnosis', async () => {
      fake.tarballs[TARBALL] = archivePackage
      fake.tarballFailsWith = 'ERR_PNPM_FETCH_404  GET https://github.com/o/dsh-prebuilt/releases/download/v1.0.0/dsh-prebuilt.tgz: Not Found - 404'
      fake.repos['github:o/dsh-prebuilt'] = { name: 'dsh-prebuilt', manifest: archivePackage.manifest, artifacts: ['index.js'] }

      const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-prebuilt' })

      expect(r.json.ok).not.toBe(true)
      expect(fake.calls.filter(call => call[0] === 'add')).toHaveLength(1)
    })
  })

  it('names the plugin a dependency library came in with, instead of calling it inactive (#634)', async () => {
    // A plugin's native binding lands in the profile manifest as a direct
    // dependency (pnpm's auto-install-peers writes peers there), so the
    // installed list showed it exactly like a plugin that failed to start.
    const officeDir = join(fake.profileDir, 'node_modules', 'dsh-office')
    mkdirSync(officeDir, { recursive: true })
    writeFileSync(join(officeDir, 'package.json'), JSON.stringify({
      name: 'dsh-office', version: '1.0.0', dsh: {}, main: 'index.js',
      dependencies: { '@univer/engine-binding': '1.0.0', 'dsh-sub': '1.0.0', '@univer/gone': '1.0.0' },
    }))
    writeFileSync(join(officeDir, 'index.js'), 'export {}\n')

    // A plugin one plugin depends on is still a plugin: being declared by
    // somebody else must not relabel anything that has a dsh surface.
    const subDir = join(fake.profileDir, 'node_modules', 'dsh-sub')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(join(subDir, 'package.json'), JSON.stringify({
      name: 'dsh-sub', version: '1.0.0', dsh: {}, main: 'index.js',
    }))
    writeFileSync(join(subDir, 'index.js'), 'export {}\n')

    // The binding itself: no dsh surface, no entry, nobody loads it.
    const bindingDir = join(fake.profileDir, 'node_modules', '@univer', 'engine-binding')
    mkdirSync(bindingDir, { recursive: true })
    writeFileSync(join(bindingDir, 'package.json'), JSON.stringify({ name: '@univer/engine-binding', version: '1.0.0' }))
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = {
      ...(manifest.dependencies ?? {}),
      'dsh-office': '^1.0.0',
      'dsh-sub': '1.0.0',
      '@univer/engine-binding': '1.0.0',
      // Declared by dsh-office and listed in the profile, but absent from
      // node_modules: a package that is not there is not somebody's healthy
      // library, so the state has to keep saying so.
      '@univer/gone': '1.0.0',
    }
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const listed = await bed.dispatch('GET', '/dsh-market/installed')

    expect(listed.status).toBe(200)
    expect(listed.json.activation['@univer/engine-binding']).toMatchObject({
      state: 'inert',
      bundle: false,
      dependencyOf: 'dsh-office',
    })
    // The plugin that brought it in keeps its own state and gets no owner,
    // and neither does the plugin it depends on — only a package with no dsh
    // surface of its own is somebody's library.
    expect(listed.json.activation['dsh-office'].dependencyOf).toBeUndefined()
    // dsh-sub is `inert` too — it is a plugin nothing has wired in yet, which
    // is exactly why the state alone cannot decide this; its dsh surface is
    // what keeps it out.
    expect(listed.json.activation['dsh-sub'].state).toBe('inert')
    expect(listed.json.activation['dsh-sub'].dependencyOf).toBeUndefined()
    expect(listed.json.activation['@univer/gone']).toMatchObject({ state: 'missing' })
    expect(listed.json.activation['@univer/gone'].dependencyOf).toBeUndefined()
  })

  it('leaves a plain dependency nobody declares as it was (#634)', async () => {
    // Without an owner there is no evidence it is somebody's library, so the
    // honest answer stays "installed, not active" — a plugin whose manifest
    // really did lose its dsh field must not be relabelled into silence.
    const orphanDir = join(fake.profileDir, 'node_modules', 'stray-package')
    mkdirSync(orphanDir, { recursive: true })
    writeFileSync(join(orphanDir, 'package.json'), JSON.stringify({ name: 'stray-package', version: '1.0.0' }))
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), 'stray-package': '1.0.0' }
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const listed = await bed.dispatch('GET', '/dsh-market/installed')

    expect(listed.json.activation['stray-package']).toMatchObject({ state: 'inert', bundle: false })
    expect(listed.json.activation['stray-package'].dependencyOf).toBeUndefined()
  })

  it('recognizes dsh-free-search extensions as loaded by that tool, not inactive plugins (#1526)', async () => {
    const extensions = [
      ['dsh-free-search-engine-kimi', { freeSearch: './lib/kimi.js' }],
      ['dsh-free-search-research-deepresearch', { freeResearch: './lib/provider.js' }],
    ] as const
    for (const [name, dsh] of extensions) {
      const dir = join(fake.profileDir, 'node_modules', name)
      mkdirSync(join(dir, 'lib'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name, version: '0.1.0', main: './lib/entry.js', dsh,
      }))
      writeFileSync(join(dir, 'lib', 'entry.js'), 'export {}\n')
      writeFileSync(join(dir, 'lib', 'kimi.js'), 'export {}\n')
      writeFileSync(join(dir, 'lib', 'provider.js'), 'export {}\n')
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = {
      ...(manifest.dependencies ?? {}),
      ...Object.fromEntries(extensions.map(([name]) => [name, '0.1.0'])),
    }
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const listed = await bed.dispatch('GET', '/dsh-market/installed')

    expect(listed.status).toBe(200)
    for (const [name] of extensions) {
      expect(listed.json.activation[name]).toMatchObject({
        state: 'inert', library: true, extensionOf: 'dsh-free-search', bundle: false,
      })
      expect(listed.json.activation[name].dependencyOf).toBeUndefined()
      const toggled = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })
      expect(toggled.status).toBe(400)
    }
  })

  it('asks the host to activate instead of creating a second loader entry (#551)', async () => {
    bed.dispose()
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    const activate = vi.fn().mockResolvedValue({ ok: true as const })
    bed = createTestbed({}, undefined, undefined, { activate })
    const before = bed.hostPluginCalls.length

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.hot).toBe(true)
    expect(activate).toHaveBeenCalledOnce()
    // `hotMount` creates the market's own `.dsh-market` loader entry through
    // `host.plugin()`. In host-owned mode it must not run at all: one plugin,
    // one activation source. This is what the duplicate prefix-route
    // collision was made of.
    expect(bed.hostPluginCalls).toHaveLength(before)
  })

  it('waits for a shell that replays on its own and adopts its entry instead of mounting a second one (#814)', async () => {
    // The reporter's shell publishes desktopProfiles but no pluginActivation,
    // and replays the profile about 2 s after the manifest lands. Mounting
    // first made that replay fail with "already registered".
    bed.dispose()
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    bed = createTestbed({ hostReplayWaitMs: 5000 })
    const replay = setTimeout(() => {
      bed.loaderEntries.push({ options: { id: 'dsh-loop', name: 'dsh-loop' } as never, fiber: {}, update: vi.fn() })
    }, 600)
    try {
      const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
      expect(r.status).toBe(200)
      expect(r.json.hot).toBe(true)
      expect(hot.mounts).not.toContain('dsh-loop')
      expect(r.json.activation['dsh-loop'].state).toBe('live')
    } finally {
      clearTimeout(replay)
    }
  })

  it('still mounts it itself when the expected replay never comes (#814)', async () => {
    bed.dispose()
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    bed = createTestbed({ hostReplayWaitMs: 300 })
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.hot).toBe(true)
    expect(hot.mounts).toContain('dsh-loop')
  })

  /** The host's profile watcher, live: what every `dsh web` 0.2 profile runs (#827). */
  const profileHmr = (): Testbed['loaderEntries'][number] =>
    ({ options: { id: 'hmr', name: '@deepseek-ai/dsh-hmr' } as never, fiber: {}, update: vi.fn() })

  it('waits for the profile watcher of a plain dsh web and adopts its bundle instead of mounting a second copy (#827)', async () => {
    // Not a desktop shell: no hostReplayWaitMs. The watcher composes the new
    // bundle itself once `dsh.profile.bundles` settles; mounting first left
    // the watcher's row failed on routes the market's copy already held.
    fake.repos['github:o/dsh-patchy'] = {
      name: 'dsh-patchy',
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
    }
    bed.loaderEntries.push(profileHmr())
    const replay = setTimeout(() => {
      bed.loaderEntries.push({ options: { id: 'dsh-patchy', name: 'dsh-patchy' } as never, fiber: {}, update: vi.fn() })
    }, 600)
    try {
      const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-patchy' })
      expect(r.status).toBe(200)
      expect(r.json.hot).toBe(true)
      expect(hot.mounts).not.toContain('dsh-patchy')
    } finally {
      clearTimeout(replay)
    }
  })

  it('does not wait for the profile watcher on a package it will never replay (#827)', async () => {
    // Only packages with dsh.bundle enter `dsh.profile.bundles`; a client-only
    // one has nothing for the watcher to compose, so waiting would only delay it.
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    bed.loaderEntries.push(profileHmr())
    const started = Date.now()
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(200)
    expect(hot.mounts).toContain('dsh-loop')
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('does not adopt or report as live a loader entry whose fiber is disposed or failed (#1317)', async () => {
    // cordis-plugin-loader keeps the disposed Fiber object on `entry.fiber`
    // (uid: null, state: 4) instead of clearing it to undefined. Treating
    // `entry.fiber !== undefined` as live falsely adopted the stopped row on
    // reinstall and reported the plugin live while it never ran.
    bed.dispose()
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    bed = createTestbed({ hostReplayWaitMs: 0 })
    bed.loaderEntries.push({
      options: { id: 'dsh-loop', name: 'dsh-loop', disabled: true } as never,
      fiber: { uid: null, state: 4 },
      update: vi.fn(),
    })
    hot.failNext = true
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.hot).toBe(false)
    expect(r.json.activation['dsh-loop'].state).not.toBe('live')
    // Consuming `failNext` proves the route attempted a fresh hotMount rather
    // than adopting the disposed loader entry.
    expect(hot.failNext).toBe(false)
  })

  it('adopts a loader entry, never the market\'s own hot record, on reinstall (#1317)', async () => {
    // (b) in the issue: the adopt check read `liveNames()`, which STARTS from
    // `listLiveHotMounts()` — the market's memory of what IT mounted. When that
    // record outlives the loader entries it describes (a recomposition dropped
    // them), an install adopted a loader entry that did not exist: `hot=true`,
    // no bundle in `ctx.loader.entries()`, and nothing that would ever mount
    // one. Adoption has to be decided on the loader's own evidence.
    bed.dispose()
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    bed = createTestbed({ hostReplayWaitMs: 0 })
    // The market mounted this package earlier in this process; the loader holds
    // no entry for it now (`loaderEntries` empty is the replayed-away state).
    hot.mounts.push('dsh-loop')
    hot.failNext = true
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(200)
    // Consuming `failNext` proves a fresh hotMount was attempted; a mount that
    // fails must not be reported hot just because the record says it is up.
    expect(hot.failNext).toBe(false)
    expect(r.json.hot).toBe(false)
  })

  it('does not keep reporting an adopted entry live after a later replay drops it (#1317)', async () => {
    // (a) in the issue: the host's own replay mounted the entry, the install
    // adopted it and answered hot=true, and a later recomposition took the
    // entry away again. The install reply is a moment-in-time verdict, but the
    // installed list must not keep promising live: adoption leaves no market
    // record behind, so every later read is answered by the loader again.
    bed.dispose()
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    bed = createTestbed({ hostReplayWaitMs: 5000 })
    const adoptedEntry = { options: { id: 'dsh-loop', name: 'dsh-loop' } as never, fiber: {}, update: vi.fn() }
    const replay = setTimeout(() => {
      bed.loaderEntries.push(adoptedEntry)
    }, 600)
    try {
      const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
      expect(r.status).toBe(200)
      expect(r.json.hot).toBe(true)
      expect(hot.mounts).not.toContain('dsh-loop')

      // The later recomposition: the loader no longer holds the adopted row.
      bed.loaderEntries.splice(bed.loaderEntries.indexOf(adoptedEntry), 1)
      const listed = await bed.dispatch('GET', '/dsh-market/installed')
      expect(listed.json.activation['dsh-loop'].state).not.toBe('live')
    } finally {
      clearTimeout(replay)
    }
  })

  it('waits for the profile watcher to drop the uninstalled entry before uninstall returns (#1317)', async () => {
    bed.dispose()
    fake.repos['github:o/dsh-patchy'] = {
      name: 'dsh-patchy',
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
    }
    bed = createTestbed({ hostReplayWaitMs: 2000 })
    const hostEntry = {
      options: { id: 'dsh-patchy', name: 'dsh-patchy' } as never,
      fiber: { uid: 7, state: 2 } as { uid: number | null; state: number },
      update: vi.fn(async (next: { disabled?: boolean | null }) => {
        if (next.disabled === true) hostEntry.fiber = { uid: null, state: 4 }
      }),
    }
    bed.loaderEntries.push(profileHmr(), hostEntry)
    const installed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-patchy' })
    expect(installed.status).toBe(200)
    let dropped = false
    const dropTimer = setTimeout(() => {
      const idx = bed.loaderEntries.indexOf(hostEntry)
      if (idx !== -1) bed.loaderEntries.splice(idx, 1)
      dropped = true
    }, 350)
    try {
      const removed = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-patchy' })
      expect(removed.status).toBe(200)
      expect(dropped).toBe(true)
    } finally {
      clearTimeout(dropTimer)
    }
  })

  it('reports restart only when the host replay itself failed (#551)', async () => {
    bed.dispose()
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    const activate = vi.fn().mockResolvedValue({ ok: false as const, error: 'composition replay failed' })
    bed = createTestbed({}, undefined, undefined, { activate })
    const before = bed.hostPluginCalls.length

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.hot).toBe(false)
    expect(activate).toHaveBeenCalledOnce()
    expect(bed.hostPluginCalls).toHaveLength(before)
  })

  it('reports host contracts declared as normal dependencies without rejecting the plugin', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': {
          manifest: {
            dsh: {},
            main: 'lib/index.js',
            dependencies: {
              '@deepseek-ai/dsh-attachment': '^0.0.1-rc.1',
              '@deepseek-ai/dsh-llm': '^0.0.1-rc.1',
              '@deepseek-ai/dsh-system-prompt': '^0.0.1-rc.1',
              '@deepseek-ai/dsh-tools': '^0.0.1-rc.1',
            },
          },
          artifacts: ['lib/index.js'],
        },
      },
    }

    const installed = await bed.dispatch('POST', '/dsh-market/install', {
      url: 'https://github.com/o/dsh-loop',
    })
    expect(installed.status).toBe(200)
    expect(installed.json.ok).toBe(true)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    expect(fake.calls.some(call => call[0] === 'remove' && call[1] === 'dsh-loop')).toBe(false)

    const profileManifest = JSON.parse(readFileSync(join(fake.profileDir, 'package.json'), 'utf8'))
    profileManifest.dependencies['plain-helper'] = '^1.0.0'
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(profileManifest))
    mkdirSync(join(fake.profileDir, 'node_modules', 'plain-helper'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'plain-helper', 'package.json'), JSON.stringify({
      name: 'plain-helper',
      dependencies: { '@deepseek-ai/cordis': '^4.0.1' },
    }))

    const profilePath = join(fake.profileDir, 'package.json')
    const pluginPath = join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json')
    const profileBefore = readFileSync(profilePath)
    const pluginBefore = readFileSync(pluginPath)
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.diagnostics.schema).toBe('dsh-market/diagnostics/v1')
    expect(listed.json.diagnostics.findings).toHaveLength(4)
    expect(listed.json.diagnostics.findings).toContainEqual(expect.objectContaining({
      code: 'shared-host-package-dependency',
      subject: { kind: 'package', name: 'dsh-loop' },
      evidence: {
        basis: 'manifest-declaration',
        dependency: '@deepseek-ai/dsh-tools',
        declaredRange: '^0.0.1-rc.1',
        declaredIn: 'dependencies',
      },
    }))
    expect(listed.json.diagnostics.findings.some((finding: { subject: { name: string } }) =>
      finding.subject.name === 'plain-helper',
    )).toBe(false)
    expect(readFileSync(profilePath)).toEqual(profileBefore)
    expect(readFileSync(pluginPath)).toEqual(pluginBefore)
  })

  it('does not diagnose in-box bundles hidden from the community installed set', async () => {
    const profilePath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(profilePath, 'utf8'))
    manifest.dependencies['@deepseek-ai/dsh-base'] = '0.1.0-rc.6'
    writeFileSync(profilePath, JSON.stringify(manifest))
    const baseDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-base')
    mkdirSync(baseDir, { recursive: true })
    writeFileSync(join(baseDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-base',
      version: '0.1.0-rc.6',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      dependencies: { '@deepseek-ai/dsh-tools': '0.1.0-rc.6' },
    }))

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.installed['@deepseek-ai/dsh-base']).toBeUndefined()
    expect(listed.json.diagnostics.findings).toEqual([])
  })

  it('reports inert activation for a client-only plugin the host cannot hot-mount (P0-2)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: { client: {} }, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    hot.failNext = true
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(r.json.hot).toBe(false)
    expect(r.json.activation['dsh-loop']).toMatchObject({ state: 'inert', hot: false, bundle: false })
    expect(r.json.activation['dsh-loop'].reasons.join(' ')).toMatch(/dsh\.bundle/)
  })

  it('refuses sources outside the curated registry and cross-origin posts', async () => {
    const outside = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/evil/mal' })
    expect(outside.status).toBe(400)
    const cross = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' }, { crossOrigin: true })
    expect(cross.status).toBe(403)
  })

  describe('catalog sources beyond the public one', () => {
    const PRIVATE_ENTRY = {
      name: 'badge', owner: 'acme', url: 'https://repo.acme.internal/tools/badge', category: 'tool', npm: '@acme/badge',
      description: {}, install: '@acme/badge', added: '', source: { id: 'acme', label: { en: 'Acme' } },
    }
    const withPrivate = { ...REGISTRY, plugins: [PRIVATE_ENTRY, ...REGISTRY.plugins] }
    const policyFile = (doc: unknown): void => {
      const path = join(tmpdir(), `dshm-flows-policy-${String(process.pid)}.json`)
      writeFileSync(path, JSON.stringify(doc))
      vi.stubEnv('DSH_MARKET_POLICY', path)
      resetPolicyCache()
    }
    afterEach(() => {
      vi.unstubAllEnvs()
      resetPolicyCache()
    })

    it('still refuses a URL that no loaded source lists, whichever sources are loaded', async () => {
      registryModule.loadRegistry.mockImplementation(() => Promise.resolve(withPrivate))
      try {
        for (const url of ['https://github.com/evil/mal', 'https://repo.acme.internal/tools/other', 'git+https://repo.acme.internal/tools/badge.git']) {
          const refused = await bed.dispatch('POST', '/dsh-market/install', { url })
          expect(refused.status, url).toBe(400)
          expect(String(refused.json.error)).toContain('not in the curated registry')
        }
        expect(fake.calls.filter(call => call[0] === 'add')).toEqual([])
      } finally {
        registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))
      }
    })

    it('installs an entry from an added catalog by its npm name, wherever its link points', async () => {
      registryModule.loadRegistry.mockImplementation(() => Promise.resolve(withPrivate))
      fake.npm['@acme/badge'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
      try {
        const installed = await bed.dispatch('POST', '/dsh-market/install', { url: PRIVATE_ENTRY.url })
        expect(installed.status, JSON.stringify(installed.json)).toBe(200)
        expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', '@acme/badge@1.0.0']])
      } finally {
        registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))
      }
    })

    it('refuses an entry the catalog lists but the organization\'s allowlist excludes', async () => {
      registryModule.loadRegistry.mockImplementation(() => Promise.resolve(withPrivate))
      policyFile({ allow: ['@acme/*'] })
      try {
        const refused = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
        expect(refused.status).toBe(403)
        expect(String(refused.json.error)).toMatch(/does not allow/)
        // the same list still installs what the allowlist names
        fake.npm['@acme/badge'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
        expect((await bed.dispatch('POST', '/dsh-market/install', { url: PRIVATE_ENTRY.url })).status).toBe(200)
      } finally {
        registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))
      }
    })

    it('installs an internal-repository entry from the address its catalog gave, never from the request', async () => {
      const spec = 'git+https://repo.acme.internal/tools/badge.git#v1.2.0'
      const gitEntry = { ...PRIVATE_ENTRY, name: 'badge-git', url: 'https://repo.acme.internal/tools/badge-git', npm: null, git: spec }
      registryModule.loadRegistry.mockImplementation(() => Promise.resolve({ ...REGISTRY, plugins: [gitEntry, ...REGISTRY.plugins] }))
      try {
        // an address in the request body changes nothing, and names nothing new
        const forged = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://repo.acme.internal/tools/elsewhere', git: 'git+https://evil.example/x.git' })
        expect(forged.status).toBe(400)
        expect(fake.calls.filter(call => call[0] === 'add')).toEqual([])
        const installed = await bed.dispatch('POST', '/dsh-market/install', { url: gitEntry.url, git: 'git+https://evil.example/x.git' })
        // the stand-in pnpm does not know this remote; what matters is what was asked of pnpm
        expect(installed.status).toBeGreaterThan(0)
        expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', spec]])
      } finally {
        registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))
      }
    })

    it('installs an offline-bundle entry from the package file that came with it', async () => {
      const file = '/var/dsh/offline/offline-ab12cd34/tarballs/acme-badge-1.0.0.tgz'
      const bundled = { ...PRIVATE_ENTRY, name: '@acme/badge', url: 'https://repo.acme.internal/tools/badge-offline', npm: null, offlineTarball: file }
      registryModule.loadRegistry.mockImplementation(() => Promise.resolve({ ...REGISTRY, plugins: [bundled, ...REGISTRY.plugins] }))
      try {
        const installed = await bed.dispatch('POST', '/dsh-market/install', { url: bundled.url, offlineTarball: '/etc/passwd' })
        expect(installed.status).toBeGreaterThan(0)
        expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', `file:${file}`]])
      } finally {
        registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))
      }
    })

    it('installs exactly the version an administrator pinned, whatever the page asked for', async () => {
      registryModule.loadRegistry.mockImplementation(() => Promise.resolve(withPrivate))
      fake.npm['@acme/badge'] = { latest: '2.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }, '2.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
      policyFile({ pins: { '@acme/badge': '1.0.0' } })
      try {
        const installed = await bed.dispatch('POST', '/dsh-market/install', { url: PRIVATE_ENTRY.url, version: '2.0.0' })
        expect(installed.status, JSON.stringify(installed.json)).toBe(200)
        expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', '@acme/badge@1.0.0']])
      } finally {
        registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))
      }
    })

    it('does not look up compatibility for a package that is not in any loaded source', async () => {
      registryModule.loadRegistry.mockImplementation(() => Promise.resolve(withPrivate))
      try {
        const bad = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: '@acme/not-listed' })
        expect(bad.status).toBe(400)
        expect(String(bad.json.error)).toContain('not in the curated registry')
      } finally {
        registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))
      }
    })
  })

  it('retries around a peer on an unpublished host package, and only when the profile never asked for it (#289)', async () => {
    // pnpm auto-installs peers by default (since 8), and in this ecosystem a
    // peer on `@deepseek-ai/*` names what the dsh runtime injects — several
    // of those are never published. `@deepseek-ai/dsh-type-meta` is 404 on
    // npmjs and on every mirror, so a fresh profile installing ANY plugin
    // with such a peer died on a package nobody asked to download.
    //
    // Verified against pnpm 10.29.3 that `peerDependencyRules.ignoreMissing`
    // does NOT prevent the fetch — the flag is the only thing that works.
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    fake.failNextAddStderrOnce = '[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/@deepseek-ai%2Fdsh-type-meta: Not Found - 404\n\nThis error happened while installing a direct dependency of /home/u/.dsh/profiles/web'
    const installed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(installed.status).toBe(200)
    const retried = fake.calls.find(call => call.includes('--config.auto-install-peers=false'))
    expect(retried, 'the install was not retried with peers off').toBeDefined()
    // The FIRST attempt keeps pnpm's default: a plugin whose peers really do
    // live on npm must still get them. The flag is a recovery, not a policy.
    expect(fake.calls[0]?.includes('--config.auto-install-peers=false')).toBe(false)
  })

  it('installs a peer-incompatible plugin without hot-mounting it into the running host (#758)', async () => {
    // The host's own boot gate would skip this plugin on every boot (#757).
    // Hot-mounting it right after install sidesteps that verdict inside the
    // very process the market runs in, so the install path checks the same
    // gate first: the install succeeds, the live mount waits.
    fake.npm['dsh-loop'] = {
      latest: '1.2.0',
      versions: {
        '1.2.0': {
          manifest: { dsh: {}, main: 'lib/index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.1.0-rc.6' } },
          artifacts: ['lib/index.js'],
        },
      },
    }
    gateFacts.runtimeVersion = '0.2.0'
    // The real plugin-manager records the new install in the profile bundles;
    // the fake pnpm only does it when asked (same flag #65 uses).
    fake.profileBundleOnNextAdd = 'dsh-loop'

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.status).toBe(200)
    expect(hot.mounts).not.toContain('dsh-loop')
    // The activation verdict tells the truth instead of promising a restart.
    expect(r.json.activation['dsh-loop']?.state).toBe('incompatible')
  })

  /**
   * #1023: "1 change needs a restart" that no restart could clear. The host
   * had a row for the plugin and never started it, and the market read the
   * row's absence of a fiber as "restart to apply" — which the next start
   * reproduced, every time.
   */
  it('reads a host row that never started as failed, and keeps a failed hot mount restartable (#1023)', async () => {
    fake.repos['github:o/dsh-patchy'] = {
      name: 'dsh-patchy',
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-patchy' })
    writeFileSync(join(profileDir('web'), 'node_modules', 'dsh-patchy', 'cordis.patch.yml'),
      "- insert:\n    - id: dsh-patchy\n      name: 'dsh-patchy'\n")
    // The boot-time shape: the package is in the profile's bundle layer, so
    // the host composes its row on every start.
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dsh = { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles: ['dsh-patchy'] } }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    hot.mounts = []
    // The host's own row: created, never started.
    const hostRow = { options: { id: 'dsh-patchy', name: 'dsh-patchy' } as never, fiber: undefined, update: vi.fn() }
    bed.loaderEntries.push(hostRow as never)
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.activation['dsh-patchy']).toMatchObject({ state: 'failed', bundle: true, hot: false })

    // The same package, but the row is the MARKET's own hot mount that failed
    // in this session: a restart really does retry that one (#575).
    bed.loaderEntries.length = 0
    bed.loaderEntries.push({ options: { id: 'mkt-dsh-patchy', name: 'dsh-patchy' } as never, fiber: undefined, update: vi.fn() } as never)
    const again = await bed.dispatch('GET', '/dsh-market/installed')
    expect(again.json.activation['dsh-patchy']).toMatchObject({ state: 'restart', bundle: true })

    // A row that IS up is live, whatever else the route was told (#135).
    bed.loaderEntries[0]!.fiber = {}
    const live = await bed.dispatch('GET', '/dsh-market/installed')
    expect(live.json.activation['dsh-patchy']).toMatchObject({ state: 'live', hot: true })
  })

  it('refuses to enable a peer-incompatible plugin and names the way out (#758)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.2.0',
      versions: {
        '1.2.0': {
          manifest: { dsh: {}, main: 'lib/index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.1.0-rc.6' } },
          artifacts: ['lib/index.js'],
        },
      },
    }
    gateFacts.runtimeVersion = '0.2.0'
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })

    expect(on.status).toBe(409)
    expect(on.json.incompatible).toBe(true)
    expect(on.json.error).toMatch(/开了也不会生效/)
    // The runtime already outruns the plugin's cap — the remedy must not
    // send the user off to upgrade dsh (#758).
    expect(on.json.error).toMatch(/升级 dsh 解决不了/)
    expect(on.json.error).toMatch(/upgrading dsh will not help/)
    expect(hot.mounts).not.toContain('dsh-loop')
  })

  it('hot-mounts a client-only plugin whose dsh peer cap the runtime already outruns (#758)', async () => {
    // A client-only plugin never loads in the host process, so its dsh peer
    // cap cannot bite. The gate used to refuse it anyway, while the boot
    // gate it mirrors (#757) only reads bundles — and a client-only plugin
    // is not in them.
    fake.npm['dsh-loop'] = {
      latest: '1.2.0',
      versions: {
        '1.2.0': {
          manifest: { dsh: { client: { platform: 'web' } }, main: 'lib/index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.1.0-rc.6' } },
          artifacts: ['lib/index.js'],
        },
      },
    }
    gateFacts.runtimeVersion = '0.2.0'

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.status).toBe(200)
    expect(hot.mounts).toContain('dsh-loop')
    expect(r.json.activation['dsh-loop']?.state).not.toBe('incompatible')
  })

  it('enables a client-only plugin whose dsh peer cap the runtime already outruns (#758)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.2.0',
      versions: {
        '1.2.0': {
          manifest: { dsh: { client: { platform: 'web' } }, main: 'lib/index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.1.0-rc.6' } },
          artifacts: ['lib/index.js'],
        },
      },
    }
    gateFacts.runtimeVersion = '0.2.0'
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })

    expect(on.status).toBe(200)
    expect(on.json.incompatible).not.toBe(true)
  })

  it('rolls back manifest residue when the add fails after pnpm wrote package.json (#65)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    // pnpm writes the manifest, then fails resolving another (ghost/private)
    // direct dependency — the classic #65 shape. The ghost has to actually BE
    // in the manifest for that to be what this is: an unresolvable host
    // package the profile does not ask for is a peer pnpm auto-installed, and
    // the market retries around that one instead (#289).
    const ghostPath = join(profileDir('web'), 'package.json')
    const ghosted = JSON.parse(readFileSync(ghostPath, 'utf8'))
    ghosted.dependencies = { ...ghosted.dependencies, '@deepseek-ai/dsh-client-ui-theme-toggle': '^1.0.0' }
    ghosted.dsh = { profile: { bundles: ['@deepseek-ai/dsh-base'] } }
    writeFileSync(ghostPath, JSON.stringify(ghosted))
    fake.profileBundleOnNextAdd = 'dsh-loop'
    fake.failAfterWriteStderrOnce = '[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/@deepseek-ai%2Fdsh-client-ui-theme-toggle: Not Found - 404'
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(502)
    // The failed run's manifest write is rolled back — no ghost entry left
    // to break every later pnpm operation.
    expect(installedSpec('dsh-loop')).toBeUndefined()
    expect(installedSpec('@deepseek-ai/dsh-client-ui-theme-toggle')).toBe('^1.0.0')
    const rolledBackManifest = JSON.parse(readFileSync(ghostPath, 'utf8'))
    expect(rolledBackManifest.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base'])
    // The classification names the unresolvable package, decoded.
    expect(String(r.json.stderr)).toContain('@deepseek-ai/dsh-client-ui-theme-toggle')
    expect(String(r.json.stderr)).toContain('幽灵依赖')
  })

  /** #339's safety net. The rollback that leaves an orphan bundle is fixed,
   * but the market issues one call and the HOST owns both writes, so any
   * future write path could do the same. Checking at the end of the operation
   * means the next restart is not the thing that discovers it. */
  it('names a bundle the profile declares but cannot resolve, before the next boot does', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    // A bundle row with nothing behind it: neither a dependency nor a package
    // on disk — exactly what a half-failed add used to leave.
    manifest.dsh = { profile: { bundles: [...(manifest.dsh?.profile?.bundles ?? []), 'ghost-bundle'] } }
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect((r.json.orphanBundles ?? []) as string[]).toContain('ghost-bundle')
  })

  it('says nothing about orphan bundles when every declared bundle resolves', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.json.orphanBundles).toBeUndefined()
  })

  it('auto-recovers when the modules dir was built by another pnpm major (#20)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    fake.hoistDiffTimes = 1
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    // add(fail) → install --no-frozen-lockfile → add(retry) … — the add is
    // pinned to the registry's latest before it runs (#594).
    expect(fake.calls.slice(0, 3).map(c => c.filter(a => !a.startsWith('-')).join(' ')))
      .toEqual(['add dsh-loop@1.0.0', 'install', 'add dsh-loop@1.0.0'])
  })

  it('retargets a collection repo to its contained plugins via #path: (#18)', async () => {
    fake.repos['github:o/skin-pack'] = {
      name: 'skin-pack', manifest: { name: 'skin-pack', private: true, workspaces: ['whale-skin'] }, junkChildren: ['whale-skin'],
    }
    fake.repos['github:o/skin-pack#path:/whale-skin'] = {
      name: 'whale-skin', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'],
    }
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/skin-pack' })
    expect(r.status).toBe(200)
    expect(installedSpec('whale-skin')).toBeDefined()
    expect(installedSpec('skin-pack')).toBeUndefined()
  })

  it.each([false, true])('refuses a workspace root listed as a different package before pnpm add (archive fallback %s, #1208)', async (archiveFallback) => {
    const url = 'https://github.com/zjukop3/dsh-verify-kit'
    const archive = `${url}/releases/download/v0.1.3/dsh-citelint.tgz`
    const manifest = { name: 'dsh-verify-kit', version: '0.0.0', private: true, workspaces: ['packages/*'] }
    const commit = 'a'.repeat(40)
    const manifestUrl = `https://raw.githubusercontent.com/zjukop3/dsh-verify-kit/${commit}/package.json`
    registryModule.loadRegistry.mockResolvedValueOnce({
      ...REGISTRY,
      plugins: [{ ...REGISTRY.plugins[0]!, url, name: 'dsh-citelint', npm: null, ...(archiveFallback ? { tarball: archive } : {}) }],
    })
    fake.tarballWithoutIntegrity = archiveFallback
    fake.repos['github:zjukop3/dsh-verify-kit'] = { name: manifest.name, manifest }
    const request = vi.fn(async (input: string) => {
      if (input === `${url}/info/refs?service=git-upload-pack`) {
        return new Response(`# service=git-upload-pack\n${commit} HEAD\0capabilities`)
      }
      if (input === manifestUrl) return Response.json(manifest)
      throw new Error(`unexpected upstream request: ${input}`)
    })
    vi.stubGlobal('fetch', request)
    const before = readFileSync(join(fake.profileDir, 'package.json'), 'utf8')

    const result = await bed.dispatch('POST', '/dsh-market/install', { url, force: true })

    expect(result.status).toBe(400)
    expect(result.json.error).toMatch(/dsh-verify-kit.*dsh-citelint/)
    expect(request.mock.calls.map(([input]) => input)).toContain(manifestUrl)
    expect(fake.calls.filter(args => args.includes('add')).map(args => args.at(-1))).toEqual(archiveFallback ? [archive] : [])
    expect(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')).toBe(before)
    expect(existsSync(join(fake.profileDir, 'node_modules', manifest.name))).toBe(false)
  })

  it('inspects the current dsh-excel-chat bundle after collection retargeting', async () => {
    fake.repos['github:hccccc01333/dsh-excel-chat'] = {
      name: 'vera',
      manifest: {
        name: 'vera',
        version: '0.34.1',
        private: true,
        dependencies: {
          '@deepseek-ai/cordis': '^4.0.1',
          exceljs: '^4.4.0',
          fflate: '^0.8.3',
        },
      },
      junkChildren: ['bundle'],
    }
    fake.repos['github:hccccc01333/dsh-excel-chat#path:/bundle'] = {
      name: 'dsh-excel-chat',
      manifest: {
        name: 'dsh-excel-chat',
        version: '0.34.1',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
        main: 'dist/index.js',
        dependencies: { exceljs: '^4.4.0', fflate: '^0.8.3' },
        peerDependencies: {
          '@deepseek-ai/cordis': '^4.0.1',
          '@deepseek-ai/dsh-attachment': '^0.1.0-rc.6',
          '@deepseek-ai/dsh-llm': '^0.1.0-rc.6',
          '@deepseek-ai/dsh-system-prompt': '^0.1.0-rc.6',
          '@deepseek-ai/dsh-tools': '^0.1.0-rc.6',
        },
      },
      artifacts: ['dist/index.js'],
    }

    const installed = await bed.dispatch('POST', '/dsh-market/install', {
      url: 'https://github.com/hccccc01333/dsh-excel-chat',
    })
    expect(installed.status).toBe(200)
    expect(installedSpec('vera')).toBeUndefined()
    expect(installedSpec('dsh-excel-chat')).toBeDefined()

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.diagnostics.schema).toBe('dsh-market/diagnostics/v1')
    expect(listed.json.diagnostics.findings).toEqual([])
  })

  it('drops the release-age exclude row its install added when the plugin is uninstalled (#1093)', async () => {
    // pnpm writes a `minimumReleaseAgeExclude` row while installing a version
    // still inside the wait window, and removing the dependency never touched
    // that file: the profile kept pinning a version of a package it no longer
    // had. Only THIS package's row goes — another package's row and the rest
    // of the file must survive.
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    const workspacePath = join(fake.profileDir, 'pnpm-workspace.yaml')
    writeFileSync(workspacePath, [
      'minimumReleaseAge: 1440',
      'minimumReleaseAgeExclude:',
      '  - dsh-loop@1.0.0',
      '  - other@2.0.0',
      '',
    ].join('\n'))
    const installed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(installed.status).toBe(200)

    const removed = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

    expect(removed.status).toBe(200)
    const workspace = readFileSync(workspacePath, 'utf8')
    expect(workspace).not.toContain('dsh-loop@')
    expect(workspace).toContain('other@2.0.0')
    expect(workspace).toContain('minimumReleaseAge: 1440')
  })
})

describe('official Desktop download region (#862)', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('switches the existing runtime via the region route and preserves install, update, rollback and uninstall', async () => {
    vi.stubEnv('DSHM_NPM_MIRROR', '')
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    const service = {
      installBundle: vi.fn(async (spec: string) => {
        const ran = await runDshPlugin('desktop', ['add', spec])
        return {
          application: ran.exitCode === 0 ? 'restart-required' : 'failed',
          error: ran.stderr,
          packageResult: { exitCode: ran.exitCode, output: ran.stdout },
        }
      }),
      removeBundle: vi.fn(async (name: string) => {
        const ran = await runDshPlugin('desktop', ['remove', name])
        return { application: ran.exitCode === 0 ? 'applied' : 'failed', packageResult: { exitCode: ran.exitCode } }
      }),
      cancelInstall: vi.fn(async () => ({ status: 'cancelled' })),
    }
    const runtime = createOfficialDesktopRuntime(() => service, 'web', profileDir('web'))
    bed.dispose()
    bed = createTestbed({ desktopHost: true }, runtime)
    // Both registry routes answer from the fixture; no real mirror is queried.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const registry = routesFor('china', {}).npmRegistry
      if (!String(url).startsWith(registry) && !String(url).startsWith(routesFor('global', {}).npmRegistry)) {
        throw new Error(`unexpected fetch: ${url}`)
      }
      const version = fake.npm['dsh-loop'].latest
      return new Response(JSON.stringify(String(url).endsWith('/latest') ? { version } : {
        'dist-tags': { latest: version },
        versions: Object.fromEntries(Object.keys(fake.npm['dsh-loop'].versions).map(v => [v, {}])),
        time: { [version]: new Date(Date.now() - 48 * 3_600_000).toISOString() },
      }), { status: 200 })
    }))

    const installed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(installed.status).toBe(200)
    expect(service.installBundle).toHaveBeenLastCalledWith('dsh-loop@1.0.0', { requestId: expect.any(String) })
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')

    // This existing region integration also exercises explicit strict policy.
    // #991 accepts native defaults too; its top-level timestamp check is
    // independent of pnpm's transitive dependency handling.
    writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\nminimumReleaseAgeStrict: true\nminimumReleaseAgeIgnoreMissingTime: false\n')

    expect((await bed.dispatch('POST', '/dsh-market/region', { region: 'china' })).status).toBe(200)
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.failAfterWriteStderrOnce = 'ELIFECYCLE: failed after replacing the package directory'
    service.installBundle.mockClear()
    const failed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(failed.status).toBe(502)
    expect(service.installBundle.mock.calls).toEqual([
      ['dsh-loop@1.2.0', { requestId: expect.any(String), registry: routesFor('china', {}).npmRegistry }],
      ['dsh-loop@1.0.0', { requestId: expect.any(String), registry: routesFor('china', {}).npmRegistry }],
    ])
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    expect(JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')).version).toBe('1.0.0')

    expect((await bed.dispatch('POST', '/dsh-market/region', { region: 'global' })).status).toBe(200)
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(updated.status).toBe(200)
    expect(service.installBundle).toHaveBeenLastCalledWith('dsh-loop@1.2.0', { requestId: expect.any(String) })
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    const removed = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    expect(removed.status).toBe(200)
    expect(service.removeBundle.mock.calls).toEqual([['dsh-loop']])
    expect(installedSpec('dsh-loop')).toBeUndefined()
    await runtime.dispose()
  })
})

describe('update flow — no npm publishing required', () => {
  beforeEach(async () => {
    // Seed: dsh-loop 1.0.0 installed; fake npm later advances latest.
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
  })

  function advanceNpmLatest(version: string, publishedHoursAgo = 1): void {
    fake.npm['dsh-loop'].latest = version
    fake.npm['dsh-loop'].versions[version] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    const publishedAt = new Date(Date.now() - publishedHoursAgo * 3_600_000).toISOString()
    vi.stubGlobal('fetch', (url: string) => {
      const u = String(url)
      if (u.endsWith('/latest') && u.includes('registry.npmjs.org')) {
        return Promise.resolve(new Response(JSON.stringify({ version }), { status: 200 }))
      }
      if (u.includes('registry.npmjs.org')) {
        // Full metadata doc: dist-tags + publish times (the #45 evidence check).
        return Promise.resolve(new Response(JSON.stringify({
          'dist-tags': { latest: version },
          time: { [version]: publishedAt },
        }), { status: 200 }))
      }
      return Promise.reject(new Error(`unexpected fetch: ${String(url)}`))
    })
  }

  it('says the version was not verified when both registry lookups fail (#1047)', async () => {
    // Reported as a silent fallback: `@latest` is sent unpinned, pnpm picks
    // the release, and nothing in the answer says the version in hand was
    // never checked here. It is still a working install on a degraded
    // registry — so the row keeps its success mark and gains one sentence.
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    vi.stubGlobal('fetch', (url: string) => {
      const u = String(url)
      if (u.includes('registry.npmjs.org')) return Promise.resolve(new Response('rate limited', { status: 429 }))
      return Promise.reject(new Error(`unexpected fetch: ${u}`))
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    // The version pnpm chose, so the client can name it rather than hedging.
    expect(r.json.versionUnverified).toEqual({ installed: '1.2.0' })
  })

  it('stops before changing a working plugin when another declared bundle is already missing (#1502)', async () => {
    advanceNpmLatest('1.2.0')
    // The host supplies its own bundles even when the market cannot see them.
    addProfileBundle(fake.profileDir, '@deepseek-ai/dsh-base')
    addProfileBundle(fake.profileDir, 'ghost-bundle')
    const entry = join(fake.profileDir, 'node_modules', 'dsh-loop', 'lib', 'index.js')
    writeFileSync(entry, 'original build')
    const files = [join(fake.profileDir, 'package.json'), join(fake.profileDir, 'pnpm-lock.yaml'), entry]
    const snapshot = () => files.map(file => readFileSync(file, 'utf8'))
    const before = snapshot()
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status, JSON.stringify(r.json)).toBe(422)
    expect(r.json).toMatchObject({ ok: false, failureCode: 'MISSING_OTHER_BUNDLE', orphanBundles: ['ghost-bundle'] })
    const zh = localizeBilingual(r.json.error, 'zh')
    const en = localizeBilingual(r.json.error, 'en')
    expect(zh).toContain('重新安装')
    expect(en).toMatch(/reinstall/i)
    expect(en).not.toBe(zh)
    for (const message of [zh, en]) {
      expect(message).toContain('dsh-loop')
      expect(message).toContain('ghost-bundle')
    }
    // A successful rollback could also put the original files back.
    expect(fake.calls.slice(callsBefore)).toEqual([])
    expect(snapshot()).toEqual(before)
  })

  it('allows an update to repair the missing bundle itself (#1502)', async () => {
    addProfileBundle(fake.profileDir, 'dsh-loop')
    const manifest = join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json')
    unlinkSync(manifest)
    advanceNpmLatest('1.2.0')
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
      artifactContents: { 'cordis.patch.yml': '- insert:\n    - id: loop-id\n      name: dsh-loop\n' },
    }

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(JSON.parse(readFileSync(manifest, 'utf8')).version).toBe('1.2.0')
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles).toContain('dsh-loop')
  })

  it('still rolls back when the update introduces an unresolved bundle (#1502)', async () => {
    advanceNpmLatest('1.2.0')
    fake.profileBundleOnNextAdd = 'ghost-bundle'
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json.error).toContain('ghost-bundle: bundle package is not installed')
    expect(localizeBilingual(r.json.error, 'en')).toContain('previous build was restored')
    expect(fake.calls.slice(callsBefore).some(call => call.includes('dsh-loop@1.0.0'))).toBe(true)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles ?? []).not.toContain('ghost-bundle')
  })

  it('keeps the recovery command visible when a failed trial rollback produces a long error (#1502)', async () => {
    advanceNpmLatest('1.2.0')
    fake.profileBundleOnNextAdd = 'ghost-bundle'
    fake.failAddTargetOnce = {
      target: 'dsh-loop@1.0.0',
      stderr: 'trace '.repeat(300) + 'rollback-fixture-detail',
    }

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json.error).not.toContain('rollback-fixture-detail')
    const zh = localizeBilingual(r.json.error, 'zh')
    const en = localizeBilingual(r.json.error, 'en')
    expect(zh).toContain('未能恢复')
    expect(en).toContain('could not be restored')
    for (const message of [zh, en]) {
      expect(message).toContain('ghost-bundle')
      expect(message).toContain('dsh-loop')
      expect(message).toContain('dsh plugin --profile web install')
    }
    expect((await bed.dispatch('GET', '/dsh-market/logs')).text).toContain('rollback-fixture-detail')
  })

  it('leaves a bystander with its bundle row after a failed update restores nothing (#1040)', async () => {
    // The rollback rewrites the manifest through pnpm and the plugin command,
    // neither of which carries rows it did not own. A bystander kept its
    // dependency and its files but lost its dsh.profile.bundles row, so it
    // silently stopped loading on the next boot while the failure the user
    // saw was about something else.
    const other = join(fake.profileDir, 'node_modules', 'dsh-manual')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'dsh-manual', version: '0.21.1', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    const manifest = readManifestAt(fake.profileDir)
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      ...manifest,
      dependencies: { ...manifest.dependencies, 'dsh-manual': '^0.21.1' },
      dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: [...(manifest.dsh?.profile?.bundles ?? []), 'dsh-manual'] } },
    }))
    advanceNpmLatest('1.2.0')
    fake.dropBundleRowAfterAdd = 'dsh-manual'
    // Twice: the update AND the rollback reinstall, which is the reporter's
    // "restoration of the previous build could not be verified".
    fake.failNextAddStderrOnce = '[ERR_PNPM_FETCH_404] 404 Not Found - GET https://registry.npmjs.org/dsh-loop'
    fake.failNextAddStderrTimes = 2

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    // Nobody asked for this row to go, and the package is still on disk, so
    // the row is what the user had before the operation. This is the
    // invariant; which of the two repairs delivers it (the rollback's own
    // manifest restore, or #1040's explicit put-back when that restore could
    // not be verified) depends on how far the rollback got.
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles ?? []).toContain('dsh-manual')
  })

  it('names a bundle row that vanished from a package the update was not about (#720)', async () => {
    // The report: after an update the profile still declared a manually
    // installed plugin and still had it on disk, but its row was gone from
    // dsh.profile.bundles — so it stopped loading, with only a dangling-patch
    // warning at the next boot. The market writes that list from the current
    // list only; this is the quiet loss it could not previously see.
    const other = join(fake.profileDir, 'node_modules', 'dsh-manual')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'dsh-manual', version: '0.21.1', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    const manifest = readManifestAt(fake.profileDir)
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      ...manifest,
      dependencies: { ...manifest.dependencies, 'dsh-manual': '^0.21.1' },
      dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: [...(manifest.dsh?.profile?.bundles ?? []), 'dsh-manual'] } },
    }))
    advanceNpmLatest('1.2.0')
    fake.dropBundleRowAfterAdd = 'dsh-manual'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.json.droppedBundles).toEqual(['dsh-manual'])
    const logs = await bed.dispatch('GET', '/dsh-market/logs')
    expect(logs.text).toContain('update-bundles-dropped')
    expect(logs.text).toContain('dsh-manual')
    // Read-only: it reported the loss and did NOT write the row back.
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles ?? []).not.toContain('dsh-manual')
  })

  it('names a bystander bundle row that vanished during an install (#1384)', async () => {
    const other = join(fake.profileDir, 'node_modules', 'dsh-manual')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'dsh-manual', version: '0.21.1', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    const manifest = readManifestAt(fake.profileDir)
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      ...manifest,
      dependencies: { ...manifest.dependencies, 'dsh-manual': '^0.21.1' },
      dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: [...(manifest.dsh?.profile?.bundles ?? []), 'dsh-manual'] } },
    }))
    fake.npm['dsh-share'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    fake.dropBundleRowAfterAdd = 'dsh-manual'

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/h/dsh-share' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(r.json.droppedBundles).toEqual(['dsh-manual'])
    const logs = await bed.dispatch('GET', '/dsh-market/logs')
    expect(logs.text).toContain('install-bundles-dropped')
    expect(logs.text).toContain('after this install dsh-manual')
    // Read-only: report the loss without writing the row back.
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles ?? []).not.toContain('dsh-manual')
  })

  it('names a bystander bundle row that vanished during an uninstall (#1384)', async () => {
    const other = join(fake.profileDir, 'node_modules', 'dsh-manual')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'dsh-manual', version: '0.21.1', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    const manifest = readManifestAt(fake.profileDir)
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      ...manifest,
      dependencies: { ...manifest.dependencies, 'dsh-manual': '^0.21.1' },
      dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: [...(manifest.dsh?.profile?.bundles ?? []), 'dsh-manual'] } },
    }))
    fake.dropBundleRowAfterRemove = 'dsh-manual'

    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(r.json.droppedBundles).toEqual(['dsh-manual'])
    const logs = await bed.dispatch('GET', '/dsh-market/logs')
    expect(logs.text).toContain('uninstall-bundles-dropped')
    expect(logs.text).toContain('after this uninstall dsh-manual')
    // Read-only: report the loss without writing the row back.
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles ?? []).not.toContain('dsh-manual')
  })

  it('shows the classifier sentence for a recognized pnpm failure, not the stack tail (#848)', async () => {
    // The report: a `patchedDependencies` key pinned to a version the update
    // moves past makes pnpm refuse the WHOLE command, and the market has a
    // sentence for exactly that failure — with the two ways out — that this
    // route never asked for. The user got the tail of pnpm's own stack, cut
    // through the middle.
    advanceNpmLatest('1.2.0')
    fake.failNextAddStderrOnce = [
      '[ERR_PNPM_UNUSED_PATCH] The following patches were not used: dsh-loop@1.1.0',
      'Either remove them from "patchedDependencies" or update them to match packages in your dependencies.',
      '    at resolveDependencies2 (/opt/pnpm/dist/pnpm.mjs:177458:5)',
    ].join('\n')

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(String(r.json.error)).toContain('patchedDependencies')
    expect(String(r.json.error)).toContain('dsh-loop@1.1.0')
    // The stack still travels for the log; it is just not what the row shows.
    expect(String(r.json.stderr)).toContain('resolveDependencies2')
    expect(String(r.json.error)).not.toContain('resolveDependencies2')
  })

  it('leaves a blocked build on the update route to the button that clears it (#754)', async () => {
    // Same rule the #754 gate applies to the banner's own list: this route has
    // no sentence of its own for a skipped build, so the approve-and-retry
    // button is the whole answer and the row must not also carry prose.
    advanceNpmLatest('1.2.0')
    fake.failNextAddStderrOnce = '[ERR_PNPM_IGNORED_BUILDS]\nIgnored build scripts: dsh-loop@1.2.0.'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json.ignoredBuilds).toEqual(['dsh-loop'])
    expect(r.json.error).toBeUndefined()
  })

  it('says nothing about bundles on an ordinary update (#720)', async () => {
    advanceNpmLatest('1.2.0')
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.json.droppedBundles).toBeUndefined()
    // The log buffer outlives a test, so this checks what THIS operation wrote,
    // not what an earlier case left in the shared buffer.
    const after = (await bed.dispatch('GET', '/dsh-market/logs')).text
    expect(after.slice(after.lastIndexOf(' update dsh-loop'))).not.toContain('update-bundles-dropped')
  })

  it('refuses a plain dependency before touching anything, instead of running pnpm and rolling back (#793)', async () => {
    // A direct dependency that is only a CLI: no dsh field, not a bundle, no
    // patch row loads it. The host answers a package like that with
    // `not-bundle` AFTER the run, and the rollback message then reads as though
    // the profile were damaged. Nothing was ever changed, so say that, first.
    const dir = join(fake.profileDir, 'node_modules', 'mnemon')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mnemon', version: '0.2.9', bin: { mnemon: './cli.js' } }))
    const manifest = readManifestAt(fake.profileDir)
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      ...manifest, dependencies: { ...manifest.dependencies, mnemon: '^0.2.9' },
    }))
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'mnemon' })

    expect(r.status).toBe(400)
    expect(r.json.notAPlugin).toBe(true)
    // Nothing ran: no pnpm call at all, so there is nothing to roll back.
    expect(fake.calls.slice(callsBefore)).toHaveLength(0)
    expect(String(r.json.error)).toContain('什么都没有改动')
    expect(String(r.json.error)).toContain('Nothing was changed')
    expect(String(r.json.error)).not.toContain('could not be verified')
    expect(readManifestAt(fake.profileDir).dependencies?.mnemon).toBe('^0.2.9')
  })

  /**
   * #1022: a live hot mount is an include tree whose rows name ABSOLUTE file
   * URLs into node_modules. Updating replaced that directory under the tree,
   * and the tree's next import of the old path failed with
   * ERR_MODULE_NOT_FOUND — which the route reported as this update failing
   * and rolled back, every time.
   */
  it('drops a live hot mount before the files it points at are replaced (#1022)', async () => {
    // A real bundle plugin: the bundle layer composes it again on restart,
    // which is what makes dropping the mount a swap rather than a removal.
    const bundleManifest = { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' }
    const bundlePatch = "- insert:\n    - id: dsh-loop\n      name: 'dsh-loop'\n"
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: bundleManifest, artifacts: ['lib/index.js', 'cordis.patch.yml'], artifactContents: { 'cordis.patch.yml': bundlePatch } } },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = readManifestAt(fake.profileDir)
    manifest.dsh = { ...(manifest.dsh ?? {}), profile: { bundles: ['dsh-loop'] } }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    expect(hot.mounts).toContain('dsh-loop')

    advanceNpmLatest('1.2.0')
    fake.npm['dsh-loop'].versions['1.2.0'] = { manifest: bundleManifest, artifacts: ['lib/index.js', 'cordis.patch.yml'], artifactContents: { 'cordis.patch.yml': bundlePatch } }

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status, JSON.stringify(r.json)).toBe(200)
    // The mount is gone BEFORE pnpm runs: it points at files about to be
    // replaced, and the market already says the new build needs a restart.
    expect(hot.mounts).not.toContain('dsh-loop')
  })

  it('still updates a plugin that declares a dsh surface — the refusal is not a blanket one (#793)', async () => {
    advanceNpmLatest('1.2.0')
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.json.notAPlugin).toBeUndefined()
    expect(r.status).toBe(200)
  })

  it('leaves a build the host holds open alone instead of a rollback that hits the same lock (#608)', async () => {
    advanceNpmLatest('1.2.0')
    const lockBefore = readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')
    const specBefore = installedSpec('dsh-loop')
    fake.hostHoldsOpen = { name: 'dsh-loop' }
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    // One add: the update itself. A rollback add would run the same rename
    // against the same open handles and fail the same way.
    expect(fake.calls.slice(callsBefore).filter(call => call[0] === 'add')).toHaveLength(1)
    // A short answer of its own: the client keeps only the tail of stderr,
    // which would be the English half of the classifier's explanation.
    expect(String(r.json.error)).toContain('did not apply')
    expect(String(r.json.error)).not.toContain('could not be fully restored')
    expect(String(r.json.error)).not.toContain('请先检查该 profile')
    expect(String(r.json.stderr)).toContain('Windows')
    // Durable state is back to the previous version (the host had already
    // written the new spec); the build on disk is the previous one because
    // pnpm never got to replace it.
    expect(installedSpec('dsh-loop')).toBe(specBefore)
    expect(readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(lockBefore)
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
    // A build worth keeping is kept: nothing is dropped from the profile.
    // This is the boundary the next test crosses.
    expect(readManifestAt(fake.profileDir).dependencies?.['dsh-loop']).toBe(specBefore)
  })

  it('stops declaring a plugin the next boot cannot compose, instead of leaving it to find out (#663)', async () => {
    advanceNpmLatest('1.2.0')
    const specBefore = installedSpec('dsh-loop')
    fake.hostHoldsOpen = { name: 'dsh-loop', cleared: ['lib/index.js'] }
    // The plugin is a bundle too, so the failure has both declarations to
    // drop — the pair that made the reporter's desktop window unopenable.
    fake.profileBundleOnNextAdd = 'dsh-loop'
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(fake.calls.slice(callsBefore).filter(call => call[0] === 'add')).toHaveLength(1)
    // The failure is still reported as such, and the previous build is still
    // the thing we could not keep.
    expect(r.json.removedDeclaration).toMatchObject({
      name: 'dsh-loop', spec: specBefore, reason: 'incomplete-build-locked',
    })
    expect(String(r.json.error)).toContain('dsh.profile.bundles')
    expect(String(r.json.error)).toContain('重新安装')
    // THE assertion: profile composition stats declared packages'
    // package.json, and this directory no longer has one. Declared is what
    // killed the next start, so no longer declared is the fix.
    const manifest = readManifestAt(fake.profileDir)
    expect(manifest.dependencies?.['dsh-loop']).toBeUndefined()
    expect(manifest.dsh?.profile?.bundles ?? []).not.toContain('dsh-loop')
    // ...and the directory itself is untouched. Nothing here can rename or
    // delete it: that is the same operation pnpm was just refused, because
    // the plugin's own process holds the directory open (measured EBUSY on
    // the emptied directory, #663).
    expect(existsSync(join(fake.profileDir, 'node_modules', 'dsh-loop'))).toBe(true)
    // The record outlives the reply: the plugin is gone from the installed
    // list, so /status is the only place left that can say why.
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.brokenPlugins['dsh-loop']).toMatchObject({ spec: specBefore, reason: 'incomplete-build-locked' })
    expect(Object.keys(listed.json.installed)).not.toContain('dsh-loop')
    const logs = await bed.dispatch('GET', '/dsh-market/logs')
    expect(logs.text).toContain('update-removed-declaration')
  })

  it('drops the declaration when a cancel lands mid-swap and leaves the directory empty (#663)', async () => {
    // The reporter's run: pnpm stalled at the swap (~1 min at "96%"), the user
    // cancelled, and the result was the same empty shell the open-file refusal
    // leaves. The drop above keys on pnpm's error text, which a cancelled run
    // never produces — so the profile kept declaring an empty directory and
    // Desktop crashed twice on the next start.
    advanceNpmLatest('1.2.0')
    const specBefore = installedSpec('dsh-loop')
    fake.cancelNext = true
    fake.cancelClears = { name: 'dsh-loop', cleared: ['package.json', 'lib/index.js'] }

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.json).toMatchObject({ ok: false, cancelled: true })
    expect(r.json.removedDeclaration).toMatchObject({ name: 'dsh-loop', spec: specBefore, reason: 'incomplete-build-cancelled' })
    expect(readManifestAt(fake.profileDir).dependencies?.['dsh-loop']).toBeUndefined()
    // The record says it was a cancel: no cause was observed, so the notice
    // must not claim one.
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.brokenPlugins['dsh-loop']).toMatchObject({ spec: specBefore, reason: 'incomplete-build-cancelled' })
  })

  it('clears the removed-declaration notice by the package it reinstalled, not the catalog display name (#1164)', async () => {
    // The reporter's entry has BOTH names and they differ: the catalog row is
    // `dsh-genui` (the GitHub repo's casing) while the package is
    // `@changfenhuang/dsh-genui`. Records are keyed by the profile dependency
    // name, so `clearBrokenPlugin(entry.name)` after a successful reinstall
    // hit a key that was never there — a silent no-op that left the spent
    // notice on screen through page reloads, DSH restarts and a market
    // upgrade, with no `update-reinstalled` in the log.
    fake.npm['@changfenhuang/dsh-genui'] = { latest: '1.4.0', versions: { '1.4.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    const first = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/omdsh-dev/dsh-genui' })
    expect(first.json.ok).toBe(true)

    // Reach the record the way the reporter did — a cancel mid-swap, which
    // drops the declaration and files the notice under the PACKAGE name.
    fake.npm['@changfenhuang/dsh-genui'].latest = '1.5.0'
    fake.npm['@changfenhuang/dsh-genui'].versions['1.5.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    fake.cancelNext = true
    fake.cancelClears = { name: '@changfenhuang/dsh-genui', cleared: ['package.json', 'lib/index.js'] }
    const cancelledRun = await bed.dispatch('POST', '/dsh-market/update', { name: '@changfenhuang/dsh-genui' })
    expect(cancelledRun.json).toMatchObject({ ok: false, cancelled: true })
    const broken = (await bed.dispatch('GET', '/dsh-market/installed')).json.brokenPlugins as Record<string, unknown>
    expect(broken['@changfenhuang/dsh-genui']).toBeTruthy()

    // Reinstalling from the market is the designed way out of that notice.
    const again = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/omdsh-dev/dsh-genui' })
    expect(again.json.ok).toBe(true)
    const after = (await bed.dispatch('GET', '/dsh-market/installed')).json.brokenPlugins as Record<string, unknown>
    expect(after['@changfenhuang/dsh-genui']).toBeUndefined()
    // The clear ran with the PACKAGE key, which is what `update-reinstalled`
    // names — the pre-fix run logged nothing at all, because
    // clearBrokenPlugin() returned before writing anything.
    expect((await bed.dispatch('GET', '/dsh-market/logs')).text).toContain('update-reinstalled')
    expect((await bed.dispatch('GET', '/dsh-market/logs')).text).toContain('@changfenhuang/dsh-genui: installed again')
  })

  it('leaves an ordinary cancel alone when the previous build can still load (#663)', async () => {
    // The common cancel: stopped before the swap. Nothing is dropped, nothing
    // is restored — the user's choice stands exactly as before.
    advanceNpmLatest('1.2.0')
    const specBefore = installedSpec('dsh-loop')
    fake.cancelNext = true

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.json).toMatchObject({ ok: false, cancelled: true })
    expect(r.json.removedDeclaration).toBeUndefined()
    expect(installedSpec('dsh-loop')).toBe(specBefore)
    expect((await bed.dispatch('GET', '/dsh-market/installed')).json.brokenPlugins?.['dsh-loop']).toBeUndefined()
  })

  it('drops a broken declaration even when the lockfile cannot be put back (#663 review)', async () => {
    // The path the #663 review found uncovered, reached the way it is actually
    // reachable: `captureProfileLockfile()` SUCCEEDS before the run (the file is
    // a readable file), and the restore afterwards fails because pnpm left
    // something un-restorable behind. The entry check is what must decide here.
    //
    // Answering the lockfile's failure first hard-coded `missingEntry: false`,
    // and `restoreProfileManifest()` above had ALREADY put the declaration
    // back — so the profile went on declaring a package that cannot compose,
    // and the next start found out. That is the failure this branch exists to
    // prevent, so the verdict must not depend on the lockfile half.
    advanceNpmLatest('1.2.0')
    const specBefore = installedSpec('dsh-loop')
    fake.hostHoldsOpen = { name: 'dsh-loop', cleared: ['lib/index.js'] }
    fake.profileBundleOnNextAdd = 'dsh-loop'
    fake.wreckLockOnLockedFailure = true

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    // Still a failure, and the previous build is still the thing we could not
    // keep — but the declaration goes, so the next start can compose.
    expect(r.status).toBe(502)
    expect(r.json.removedDeclaration).toMatchObject({
      name: 'dsh-loop', spec: specBefore, reason: 'incomplete-build-locked',
    })
    const manifest = readManifestAt(fake.profileDir)
    expect(manifest.dependencies?.['dsh-loop']).toBeUndefined()
    expect(manifest.dsh?.profile?.bundles ?? []).not.toContain('dsh-loop')
    // The lockfile's own reason survives onto the record, so "why was nothing
    // restored" is still answerable from the log.
    const logs = await bed.dispatch('GET', '/dsh-market/logs')
    expect(logs.text).toContain('update-removed-declaration')
    expect(logs.text).toContain('could not be restored')
  })

  it('forgets the removed declaration once the plugin is installed again (#663)', async () => {
    advanceNpmLatest('1.2.0')
    fake.npm['dsh-loop'] = {
      latest: '1.2.0',
      versions: {
        '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.hostHoldsOpen = { name: 'dsh-loop', cleared: ['lib/index.js'] }
    await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect((await bed.dispatch('GET', '/dsh-market/installed')).json.brokenPlugins['dsh-loop']).toBeDefined()

    fake.hostHoldsOpen = null
    const reinstalled = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(reinstalled.json).toMatchObject({ ok: true })
    // Absent, not merely empty: the notice is driven by the key existing.
    expect((await bed.dispatch('GET', '/dsh-market/installed')).json.brokenPlugins['dsh-loop']).toBeUndefined()
    expect(readManifestAt(fake.profileDir).dependencies?.['dsh-loop']).toBeDefined()
  })

  it('flags the update and applies it', async () => {
    advanceNpmLatest('1.2.0')
    const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(updates.json.updates['dsh-loop']).toMatchObject({ kind: 'npm', current: '1.0.0', latest: '1.2.0', updateAvailable: true })
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    // NOT 'live'. This expectation used to say so, and it was wrong in a way
    // only a real host could show: replacing a package on disk does not
    // unload the module the process already imported, so the loader
    // inventory keeps reporting the name and the verdict keeps reading
    // "live" while the OLD build is what answers requests.
    //
    // Measured — the market updated from 1.11.3 to 1.12.2 with 1.12.2 on
    // disk, `/dsh-market/status` still reporting 1.11.3, an unchanged boot
    // id, and this route calling it hot-loaded in the same response.
    expect(r.json.activation['dsh-loop']).toMatchObject({ state: 'restart', hot: false })
  })

  it('drops the release-age exclude row of the version an update replaced (#1093)', async () => {
    // The uninstall side was fixed first; an update leaves the same orphan: the
    // row for the old version outlives it. Another package's row stays.
    const workspacePath = join(fake.profileDir, 'pnpm-workspace.yaml')
    writeFileSync(workspacePath, [
      'minimumReleaseAge: 1440',
      'minimumReleaseAgeExclude:',
      '  - dsh-loop@1.0.0',
      '  - other@2.0.0',
      '',
    ].join('\n'))
    advanceNpmLatest('1.2.0')

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    const workspace = readFileSync(workspacePath, 'utf8')
    expect(workspace).not.toContain('dsh-loop@1.0.0')
    expect(workspace).toContain('other@2.0.0')
    expect(workspace).toContain('minimumReleaseAge: 1440')
  })

  it('keeps saying "restart to apply" on every later listing, not only in the reply', async () => {
    // The reply is read once; the listing is read on every page load. It
    // recomputed activation from the loader's inventory alone — which still
    // lists the name, because the process never unloaded the module — so a
    // refresh turned the notice back into "live" and the update looked
    // finished while the old build was still answering. Measured against a
    // real host in tests/web/update.e2e.ts.
    advanceNpmLatest('1.2.0')
    await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.activation['dsh-loop']).toMatchObject({ state: 'restart', hot: false })
  })

  it('keeps the restart notice through an off-and-on, which re-imports the CACHED module (#685)', async () => {
    // INVERTED. This used to assert the notice cleared, on the belief that
    // off and on again "imports the module as it is on disk now". That was
    // never measured, and it is false: the host half was live when the files
    // were replaced, so this process has already evaluated that module URL,
    // and the profile layout is hoisted — an update rewrites the package in
    // place, the URL does not change, and Node's ESM cache hands the
    // re-created fiber the OLD module. Measured end to end in
    // tests/web/update.e2e.ts with a fixture that reads its version at module
    // scope: after update → off → on it still reports 1.0.0. The market's
    // hot tree adds nothing that would bust that cache (MarketHotTree.import
    // is a plain super.import), so the hot-mount branch this case exercises
    // is in the same position as the bundle branch the e2e measures.
    advanceNpmLatest('1.2.0')
    await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })

    expect(on.json.activation['dsh-loop']?.state).toBe('restart')
    expect(on.json.restart).toBe(true)
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.activation['dsh-loop']?.state).toBe('restart')
  })

  it('refuses an update before mutation when package.json cannot be captured exactly', async () => {
    const manifestPath = join(fake.profileDir, 'package.json')
    const malformed = JSON.stringify({
      dependencies: { 'dsh-loop': '^1.0.0', 'keep-this-entry': '9.9.9' },
      dsh: { profile: 'not-an-object' },
    })
    writeFileSync(manifestPath, malformed)
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(500)
    expect(String(r.json.error)).toMatch(/dsh\.profile field is malformed|无法安全读取/)
    expect(fake.calls).toHaveLength(callsBefore)
    expect(readFileSync(manifestPath, 'utf8')).toBe(malformed)
  })

  it('rejects and rolls back when pnpm silently resolves latest to an older release', async () => {
    advanceNpmLatest('1.2.0')
    fake.npm['dsh-loop'].versions['0.9.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    fake.resolvedNpmVersionOnce = '0.9.0'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json).toMatchObject({ ok: false, failureCode: 'DOWNGRADE_DETECTED' })
    expect(String(r.json.error)).toMatch(/拒绝降级|downgrade was rejected/)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
  })

  it('accepts a release published while the install was still running', async () => {
    advanceNpmLatest('1.2.0')
    fake.npm['dsh-loop'].versions['1.2.1'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    // The author publishes 1.2.1 while pnpm is still downloading 1.2.0. A big
    // plugin leaves minutes of window for that, and rolling the update back
    // would report a good, newer build as a failure.
    fake.resolvedNpmVersionOnce = '1.2.1'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.json).toMatchObject({ ok: true })
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.2.1')
  })

  it('rejects and rolls back when pnpm resolves a newer but unexpected release', async () => {
    advanceNpmLatest('1.2.0')
    fake.npm['dsh-loop'].versions['1.1.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    fake.resolvedNpmVersionOnce = '1.1.0'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json).toMatchObject({ ok: false, failureCode: 'RESOLVED_VERSION_MISMATCH' })
    expect(String(r.json.error)).toMatch(/目标为 v1\.2\.0|targeted v1\.2\.0/)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
    expect(fake.calls.some(call => call.includes('dsh-loop@1.0.0'))).toBe(true)
  })

  it('pins the npm update target to the resolved version so Desktop cannot re-fetch latest (#496)', async () => {
    advanceNpmLatest('1.2.0')
    // The seed install is pinned too (#594), so only the update's own add counts.
    const callsBefore = fake.calls.length
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.json).toMatchObject({ ok: true })
    // One registry resolution, one install target: Desktop's install boundary
    // must not get `@latest` and fetch again (that drift was the false
    // RESOLVED_VERSION_MISMATCH rollback).
    const add = fake.calls.slice(callsBefore).find(call => call[0] === 'add' && call.some(arg => arg.startsWith('dsh-loop@')))
    expect(add).toContain('dsh-loop@1.2.0')
    expect(add?.some(arg => arg === 'dsh-loop@latest')).toBe(false)
  })

  it('does not try to restore a profile the host never touched (#897)', async () => {
    // Desktop's manager refuses an `add` for a package already in the profile
    // before pnpm starts. Calling that a failed update sent the route into a
    // rollback of a profile nothing had written to, and then told the user to
    // inspect it — alarm over an untouched state.
    advanceNpmLatest('1.2.0')
    const adds: string[][] = []
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (_profile, args) => {
        if (args[0] === 'add') adds.push(args)
        return {
          exitCode: 1,
          timedOut: false,
          stdout: '',
          stderr: '桌面端认为这个包已经装在 profile 里 / the desktop app treats this package as already installed (already-installed)',
          cancelled: false,
          wroteNothing: true,
        }
      },
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(String(r.json.error)).toMatch(/already-installed/)
    expect(String(r.json.error)).not.toMatch(/未能验证|could not be verified/)
    // The update itself, and no rollback reinstall behind it.
    expect(adds).toHaveLength(1)
  })

  it('does not dispatch a rollback when Desktop cannot start the requested update', async () => {
    advanceNpmLatest('1.2.0')
    bed.dispose()
    const directory = profileDir('web')
    const runtime = createOfficialDesktopRuntime(() => undefined, 'web', directory)
    const calls = vi.spyOn(runtime, 'runPlugin')
    bed = createTestbed({}, runtime)

    const result = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(result.status).toBe(502)
    const mutations = calls.mock.calls.map(([, args]) => args).filter(([command]) => command !== 'store')
    expect(mutations).toEqual([['add', 'dsh-loop@1.2.0']])
  })

  it('does not try to restore a profile pnpm refused for release-age (#919)', async () => {
    // Desktop's manager DID run pnpm; pnpm then exited 1 on
    // ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION without writing anything.
    // wroteNothing stays false (#897 only covers "pnpm never started"), so
    // the update route used to enter the rollback block and alarm about an
    // untouched profile. Same nature as #897: nothing to restore.
    // acceptsMarketPnpmFlags: false mirrors the official desktop bridge —
    // no one-shot override retry, one add, then the refusal.
    advanceNpmLatest('1.2.0')
    const adds: string[][] = []
    // Relative publish time so the remaining-wait fragment stays stable.
    const published = new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString()
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (_profile, args) => {
        if (args[0] === 'add') adds.push(args)
        return {
          exitCode: 1,
          timedOut: false,
          stdout: '',
          stderr: `[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n  dsh-loop@1.2.0 was published at ${published}, within the minimumReleaseAge cutoff`,
          cancelled: false,
          wroteNothing: false,
        }
      },
      acceptsMarketPnpmFlags: false,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    // body.error is what the client shows (#919): the desktop wait note, not
    // the classifier's "market already retried" sentence and not a false
    // rollback alarm.
    const error = String(r.json.error)
    expect(error).toMatch(/等这个版本过了等待期再更新一次即可/)
    expect(error).toMatch(/没有自动重试|no automatic retry/)
    expect(error).toMatch(/还剩|约|小时|hour/i)
    expect(error).not.toMatch(/已自动放行重试|already retried|retries once with a one-shot/)
    expect(error).not.toMatch(/dsh web|plain dsh web/)
    expect(error).not.toMatch(/未能验证|could not be verified|检查该 profile|inspect this profile/)
    expect(adds).toHaveLength(1)
  })

  it('names the package pnpm actually refused when it is not the one being installed (#944)', async () => {
    // #944: the user updates dsh-cost-meter, pnpm refuses — and names
    // `dshmarket@1.66.44`, a DIFFERENT package, left inside the wait by the
    // self-update the market itself recommended. The note said "this plugin's
    // new version is too young" and sent the user to wait out the WRONG
    // version's publish time. The wait fragment is derived from the timestamp
    // in that same line, so it is the other package's remaining time too.
    advanceNpmLatest('1.2.0')
    const adds: string[][] = []
    const published = new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString()
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (_profile, args) => {
        if (args[0] === 'add') adds.push(args)
        return {
          exitCode: 1,
          timedOut: false,
          stdout: '',
          stderr: `✗ Lockfile failed supply-chain policy check (216 entries in 3.3s)\n[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n  dshmarket@1.66.44 was published at ${published}, within the minimumReleaseAge cutoff`,
          cancelled: false,
          wroteNothing: false,
        }
      },
      acceptsMarketPnpmFlags: false,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    const error = String(r.json.error)
    // The offender is named as itself, so "wait" is attached to the right
    // version — and the user can see the remedy applies to that package.
    expect(error).toContain('dshmarket@1.66.44')
    expect(error).toMatch(/拦住|blocking you|is holding/i)
    // The remedy is offered here too: #944's reporter fixed it in one line
    // rather than waiting out the window. Scoped names are written quoted in
    // pnpm-workspace.yaml, so "append at end of line" would corrupt the file —
    // the copy has to say the version goes inside the quotes.
    expect(error).toContain('minimumReleaseAgeExclude')
    expect(error).toMatch(/引号里面|inside the quotes/)
    // It must NOT still blame the package the user asked to install.
    expect(error).not.toMatch(/这个插件的新版本比本机的新版本等待期还新/)
    expect(error).not.toMatch(/The plugin's new version is younger/)
    expect(adds).toHaveLength(1)
  })

  it('keeps the plain wait note when pnpm refuses the package being installed (#919)', async () => {
    // The attribution must not fire when the offender IS the target: the note
    // #919 added is correct there, and its wording is asserted above.
    advanceNpmLatest('1.2.0')
    const published = new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString()
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async () => ({
        exitCode: 1,
        timedOut: false,
        stdout: '',
        stderr: `[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n  dsh-loop@1.2.0 was published at ${published}, within the minimumReleaseAge cutoff`,
        cancelled: false,
        wroteNothing: false,
      }),
      acceptsMarketPnpmFlags: false,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    const error = String(r.json.error)
    expect(error).toMatch(/这个插件的新版本比本机的新版本等待期还新/)
    expect(error).toMatch(/等这个版本过了等待期再更新一次即可/)
    // No remedy block for the ordinary shape: nothing about it is surprising.
    expect(error).not.toContain('minimumReleaseAgeExclude')
  })

  describe('another release in the profile is inside the safety wait (#1252)', () => {
    /** A Desktop-shaped bed: pnpm refuses on a lockfile entry that is not the plugin asked for. */
    function desktopRefusing(stderr: () => string, adds: string[][]): void {
      bed.dispose()
      bed = createTestbed({}, {
        runPlugin: async (_profile, args) => {
          if (args[0] === 'add') adds.push(args)
          return { exitCode: 1, timedOut: false, stdout: '', stderr: stderr(), cancelled: false, wroteNothing: false }
        },
        acceptsMarketPnpmFlags: false,
        probePnpm: () => Promise.resolve(true),
        provisionPnpm: () => Promise.resolve({ ok: true }),
        cancelActive: () => false,
      })
    }
    /** The lockfile really pins the refused entry, as pnpm's does; a blocker the lockfile no longer holds is dropped. */
    function pinInLockfile(entry = 'dsh-mobile-plugin@0.5.71'): void {
      const file = join(fake.profileDir, 'pnpm-lock.yaml')
      writeFileSync(file, `${existsSync(file) ? readFileSync(file, 'utf8') : ''}\npackages:\n  ${entry}:\n    resolution: {integrity: sha512-x}\n`)
    }
    const refusal = (publishedAt: string) =>
      `✗ Lockfile failed supply-chain policy check (229 entries in 3.8s)\n[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n  dsh-mobile-plugin@0.5.71 was published at ${publishedAt},\n  within the minimumReleaseAge cutoff`

    afterEach(() => { vi.useRealTimers() })

    it('learns the blocker from the first refusal and does not run pnpm for the next update', async () => {
      advanceNpmLatest('1.2.0')
      const adds: string[][] = []
      const published = new Date(Date.now() - 2 * 3_600_000).toISOString()
      desktopRefusing(() => refusal(published), adds)
      pinInLockfile()

      // Before any failure nothing is known: the update is offered.
      const before = await bed.dispatch('GET', '/dsh-market/updates?force=1')
      expect(before.json.updates['dsh-loop']).toMatchObject({ updateAvailable: true })
      expect(before.json.updates['dsh-loop'].profileBlocked).toBeUndefined()

      const first = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(first.status).toBe(502)
      expect(first.json).toMatchObject({
        failureCode: 'PROFILE_RELEASE_BLOCKED',
        profileBlocked: { name: 'dsh-mobile-plugin', version: '0.5.71' },
      })
      expect(adds).toHaveLength(1)

      // The second click is answered without touching pnpm.
      const second = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(second.status).toBe(409)
      expect(second.json).toMatchObject({ failureCode: 'PROFILE_RELEASE_BLOCKED' })
      const [zh, en] = String(second.json.error).split(' / ')
      expect(zh).toMatch(/要等 dsh-mobile-plugin 0\.5\.71 满安全等待期（约 \d\d-\d\d \d\d:\d\d）后才能更新/)
      expect(en).toContain('dsh-mobile-plugin 0.5.71')
      expect(adds).toHaveLength(1)

      // The check stops offering what cannot start, and says why.
      const after = await bed.dispatch('GET', '/dsh-market/updates')
      expect(after.json.updates['dsh-loop']).toMatchObject({
        updateAvailable: false,
        profileBlocked: { name: 'dsh-mobile-plugin', version: '0.5.71' },
      })
      // ...and it is the profile's fact, not the plugin's: no per-target hold on it.
      expect(after.json.updates['dsh-loop'].heldUpdate).toBeUndefined()
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    })

    it('lets the update through again once the wait has ended', async () => {
      advanceNpmLatest('1.2.0')
      const adds: string[][] = []
      const published = new Date(Date.now() - 2 * 3_600_000).toISOString()
      desktopRefusing(() => refusal(published), adds)
      pinInLockfile()
      expect((await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })).status).toBe(502)
      expect((await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })).status).toBe(409)
      expect(adds).toHaveLength(1)

      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.parse(published) + 24 * 3_600_000 + 1000)
      const listed = await bed.dispatch('GET', '/dsh-market/updates')
      expect(listed.json.updates['dsh-loop'].profileBlocked).toBeUndefined()
      const retry = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(retry.status).toBe(502)
      expect(adds).toHaveLength(2)
    })

    it.each([
      'sometime-yesterday',
      'undefined, within the minimumReleaseAge cutoff (2026-11-18T04:56:47.000Z)',
      '2026-02-30T04:56:47.000Z',
    ])('reports an unverified wait on the first failure and later refusal (#1363): %s', async publishedAt => {
      advanceNpmLatest('1.2.0')
      const adds: string[][] = []
      desktopRefusing(() => refusal(publishedAt), adds)
      pinInLockfile()
      const first = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(first.status).toBe(502)
      expect(String(first.json.error)).toContain('无法确认安全等待期结束时间')
      expect(String(first.json.error)).toContain('发布时间信息可能缺失')
      expect(String(first.json.error)).toContain('dsh-mobile-plugin@0.5.71')
      expect(String(first.json.error)).toContain('不是你要装的这个插件')
      expect(String(first.json.error)).toContain('请导出日志反馈')
      const second = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(second.status).toBe(409)
      expect(String(second.json.error)).toContain('发布时间信息可能缺失')
      expect(String(second.json.error)).toContain('waiting alone may not help')
      expect(String(second.json.error)).not.toContain('Updates wait until')
      expect(second.json.profileBlocked).toMatchObject({ name: 'dsh-mobile-plugin', readyAt: null })
      expect(adds).toHaveLength(1)
    })

    it('does not hold updates on a host whose one-shot bypass gets through', async () => {
      advanceNpmLatest('1.2.0')
      fake.youngLockfile = true
      const first = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(first.status, JSON.stringify(first.json)).toBe(200)
      const listed = await bed.dispatch('GET', '/dsh-market/updates?force=1')
      expect(listed.json.updates['dsh-loop'].profileBlocked).toBeUndefined()
    })

    it('does not hold updates on that host once a fresh install has learned a blocker', async () => {
      advanceNpmLatest('1.2.0')
      fake.npm['dsh-share'] = { latest: '1.2.0', versions: { '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
      fake.youngLockfile = true
      // A fresh install keeps the profile's wait (#594), so pnpm's refusal of
      // the pinned release is learned as a blocker; the bare name then goes
      // through with the bypass.
      const installed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/h/dsh-share' })
      expect(installed.status, JSON.stringify(installed.json)).toBe(200)
      // FakeDsh's npm add rewrote pnpm-lock.yaml with dsh-share's entry alone,
      // dropping the dsh-loop@1.0.0 entry its young-lockfile refusal names;
      // real pnpm keeps it. Put it back, or the blocker is dropped as unpinned.
      pinInLockfile('dsh-loop@1.0.0')
      expect(activeReleaseBlockers(fake.profileDir)).toMatchObject([{ name: 'dsh-loop', version: '1.0.0' }])

      // The update route lets the update through here, so the list offers it.
      const listed = await bed.dispatch('GET', '/dsh-market/updates?force=1')
      expect(listed.json.updates['dsh-loop']).toMatchObject({ updateAvailable: true })
      expect(listed.json.updates['dsh-loop'].profileBlocked).toBeUndefined()
      const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(updated.status, JSON.stringify(updated.json)).toBe(200)
      expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    })

    it('still holds a floating git update on that host: `pnpm update` gets no bypass', async () => {
      const OLD = 'c'.repeat(40)
      const NEW = 'd'.repeat(40)
      fake.repos['github:o/blue-whale'] = { name: 'dsh-blue-whale', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'], lockCommit: OLD }
      expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/blue-whale' })).status).toBe(200)
      expect(installedSpec('dsh-blue-whale')).toBe('github:o/blue-whale')
      // FakeDsh's github add rewrote pnpm-lock.yaml with this repo's commit
      // alone, dropping the dsh-loop@1.0.0 entry its young-lockfile refusal
      // names; real pnpm keeps it. Put it back, or the blocker is dropped as
      // unpinned.
      pinInLockfile('dsh-loop@1.0.0')
      // A new commit lands upstream, and dsh-loop has a new release.
      fake.repos['github:o/blue-whale'] = { name: 'dsh-blue-whale', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'], lockCommit: NEW }
      advanceNpmLatest('1.2.0')
      const registry = globalThis.fetch
      vi.stubGlobal('fetch', (url: string, init?: RequestInit) => String(url).includes('/info/refs')
        ? Promise.resolve(new Response(`001e# service=git-upload-pack\n00000155${NEW} HEAD\0multi_ack\n0000`, { status: 200 }))
        : registry(url, init))
      fake.youngLockfile = true

      // The floating spec is re-resolved with `pnpm update`, and the one-shot
      // retry covers only add and remove: the refusal stands, and is learned.
      const callsBefore = fake.calls.length
      const refused = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-blue-whale' })
      expect(refused.status, JSON.stringify(refused.json)).toBe(502)
      expect(refused.json).toMatchObject({ failureCode: 'PROFILE_RELEASE_BLOCKED', profileBlocked: { name: 'dsh-loop', version: '1.0.0' } })
      expect(fake.calls.slice(callsBefore).filter(call => call[0] !== 'store')).toEqual([['update', 'dsh-blue-whale']])

      // So the list holds that row, and still offers the npm one the route takes past the blocker.
      const listed = await bed.dispatch('GET', '/dsh-market/updates?force=1')
      expect(listed.json.updates['dsh-blue-whale']).toMatchObject({
        kind: 'github', updateAvailable: false, profileBlocked: { name: 'dsh-loop', version: '1.0.0' },
      })
      expect(listed.json.updates['dsh-loop']).toMatchObject({ kind: 'npm', updateAvailable: true })
      expect(listed.json.updates['dsh-loop'].profileBlocked).toBeUndefined()
      const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(updated.status, JSON.stringify(updated.json)).toBe(200)
      expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    })
  })

  it('reports the host refusal code as failureCode, not just as text (#909)', async () => {
    // The desktop manager refuses a self-update before pnpm runs and the
    // bridge now carries its code (market-self-update). The route has to put
    // it on the response: a client that only sees text cannot tell this from
    // an ordinary failure and keeps offering a button that cannot work.
    advanceNpmLatest('1.2.0')
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async () => ({
        exitCode: 1,
        timedOut: false,
        stdout: '',
        stderr: '市场不能在自己的请求里更新自己 / the market cannot update itself',
        cancelled: false,
        wroteNothing: true,
        refusalCode: 'market-self-update',
      }),
      acceptsMarketPnpmFlags: false,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json).toMatchObject({ ok: false, failureCode: 'market-self-update' })
    expect(String(r.json.error)).toContain('market cannot update itself')
  })

  it('restores the bundle row the desktop manager dropped before refusing with bundle-in-use (#935)', async () => {
    // removeBundle() writes the row out of dsh.profile.bundles FIRST and only
    // then checks the live fiber. The refusal therefore leaves the plugin
    // declared but unlisted — it runs this session and silently fails to
    // load next boot. Restore this operation's own row; nothing else.
    advanceNpmLatest('1.2.0')
    // The seed install leaves the dependency; a boot-loaded plugin also has
    // its bundle row, which is what the manager will remove before refusing.
    const seeded = readManifestAt(fake.profileDir)
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      ...seeded,
      dsh: { ...seeded.dsh, profile: { ...seeded.dsh?.profile, bundles: ['dsh-loop'] } },
    }))
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (_profile, args) => {
        if (args[0] === 'add') {
          const manifestPath = join(fake.profileDir, 'package.json')
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
          manifest.dsh ??= {}
          manifest.dsh.profile ??= {}
          manifest.dsh.profile.bundles = (manifest.dsh.profile.bundles ?? []).filter(bundle => bundle !== 'dsh-loop')
          writeFileSync(manifestPath, JSON.stringify(manifest))
          return {
            exitCode: 1,
            timedOut: false,
            stdout: '',
            stderr: '这个插件正在使用中，桌面端不允许现在移除 / the plugin is in use (bundle-in-use)',
            cancelled: false,
            refusalCode: 'bundle-in-use',
            // The bridge's shape for a pre-pnpm refusal: no package result,
            // so the update route skips its rollback — and nothing else puts
            // the row back.
            wroteNothing: true,
          }
        }
        return { exitCode: 0, timedOut: false, stdout: '', stderr: '', cancelled: false }
      },
      acceptsMarketPnpmFlags: false,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    // The refusal really came from the fake manager, not from an earlier stop.
    expect(String(r.json.error)).toContain('bundle-in-use')
    const after = JSON.parse(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
    // The plugin still loads on the next boot; the failure is unchanged.
    expect(after.dsh?.profile?.bundles).toContain('dsh-loop')
  })

  it('also restores the row when pnpm failed after the manager dropped it (#1323)', async () => {
    // removeBundle() takes the row out, THEN runs `pnpm remove`; a pnpm
    // failure throws without putting it back. The package stays installed.
    advanceNpmLatest('1.2.0')
    const seeded = readManifestAt(fake.profileDir)
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      ...seeded,
      dsh: { ...seeded.dsh, profile: { ...seeded.dsh?.profile, bundles: ['dsh-loop'] } },
    }))
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (_profile, args) => {
        if (args[0] === 'add') {
          const manifestPath = join(fake.profileDir, 'package.json')
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
          manifest.dsh!.profile!.bundles = []
          writeFileSync(manifestPath, JSON.stringify(manifest))
          return {
            exitCode: 1, timedOut: false, stdout: '', cancelled: false, wroteNothing: true,
            stderr: '[ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED] 1 resolution-policy violation was produced but no handleResolutionPolicyViolations callback was wired to react to them.',
            refusalCode: 'operation-error',
          }
        }
        return { exitCode: 0, timedOut: false, stdout: '', stderr: '', cancelled: false }
      },
      acceptsMarketPnpmFlags: false,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    const after = JSON.parse(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
    expect(after.dsh?.profile?.bundles).toContain('dsh-loop')
  })

  it('infers a drifted release-age blocker on RESOLUTION_POLICY_VIOLATIONS_UNHANDLED and holds further Desktop updates (#1323)', async () => {
    // Real #1323 failure: package.json drifted to a young release
    // (dsh-connect-workbuddy@5.32.0) while pnpm-lock.yaml still pins 5.31.6.
    // Updating another mature plugin fails at remove with
    // ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED and refusalCode
    // 'operation-error'. The market must infer the blocker from the drift +
    // registry publish time, surface PROFILE_RELEASE_BLOCKED immediately, hold
    // subsequent updates without touching pnpm, and release once drift is fixed.
    advanceNpmLatest('1.2.0')
    const now = Date.now()
    const publishedAt = new Date(now - 19 * 3_600_000).toISOString()
    const expectedReadyAt = new Date(Date.parse(publishedAt) + 24 * 3_600_000).toISOString()
    const seeded = readManifestAt(fake.profileDir)
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      ...seeded,
      dependencies: { ...seeded.dependencies, 'dsh-connect-workbuddy': '5.32.0' },
      dsh: { ...seeded.dsh, profile: { ...seeded.dsh?.profile, bundles: ['dsh-loop'] } },
    }))
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      dsh-loop:',
      '        specifier: ^1.0.0',
      '        version: 1.0.0',
      '      dsh-connect-workbuddy:',
      '        specifier: 5.31.6',
      '        version: 5.31.6',
      'packages:',
      '  dsh-loop@1.0.0: {}',
      '  dsh-connect-workbuddy@5.31.6: {}',
    ].join('\n'))

    const prevFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (/^https:\/\/registry\.(?:npmjs\.org|npmmirror\.com)\/dsh-connect-workbuddy$/.test(url)) {
        return Promise.resolve(new Response(JSON.stringify({
          'dist-tags': { latest: '5.32.0' },
          versions: { '5.31.6': {}, '5.32.0': {} },
          time: {
            '5.31.6': new Date(now - 5 * 24 * 3_600_000).toISOString(),
            '5.32.0': publishedAt,
          },
        }), { status: 200 }))
      }
      return prevFetch(input as RequestInfo, init)
    }))

    const adds: string[][] = []
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (_profile, args) => {
        if (args[0] === 'add') {
          adds.push(args)
          const manifestPath = join(fake.profileDir, 'package.json')
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
          manifest.dsh!.profile!.bundles = []
          writeFileSync(manifestPath, JSON.stringify(manifest))
          return {
            exitCode: 1, timedOut: false, stdout: '', cancelled: false, wroteNothing: true,
            stderr: '[ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED] 1 resolution-policy violation was produced but no handleResolutionPolicyViolations callback was wired to react to them.',
            refusalCode: 'operation-error',
          }
        }
        return { exitCode: 0, timedOut: false, stdout: '', stderr: '', cancelled: false }
      },
      acceptsMarketPnpmFlags: false,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const first = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(first.status).toBe(502)
    expect(first.json).toMatchObject({
      failureCode: 'PROFILE_RELEASE_BLOCKED',
      profileBlocked: { name: 'dsh-connect-workbuddy', version: '5.32.0', readyAt: expectedReadyAt },
    })
    expect(String(first.json.error)).toContain('dsh-connect-workbuddy@5.32.0')
    expect(adds).toHaveLength(1)
    // Dropped bundle row is still restored.
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles).toContain('dsh-loop')

    // Listed updates immediately flip to the #1252 wait state.
    const listed = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(listed.json.updates['dsh-loop']).toMatchObject({
      updateAvailable: false,
      profileBlocked: { name: 'dsh-connect-workbuddy', version: '5.32.0', readyAt: expectedReadyAt },
    })

    // Second click stops at the gate without invoking pnpm.
    const second = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(second.status).toBe(409)
    expect(second.json).toMatchObject({
      failureCode: 'PROFILE_RELEASE_BLOCKED',
      profileBlocked: { name: 'dsh-connect-workbuddy', version: '5.32.0', readyAt: expectedReadyAt },
    })
    expect(adds).toHaveLength(1)

    // Aligning package.json back with pnpm-lock.yaml releases the hold immediately.
    const current = readManifestAt(fake.profileDir)
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      ...current,
      dependencies: { ...current.dependencies, 'dsh-connect-workbuddy': '5.31.6' },
    }))
    const afterFix = await bed.dispatch('GET', '/dsh-market/updates')
    expect(afterFix.json.updates['dsh-loop']).toMatchObject({ updateAvailable: true })
    expect(afterFix.json.updates['dsh-loop'].profileBlocked).toBeUndefined()
  })

  it('answers RESTART_REQUIRED, keeps the dropped row, and says what to do when the host wants a restart first (#1253)', async () => {
    advanceNpmLatest('1.2.0')
    const seeded = readManifestAt(fake.profileDir)
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      ...seeded,
      dsh: { ...seeded.dsh, profile: { ...seeded.dsh?.profile, bundles: ['dsh-loop'] } },
    }))
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (_profile, args) => {
        if (args[0] === 'add') {
          const manifestPath = join(fake.profileDir, 'package.json')
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
          manifest.dsh!.profile!.bundles = []
          writeFileSync(manifestPath, JSON.stringify(manifest))
          return {
            exitCode: 1, timedOut: false, stdout: '', cancelled: false, wroteNothing: true,
            stderr: '这一轮只能更新到这里。重启后再点「全部更新」继续。 / This run can only go this far. Restart, then click Update all to continue.',
            refusalCode: 'bundle-in-use', needsRestart: true,
          }
        }
        return { exitCode: 0, timedOut: false, stdout: '', stderr: '', cancelled: false }
      },
      acceptsMarketPnpmFlags: false,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json).toMatchObject({ ok: false, failureCode: 'RESTART_REQUIRED' })
    expect(String(r.json.error)).toContain('重启后再点「全部更新」继续')
    expect(String(r.json.error)).not.toContain('bundle-in-use')
    // The row the host dropped before refusing is still put back (#935).
    const after = JSON.parse(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
    expect(after.dsh?.profile?.bundles).toContain('dsh-loop')
  })

  it('writes the update intent before the command runs (#928)', async () => {
    // An update is remove-then-add. If the host dies between them the plugin
    // is simply gone and the completion log never runs — the start entry is
    // what lets the log answer "where did my plugin go".
    advanceNpmLatest('1.2.0')

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    const logs = await bed.dispatch('GET', '/dsh-market/logs')
    expect(logs.text).toContain('update-start')
    expect(logs.text).toContain('dsh-loop -> dsh-loop@1.2.0')
  })

  it('keeps an exact route pin authoritative over a mismatched Desktop resolvedNpmVersion (#496)', async () => {
    // The route already sent name@1.2.0. A host that reports a different
    // resolvedNpmVersion (and whose pnpm tree somehow landed there) must
    // still fail verification — otherwise the boundary field could lower
    // the bar the route just fixed in place.
    advanceNpmLatest('1.2.0')
    fake.npm['dsh-loop'].versions['1.1.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (profile, args) => {
        const target = args.filter(arg => !arg.startsWith('-')).at(-1) ?? ''
        if (args[0] === 'add' && target.startsWith('dsh-loop@')) {
          fake.resolvedNpmVersionOnce = '1.1.0'
          const result = await runDshPlugin(profile, args) as {
            exitCode: number | null
            timedOut: boolean
            stdout: string
            stderr: string
            cancelled: boolean
          }
          return { ...result, resolvedNpmVersion: '1.1.0' }
        }
        return await runDshPlugin(profile, args) as {
          exitCode: number | null
          timedOut: boolean
          stdout: string
          stderr: string
          cancelled: boolean
        }
      },
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json).toMatchObject({ ok: false, failureCode: 'RESOLVED_VERSION_MISMATCH' })
    expect(String(r.json.error)).toMatch(/目标为 v1\.2\.0|targeted v1\.2\.0/)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('adopts the Desktop boundary pin only when the route sent a floating dist-tag (#496)', async () => {
    // Registry metadata unavailable → add stays `name@latest`. Verification
    // then has to trust the exact pin Desktop's boundary actually sent.
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    vi.stubGlobal('fetch', () => Promise.reject(new Error('registry offline')))
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (profile, args) => {
        const target = args.filter(arg => !arg.startsWith('-')).at(-1) ?? ''
        if (args[0] === 'add' && target === 'dsh-loop@latest') {
          const result = await runDshPlugin(profile, args) as {
            exitCode: number | null
            timedOut: boolean
            stdout: string
            stderr: string
            cancelled: boolean
          }
          return { ...result, resolvedNpmVersion: '1.2.0' }
        }
        if (args[0] === 'add' && target.startsWith('dsh-loop@')) {
          // Wrong pin reported while a floating tag was NOT what we sent —
          // should not reach here for this scenario.
          const result = await runDshPlugin(profile, args) as {
            exitCode: number | null
            timedOut: boolean
            stdout: string
            stderr: string
            cancelled: boolean
          }
          return { ...result, resolvedNpmVersion: '1.2.0' }
        }
        return await runDshPlugin(profile, args) as {
          exitCode: number | null
          timedOut: boolean
          stdout: string
          stderr: string
          cancelled: boolean
        }
      },
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ ok: true })
    expect(fake.calls.some(call => call[0] === 'add' && call.includes('dsh-loop@latest'))).toBe(true)
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.2.0')
  })

  it('rejects a floating-tag update whose Desktop pin does not match what landed (#496)', async () => {
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    fake.npm['dsh-loop'].versions['1.1.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    vi.stubGlobal('fetch', () => Promise.reject(new Error('registry offline')))
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (profile, args) => {
        const target = args.filter(arg => !arg.startsWith('-')).at(-1) ?? ''
        if (args[0] === 'add' && target === 'dsh-loop@latest') {
          fake.resolvedNpmVersionOnce = '1.1.0'
          const result = await runDshPlugin(profile, args) as {
            exitCode: number | null
            timedOut: boolean
            stdout: string
            stderr: string
            cancelled: boolean
          }
          return { ...result, resolvedNpmVersion: '1.2.0' }
        }
        return await runDshPlugin(profile, args) as {
          exitCode: number | null
          timedOut: boolean
          stdout: string
          stderr: string
          cancelled: boolean
        }
      },
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json).toMatchObject({ ok: false, failureCode: 'RESOLVED_VERSION_MISMATCH' })
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('skips an update for a plugin already on the registry latest, without touching pnpm (#495)', async () => {
    // The page's updatable list is a snapshot. A batch that already updated
    // this plugin a round earlier re-submits it from that snapshot; answering
    // "已是最新" with a 400 made the batch report failures for work it had
    // just done correctly. Nothing to install, so nothing to fail.
    advanceNpmLatest('1.0.0')
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ ok: true, skipped: 'current', name: 'dsh-loop', version: '1.0.0' })
    expect(fake.calls).toHaveLength(callsBefore)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('still refuses when the registry latest is OLDER than what is installed (#64)', async () => {
    // The other half of the same guard, and a different event: the dist-tag
    // was moved back to a previous release, so updating would walk the
    // profile backwards. That one the user has to see.
    advanceNpmLatest('1.2.0')
    expect((await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })).json.ok).toBe(true)
    advanceNpmLatest('0.9.0')
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(400)
    expect(String(r.json.error)).toMatch(/更新会降级|would downgrade/)
    expect(r.json.skipped).toBeUndefined()
    expect(fake.calls).toHaveLength(callsBefore)
  })

  it('calls the runtime desktop only when a Desktop shell serves it, not when the profile directory is known', async () => {
    // Before #639 an explicit profile directory meant "a Desktop shell put us
    // here". The launcher now hands every profile its own directory, so the
    // directory alone must not flip these bits.
    bed.dispose()
    bed = createTestbed({ profileDirectory: fake.profileDir, allowRestart: false })
    const launched = await bed.dispatch('GET', '/dsh-market/api/v1/capabilities')
    // Restart is off, so who manages it is answered by the same signal: an
    // operator disabled it here, no shell took it over.
    expect(launched.json).toMatchObject({
      runtime: 'web',
      restart: { supported: false, managedBy: 'operator' },
    })

    bed.dispose()
    bed = createTestbed({ profileDirectory: fake.profileDir, desktopHost: true, allowRestart: false })
    const shell = await bed.dispatch('GET', '/dsh-market/api/v1/capabilities')
    expect(shell.json).toMatchObject({
      runtime: 'desktop',
      restart: { supported: false, managedBy: 'desktop-host' },
    })
  })

  it('exposes a versioned capability and update-check contract for plugin-owned UIs', async () => {
    advanceNpmLatest('1.2.0')
    const capabilities = await bed.dispatch('GET', '/dsh-market/api/v1/capabilities')
    expect(capabilities.status).toBe(200)
    expect(capabilities.json).toMatchObject({
      schema: 'dsh-market/update-api/v1',
      apiVersion: 1,
      // The compatibility promise is machine-readable, because one that lives
      // only in a markdown file is one no client ever reads. A release that
      // means to make this stable has to change it here, deliberately.
      stability: 'beta',
      profile: 'web',
      runtime: 'web',
      features: { check: true, update: true, progress: true, rollback: true, restart: true, updatesSummary: true },
      restart: { supported: true, managedBy: 'market' },
      operationRetention: 'current-process',
      operationLimit: 50,
      endpoints: { updates: '/dsh-market/api/v1/updates', updatesSummary: '/dsh-market/api/v1/updates/summary' },
    })

    const check = await bed.dispatch('GET', '/dsh-market/api/v1/updates?name=dsh-loop&force=1')
    expect(check.status).toBe(200)
    expect(check.json).toMatchObject({
      schema: 'dsh-market/update-api/v1',
      package: {
        name: 'dsh-loop',
        source: 'npm',
        installedVersion: '1.0.0',
        latestVersion: '1.2.0',
        updateAvailable: true,
      },
    })
  })

  it('answers the aggregate update count a host renders a badge from (#602)', async () => {
    // The single-package endpoint takes a name, so a host showing "3 updates"
    // had to enumerate the profile itself and call it once per plugin — or
    // read the market's private listing, which has no schema and no
    // capability bit. Both put the host's badge at the mercy of a shape that
    // was never promised to it.
    advanceNpmLatest('1.2.0')
    const summary = await bed.dispatch('GET', '/dsh-market/api/v1/updates/summary')
    expect(summary.status).toBe(200)
    expect(summary.json).toMatchObject({
      schema: 'dsh-market/update-api/v1',
      updatable: 1,
      packages: [{
        name: 'dsh-loop',
        source: 'npm',
        installedVersion: '1.0.0',
        latestVersion: '1.2.0',
      }],
    })
    // The denominator, so "nothing to update" and "nothing was looked at"
    // are different answers.
    expect(summary.json.checked).toBeGreaterThanOrEqual(summary.json.updatable)

    // The aggregate and the single check must agree — they share one
    // implementation of the inputs precisely so they cannot drift.
    const single = await bed.dispatch('GET', '/dsh-market/api/v1/updates?name=dsh-loop&force=1')
    expect(single.json.package).toMatchObject(summary.json.packages[0])
  })

  it('reports update check failure to the market and retries the first ordinary check after recovery (#1200)', async () => {
    advanceNpmLatest('1.2.0')
    const path = '/dsh-market/updates'
    const v1 = '/dsh-market/api/v1/updates?name=dsh-loop'
    const fetchHealthy = globalThis.fetch
    vi.stubGlobal('fetch', (url: RequestInfo | URL, init?: RequestInit) => String(url).endsWith('/dsh-loop/latest')
      ? Promise.resolve(new Response(null, { status: 503 }))
      : fetchHealthy(url, init))

    const failed = await bed.dispatch('GET', path)
    expect(failed.status).toBe(200)
    expect(failed.json.updates['dsh-loop']).toMatchObject({ checkFailed: true, updateAvailable: false })
    const versioned = await bed.dispatch('GET', v1)
    expect(versioned.status).toBe(200)
    expect(versioned.json.package).toEqual({
      name: 'dsh-loop', source: 'npm', installedVersion: '1.0.0', latestVersion: null,
      updateAvailable: false, channelSwitch: null,
    })

    vi.stubGlobal('fetch', fetchHealthy)
    const recovered = await bed.dispatch('GET', path)
    expect(recovered.status).toBe(200)
    expect(recovered.json.updates['dsh-loop']).toMatchObject({ latest: '1.2.0', updateAvailable: true })
    expect(recovered.json.updates['dsh-loop'].checkFailed).toBeUndefined()
  })

  it('says nothing is updatable rather than staying silent when it is true', async () => {
    const summary = await bed.dispatch('GET', '/dsh-market/api/v1/updates/summary')
    expect(summary.status).toBe(200)
    expect(summary.json).toMatchObject({ updatable: 0, packages: [] })
    expect(summary.json.checked).toBeGreaterThan(0)
  })

  it('returns an operation id immediately and exposes progress until the update settles', async () => {
    advanceNpmLatest('1.2.0')
    let release!: () => void
    fake.gate = new Promise<void>((resolvePromise) => { release = resolvePromise })

    const accepted = await bed.dispatch('POST', '/dsh-market/api/v1/updates', {
      packageName: 'dsh-loop',
    })
    expect(accepted.status).toBe(202)
    expect(accepted.json.operation).toMatchObject({
      schema: 'dsh-market/update-api/v1',
      packageName: 'dsh-loop',
      state: 'running',
      beforeVersion: '1.0.0',
    })
    const operationId = String(accepted.json.operation.operationId)

    const concurrent = await bed.dispatch('POST', '/dsh-market/api/v1/updates', {
      packageName: 'dsh-loop',
    })
    expect(concurrent.status).toBe(409)
    expect(concurrent.json.failure).toMatchObject({ code: 'OPERATION_BUSY', retryable: true })

    const during = await bed.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
    expect(during.status).toBe(200)
    expect(during.json.operation.state).toBe('running')

    release()
    fake.gate = null
    let completed = during
    for (let attempt = 0; attempt < 30 && completed.json.operation.state === 'running'; attempt += 1) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 5))
      completed = await bed.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
    }
    expect(completed.json.operation).toMatchObject({
      state: 'succeeded',
      beforeVersion: '1.0.0',
      installedVersion: '1.2.0',
      outcome: { restartRequired: true },
      failure: null,
    })
  })

  it('normalizes an agent guard refusal as a terminal operation failure', async () => {
    advanceNpmLatest('1.2.0')
    const guarded = createTestbed({}, undefined, {
      list: () => [{ id: 'main', status: 'running' }],
    })
    const accepted = await guarded.dispatch('POST', '/dsh-market/api/v1/updates', {
      packageName: 'dsh-loop',
    })
    expect(accepted.status).toBe(202)
    const operationId = String(accepted.json.operation.operationId)
    let completed = await guarded.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
    for (let attempt = 0; attempt < 30 && completed.json.operation.state === 'running'; attempt += 1) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 5))
      completed = await guarded.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
    }
    expect(completed.json.operation).toMatchObject({
      state: 'failed',
      installedVersion: '1.0.0',
      failure: { code: 'AGENTS_RUNNING', retryable: true },
    })
    guarded.dispose()
  })

  it('keeps compatibility rollback private while exposing operation-scoped rollback', async () => {
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-settings',
      version: '0.1.0-rc.6',
    }))
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: {
        dsh: {},
        main: 'lib/index.js',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
      },
      artifacts: ['lib/index.js'],
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))

    const accepted = await bed.dispatch('POST', '/dsh-market/api/v1/updates', { packageName: 'dsh-loop' })
    const operationId = String(accepted.json.operation.operationId)
    let completed = await bed.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
    for (let attempt = 0; attempt < 30 && completed.json.operation.state === 'running'; attempt += 1) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 5))
      completed = await bed.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
    }
    expect(completed.json.operation).toMatchObject({
      state: 'succeeded',
      installedVersion: '1.2.0',
      outcome: { rollback: { available: true, state: 'available' } },
    })
    expect(JSON.stringify(completed.json)).not.toContain('rollbackId')

    const rolledBack = await bed.dispatch('POST', '/dsh-market/api/v1/rollback', { operationId })
    expect(rolledBack.status).toBe(200)
    expect(rolledBack.json.operation).toMatchObject({
      state: 'rolled-back',
      installedVersion: '1.0.0',
      outcome: { restartRequired: true, rollback: { available: false, state: 'succeeded' } },
    })
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('updates a mirror-installed plugin from GitHub, not from a same-named npm package', async () => {
    // The spelling older market versions wrote under a mirrored region is a
    // proxied codeload URL, not the `github:` shortcut. The
    // update route recognised only the shortcut, so these fell through to
    // the registry path — and `name@latest` for a GitHub-only plugin either
    // fails outright or installs whatever unrelated package happens to own
    // that name on npm. The second outcome is why this is a test and not a
    // comment: it is silent, and it is somebody else's code.
    const sha = 'b0e6c57ebeeb4796017864f5cd5c66e6ba0899ec'
    const proxied = `https://gh-proxy.com/https://codeload.github.com/o/r/tar.gz/${sha}`
    fake.repos['github:o/r'] = { name: 'plug-b', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/r' })

    // Rewrite the manifest to the legacy China-region spelling.
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies['plug-b'] = proxied
    writeFileSync(manifestPath, JSON.stringify(manifest))

    fake.calls = []
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'plug-b' })
    expect(updated.status).toBe(200)
    const ran = fake.calls.at(-1)?.join(' ') ?? ''
    expect(ran, 'the update went to npm instead of the repo').toContain('github:o/r')
    expect(ran).not.toContain('plug-b@latest')
    // And not the pin it already had: an update that reinstalls the commit
    // on disk is an update that can never move.
    expect(ran).not.toContain(sha)
  })

  it('updates a Gitea git+https install from the git URL, not a same-named npm package (#525)', async () => {
    // Same silent failure mode as the codeload case above, for self-hosted
    // remotes: repoOfTarget only knows github:/codeload, so a Gitea URL used
    // to fall through to name@latest when the package name collided.
    const gitea = 'git+https://gitea.example.com/me/themer.git'
    fake.npm.themer = {
      versions: {
        '0.1.0': { manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] },
        '9.9.9': { manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] },
      },
      latest: '9.9.9',
    }
    fake.repos[gitea] = {
      name: 'themer', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'],
    }
    // Seed a profile that already has the private-git spelling on disk.
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), themer: gitea }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    mkdirSync(join(profileDir('web'), 'node_modules', 'themer'), { recursive: true })
    writeFileSync(
      join(profileDir('web'), 'node_modules', 'themer', 'package.json'),
      JSON.stringify({ name: 'themer', version: '0.1.0', dsh: {}, main: 'index.js' }),
    )
    writeFileSync(join(profileDir('web'), 'node_modules', 'themer', 'index.js'), 'export {}\n')

    fake.calls = []
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'themer' })
    expect(updated.status).toBe(200)
    // The remote stays the source: the update re-resolves the existing
    // specifier in place (#562), and the manifest still names the Gitea URL.
    expect(fake.calls.at(-1)?.[0], 'the update must keep the Gitea remote').toBe('update')
    expect(installedSpec('themer')).toBe(gitea)
    const ran = fake.calls.map(call => call.join(' ')).join('\n')
    expect(ran).not.toContain('themer@latest')
    expect(ran).not.toContain('themer@9.9.9')
    expect(fake.calls.some(call => call.some(arg => /themer@(latest|9\.9\.9)/.test(arg)))).toBe(false)
  })

  it.each([
    'git+https://gitea.example.com/me/themer.git',
    'github:example/collection#stock-stable&path:/plugins/themer',
  ])('re-resolves %s through the official desktop update route (#786, #1362)', async target => {
    // The official desktop profile's in-process manager takes exactly
    // `add <target>` or `remove <target>` and answers anything else with exit
    // 127 (official-desktop.ts). The in-place re-resolve above went out as
    // `update`, so on that host every update of a floating-git plugin failed
    // before pnpm was ever reached — the user's only recourse was editing
    // pnpm-workspace.yaml and running pnpm by hand.
    //
    // It does not have to be refused. What leaves `add` nothing to change is
    // `pnpm install`'s skipped resolution, not `pnpm add`'s: measured on pnpm
    // 11.7.0 against a remote whose HEAD was advanced between two runs,
    // `pnpm install` answered "Already up to date" and left the lockfile
    // commit alone, while `pnpm add <that identical spec>` re-resolved it to
    // the new HEAD. So the re-resolve is expressible as `add <spec>`, which
    // this host does take.
    fake.repos[target] = { name: 'themer', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), themer: target }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    mkdirSync(join(profileDir('web'), 'node_modules', 'themer'), { recursive: true })
    writeFileSync(
      join(profileDir('web'), 'node_modules', 'themer', 'package.json'),
      JSON.stringify({ name: 'themer', version: '0.1.0', dsh: {}, main: 'index.js' }),
    )
    writeFileSync(join(profileDir('web'), 'node_modules', 'themer', 'index.js'), 'export {}\n')

    // The real runtime decides which operations this host takes, so the
    // refusal under test is the shipped one rather than a description of it.
    // FakeDsh stays the pnpm half, which keeps the file effects real.
    const manager = {
      installBundle: async (spec: string) => {
        const ran = await runDshPlugin('desktop', ['add', spec]) as { exitCode: number; stdout: string; stderr: string }
        return ran.exitCode === 0
          ? { application: 'restart-required', packageResult: { exitCode: 0, output: ran.stdout } }
          : { application: 'failed', error: ran.stderr, packageResult: { exitCode: ran.exitCode, output: ran.stdout } }
      },
      removeBundle: async (name: string) => {
        const ran = await runDshPlugin('desktop', ['remove', name]) as { exitCode: number; stdout: string; stderr: string }
        return {
          application: ran.exitCode === 0 ? 'applied' : 'failed',
          packageResult: { exitCode: ran.exitCode, output: ran.stdout },
        }
      },
      cancelInstall: async () => ({ status: 'cancelled' }),
    }
    bed.dispose()
    bed = createTestbed({}, createOfficialDesktopRuntime(() => manager, 'web', profileDir('web')))

    fake.calls = []
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'themer' })
    expect(updated.status).toBe(200)
    expect(fake.calls.at(-1)?.[0], 'this host takes `add`; `update` is refused before pnpm runs').toBe('add')
    expect(fake.calls.at(-1)).toContain(target)
    expect(fake.calls.some(call => call[0] === 'update')).toBe(false)
    // Still an in-place re-resolve: the remote stays the source.
    expect(installedSpec('themer')).toBe(target)
    const ran = fake.calls.map(call => call.join(' ')).join('\n')
    expect(ran).not.toContain('themer@latest')
  })

  it('makes a floating git re-resolve identifiable to the desktop manager (#786)', async () => {
    // The bridge above takes `add <spec>`, but the host's in-process manager
    // then has to work out WHICH package that run installed, and it does so by
    // diffing the profile manifest before and after pnpm:
    //
    //   const installed = Object.keys(after).filter(n => before[n] !== after[n])
    //   if (installed.length === 0) installed.push(...Object.keys(after).filter(
    //     n => spec === n || spec.startsWith(`${n}@`)))
    //   if (installed.length !== 1 || target === undefined) throw
    //     new ManagementFailure('ambiguous-install')
    //
    // A floating git re-resolve is sent as the BARE remote URL, which pnpm
    // writes back byte-for-byte — so the diff is empty — and the fallback only
    // recognises a `name@…` spec, which a bare URL is not. Both reads came back
    // empty and the run failed as `ambiguous-install` AFTER pnpm had already
    // re-resolved and built the new commit. Measured on pnpm 11.7.0 and 12.4.1
    // against the real profile: declaring the package at the commit already on
    // disk for the duration of the run makes that diff exactly one entry, and
    // pnpm rewrites the floating specifier back as it re-resolves.
    const gitea = 'git+https://gitea.example.com/me/themer.git'
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    fake.repos[gitea] = {
      name: 'themer',
      manifest: { name: 'themer', version: '2.0.0', dsh: {}, main: 'index.js' },
      artifacts: ['index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'themer', version: '1.0.0', dsh: {}, main: 'index.js' }, artifacts: ['index.js'] },
      },
    }
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), themer: gitea }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    mkdirSync(join(profileDir('web'), 'node_modules', 'themer'), { recursive: true })
    writeFileSync(
      join(profileDir('web'), 'node_modules', 'themer', 'package.json'),
      JSON.stringify({ name: 'themer', version: '1.0.0', dsh: {}, main: 'index.js' }),
    )
    writeFileSync(join(profileDir('web'), 'node_modules', 'themer', 'index.js'), 'export {}\n')
    writeFileSync(
      join(profileDir('web'), 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {commit: ${OLD}, repo: https://gitea.example.com/me/themer.git, type: git}\n`,
    )

    // The manager's own identification, replayed over the real profile files.
    // The stub is deliberately strict: it throws the shipped error rather than
    // reporting success, so a run the real host would refuse cannot pass here.
    const manager = {
      installBundle: async (spec: string) => {
        const before = JSON.parse(readFileSync(manifestPath, 'utf8')).dependencies ?? {}
        const ran = await runDshPlugin('desktop', ['add', spec]) as { exitCode: number; stdout: string; stderr: string }
        if (ran.exitCode !== 0) {
          return { application: 'failed', error: ran.stderr, packageResult: { exitCode: ran.exitCode, output: ran.stdout } }
        }
        const after = JSON.parse(readFileSync(manifestPath, 'utf8')).dependencies ?? {}
        const installed = Object.keys(after).filter(name => before[name] !== after[name])
        if (installed.length === 0) {
          installed.push(...Object.keys(after).filter(name => spec === name || spec.startsWith(`${name}@`)))
        }
        if (installed.length !== 1 || installed[0] === undefined) {
          return { application: 'failed', error: 'ambiguous-install', packageResult: { exitCode: 1, output: '' } }
        }
        return { application: 'restart-required', packageResult: { exitCode: 0, output: '' } }
      },
      removeBundle: async (name: string) => {
        const ran = await runDshPlugin('desktop', ['remove', name]) as { exitCode: number }
        return { application: ran.exitCode === 0 ? 'applied' : 'failed', packageResult: { exitCode: ran.exitCode, output: '' } }
      },
      cancelInstall: async () => ({ status: 'cancelled' }),
    }
    bed.dispose()
    bed = createTestbed({}, createOfficialDesktopRuntime(() => manager, 'web', profileDir('web')))

    fake.calls = []
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'themer' })

    expect(updated.status, 'the update must not fail as ambiguous-install').toBe(200)
    expect(fake.calls.at(-1)?.[0]).toBe('add')
    // The declaration is back to the floating specifier the user had: the pin
    // exists only for the duration of the run.
    expect(installedSpec('themer')).toBe(gitea)
    // And the new commit is what landed.
    expect(readFileSync(join(profileDir('web'), 'pnpm-lock.yaml'), 'utf8')).toContain(NEW)
  })

  it('makes a GitHub-source update identifiable when the manifest holds pnpm\'s URL spelling (#803)', async () => {
    // #786's pin covered `target === spec` — the bare remote handed straight
    // back to pnpm. This shape is one step away from it and was still failing
    // on 1.66.9: the profile holds the spelling pnpm itself wrote for a GitHub
    // source, `git+https://owner/repo.git`, while the market sends the
    // `github:owner/repo` shortcut. The target differs from the specifier, so
    // no pin was declared — and pnpm nevertheless gives the specifier back as
    // it stands (measured on 11.7.0, the version DSH Desktop bundles), so the
    // manager's diff stayed empty and the run died as `ambiguous-install`
    // AFTER the new commit had been built. The reporter's log has it eight
    // times across three days.
    const url = 'git+https://github.com/o/themer.git'
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    fake.repos['github:o/themer'] = {
      name: 'themer',
      manifest: { name: 'themer', version: '2.0.0', dsh: {}, main: 'index.js' },
      artifacts: ['index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'themer', version: '1.0.0', dsh: {}, main: 'index.js' }, artifacts: ['index.js'] },
      },
    }
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), themer: url }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    mkdirSync(join(profileDir('web'), 'node_modules', 'themer'), { recursive: true })
    writeFileSync(
      join(profileDir('web'), 'node_modules', 'themer', 'package.json'),
      JSON.stringify({ name: 'themer', version: '1.0.0', dsh: {}, main: 'index.js' }),
    )
    writeFileSync(join(profileDir('web'), 'node_modules', 'themer', 'index.js'), 'export {}\n')
    // The commit pnpm recorded for that remote, in the shape it writes for a
    // github.com URL (the rollback reads whichever the host wrote).
    writeFileSync(
      join(profileDir('web'), 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {tarball: https://codeload.github.com/o/themer/tar.gz/${OLD}}\n`,
    )

    // The manager's own identification, replayed over the real profile files —
    // same strict stub as #786's: it throws the shipped error rather than
    // reporting success, so a run the real host refuses cannot pass here.
    const manager = {
      installBundle: async (spec: string) => {
        const before = JSON.parse(readFileSync(manifestPath, 'utf8')).dependencies ?? {}
        const ran = await runDshPlugin('desktop', ['add', spec]) as { exitCode: number; stdout: string; stderr: string }
        if (ran.exitCode !== 0) {
          return { application: 'failed', error: ran.stderr, packageResult: { exitCode: ran.exitCode, output: ran.stdout } }
        }
        const after = JSON.parse(readFileSync(manifestPath, 'utf8')).dependencies ?? {}
        const installed = Object.keys(after).filter(name => before[name] !== after[name])
        if (installed.length === 0) {
          installed.push(...Object.keys(after).filter(name => spec === name || spec.startsWith(`${name}@`)))
        }
        if (installed.length !== 1 || installed[0] === undefined) {
          return { application: 'failed', error: 'ambiguous-install', packageResult: { exitCode: 1, output: '' } }
        }
        return { application: 'restart-required', packageResult: { exitCode: 0, output: '' } }
      },
      removeBundle: async (name: string) => {
        const ran = await runDshPlugin('desktop', ['remove', name]) as { exitCode: number }
        return { application: ran.exitCode === 0 ? 'applied' : 'failed', packageResult: { exitCode: ran.exitCode, output: '' } }
      },
      cancelInstall: async () => ({ status: 'cancelled' }),
    }
    bed.dispose()
    bed = createTestbed({}, createOfficialDesktopRuntime(() => manager, 'web', profileDir('web')))

    fake.calls = []
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'themer' })

    expect(updated.status, 'the update must not fail as ambiguous-install').toBe(200)
    // The host still takes `add`, and it is the shortcut the market sends.
    expect(fake.calls.at(-1)?.[0]).toBe('add')
    expect(fake.calls.at(-1)?.[1]).toBe('github:o/themer')
    // The user's own spelling is what survives the run — the pin exists only
    // for its duration.
    expect(installedSpec('themer')).toBe(url)
    // And the new commit is what landed.
    expect(readFileSync(join(profileDir('web'), 'pnpm-lock.yaml'), 'utf8')).toContain(NEW)
  })

  it('makes a floating git re-resolve identifiable when the spec carries a subpath (#786)', async () => {
    // The same identification problem as the test above, for a monorepo
    // subpath plugin. This shape needs its own pin: `gitTargetAtCommit`
    // refuses the `&` that carries a `path:` selector beside a commit, because
    // dsh-cli's target grammar has no room for it — but the pinned value never
    // leaves the profile, so the selector can be preserved there. Measured on
    // pnpm 11.7.0 and 12.4.1, `#<sha>&path:/sub` resolves to exactly that
    // commit and pnpm writes the floating specifier back.
    const gitea = 'git+https://gitea.example.com/me/mono.git'
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const floating = `${gitea}#path:/packages/themer`
    fake.repos[floating] = {
      name: 'themer',
      manifest: { name: 'themer', version: '2.0.0', dsh: {}, main: 'index.js' },
      artifacts: ['index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'themer', version: '1.0.0', dsh: {}, main: 'index.js' }, artifacts: ['index.js'] },
      },
    }
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), themer: floating }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    mkdirSync(join(profileDir('web'), 'node_modules', 'themer'), { recursive: true })
    writeFileSync(
      join(profileDir('web'), 'node_modules', 'themer', 'package.json'),
      JSON.stringify({ name: 'themer', version: '1.0.0', dsh: {}, main: 'index.js' }),
    )
    writeFileSync(join(profileDir('web'), 'node_modules', 'themer', 'index.js'), 'export {}\n')
    writeFileSync(
      join(profileDir('web'), 'pnpm-lock.yaml'),
      // The real shape pnpm writes for a subpath install: the resolution
      // carries `path:`, and readGitResolutionCommit matches the identity on
      // it (a monorepo's siblings each have their own commit).
      `lockfileVersion: 9\n  resolution: {commit: ${OLD}, path: /packages/themer, repo: https://gitea.example.com/me/mono.git, type: git}\n`,
    )

    const manager = {
      installBundle: async (spec: string) => {
        const before = JSON.parse(readFileSync(manifestPath, 'utf8')).dependencies ?? {}
        const ran = await runDshPlugin('desktop', ['add', spec]) as { exitCode: number; stdout: string; stderr: string }
        if (ran.exitCode !== 0) {
          return { application: 'failed', error: ran.stderr, packageResult: { exitCode: ran.exitCode, output: ran.stdout } }
        }
        const after = JSON.parse(readFileSync(manifestPath, 'utf8')).dependencies ?? {}
        const installed = Object.keys(after).filter(name => before[name] !== after[name])
        if (installed.length === 0) {
          installed.push(...Object.keys(after).filter(name => spec === name || spec.startsWith(`${name}@`)))
        }
        if (installed.length !== 1 || installed[0] === undefined) {
          return { application: 'failed', error: 'ambiguous-install', packageResult: { exitCode: 1, output: '' } }
        }
        return { application: 'restart-required', packageResult: { exitCode: 0, output: '' } }
      },
      removeBundle: async (name: string) => {
        const ran = await runDshPlugin('desktop', ['remove', name]) as { exitCode: number }
        return { application: ran.exitCode === 0 ? 'applied' : 'failed', packageResult: { exitCode: ran.exitCode, output: '' } }
      },
      cancelInstall: async () => ({ status: 'cancelled' }),
    }
    bed.dispose()
    bed = createTestbed({}, createOfficialDesktopRuntime(() => manager, 'web', profileDir('web')))

    fake.calls = []
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'themer' })

    expect(updated.status, 'the subpath update must not fail as ambiguous-install').toBe(200)
    // The host still receives the BARE floating spec: the pin is a profile
    // write, never an argument, because the host's target grammar rejects the
    // `&` a selector needs.
    expect(fake.calls.at(-1)?.[0]).toBe('add')
    expect(fake.calls.at(-1)?.[1]).toBe(floating)
    // The subpath survives and the declaration is floating again.
    expect(installedSpec('themer')).toBe(floating)
    expect(readFileSync(join(profileDir('web'), 'pnpm-lock.yaml'), 'utf8')).toContain(NEW)
  })

  it('keeps a github subpath while dropping revision selectors during update (#281)', async () => {
    const target = 'github:m/mono#path:/packages/plug-a'
    fake.repos[target] = {
      name: 'plug-a', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'],
    }
    const installed = await bed.dispatch('POST', '/dsh-market/install', {
      url: 'https://github.com/m/mono/tree/main/packages/plug-a',
    })
    expect(installed.status).toBe(200)
    expect(installedSpec('plug-a')).toBe(target)

    const direct = await bed.dispatch('POST', '/dsh-market/update', { name: 'plug-a' })
    expect(direct.status).toBe(200)
    // Nothing to change in the specifier, so it is re-resolved in place
    // rather than re-added byte-for-byte (#562); the subpath lives on in
    // the manifest untouched.
    expect(fake.calls.at(-1)?.[0]).toBe('update')
    expect(fake.calls.at(-1)).toContain('plug-a')
    expect(installedSpec('plug-a')).toBe(target)

    // A ref and path may share pnpm's fragment. A COMMIT PIN is what an
    // update discards, so the repository is resolved again rather than the
    // pin reinstalled — but the package subpath must survive.
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const pin = 'c'.repeat(40)
    manifest.dependencies['plug-a'] = `github:m/mono#${pin}&path:/packages/plug-a`
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const refreshed = await bed.dispatch('POST', '/dsh-market/update', { name: 'plug-a' })
    expect(refreshed.status).toBe(200)
    expect(fake.calls.at(-1)).toContain(target)
    expect(fake.calls.at(-1)).not.toContain(pin)
    expect(installedSpec('plug-a')).toBe(target)
  })

  it('keeps the branch an update was installed from, alongside the subpath (#446)', async () => {
    // #281 dropped every revision selector, which was right for a pin and
    // wrong for a branch: `github:owner/repo#publish` names the line of
    // development the user chose, and discarding it moved them to the
    // default branch under the word "update" — a source change, not an
    // update. The pin case above still drops.
    const target = 'github:m/mono#publish&path:/packages/plug-b'
    fake.repos[target] = {
      name: 'plug-b', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'],
    }
    fake.repos['github:m/mono#path:/packages/plug-b'] = {
      name: 'plug-b', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'],
    }
    const installed = await bed.dispatch('POST', '/dsh-market/install', {
      url: 'https://github.com/m/mono/tree/main/packages/plug-b',
    })
    expect(installed.status).toBe(200)

    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies['plug-b'] = target
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const refreshed = await bed.dispatch('POST', '/dsh-market/update', { name: 'plug-b' })
    expect(refreshed.status).toBe(200)
    // The branch is kept by leaving the specifier alone: the update
    // re-resolves in place (#562) instead of re-adding a target, so both
    // selectors survive together in the manifest.
    expect(fake.calls.at(-1)?.[0]).toBe('update')
    expect(installedSpec('plug-b')).toBe(target)
  })

  it('updates a floating github install with `pnpm update`, not a no-op `add` of the same specifier (#562)', async () => {
    const OLD = 'c'.repeat(40)
    const NEW = 'd'.repeat(40)
    fake.repos['github:o/blue-whale'] = {
      name: 'dsh-blue-whale', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'], lockCommit: OLD,
    }
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/blue-whale' })).status).toBe(200)
    expect(installedSpec('dsh-blue-whale')).toBe('github:o/blue-whale')
    // A new commit lands upstream. The specifier in the manifest cannot
    // change, so `add github:o/blue-whale` would be byte-identical to what
    // is installed and pnpm would skip resolution ("Lockfile is up to date").
    fake.repos['github:o/blue-whale'] = {
      name: 'dsh-blue-whale', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'], lockCommit: NEW,
    }
    const callsBefore = fake.calls.length

    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-blue-whale' })

    expect(updated.status, JSON.stringify(updated.json)).toBe(200)
    expect(updated.json.stale).toBeUndefined()
    const during = fake.calls.slice(callsBefore)
    expect(during.some(call => call[0] === 'update' && call.includes('dsh-blue-whale'))).toBe(true)
    expect(during.some(call => call[0] === 'add' && call.includes('github:o/blue-whale'))).toBe(false)
    expect(installedSpec('dsh-blue-whale')).toBe('github:o/blue-whale')
    expect(readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')).toContain(NEW)
  })

  it('hands desktop the new commit and the same GitHub subdirectory on a market update', async () => {
    const old = 'a'.repeat(40)
    const next = 'b'.repeat(40)
    const spec = (commit: string) => `github:m/mono#${commit}&path:/packages/editor`
    const before = { name: 'editor', manifest: { name: 'editor', version: '1.0.0', dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
    fake.repos[spec(old)] = before
    fake.repos[spec(next)] = { ...before, manifest: { ...before.manifest, version: '1.1.0' } }
    await runDshPlugin('web', ['add', spec(old)])
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`001e# service=git-upload-pack\n00000155${next} HEAD\0multi_ack\n0000`)))
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: runDshPlugin,
      acceptsMarketPnpmFlags: false,
      probePnpm: async () => true,
      provisionPnpm: async () => ({ ok: true }),
      cancelActive: () => false,
    })
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'editor' })
    expect(updated.status, JSON.stringify(updated.json)).toBe(200)
    expect(fake.calls.at(-1)).toEqual(['add', spec(next)])
    expect(installedSpec('editor')).toBe(spec(next))
  })

  it.each(['partial write', 'network'])('restores a pinned GitHub subpackage after %s failure, then updates it from the market', async failure => {
    const old = 'a'.repeat(40)
    const latest = 'b'.repeat(40)
    const target = 'github:m/mono#path:/packages/plug-a'
    const pinned = `github:m/mono#${old}&path:/packages/plug-a`
    const oldBuild = { name: 'plug-a', manifest: { name: 'plug-a', version: '1.0.0', dsh: {}, main: 'index.js' }, artifacts: ['index.js'], lockCommit: old }
    fake.repos[target] = oldBuild
    fake.repos[pinned] = oldBuild
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/m/mono/tree/main/packages/plug-a' })).status).toBe(200)
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies['plug-a'] = pinned
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const installed = join(fake.profileDir, 'node_modules', 'plug-a', 'package.json')
    fake.repos[target] = { ...oldBuild, manifest: { ...oldBuild.manifest, version: '2.0.0' }, lockCommit: latest }
    if (failure === 'network') {
      fake.failNextAddStderrOnce = 'ERR_PNPM_FETCH_503 service unavailable'
      fake.failNextAddStderrTimes = 2
    } else {
      fake.failAfterWriteStderrOnce = 'install stopped after materializing the new package'
    }
    const failed = await bed.dispatch('POST', '/dsh-market/update', { name: 'plug-a' })
    expect(failed.status).toBe(502)
    expect(fake.calls.at(-1)).toContain(pinned)
    expect(installedSpec('plug-a')).toBe(pinned)
    expect(JSON.parse(readFileSync(installed, 'utf8')).version).toBe('1.0.0')

    const retried = await bed.dispatch('POST', '/dsh-market/update', { name: 'plug-a' })
    expect(retried.status, JSON.stringify(retried.json)).toBe(200)
    expect(installedSpec('plug-a')).toBe(target)
    expect(JSON.parse(readFileSync(installed, 'utf8')).version).toBe('2.0.0')
    expect(readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')).toContain(latest)
  })

  it('refuses an update while any agent is running, before pnpm is touched', async () => {
    advanceNpmLatest('1.2.0')
    const callsBefore = fake.calls.length
    const busyBed = createTestbed({}, undefined, {
      list: () => [
        { id: 'main', status: 'running' },
        { id: 'helper', status: 'idle' },
      ],
    })
    const r = await busyBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(409)
    expect(r.json.agentsBusy).toBe(true)
    expect(r.json.runningAgents).toEqual(['main'])
    expect(String(r.json.error)).toMatch(/agent|main/)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    expect(fake.calls.length).toBe(callsBefore)
    busyBed.dispose()
  })

  it('exposes running agents in /status so the client can drain its install queue', async () => {
    const defaultStatus = await bed.dispatch('GET', '/dsh-market/status')
    expect(defaultStatus.json.agentGuardAvailable).toBe(false)
    expect(defaultStatus.json.runningAgents).toEqual([])
    const busyBed = createTestbed({}, undefined, {
      list: () => [{ id: 'main', status: 'running' }],
    })
    const busyStatus = await busyBed.dispatch('GET', '/dsh-market/status')
    expect(busyStatus.json.agentGuardAvailable).toBe(true)
    expect(busyStatus.json.runningAgents).toEqual(['main'])
    busyBed.dispose()
  })

  it.each(['update', 'uninstall'])('requires a strict, per-request busy-agent confirmation for %s (#779)', async operation => {
    advanceNpmLatest('1.2.0')
    const busyBed = createTestbed({}, undefined, {
      list: () => [{ id: 'main', status: 'running' }],
    })
    try {
      const callsBefore = fake.calls.length
      for (const confirmAgentsRunning of [false, 'true']) {
        const refused = await busyBed.dispatch('POST', `/dsh-market/${operation}`, { name: 'dsh-loop', confirmAgentsRunning })
        expect(refused.status).toBe(409)
        expect(refused.json).toMatchObject({ agentsBusy: true, runningAgents: ['main'] })
        expect(fake.calls.length).toBe(callsBefore)
      }
      const confirmed = await busyBed.dispatch('POST', `/dsh-market/${operation}`, { name: 'dsh-loop', confirmAgentsRunning: true })
      expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(200)
      expect(confirmed.json.ok).toBe(true)
      expect(fake.calls.length).toBeGreaterThan(callsBefore)
      expect(installedSpec('dsh-loop')).toBe(operation === 'update' ? '^1.2.0' : undefined)

      // A confirmed request never authorizes another mutation on this mount.
      if (operation === 'uninstall') {
        expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })).status).toBe(200)
      }
      const afterConfirmed = fake.calls.length
      const next = await busyBed.dispatch('POST', `/dsh-market/${operation}`, { name: 'dsh-loop' })
      expect(next.status).toBe(409)
      expect(next.json.agentsBusy).toBe(true)
      expect(fake.calls.length).toBe(afterConfirmed)
    } finally { busyBed.dispose() }
  })

  it('allows a fresh install while agents run without confirmation (#779)', async () => {
    fake.npm.dshmarket = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] } },
    }
    const busyBed = createTestbed({}, undefined, {
      list: () => [{ id: 'main', status: 'running' }],
    })
    try {
      expect((await bed.dispatch('GET', '/dsh-market/status')).json.agentGuardAvailable).toBe(false)
      expect((await busyBed.dispatch('GET', '/dsh-market/status')).json.agentGuardAvailable).toBe(true)
      const callsBefore = fake.calls.length
      expect((await busyBed.dispatch('POST', '/dsh-market/install', { url: 'file:///untrusted' })).status).toBe(400)
      expect(fake.calls.length).toBe(callsBefore)
      const installed = await busyBed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dshmarket' })
      expect(installed.status, JSON.stringify(installed.json)).toBe(200)
      expect(installed.json.ok).toBe(true)
      expect(installedSpec('dshmarket')).toBe('^1.0.0')
      expect(fake.calls.some(call => call[0] === 'add' && call.includes('dshmarket@1.0.0'))).toBe(true)

      fake.npm['dsh-share'] = {
        latest: '1.0.0',
        versions: { '1.0.0': { manifest: { dsh: {}, main: 'missing.js' }, artifacts: [] } },
      }
      const failed = await busyBed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/h/dsh-share' })
      expect(failed.json.ok).toBe(false)
      expect(String(failed.json.error)).toMatch(/nothing installable|prebuilt artifacts/)
      expect(installedSpec('dsh-share')).toBeUndefined()
      expect(existsSync(join(fake.profileDir, 'node_modules', 'dsh-share'))).toBe(false)
      expect(installedSpec('dshmarket')).toBe('^1.0.0')
    } finally { busyBed.dispose() }
  })

  it('allows the same update when no agent reports running', async () => {
    advanceNpmLatest('1.2.0')
    const idleBed = createTestbed({}, undefined, {
      list: () => [
        { id: 'main', status: 'idle' },
        { id: 'helper', status: 'maintenance' },
        { id: 'mystery', status: undefined },
      ],
    })
    const r = await idleBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(r.json.agentsBusy).toBeUndefined()
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    idleBed.dispose()
  })

  it('refuses an update whose new version has no entry artifact (#159)', async () => {
    // The reported shape: a registry mirror served a source-only tarball for
    // a freshly published version — package.json and src/, no lib/. pnpm
    // exits 0, the version really did change, so every existing check passed
    // and the market said "updated". The next boot could not resolve the
    // entry and dsh web would not start at all.
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifestBefore = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifestBefore.dependencies['dsh-loop'] = '~1.0.0'
    writeFileSync(manifestPath, JSON.stringify(manifestBefore))
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), npmLockFixture('dsh-loop', '~1.0.0', '1.0.0'))
    fake.npm['dsh-loop'].versions['1.0.0'].artifactContents = { 'lib/index.js': 'old-build' }
    writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'lib', 'index.js'), 'old-build')
    fake.npm['dsh-loop'].latest = '1.3.0'
    fake.npm['dsh-loop'].versions['1.3.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: [] }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.3.0' }), { status: 200 })))

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.json.ok).toBe(false)
    expect(String(r.json.error)).toMatch(/入口|entry/)
    // The pin is rolled back AND the previous files are rematerialized —
    // restoring only package.json left the bad package on disk and the next
    // boot still failed (measured on a real host).
    expect(installedSpec('dsh-loop')).toBe('~1.0.0')
    expect(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'lib', 'index.js'), 'utf8')).toBe('old-build')
    expect(fake.calls.some(call => call.includes('dsh-loop@1.0.0'))).toBe(true)
  })

  it('rematerializes the exact old npm build and restores an absent pre-update lock', async () => {
    const lockfilePath = join(fake.profileDir, 'pnpm-lock.yaml')
    rmSync(lockfilePath, { force: true })
    fake.npm['dsh-loop'].versions['1.0.0'].artifactContents = { 'lib/index.js': 'old-build' }
    writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'lib', 'index.js'), 'old-build')
    fake.npm['dsh-loop'].latest = '1.3.0'
    fake.npm['dsh-loop'].versions['1.3.0'] = {
      manifest: { dsh: {}, main: 'lib/index.js' },
      artifacts: [],
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.3.0' }), { status: 200 })))

    const callsBefore = fake.calls.length
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    expect(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'lib', 'index.js'), 'utf8')).toBe('old-build')
    expect(existsSync(lockfilePath)).toBe(false)
    expect(fake.calls.slice(callsBefore).filter(call => call[0] === 'add')).toEqual([
      ['add', 'dsh-loop@1.3.0'],
      ['add', '--force', '--config.minimum-release-age=0', 'dsh-loop@1.0.0'],
    ])
  })

  it('restores the captured GitHub commit when a successful update has no entry artifact', async () => {
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    fake.repos['github:owner/dsh-loop'] = {
      name: 'dsh-loop',
      manifest: { name: 'dsh-loop', version: '2.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: [],
      lockCommit: NEW,
      byCommit: {
        [OLD]: {
          manifest: { name: 'dsh-loop', version: '1.0.0', dsh: {}, main: 'lib/index.js' },
          artifacts: ['lib/index.js'],
        },
      },
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    writeFileSync(manifestPath, JSON.stringify({ dependencies: { 'dsh-loop': 'github:owner/dsh-loop' } }))
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-loop')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-loop', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), 'old-git-build')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), `lockfileVersion: 9\n  resolution: {tarball: https://codeload.github.com/owner/dsh-loop/tar.gz/${OLD}}\n`)

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(String(r.json.error)).toMatch(/入口|entry/)
    expect(installedSpec('dsh-loop')).toBe('github:owner/dsh-loop')
    expect(fake.calls.some(call => call.includes(`github:owner/dsh-loop#${OLD}`))).toBe(true)
    const lockfile = readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')
    expect(lockfile).toContain(OLD)
    expect(lockfile).not.toContain(NEW)
    const installed = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
    expect(existsSync(join(pkgDir, 'lib', 'index.js'))).toBe(true)
  })

  it('keeps a repaired lock for an authoritative pinned codeload source', async () => {
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const oldUrl = `https://codeload.github.com/owner/dsh-loop/tar.gz/${OLD}`
    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    fake.repos['github:owner/dsh-loop'] = {
      name: 'dsh-loop',
      manifest: { name: 'dsh-loop', version: '2.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: [],
      lockCommit: NEW,
    }
    fake.tarballs[oldUrl] = {
      name: 'dsh-loop',
      manifest: { name: 'dsh-loop', version: '1.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      artifactContents: { 'lib/index.js': 'old-codeload-build' },
    }
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-loop': oldUrl } }))
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-loop')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-loop', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), 'old-codeload-build')
    // The durable URL pins OLD, while this stale lock proves that restoring
    // captured bytes after the exact re-add would discard the repair.
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(installedSpec('dsh-loop')).toBe(oldUrl)
    expect(fake.calls.some(call => call.includes(oldUrl) && call.includes('--force'))).toBe(true)
    expect(readFileSync(join(pkgDir, 'lib', 'index.js'), 'utf8')).toBe('old-codeload-build')
    const repairedLock = readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')
    expect(repairedLock).toContain(OLD)
    expect(repairedLock).not.toContain(NEW)
  })

  it('refuses an update whose new patch would duplicate a loader entry id and boots would fail', async () => {
    // Start over with a bundle-shaped install: the patch declares one row.
    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': {
          manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
          artifacts: ['lib/index.js', 'cordis.patch.yml'],
          artifactContents: {
            'cordis.patch.yml': '- insert:\n    - id: loop-id\n      name: dsh-loop\n',
          },
        },
      },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    // The real dsh plugin command reconciles the bundle layer; FakeDsh does
    // not, so write what the host would have written.
    const manifest = JSON.parse(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
    manifest.dsh = { profile: { bundles: ['dsh-loop'] } }
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))

    // The new version is perfectly loadable; its patch inserts the same id
    // twice. hasLoadableEntry cannot see this — the next boot would refuse
    // the whole tree with "duplicate loader entry id".
    fake.npm['dsh-loop'].latest = '1.4.0'
    fake.npm['dsh-loop'].versions['1.4.0'] = {
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
      artifactContents: {
        'cordis.patch.yml': '- insert:\n    - id: loop-id\n      name: dsh-loop\n    - id: loop-id\n      name: dsh-loop\n',
      },
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.4.0' }), { status: 200 })))

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(String(r.json.error)).toMatch(/duplicate|重复/)
    // Rolled back to the previous manifest AND previous files.
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    const patch = readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'cordis.patch.yml'), 'utf8')
    expect(patch.match(/id: loop-id/g)?.length).toBe(1)
    expect(fake.calls.some(call => call.includes('dsh-loop@1.0.0'))).toBe(true)
  })

  it('tells the truth when the rollback of a duplicate-id update cannot restore the files', async () => {
    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': {
          manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
          artifacts: ['lib/index.js', 'cordis.patch.yml'],
          artifactContents: {
            'cordis.patch.yml': '- insert:\n    - id: loop-id\n      name: dsh-loop\n',
          },
        },
      },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    const manifest = JSON.parse(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
    manifest.dsh = { profile: { bundles: ['dsh-loop'] } }
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
    fake.npm['dsh-loop'].latest = '1.4.0'
    fake.npm['dsh-loop'].versions['1.4.0'] = {
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
      artifactContents: {
        'cordis.patch.yml': '- insert:\n    - id: loop-id\n      name: dsh-loop\n    - id: loop-id\n      name: dsh-loop\n',
      },
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.4.0' }), { status: 200 })))
    fake.failAddTargetOnce = { target: 'dsh-loop@1.0.0', stderr: 'ELIFECYCLE: exact rollback failed' }

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(String(r.json.error)).toMatch(/未能恢复|could not restore/)
    expect(String(r.json.error)).not.toMatch(/已自动回滚并恢复原版本文件|previous build was restored/)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('rolls a soft host-incompatible npm update back to exact bytes while preserving its range (#195)', async () => {
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifestBefore = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifestBefore.dependencies['dsh-loop'] = '~1.0.0'
    writeFileSync(manifestPath, JSON.stringify(manifestBefore))
    const lockBefore = npmLockFixture('dsh-loop', '~1.0.0', '1.0.0')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), lockBefore)
    fake.npm['dsh-loop'].versions['1.0.0'].artifactContents = { 'lib/index.js': 'old-build' }
    writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'lib', 'index.js'), 'old-build')
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: {
        dsh: {},
        main: 'lib/index.js',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
      },
      artifacts: ['lib/index.js'],
      artifactContents: { 'lib/index.js': 'incompatible-build' },
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(r.json.compatibility).toMatchObject({
      code: 'soft-incompatible',
      risks: [{ plugin: 'dsh-loop', peer: '@deepseek-ai/dsh-settings', direction: 'belowMin' }],
    })
    expect(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'lib', 'index.js'), 'utf8')).toBe('incompatible-build')

    const callsBeforeRollback = fake.calls.length
    const rollback = await bed.dispatch('POST', '/dsh-market/rollback', { rollbackId: r.json.compatibility.rollbackId })
    expect(rollback.status).toBe(200)
    expect(rollback.json.rolledBack).toBe(true)
    const rollbackAdds = fake.calls.slice(callsBeforeRollback).filter(call => call[0] === 'add')
    expect(rollbackAdds).toEqual([
      ['add', '--force', '--config.minimum-release-age=0', 'dsh-loop@1.0.0'],
    ])
    expect(installedSpec('dsh-loop')).toBe('~1.0.0')
    const manifest = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(manifest.version).toBe('1.0.0')
    expect(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'lib', 'index.js'), 'utf8')).toBe('old-build')
    expect(readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(lockBefore)
  })

  it('reports a failed soft-incompatible exact rollback without claiming success', async () => {
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifestBefore = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifestBefore.dependencies['dsh-loop'] = '~1.0.0'
    writeFileSync(manifestPath, JSON.stringify(manifestBefore))
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), npmLockFixture('dsh-loop', '~1.0.0', '1.0.0'))
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: {
        dsh: {},
        main: 'lib/index.js',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
      },
      artifacts: ['lib/index.js'],
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))

    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(updated.status).toBe(200)
    expect(updated.json.compatibility).toMatchObject({ code: 'soft-incompatible' })
    fake.failAddTargetOnce = { target: 'dsh-loop@1.0.0', stderr: 'ELIFECYCLE: exact rollback failed' }
    const callsBeforeRollback = fake.calls.length

    const rollback = await bed.dispatch('POST', '/dsh-market/rollback', { rollbackId: updated.json.compatibility.rollbackId })

    expect(rollback.status).toBe(502)
    expect(rollback.json.rolledBack).toBe(false)
    expect(String(rollback.json.detail)).toContain('exact rollback failed')
    const rollbackAdds = fake.calls.slice(callsBeforeRollback).filter(call => call[0] === 'add')
    expect(rollbackAdds).toEqual([
      ['add', '--force', '--config.minimum-release-age=0', 'dsh-loop@1.0.0'],
    ])
    expect(installedSpec('dsh-loop')).toBe('~1.0.0')
  })

  it('refuses to claim a soft-incompatible npm rollback when the prior version is unknown', async () => {
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    const installedPath = join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json')
    const installedBefore = JSON.parse(readFileSync(installedPath, 'utf8'))
    delete installedBefore.version
    writeFileSync(installedPath, JSON.stringify(installedBefore))
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: {
        dsh: {},
        main: 'lib/index.js',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
      },
      artifacts: ['lib/index.js'],
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))

    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(updated.status).toBe(200)
    expect(updated.json.compatibility).toMatchObject({ code: 'soft-incompatible' })
    expect(updated.json.compatibility.rollbackId).toBeUndefined()
    expect(String(updated.json.compatibility.rollbackUnavailable)).toMatch(/previously installed npm version.*automatic rollback is unavailable/i)
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain(' / ')
    const installedAfter = JSON.parse(readFileSync(installedPath, 'utf8')) as { version?: string }
    expect(installedAfter.version).toBe('1.2.0')
  })

  it('names the previous version when the host cannot execute its exact rollback target', async () => {
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: runDshPlugin,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
      supportsExactRollbackTarget: target => target !== 'dsh-loop@1.0.0',
    })
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: {
        dsh: {}, main: 'lib/index.js',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
      },
      artifacts: ['lib/index.js'],
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))

    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(updated.status).toBe(200)
    expect(updated.json.compatibility.rollbackId).toBeUndefined()
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain('dsh-loop@1.0.0')
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain('v1.0.0')
    expect(String(updated.json.compatibility.rollbackUnavailable)).toMatch(/host cannot install.*automatic rollback is unavailable/i)
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain(' / ')
  })

  it('does not offer rollback from a stale npm importer that cannot preserve the manifest range', async () => {
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies['dsh-loop'] = '~1.0.0'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    // Installed bytes say 1.0.0, but the importer already claims 1.2.0.
    // Replacing this captured lock after an exact add would recreate the
    // mismatch; keeping pnpm's exact specifier would disagree with ~1.0.0.
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), npmLockFixture('dsh-loop', '~1.0.0', '1.2.0'))
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: {
        dsh: {}, main: 'lib/index.js',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
      },
      artifacts: ['lib/index.js'],
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))

    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(updated.status).toBe(200)
    expect(updated.json.compatibility).toMatchObject({ code: 'soft-incompatible' })
    expect(updated.json.compatibility.rollbackId).toBeUndefined()
    // The message names all three versions — what was on disk, what the
    // lockfile records, and what a rollback would reinstall (#732): the old
    // wording said only that the lockfile "does not match", which left the
    // user nothing to act on.
    expect(String(updated.json.compatibility.rollbackUnavailable)).toMatch(/pnpm-lock\.yaml records 1\.2\.0.*automatic rollback is unavailable/i)
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain('v1.0.0')
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain('dsh-loop@1.0.0')
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain(' / ')
  })

  it('does not read the profile lockfile as provenance for a generation-managed package (#874)', async () => {
    // Same profile as the test above, except this package is one DSH Desktop
    // installs as a generation: the host materialises it under
    // `.generations/live` and suspends its `dependencies` entry while pnpm
    // runs, so the profile lockfile never records it. The absence is the
    // install working as designed — not evidence of a source the rollback
    // cannot prove — and reporting it told the user to align package.json
    // with pnpm-lock.yaml, which on that host is impossible.
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies['dsh-loop'] = '1.0.0'
    manifest.pnpm = {
      overrides: { 'dsh-loop': 'link:../.generations/live/dsh-loop+1.0.0+01080f24f124/node_modules/dsh-loop' },
    }
    manifest.dsh = { ...manifest.dsh, desktop: { generationProjection: { plugins: ['dsh-loop'] } } }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    // A real lockfile for this host: the profile's own packages, and no
    // importer entry for the generation-managed one.
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), npmLockFixture('dshmarket', '1.66.22', '1.66.22'))
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: {
        dsh: {}, main: 'lib/index.js',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
      },
      artifacts: ['lib/index.js'],
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))

    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(updated.status).toBe(200)
    expect(updated.json.compatibility).toMatchObject({ code: 'soft-incompatible' })
    expect(updated.json.compatibility.rollbackUnavailable, String(updated.json.compatibility.rollbackUnavailable)).toBeUndefined()
    expect(updated.json.compatibility.rollbackId).toBeTruthy()
  })

  it('refuses an update rollback token after an out-of-band profile edit', async () => {
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: {
        dsh: {}, main: 'lib/index.js',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
      },
      artifacts: ['lib/index.js'],
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    const rollbackId = updated.json.compatibility.rollbackId as string
    expect(rollbackId).toMatch(/^rollback-/)

    // Simulate `dsh plugin`/pnpm (or a careful manual edit) running outside
    // Market's in-process mutation lock after the warning was shown. The
    // saved rollback owns the whole manifest+lock pair and must not erase it.
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
    manifest.dependencies['external-plugin'] = '1.0.0'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const callsBeforeRollback = fake.calls.length
    const rollback = await bed.dispatch('POST', '/dsh-market/rollback', { rollbackId })

    expect(rollback.status).toBe(400)
    expect(String(rollback.json.error)).toMatch(/profile changed|配置已发生变化/)
    expect((JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> }).dependencies['external-plugin']).toBe('1.0.0')
    expect(fake.calls).toHaveLength(callsBeforeRollback)
  })

  it('serializes a toggle behind an in-flight exact rollback', async () => {
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: {
        dsh: {}, main: 'lib/index.js',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
      },
      artifacts: ['lib/index.js'],
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    const rollbackId = updated.json.compatibility.rollbackId as string
    expect(rollbackId).toMatch(/^rollback-/)

    let release!: () => void
    fake.gate = new Promise<void>((resolvePromise) => { release = resolvePromise })
    const rollback = bed.dispatch('POST', '/dsh-market/rollback', { rollbackId })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 20))

    const toggle = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(toggle.status).toBe(409)
    expect(hot.disabled.has('dsh-loop')).toBe(false)

    release()
    fake.gate = null
    const restored = await rollback
    expect(restored.status).toBe(200)
    expect(restored.json.rolledBack).toBe(true)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    expect(hot.disabled.has('dsh-loop')).toBe(false)
  })

  it('does not offer exact rollback when an authorized release-archive update switches to npm', async () => {
    // #768: updating a Release-archive install through npm is a source
    // switch, so the catalog must vouch for it — an entry that owns both the
    // tarball's repo and this exact npm name. This test is that case: the
    // entry gets npm 'dsh-prebuilt', the update may proceed, and the old
    // release URL still cannot serve as an exact rollback identity.
    const oldUrl = 'https://github.com/o/dsh-prebuilt/releases/download/v1.0.0/dsh-prebuilt.tgz'
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-loop': '^1.0.0', 'dsh-prebuilt': oldUrl },
    }))
    const packageDir = join(fake.profileDir, 'node_modules', 'dsh-prebuilt')
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
      name: 'dsh-prebuilt', version: '1.0.0', dsh: {}, main: 'index.js',
    }))
    writeFileSync(join(packageDir, 'index.js'), 'old-release-bytes')
    const lockBefore = `lockfileVersion: '9.0'\n# exact release source: ${oldUrl}\n`
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), lockBefore)
    fake.tarballs[oldUrl] = {
      name: 'dsh-prebuilt',
      manifest: { name: 'dsh-prebuilt', version: '1.0.0', dsh: {}, main: 'index.js' },
      artifacts: ['index.js'],
      artifactContents: { 'index.js': 'old-release-bytes' },
    }
    fake.npm['dsh-prebuilt'] = {
      latest: '2.0.0',
      versions: {
        '2.0.0': {
          manifest: {
            name: 'dsh-prebuilt', dsh: {}, main: 'index.js',
            peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
          },
          artifacts: ['index.js'],
          artifactContents: { 'index.js': 'incompatible-registry-bytes' },
        },
      },
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '2.0.0' }), { status: 200 })))
    const authorized = {
      ...REGISTRY,
      plugins: REGISTRY.plugins.map(plugin => plugin.name === 'dsh-prebuilt' ? { ...plugin, npm: 'dsh-prebuilt' } : plugin),
    }
    registryModule.loadRegistry.mockImplementation(() => Promise.resolve(authorized))

    const callsBefore = fake.calls.length
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-prebuilt' })
    registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))
    expect(updated.status).toBe(200)
    expect(updated.json.compatibility).toMatchObject({ code: 'soft-incompatible' })
    expect(updated.json.compatibility.rollbackId).toBeUndefined()
    expect(String(updated.json.compatibility.rollbackUnavailable)).toMatch(/immutable content identity.*unavailable/i)
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain('v1.0.0')
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain(' / ')
    expect(fake.calls.slice(callsBefore).some(call => call.includes('--force') && call.includes(oldUrl))).toBe(false)
    expect(installedSpec('dsh-prebuilt')).not.toBe(oldUrl)
    expect(readFileSync(join(packageDir, 'index.js'), 'utf8')).toBe('incompatible-registry-bytes')
    expect((JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version?: string }).version).toBe('2.0.0')
  })

  it('refuses an unauthorized release-archive update that would switch the plugin to a same-named npm package (#768)', async () => {
    // The catalog entry for this repo has npm: null, so nothing vouches that
    // the npm package 'dsh-prebuilt' is the same plugin the user installed
    // from the Release tarball. Updating by name would replace the install
    // wholesale — refuse and keep the installed plugin untouched.
    const oldUrl = 'https://github.com/o/dsh-prebuilt/releases/download/v1.0.0/dsh-prebuilt.tgz'
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-loop': '^1.0.0', 'dsh-prebuilt': oldUrl },
    }))
    const packageDir = join(fake.profileDir, 'node_modules', 'dsh-prebuilt')
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
      name: 'dsh-prebuilt', version: '1.0.0', dsh: {}, main: 'index.js',
    }))
    writeFileSync(join(packageDir, 'index.js'), 'old-release-bytes')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\n# exact release source: ${oldUrl}\n`)
    fake.tarballs[oldUrl] = {
      name: 'dsh-prebuilt',
      manifest: { name: 'dsh-prebuilt', version: '1.0.0', dsh: {}, main: 'index.js' },
      artifacts: ['index.js'],
      artifactContents: { 'index.js': 'old-release-bytes' },
    }
    fake.npm['dsh-prebuilt'] = {
      latest: '2.0.0',
      versions: {
        '2.0.0': {
          manifest: {
            name: 'dsh-prebuilt', dsh: {}, main: 'index.js',
            peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
          },
          artifacts: ['index.js'],
          artifactContents: { 'index.js': 'incompatible-registry-bytes' },
        },
      },
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '2.0.0' }), { status: 200 })))

    const callsBefore = fake.calls.length
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-prebuilt' })

    expect(updated.status).toBe(400)
    expect(String(updated.json.error)).toContain(' / ')
    expect(String(updated.json.error)).toMatch(/uninstall|卸载/)
    expect(fake.calls.length).toBe(callsBefore)
    expect(installedSpec('dsh-prebuilt')).toBe(oldUrl)
    expect(readFileSync(join(packageDir, 'index.js'), 'utf8')).toBe('old-release-bytes')
    expect((JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version?: string }).version).toBe('1.0.0')
  })

  it('does not list an update for an unauthorized release-archive install (#768)', async () => {
    const oldUrl = 'https://github.com/o/dsh-prebuilt/releases/download/v1.0.0/dsh-prebuilt.tgz'
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies['dsh-prebuilt'] = oldUrl
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const packageDir = join(fake.profileDir, 'node_modules', 'dsh-prebuilt')
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
      name: 'dsh-prebuilt', version: '1.0.0', dsh: {}, main: 'index.js',
    }))
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '2.0.0' }), { status: 200 })))

    const page = await bed.dispatch('GET', '/dsh-market/updates')

    expect(page.status).toBe(200)
    expect(page.json.updates['dsh-prebuilt']).toMatchObject({ updateAvailable: false, latest: null })
  })

  it('does not guess an unsupported protocol source into an npm rollback', async () => {
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies['dsh-loop'] = 'patch:dsh-loop@npm%3A1.0.0#./patches/dsh-loop.patch'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = {
      manifest: {
        dsh: {}, main: 'lib/index.js',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
      },
      artifacts: ['lib/index.js'],
    }
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))

    const callsBefore = fake.calls.length
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(updated.status).toBe(200)
    expect(updated.json.compatibility).toMatchObject({ code: 'soft-incompatible' })
    expect(updated.json.compatibility.rollbackId).toBeUndefined()
    expect(String(updated.json.compatibility.rollbackUnavailable)).toMatch(/not a supported exact rollback target/)
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain('v1.0.0')
    expect(String(updated.json.compatibility.rollbackUnavailable)).toContain(' / ')
    expect(fake.calls.slice(callsBefore).flat()).not.toContain('dsh-loop@1.0.0')
  })

  it('flags a cross-layer duplicate loader NAME the install introduced, and offers the same rollback (#230)', async () => {
    // The reported shape: a plugin the user already loads from their own
    // cordis.patch.yml, then installed as a bundle. The loader ids DIFFER
    // (`user-memory-evolve` vs `bundle-memory-evolve`), so the existing
    // duplicate-ID guard has nothing to catch — but the NAME now resolves
    // from two layers and only one wins after a restart.
    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    writeFileSync(
      join(fake.profileDir, 'cordis.patch.yml'),
      '- insert:\n    - id: user-memory-evolve\n      name: memory-evolve\n',
    )
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': {
          manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
          artifacts: ['lib/index.js', 'cordis.patch.yml'],
          artifactContents: {
            'cordis.patch.yml': '- insert:\n    - id: bundle-memory-evolve\n      name: memory-evolve\n',
          },
        },
      },
    }

    // FakeDsh does not reconcile the bundle stack (see the sibling
    // duplicate-id test), so register it up front. The package itself is
    // still absent, so the BEFORE snapshot has no bundle rows to compose —
    // the collision only exists once the install lands the patch file.
    const preManifest = JSON.parse(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
    preManifest.dsh = { profile: { bundles: ['dsh-loop'] } }
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(preManifest))

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    // No duplicate-ID conflict — the ids are distinct, which is exactly why
    // this went unreported before.
    expect(r.json.conflictGroups).toBeUndefined()
    expect(r.json.compatibility).toMatchObject({ code: 'soft-incompatible' })
    expect(r.json.compatibility.shadowedNames).toEqual([
      expect.objectContaining({ name: 'memory-evolve' }),
    ])
    // Two layers, named, so the banner can say which.
    expect(r.json.compatibility.shadowedNames[0].layers.length).toBeGreaterThanOrEqual(2)
    // Nothing here is proven broken — the two rows can legitimately both
    // mount (#913) — so the report is informational: no rollback is armed
    // and no "the previous state was lost" claim is made.
    expect(r.json.compatibility.rollbackId).toBeUndefined()
    expect(r.json.compatibility.rollbackUnavailable).toBeUndefined()
  })

  it('flags a soft host-incompatible install and rolls back the newly added plugin (#195)', async () => {
    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': {
          manifest: {
            dsh: {},
            main: 'lib/index.js',
            peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
          },
          artifacts: ['lib/index.js'],
        },
      },
    }
    const install = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(install.status).toBe(200)
    expect(install.json.compatibility).toMatchObject({ code: 'soft-incompatible' })

    const rollback = await bed.dispatch('POST', '/dsh-market/rollback', { rollbackId: install.json.compatibility.rollbackId })
    expect(rollback.status).toBe(200)
    expect(rollback.json.rolledBack).toBe(true)
    expect(installedSpec('dsh-loop')).toBeUndefined()
    expect(existsSync(join(fake.profileDir, 'node_modules', 'dsh-loop'))).toBe(false)
  })

  it('rolls back an update whose new commit renamed the package, and names the new name (#694)', async () => {
    // Upstream changed package.json's `name` in the target commit. pnpm
    // installs it under the old dependency key and exits 0; DSH Desktop then
    // refuses to compose the profile ("profile package identity is invalid")
    // and the app does not start. The update must not be reported as a
    // success that bricks the next boot.
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const name = '@dsh-external/dsh-visualize'
    fake.repos['github:Nagi-ovo/dsh-visualize'] = {
      name,
      manifest: { name: '@nagi-ovo/dsh-visualize', version: '0.1.2', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name, version: '0.1.1', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    manifest.dependencies = { ...(manifest.dependencies as Record<string, string> ?? {}), [name]: 'github:Nagi-ovo/dsh-visualize' }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', name)
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version: '0.1.1', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {tarball: https://codeload.github.com/Nagi-ovo/dsh-visualize/tar.gz/${OLD}}\n`)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      `001e# service=git-upload-pack\n00000155${NEW} HEAD\0multi_ack\n0000`,
      { status: 200 },
    )))

    const r = await bed.dispatch('POST', '/dsh-market/update', { name })

    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(r.json.renamedTo).toBe('@nagi-ovo/dsh-visualize')
    expect(String(r.json.error)).toContain('@nagi-ovo/dsh-visualize')
    expect(String(r.json.error)).toContain('rolled back')
    // What DSH Desktop checks at the next boot: the directory holds the
    // package it is named for again.
    const restored = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { name?: string, version?: string }
    expect(restored.name).toBe(name)
    expect(restored.version).toBe('0.1.1')
  })

  it('does not blame an update for a name mismatch that was already there (#694)', async () => {
    // An install whose directory already held a differently named package
    // (an npm alias, a legacy install) is not this update's doing; the check
    // only rejects a mismatch the update introduced.
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const name = 'viz-alias'
    fake.repos['github:o/viz'] = {
      name,
      manifest: { name: 'viz-real', version: '2.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    manifest.dependencies = { ...(manifest.dependencies as Record<string, string> ?? {}), [name]: 'github:o/viz' }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', name)
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'viz-real', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {tarball: https://codeload.github.com/o/viz/tar.gz/${OLD}}\n`)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      `001e# service=git-upload-pack\n00000155${NEW} HEAD\0multi_ack\n0000`,
      { status: 200 },
    )))

    const r = await bed.dispatch('POST', '/dsh-market/update', { name })

    expect(r.json.renamedTo).toBeUndefined()
    expect(String(r.json.error ?? '')).not.toContain('renamed upstream')
  })

  it('rolls a github update back to the captured commit (#195)', async () => {
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

    fake.repos['github:owner/dsh-loop'] = {
      name: 'dsh-loop',
      manifest: { dsh: {}, main: 'lib/index.js', peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' } },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'dsh-loop', version: '0.0.1', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }

    const manifest = JSON.parse(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
    // The durable spec itself is authoritative even when the lockfile has
    // been removed or is stale. Update detection already understands this
    // spelling; rollback must capture the same old commit from it.
    manifest.dependencies = { 'dsh-loop': `github:owner/dsh-loop#${OLD}` }
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-loop')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-loop', version: '0.0.1', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')

    // Exercise the China path: the update target itself is already pinned
    // after HEAD is resolved through the mirror. Rollback must replace that
    // pin, not append a second `#` to it (#385).
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      `001e# service=git-upload-pack\n00000155${NEW} HEAD\0multi_ack\n003f${NEW} refs/heads/main\n0000`,
      { status: 200 },
    )))
    bed.dispose()
    bed = createTestbed({ region: 'china' })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.compatibility).toMatchObject({ code: 'soft-incompatible' })
    expect(r.json.compatibility.risks[0]).toMatchObject({ direction: 'belowMin' })

    const rollback = await bed.dispatch('POST', '/dsh-market/rollback', { rollbackId: r.json.compatibility.rollbackId })
    expect(rollback.status).toBe(200)
    expect(rollback.json.rolledBack).toBe(true)
    expect(installedSpec('dsh-loop')).toBe(`github:owner/dsh-loop#${OLD}`)
    expect(fake.calls.some(call => call.includes(`github:owner/dsh-loop#${NEW}`))).toBe(true)
    expect(fake.calls.some(call => call.includes(`github:owner/dsh-loop#${OLD}`) && call.includes('--force'))).toBe(true)
    expect(fake.calls.flat().some(arg => arg.includes(`#${NEW}#${OLD}`))).toBe(false)
    const restored = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as Record<string, unknown>
    expect(restored.peerDependencies).toBeUndefined()
    const repairedLock = readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')
    expect(repairedLock).toContain(OLD)
    expect(repairedLock).not.toContain(NEW)
  })

  it('rolls a floating github: shorthand back to the commit its lockfile already records (#851)', async () => {
    // The report: a plugin installed as `github:owner/repo` with no `#commit`
    // cannot be rolled back, because the commit is read from a `type: git`
    // resolution whose remote pnpm spells `git@github.com:owner/repo.git`, and
    // the reader keyed the spec side and the lockfile side with two different
    // normalizations that agreed on neither shape. The market answered "cannot
    // confirm the GitHub commit before the update" over a lockfile stating it
    // in the same block it was reading.
    //
    // #195 above pins the same rollback for a spec that carries the commit
    // itself; this is the floating spelling, where the lockfile is the only
    // witness — and the one the reporter measured returning null for all four
    // ways of writing the spec.
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

    fake.repos['github:owner/dsh-loop'] = {
      name: 'dsh-loop',
      manifest: { dsh: {}, main: 'lib/index.js', peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' } },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'dsh-loop', version: '0.0.1', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }

    const manifest = JSON.parse(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
    // Floating: no `#commit`, which is the whole of the report.
    manifest.dependencies = { 'dsh-loop': 'github:owner/dsh-loop' }
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-loop')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-loop', version: '0.0.1', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    // The lockfile pnpm actually writes for a `github:` install: a `type: git`
    // resolution whose `repo:` is the SCP form, with no archive tarball for
    // `readLockCommits` to have keyed anything by.
    writeFileSync(
      join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {commit: ${OLD}, repo: git@github.com:owner/dsh-loop.git, type: git}\n`,
    )

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      `001e# service=git-upload-pack\n00000155${NEW} HEAD\0multi_ack\n003f${NEW} refs/heads/main\n0000`,
      { status: 200 },
    )))
    bed.dispose()
    bed = createTestbed({ region: 'china' })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(200)
    // The commit is in the lockfile, so the rollback exists. This is the
    // assertion #851 is about: before the fix this was undefined, with
    // `rollbackUnavailable` explaining that the previous commit could not be
    // confirmed.
    expect(typeof r.json.compatibility?.rollbackId, 'the lockfile already records the commit').toBe('string')
    expect(r.json.compatibility?.rollbackUnavailable).toBeUndefined()

    const rollback = await bed.dispatch('POST', '/dsh-market/rollback', { rollbackId: r.json.compatibility.rollbackId })
    expect(rollback.status).toBe(200)
    expect(rollback.json.rolledBack).toBe(true)
    // The declaration is floating again, pinned only for the rollback add.
    expect(installedSpec('dsh-loop')).toBe('github:owner/dsh-loop')
    expect(fake.calls.some(call => call.includes(`github:owner/dsh-loop#${OLD}`) && call.includes('--force'))).toBe(true)
  })

  it('never offers or performs a downgrade when the latest dist-tag is older (#64 by @ZeroOrigin64)', async () => {
    // A package whose `latest` tag was left on its first release while newer
    // prereleases shipped: latest 0.0.1 is BELOW the installed 1.0.0.
    advanceNpmLatest('0.0.1')
    const specBefore = installedSpec('dsh-loop')
    const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(updates.json.updates['dsh-loop']).toMatchObject({ kind: 'npm', current: '1.0.0', latest: '0.0.1', updateAvailable: false })
    // Even called directly, the route refuses rather than rewriting the pin to `@latest`.
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(400)
    expect(String(r.json.error)).toContain('0.0.1')
    expect(installedSpec('dsh-loop')).toBe(specBefore)
    expect(fake.calls.some(c => c.includes('dsh-loop@latest'))).toBe(false)
  })

  it('surfaces the silent fresh-release hold as an actionable error, and force applies it (#22)', async () => {
    advanceNpmLatest('1.2.0') // published 1h ago — inside the safety window
    fake.staleUpdates = true // pnpm keeps 1.0.0 and exits 0
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(r.json.stale).toBe(true)
    // Evidence-backed diagnosis (#45): the release really is young.
    expect(r.json.staleReason).toBe('release-age')
    expect(String(r.json.error)).toMatch(/立即更新|Update now/)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')

    // The user clicks 「立即更新」: force bypasses the wait for THIS command only.
    fake.staleUpdates = false
    const forced = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', force: true })
    expect(forced.status).toBe(200)
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    const lastAdd = fake.calls[fake.calls.length - 1]
    expect(lastAdd).toContain('--config.minimum-release-age=0')
  })

  it('restores the previous build when an update fails after pnpm wrote new files (#65 follow-up)', async () => {
    advanceNpmLatest('1.2.0')
    fake.failAfterWriteStderrOnce = '[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/some-ghost-dep: Not Found - 404'
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(502)
    // pnpm had already bumped the spec and replaced the package files before
    // failing. A rollback is only complete when both return to the previous
    // build; otherwise the rejected release still runs after restart.
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
    expect(fake.calls.some(call => call.includes('dsh-loop@1.0.0'))).toBe(true)
    expect(String(r.json.stderr)).toContain('some-ghost-dep')
  })

  it('keeps the new update when the host boot then hits EADDRINUSE (#975)', async () => {
    advanceNpmLatest('1.2.0')
    fake.failAfterWriteStderrOnce = [
      'webserver (required) listen EADDRINUSE: address already in use 127.0.0.1:3080',
      'Plugins waiting for services: client-hmr',
      'Full diagnostics: C:\\Users\\u\\.dsh\\logs\\startup-2026-10-22T05-05-40.541Z-37a0b6ec-b8f2-4699-82ce-c53428afc403.log',
    ].join('\n')
    const callsBefore = fake.calls.length
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.2.0')
    expect(fake.calls.slice(callsBefore).some(call => call.includes('dsh-loop@1.0.0'))).toBe(false)
  })

  it('keeps a github: commit-only update when the host boot then hits EADDRINUSE (#975)', async () => {
    // Floating github: often leaves a codeload lock and the same package.json
    // version. The collision skip has to see that commit change, or it rolls
    // the new build back the way #975 did for npm.
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    fake.repos['github:owner/dsh-loop'] = {
      name: 'dsh-loop',
      manifest: { name: 'dsh-loop', version: '1.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'dsh-loop', version: '1.0.0', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-loop': 'github:owner/dsh-loop' } }))
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-loop')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-loop', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), 'old-git-build')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {tarball: https://codeload.github.com/owner/dsh-loop/tar.gz/${OLD}}\n`)
    fake.failAfterWriteStderrOnce = [
      'webserver (required) listen EADDRINUSE: address already in use 127.0.0.1:3080',
      'Plugins waiting for services: client-hmr',
      'Full diagnostics: C:\\Users\\u\\.dsh\\logs\\startup-2026-10-22T05-05-40.541Z-37a0b6ec-b8f2-4699-82ce-c53428afc403.log',
    ].join('\n')

    const callsBefore = fake.calls.length
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(installedSpec('dsh-loop')).toBe('github:owner/dsh-loop')
    expect(readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')).toContain(NEW)
    expect(fake.calls.slice(callsBefore).some(call => call.includes(`github:owner/dsh-loop#${OLD}`))).toBe(false)
  })

  it('restores prior bytes even when the failed update did not change the manifest range', async () => {
    advanceNpmLatest('1.2.0')
    fake.preserveManifestOnNextAdd = true
    fake.failAfterWriteStderrOnce = 'ELIFECYCLE: postinstall failed after replacing the package directory'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
    expect(fake.calls.some(call => call.includes('dsh-loop@1.0.0'))).toBe(true)
  })

  it('forces exact rematerialization when rejected bytes still claim the old version and lock', async () => {
    advanceNpmLatest('1.2.0')
    const entry = join(fake.profileDir, 'node_modules', 'dsh-loop', 'lib', 'index.js')
    fake.npm['dsh-loop'].versions['1.0.0'].artifactContents = { 'lib/index.js': 'verified-old-bytes' }
    writeFileSync(entry, 'verified-old-bytes')
    // The attempted update resolves back to 1.0.0 but corrupts its directory
    // before failing. Manifest, installed version, and lock now all still say
    // 1.0.0, so pnpm's ordinary exact add is a no-op; only --force repairs it.
    fake.resolvedNpmVersionOnce = '1.0.0'
    fake.artifactContentsOnNextAdd = { 'lib/index.js': 'corrupted-rejected-bytes' }
    fake.failAfterWriteStderrOnce = 'ELIFECYCLE: failed after replacing same-version bytes'

    const callsBefore = fake.calls.length
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(readFileSync(entry, 'utf8')).toBe('verified-old-bytes')
    const rollbackAdds = fake.calls.slice(callsBefore).filter(call => call[0] === 'add')
    expect(rollbackAdds.at(-1)).toEqual([
      'add', '--force', '--config.minimum-release-age=0', 'dsh-loop@1.0.0',
    ])
  })

  it('reports a failed byte rollback without claiming the previous build was restored', async () => {
    advanceNpmLatest('1.2.0')
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies['dsh-loop'] = '~1.0.0'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), npmLockFixture('dsh-loop', '~1.0.0', '1.0.0'))
    fake.failAfterWriteStderrOnce = 'ELIFECYCLE: update build failed after writing files'
    fake.failAddTargetOnce = { target: 'dsh-loop@1.0.0', stderr: 'ELIFECYCLE: rollback build failed' }

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(String(r.json.error)).toMatch(/未能验证|could not be verified/)
    expect(String(r.json.error)).not.toMatch(/已自动回滚并恢复原版本文件|previous build was restored/)
    // The failed recovery command rewrites the manifest before exiting. The
    // route's finally block must still put the user's exact durable spelling
    // back, even though it cannot claim the recovery was verified.
    expect(installedSpec('dsh-loop')).toBe('~1.0.0')
    const installed = JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
  })

  it('restores the captured commit of a non-GitHub git remote after an update command fails post-write (#632)', async () => {
    // Same failure as the GitHub case below, for a self-hosted remote: the
    // identity is pnpm's git resolution in the lock, and the exact rollback
    // target is the remote as spelled, pinned to that commit.
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const gitea = 'git+https://gitea.example.com/me/themer.git'
    fake.repos[gitea] = {
      name: 'themer',
      manifest: { name: 'themer', version: '2.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'themer', version: '1.0.0', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), themer: gitea }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'themer')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'themer', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), 'old-git-build')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {commit: ${OLD}, repo: https://gitea.example.com/me/themer.git, type: git}\n`)
    fake.failAfterWriteStderrOnce = 'ELIFECYCLE: git update failed after replacing files'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'themer' })

    expect(r.status).toBe(502)
    expect(r.json.error, 'the rollback must be verified, not just attempted').toBeUndefined()
    expect(String(r.json.stderr)).toContain('git update failed')
    expect(installedSpec('themer')).toBe(gitea)
    expect(fake.calls.some(call => call.includes(`${gitea}#${OLD}`))).toBe(true)
    expect(fake.calls.flat().some(arg => arg.includes('github:'))).toBe(false)
    const lockfile = readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')
    expect(lockfile).toContain(OLD)
    expect(lockfile).not.toContain(NEW)
    const installed = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
    expect(existsSync(join(pkgDir, 'lib', 'index.js'))).toBe(true)
  })

  it('re-adds the captured commit of a non-GitHub git remote when the update command fails outright (#632)', async () => {
    // Reachable today: pnpm exits non-zero before touching the files, and
    // the recovery used to stop at the manifest because the remote was not
    // GitHub, telling the user the previous commit could not be verified.
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const gitea = 'https://gitee.com/iJetLi/deepseek-harness-codearts.git'
    fake.repos[`git+${gitea}`] = {
      name: 'codearts',
      manifest: { name: 'codearts', version: '2.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'codearts', version: '1.0.0', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), codearts: `git+${gitea}` }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'codearts')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'codearts', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {commit: ${OLD}, repo: ${gitea}, type: git}\n`)
    fake.failNextAddStderrOnce = 'ERR_PNPM_GIT_FETCH  fatal: unable to access the remote'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'codearts' })

    expect(r.status).toBe(502)
    expect(r.json.error, 'the rollback must be verified, not just attempted').toBeUndefined()
    expect(String(r.json.stderr)).toContain('unable to access')
    expect(JSON.stringify(r.json)).not.toMatch(/GitHub 提交|GitHub commit/)
    expect(fake.calls.some(call => call.includes(`git+${gitea}#${OLD}`))).toBe(true)
    expect(installedSpec('codearts')).toBe(`git+${gitea}`)
    expect(readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')).toContain(OLD)
  })

  it('keeps the git network/proxy failure visible ahead of the rollback-unavailable warning (#1090)', async () => {
    // Floating github: dependency installed outside pnpm-lock.yaml, so
    // beforeCommit is null and automatic rollback is unavailable. When git
    // fails because a local proxy is down, the update error must state that
    // network/proxy cause first instead of burying it behind the rollback note.
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), 'dsh-feiyu-mood': 'github:Yuuyuko-uu/dsh-feiyu-mood' }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-feiyu-mood')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-feiyu-mood', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
    fake.failNextAddStderrOnce = JSON.stringify({
      code: 'operation-error',
      diagnostic: "fatal: unable to access 'https://github.com/Yuuyuko-uu/dsh-feiyu-mood/': Failed to connect to github.com:443 over proxy 127.0.0.1 after 0 ms: Could not connect to server\n",
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-feiyu-mood' })

    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    const error = String(r.json.error ?? '')
    const lines = error.split('\n')
    expect(lines.length).toBe(2)
    // Line 1: the actual git proxy/network failure.
    const zh = localizeBilingual(error, 'zh').split('\n')
    const en = localizeBilingual(error, 'en').split('\n')
    expect(zh[0]).toMatch(/代理.*127\.0\.0\.1/)
    expect(zh[0]).toContain('github.com')
    expect(zh[0]).not.toMatch(/proxy 127\.0\.0\.1/i)
    expect(en[0]).toMatch(/proxy 127\.0\.0\.1/i)
    expect(en[0]).toContain('github.com')
    expect(en[0]).not.toContain('代理')
    // Line 2: the separate rollback-not-verified note, localized cleanly per language.
    expect(zh[1]).toContain('未能确认更新前的 GitHub 提交')
    expect(zh[1]).not.toContain('The previous GitHub commit')
    expect(en[1]).toContain('The previous GitHub commit could not be verified')
    expect(en[1]).not.toContain('未能确认更新前的 GitHub 提交')
  })

  it('reports a non-GitHub git update whose remote did not move as stale, like a GitHub one (#632)', async () => {
    const OLD = 'a'.repeat(40)
    const gitea = 'git+https://gitea.example.com/me/themer.git'
    fake.repos[gitea] = {
      name: 'themer',
      manifest: { name: 'themer', version: '1.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: OLD, // the remote re-resolves to the commit already installed
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), themer: gitea }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'themer')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'themer', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {commit: ${OLD}, repo: https://gitea.example.com/me/themer.git, type: git}\n`)

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'themer' })

    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(r.json.stale).toBe(true)
    expect(installedSpec('themer')).toBe(gitea)
  })

  it('verifies the rollback of a github.com git URL, whose lock entry is a codeload tarball (#632)', async () => {
    // `git+https://github.com/o/r.git` has no GitHub repo key (repoOfTarget
    // knows shortcuts and codeload only), so it takes the generic path — but
    // pnpm records it as a codeload tarball, not a `type: git` resolution.
    // Reading only the git shape reported a rollback that really happened as
    // "could not be verified".
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const remote = 'git+https://github.com/me/themer.git'
    // The update rewrites this remote to the market's canonical github:
    // spelling (gitUpdateTarget), so the fake has to serve both keys.
    fake.repos['github:me/themer'] = {
      name: 'themer',
      manifest: { name: 'themer', version: '2.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'themer', version: '1.0.0', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.repos[remote] = {
      name: 'themer',
      manifest: { name: 'themer', version: '2.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'themer', version: '1.0.0', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), themer: `${remote}#${OLD}` }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'themer')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'themer', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), 'old-github-build')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {tarball: https://codeload.github.com/me/themer/tar.gz/${OLD}}\n`)
    fake.failAfterWriteStderrOnce = 'ELIFECYCLE: git update failed after replacing files'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'themer' })

    expect(r.status).toBe(502)
    expect(r.json.error, 'the rollback must be verified, not just attempted').toBeUndefined()
    const installed = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
    expect(readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')).toContain(OLD)
  })

  it('updates and verifies the rollback of a gitlab: install, whose lock entry is an archive tarball (#637)', async () => {
    // pnpm writes `gitlab:owner/repo` into the manifest itself, and records
    // the commit only inside the archive tarball URL — no `type: git` entry,
    // no codeload. Before this the spec read as an npm name, so the update
    // installed whatever registry package shares the name; now it is a git
    // source, the update target is the same shorthand, and the rollback has
    // to read the identity back out of that URL.
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const spec = 'gitlab:me/themer'
    const served = {
      name: 'themer',
      manifest: { name: 'themer', version: '2.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'themer', version: '1.0.0', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.repos[spec] = served
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), themer: spec }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'themer')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'themer', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), 'old-gitlab-build')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {gitHosted: true, tarball: https://gitlab.com/me/themer/-/archive/${OLD}/themer-${OLD}.tar.gz}\n`)
    fake.failAfterWriteStderrOnce = 'ELIFECYCLE: git update failed after replacing files'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'themer' })

    expect(r.status).toBe(502)
    expect(r.json.error, 'the rollback must be verified, not just attempted').toBeUndefined()
    // A floating git spec re-resolves in place, and the route only takes that
    // branch when the update target is byte-identical to the manifest spec —
    // so this asserts the shorthand was passed back through rather than
    // rewritten to `git+https://gitlab.com/me/themer.git`.
    expect(fake.calls.some(call => call[0] === 'update' && call.includes('themer'))).toBe(true)
    expect(fake.calls.some(call => call.some(arg => arg.includes('git+https://gitlab.com')))).toBe(false)
    expect(fake.calls.some(call => call.includes(`${spec}#${OLD}`)), 'rollback pins the shorthand at the captured commit').toBe(true)
    // The pin is how the exact commit is re-added; the manifest is restored
    // to the spelling it had, so the plugin keeps floating on the shorthand.
    expect(installedSpec('themer')).toBe(spec)
    const installed = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
    expect(readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')).toContain(OLD)
  })

  it('does not offer a rollback a non-GitHub monorepo subpath cannot express (#632)', async () => {
    // The host's target grammar has no `&`, so a commit and a `path:`
    // selector cannot be combined — the same limit the github: subpath case
    // has, now reached by a self-hosted remote.
    const remote = 'git+https://gitea.example.com/me/mono.git'
    const spec = `${remote}#main&path:/packages/plug-a`
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    const served = {
      name: 'plug-a',
      manifest: { dsh: {}, main: 'index.js', peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' } },
      artifacts: ['index.js'],
    }
    fake.repos[spec] = served
    fake.repos[`${remote}#main`] = served
    fake.repos[remote] = served
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), 'plug-a': spec }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    mkdirSync(join(fake.profileDir, 'node_modules', 'plug-a'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'plug-a', 'package.json'), JSON.stringify({ name: 'plug-a', version: '1.0.0', dsh: {}, main: 'index.js' }))
    writeFileSync(join(fake.profileDir, 'node_modules', 'plug-a', 'index.js'), '')

    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'plug-a' })

    expect(updated.status).toBe(200)
    expect(updated.json.compatibility).toMatchObject({
      code: 'soft-incompatible',
      rollbackUnavailable: expect.stringMatching(/子目录.*不可用|subpath.*unavailable/is),
    })
    expect(String(updated.json.compatibility.rollbackUnavailable)).not.toContain('GitHub')
    expect(updated.json.compatibility.rollbackId).toBeUndefined()
  })

  it('names git, not GitHub, when a non-GitHub remote has no verified previous commit (#632)', async () => {
    const NEW = 'b'.repeat(40)
    const gitea = 'git+https://gitea.example.com/me/plug-b.git'
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    fake.repos[gitea] = {
      name: 'plug-b',
      manifest: { dsh: {}, main: 'index.js', peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' } },
      artifacts: ['index.js'],
      lockCommit: NEW,
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), 'plug-b': gitea }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    mkdirSync(join(fake.profileDir, 'node_modules', 'plug-b'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'plug-b', 'package.json'), JSON.stringify({ name: 'plug-b', version: '1.0.0', dsh: {}, main: 'index.js' }))
    writeFileSync(join(fake.profileDir, 'node_modules', 'plug-b', 'index.js'), '')
    // No git resolution for this remote in the lock: nothing to roll back to.
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')

    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'plug-b' })

    expect(updated.status).toBe(200)
    expect(updated.json.compatibility).toMatchObject({
      code: 'soft-incompatible',
      rollbackUnavailable: expect.stringMatching(/previous git commit could not be verified/),
    })
    expect(String(updated.json.compatibility.rollbackUnavailable)).not.toContain('GitHub')
    expect(updated.json.compatibility.rollbackId).toBeUndefined()
  })

  it('restores the captured GitHub commit after an update command fails post-write', async () => {
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    fake.repos['github:owner/dsh-loop'] = {
      name: 'dsh-loop',
      manifest: { name: 'dsh-loop', version: '2.0.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
      byCommit: {
        [OLD]: { manifest: { name: 'dsh-loop', version: '1.0.0', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { 'dsh-loop': 'github:owner/dsh-loop' }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-loop')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-loop', version: '1.0.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), `lockfileVersion: 9\n  resolution: {tarball: https://codeload.github.com/owner/dsh-loop/tar.gz/${OLD}}\n`)
    fake.failAfterWriteStderrOnce = 'ELIFECYCLE: git update failed after replacing files'

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(502)
    expect(r.json.error).toBeUndefined()
    expect(String(r.json.stderr)).toContain('git update failed')
    expect(installedSpec('dsh-loop')).toBe('github:owner/dsh-loop')
    expect(fake.calls.some(call => call.includes(`github:owner/dsh-loop#${OLD}`))).toBe(true)
    const lockfile = readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')
    expect(lockfile).toContain(OLD)
    expect(lockfile).not.toContain(NEW)
    const installed = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version?: string }
    expect(installed.version).toBe('1.0.0')
  })

  it('does not launch recovery when Desktop rejects the update as busy', async () => {
    advanceNpmLatest('1.2.0')
    bed.dispose()
    const runPlugin = vi.fn(() => Promise.resolve({
      exitCode: 127,
      timedOut: false,
      stdout: '',
      stderr: 'another desktop pnpm operation is already running',
      cancelled: false,
      busy: true,
    }))
    bed = createTestbed({}, {
      runPlugin,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ ok: false, busy: true })
    expect(runPlugin.mock.calls).toEqual([
      ['web', ['add', 'dsh-loop@1.2.0']],
      ['web', ['store', 'path']],
    ])
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('does not launch automatic recovery for a user-cancelled update', async () => {
    advanceNpmLatest('1.2.0')
    fake.cancelNext = true
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ ok: false, cancelled: true })
    expect(fake.calls.slice(callsBefore)).toHaveLength(1)
    expect(fake.calls.slice(callsBefore).flat()).not.toContain('dsh-loop@1.0.0')
  })

  it('surfaces blocked build scripts during an update so the approve banner can retry it (#69)', async () => {
    advanceNpmLatest('1.2.0')
    // A leftover invalid allowBuilds entry (pnpm's placeholder bug, #56)
    // makes the update's `add` re-evaluate a git-hosted dep and hard-fail.
    fake.failNextAddStderrOnce = '[ERR_PNPM_IGNORED_BUILDS]\nIgnored build scripts: dsh-github-intelligence@https://codeload.github.com/zoahdev/dsh-github-intelligence/tar.gz/abc123.'
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    // The blocked package (bare name), so the client shows approve-and-retry.
    expect(r.json.ignoredBuilds).toEqual(['dsh-github-intelligence'])
    // The bilingual classification is appended to the raw stack.
    expect(String(r.json.stderr)).toContain('允许构建脚本并重试')
  })

  it('does NOT blame the safety wait when the target release is old — honest unknown-cause message (#45)', async () => {
    advanceNpmLatest('1.2.0', 27) // published 27h ago — OUTSIDE the ~24h window
    fake.staleUpdates = true // version still did not move
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(r.status).toBe(502)
    expect(r.json.stale).toBe(true)
    expect(r.json.staleReason).toBe('unknown')
    // No unfounded "just released, wait a day" story…
    expect(String(r.json.error)).not.toMatch(/刚发布|just released/)
    // …but still an actionable next step (retry usually resolves it).
    expect(String(r.json.error)).toMatch(/立即更新|Update now/)
  })
})

describe('theme flow', () => {
  beforeEach(async () => {
    for (const name of ['theme-a', 'theme-b']) {
      fake.repos[`github:o/${name}`] = { name, manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
      await bed.dispatch('POST', '/dsh-market/install', { url: `https://github.com/o/${name}` })
    }
  })

  it('installs auto-activate and use-skin keeps themes mutually exclusive', async () => {
    // Installing theme-b (the later one) deactivated theme-a.
    expect(hot.mounts).toEqual(['theme-b'])
    expect(hot.disabled.has('theme-a')).toBe(true)
    // Switch back to theme-a via the UI.
    const r = await bed.dispatch('POST', '/dsh-market/use-skin', { name: 'theme-a' })
    expect(r.status).toBe(200)
    expect(hot.mounts).toEqual(['theme-a'])
    expect(hot.disabled.has('theme-b')).toBe(true)
    expect(hot.disabled.has('theme-a')).toBe(false)
  })

  it('puts the previous theme back when the new one cannot start (#582)', async () => {
    // theme-b is live from the setup above, and switching stops it first —
    // themes are mutually exclusive by construction. So a switch whose new
    // theme fails to mount used to leave the user with NO theme at all: the
    // old one stopped, the new one never started, and the Themes tab listed
    // the plugin as enabled while the interface had lost its skin. The
    // reported assertion for this was simply "the previous theme's fiber is
    // undefined".
    expect(hot.mounts).toEqual(['theme-b'])
    hot.failNext = true
    const failed = await bed.dispatch('POST', '/dsh-market/use-skin', { name: 'theme-a' })
    expect(failed.status).toBe(502)
    expect(failed.json.ok).toBe(false)
    // The theme that was live is live again…
    expect(hot.mounts).toEqual(['theme-b'])
    // …and the disable flag follows what actually came back: theme-b is not
    // disabled (it is the active one), theme-a is not either (it never
    // started, so the next attempt must be allowed to try it again).
    expect(hot.disabled.has('theme-b')).toBe(false)
    expect(hot.disabled.has('theme-a')).toBe(false)

    // The chatty path works once the host can mount again.
    const ok = await bed.dispatch('POST', '/dsh-market/use-skin', { name: 'theme-a' })
    expect(ok.status).toBe(200)
    expect(hot.mounts).toEqual(['theme-a'])
    expect(hot.disabled.has('theme-b')).toBe(true)
  })

  it('rejects use-skin for non-theme or uninstalled packages', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/use-skin', { name: 'dsh-loop' })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/use-skin', { name: 'ghost' })).status).toBe(400)
  })

  it('accepts use-skin for a scoped theme the catalog lists under a bare display name (#1433)', async () => {
    const scoped = {
      name: 'scoped-theme', owner: 'o', url: 'https://github.com/o/scoped-theme',
      category: 'theme', npm: '@o/scoped-theme', description: {}, install: '', added: '',
    }
    registryModule.loadRegistry.mockImplementation(() => Promise.resolve({ ...REGISTRY, plugins: [...REGISTRY.plugins, scoped] }))
    try {
      fake.npm['@o/scoped-theme'] = {
        latest: '1.0.0',
        versions: { '1.0.0': { manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] } },
      }
      const added = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/scoped-theme' })
      expect(added.status).toBe(200)
      // The profile key is the npm package name, which is what the client sends.
      expect(installedSpec('@o/scoped-theme')).toBe('^1.0.0')
      const r = await bed.dispatch('POST', '/dsh-market/use-skin', { name: '@o/scoped-theme' })
      expect(r.status).toBe(200)
      expect(hot.mounts).toEqual(['@o/scoped-theme'])
    } finally {
      registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))
    }
  })
})

describe('local-dev restore flow', () => {
  function linkedArchiveFixture(profileDirectory = fake.profileDir, specType: 'link' | 'file' = 'link') {
    const name = 'dsh-prebuilt'
    const release = 'https://github.com/o/dsh-prebuilt/releases/download/v1.0.0/dsh-prebuilt.tgz'
    const checkout = join(profileDirectory, '..', `${basename(profileDirectory)}-prebuilt-checkout`)
    const nodeModules = join(profileDirectory, 'node_modules')
    const link = join(nodeModules, name)
    const manifest = join(profileDirectory, 'package.json')
    const lockfile = join(profileDirectory, 'pnpm-lock.yaml')
    const previousLock = "lockfileVersion: '9.0'\nimporters: {}\n"
    const localSpec = `${specType}:${checkout}`
    const original = { name, version: '0.9.0', main: 'index.js', dsh: {}, repository: 'https://github.com/o/dsh-prebuilt' }
    mkdirSync(checkout, { recursive: true })
    mkdirSync(nodeModules, { recursive: true })
    writeFileSync(join(checkout, 'package.json'), JSON.stringify(original))
    writeFileSync(join(checkout, 'index.js'), 'local edits')
    symlinkSync(checkout, link, process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(manifest, JSON.stringify({ dependencies: { [name]: localSpec } }))
    writeFileSync(lockfile, previousLock)
    fake.tarballs[release] = {
      name,
      manifest: { name, version: '1.0.0', main: 'index.js', dsh: {} },
      artifacts: ['index.js'],
    }
    return { name, release, checkout, link, manifest, lockfile, previousLock, localSpec, original }
  }

  function useCheckoutRunner(runPlugin: PluginRunner, profileDirectory?: string) {
    bed.dispose()
    bed = createTestbed({ profileDirectory }, {
      runPlugin: (profile, args) => args[0] === 'store' ? runDshPlugin(profile, args) : runPlugin(profile, args),
      acceptsMarketPnpmFlags: false,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })
  }

  it('disconnects the profile junction before switching a linked checkout to a release archive', async () => {
    const { name, release, checkout, link, original } = linkedArchiveFixture()
    const junctionsAtAdd: boolean[] = []
    useCheckoutRunner(async (profile, args) => {
      if (args[0] === 'add' && args.includes(release)) {
        const linked = lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() === true
        junctionsAtAdd.push(linked)
        if (linked) {
          // Record the unsafe node before the test double can reach the checkout.
          return { exitCode: 1, timedOut: false, stdout: '', stderr: 'linked checkout reached the package manager', cancelled: false }
        }
      }
      return await runDshPlugin(profile, args)
    })

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(junctionsAtAdd).toEqual([false])
    expect(result.status, String(result.json.error ?? '')).toBe(200)
    expect(lstatSync(link).isSymbolicLink()).toBe(false)
    expect(JSON.parse(readFileSync(join(link, 'package.json'), 'utf8')).version).toBe('1.0.0')
    expect(readFileSync(join(checkout, 'index.js'), 'utf8')).toBe('local edits')
    expect(JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'))).toEqual(original)
  })

  it('disconnects a junction recreated before pnpm retries a locked profile file', async () => {
    const { name, release, checkout, link } = linkedArchiveFixture()
    const calls = vi.fn<PluginRunner>()
      .mockImplementationOnce(async () => {
        expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
        symlinkSync(checkout, link, process.platform === 'win32' ? 'junction' : 'dir')
        return {
          exitCode: 1, timedOut: false, stdout: '', cancelled: false,
          stderr: "EPERM: operation not permitted, rename 'C:\\p\\desktop\\pnpm-lock.yaml.3015012533' -> 'C:\\p\\desktop\\pnpm-lock.yaml'",
        }
      })
      .mockImplementationOnce(async (profile, args) => {
        expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
        return runDshPlugin(profile, args)
      })
    useCheckoutRunner(calls)

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(result.status, String(result.json.error ?? '')).toBe(200)
    expect(calls.mock.calls.map(([, args]) => args)).toEqual([['add', release], ['add', release]])
    expect(lstatSync(link).isDirectory()).toBe(true)
    expect(readFileSync(join(checkout, 'index.js'), 'utf8')).toBe('local edits')
  })

  it.each([
    ['pre-install refusal', { wroteNothing: true, cancelled: false }],
    ['cancelled install', { cancelled: true }],
  ])('reconnects the checkout after a %s', async (_label, outcome) => {
    const { name, checkout, link, localSpec } = linkedArchiveFixture()
    const calls = vi.fn(async (): Promise<InstallResult> => {
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      return { exitCode: 1, timedOut: false, stdout: '', stderr: 'fixture refusal', ...outcome }
    })
    useCheckoutRunner(calls)

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(result.status).toBe(outcome.cancelled ? 200 : 502)
    if (outcome.cancelled) expect(result.json.cancelled).toBe(true)
    expect(calls).toHaveBeenCalledOnce()
    expect(installedSpec(name)).toBe(localSpec)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe(checkout)
    expect(readFileSync(join(checkout, 'index.js'), 'utf8')).toBe('local edits')
  })

  it.each([false, true])('reconnects a partially replaced checkout when the original manifest is retained: %s', async (retainManifest) => {
    const { name, release, checkout, link, localSpec, manifest, lockfile, previousLock } = linkedArchiveFixture()
    const calls = vi.fn(async (profile: string, args: string[]): Promise<InstallResult> => {
      expect(args).toEqual(['add', release])
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      const landed = await runDshPlugin(profile, args)
      expect(landed.exitCode).toBe(0)
      expect(lstatSync(link).isDirectory()).toBe(true)
      writeFileSync(lockfile, JSON.stringify({
        lockfileVersion: '9.0',
        importers: { '.': { dependencies: { [name]: { specifier: release, version: release } } } },
      }))
      if (retainManifest) writeFileSync(manifest, JSON.stringify({ dependencies: { [name]: localSpec } }))
      return { ...landed, exitCode: 1, stderr: 'fixture application failure after pnpm wrote the archive' }
    })
    useCheckoutRunner(calls)

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(result.status, String(result.json.error ?? '')).toBe(502)
    expect(result.json.error ?? '').not.toContain('could not be restored')
    expect(calls).toHaveBeenCalledOnce()
    expect(installedSpec(name)).toBe(localSpec)
    expect(readlinkSync(link)).toBe(checkout)
    expect(readFileSync(lockfile, 'utf8')).toBe(previousLock)
    expect(readFileSync(join(checkout, 'index.js'), 'utf8')).toBe('local edits')
  })

  it('reports a partial cancellation when an occupied slot cannot be proven to belong to the switch', async () => {
    const { name, checkout, link, localSpec, lockfile, previousLock } = linkedArchiveFixture()
    useCheckoutRunner(async () => {
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      mkdirSync(link)
      writeFileSync(join(link, 'marker'), 'independent profile contents')
      return { exitCode: 1, timedOut: false, stdout: '', stderr: '', cancelled: true }
    })

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(result.status).toBe(200)
    expect(result.json).toMatchObject({ cancelled: true, partial: true, changed: [name] })
    expect(result.json.error).toContain('another entry occupies the profile package path')
    expect(installedSpec(name)).toBe(localSpec)
    expect(readFileSync(lockfile, 'utf8')).toBe(previousLock)
    expect(readFileSync(join(link, 'marker'), 'utf8')).toBe('independent profile contents')
    expect(readFileSync(join(checkout, 'index.js'), 'utf8')).toBe('local edits')
  })

  it.each([false, true])('recovers a saved checkout at startup only while the same source is declared: %s', async (changed) => {
    const { name, checkout, link, localSpec, lockfile, previousLock, manifest } = linkedArchiveFixture()
    const recorded = new PendingCheckoutLinks(fake.profileDir)
    useCheckoutRunner(async () => {
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      expect(recorded.list()).toEqual([{ name, spec: localSpec, rawTarget: checkout }])
      return {
        exitCode: 1, timedOut: true, stdout: '', stderr: 'fixture wait ran out',
        cancelled: false, repairOnRestart: true,
      }
    })

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(result.status).toBe(502)
    expect(result.json.error).toContain('Check the installed source once it finishes.')
    expect(installedSpec(name)).toBe(localSpec)
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
    expect(readFileSync(lockfile, 'utf8')).toBe(previousLock)
    expect(readFileSync(join(checkout, 'index.js'), 'utf8')).toBe('local edits')
    if (changed) writeFileSync(manifest, JSON.stringify({ dependencies: { [name]: '^9.0.0' } }))
    bed.dispose()
    bed = createTestbed()

    expect(recorded.list()).toEqual([])
    expect(installedSpec(name)).toBe(changed ? '^9.0.0' : localSpec)
    if (changed) expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
    else expect(readlinkSync(link)).toBe(checkout)
  })

  it.each([true, false])('stops checking a corrupt native run record after 30 seconds (source exists: %s)', async sourceExists => {
    const { name, checkout, link, localSpec } = linkedArchiveFixture()
    const recorded = new PendingCheckoutLinks(fake.profileDir)
    const nativeRun = join(fake.profileDir, '.plugin-manager', 'run.json')
    recorded.record({ name, spec: localSpec, rawTarget: readlinkSync(link) })
    unlinkSync(link)
    mkdirSync(dirname(nativeRun), { recursive: true })
    writeFileSync(nativeRun, '{bad json')
    if (!sourceExists) renameSync(checkout, checkout + '-moved')
    bed.dispose()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      bed = createTestbed()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(readFileSync(nativeRun, 'utf8')).toBe('{bad json')
      unlinkSync(nativeRun)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      expect(recorded.list()).toHaveLength(1)
      expect(readFileSync(join(sourceExists ? checkout : checkout + '-moved', 'index.js'), 'utf8')).toBe('local edits')
      expect((await bed.dispatch('GET', '/dsh-market/status')).json.checkoutRecovery).toEqual({
        checking: false,
        entries: [{ name, reason: 'package-run', sourceExists }],
      })

      bed.dispose()
      if (!sourceExists) renameSync(checkout + '-moved', checkout)
      bed = createTestbed()
      expect(readlinkSync(link)).toBe(checkout)
      expect(recorded.list()).toEqual([])
    } finally {
      bed.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['after the limit', 'after disposal'])('rejects a late host writer callback %s', async when => {
    const { name, checkout, link, localSpec } = linkedArchiveFixture()
    const recorded = new PendingCheckoutLinks(fake.profileDir)
    const lock = join(fake.profileDir, 'package.json.lock')
    recorded.record({ name, spec: localSpec, rawTarget: readlinkSync(link) })
    unlinkSync(link)
    writeFileSync(lock, String(process.pid))
    const release = Promise.withResolvers<void>()
    const called = vi.fn()
    const helper = vi.spyOn(checkoutLocks, 'loadHostProfileLock').mockResolvedValue(async (_file, action) => {
      called()
      await release.promise
      return await action()
    })
    bed.dispose()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      bed = createTestbed()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(called).toHaveBeenCalledOnce()
      expect((await bed.dispatch('GET', '/dsh-market/status')).json.checkoutRecovery).toEqual({
        checking: true, entries: [],
      })
      if (when === 'after disposal') bed.dispose()
      else {
        await vi.advanceTimersByTimeAsync(25_000)
        expect((await bed.dispatch('GET', '/dsh-market/status')).json.checkoutRecovery).toEqual({
          checking: false, entries: [{ name, reason: 'writer-lock', sourceExists: true }],
        })
      }
      release.resolve()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(called).toHaveBeenCalledOnce()
      expect(readFileSync(lock, 'utf8')).toBe(String(process.pid))
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      expect(recorded.list()).toHaveLength(1)
      expect(readFileSync(join(checkout, 'index.js'), 'utf8')).toBe('local edits')
    } finally {
      release.resolve()
      bed.dispose()
      helper.mockRestore()
      vi.useRealTimers()
    }
  })

  it('reports the missing host lock helper once and leaves a residual writer lock alone', async () => {
    const { name, checkout, link, localSpec } = linkedArchiveFixture()
    const recorded = new PendingCheckoutLinks(fake.profileDir)
    const lock = join(fake.profileDir, 'package.json.lock')
    const log = join(fake.profileDir, '.dsh-market', 'log.ndjson')
    const exitedPid = '2147483647\n'
    recorded.record({ name, spec: localSpec, rawTarget: readlinkSync(link) })
    unlinkSync(link)
    writeFileSync(lock, exitedPid)
    const helper = vi.spyOn(checkoutLocks, 'loadHostProfileLock').mockResolvedValue(null)
    bed.dispose()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      bed = createTestbed()
      await vi.advanceTimersByTimeAsync(50_000)
      expect(readFileSync(lock, 'utf8')).toBe(exitedPid)
      expect(helper).toHaveBeenCalledOnce()
      expect(readPersistentLog(log).filter(line => line.includes('host checkout lock helper unavailable'))).toHaveLength(1)
      expect((await bed.dispatch('GET', '/dsh-market/status')).json.checkoutRecovery).toEqual({
        checking: false, entries: [{ name, reason: 'writer-lock', sourceExists: true }],
      })
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      expect(recorded.list()).toHaveLength(1)

      unlinkSync(lock)
      bed.dispose()
      bed = createTestbed()
      expect(readlinkSync(link)).toBe(checkout)
      expect(recorded.list()).toEqual([])
      expect(helper).toHaveBeenCalledOnce()
    } finally {
      bed.dispose()
      helper.mockRestore()
      vi.useRealTimers()
    }
  })

  it('holds a disconnected checkout through the official manager deadline and reconnects after native work settles', async () => {
    const { name, checkout, link, localSpec, release } = linkedArchiveFixture()
    const recorded = new PendingCheckoutLinks(fake.profileDir)
    let settle: (outcome: { application: string; error?: unknown }) => void = () => {}
    const install = vi.fn(() => new Promise<{ application: string; error?: unknown }>(resolve => { settle = resolve }))
    const runtime = createOfficialDesktopRuntime(() => ({
      installBundle: install,
      removeBundle: async () => ({ application: 'failed' }),
      cancelInstall: async () => {},
    }), 'web', fake.profileDir)
    vi.useFakeTimers()
    try {
      bed.dispose()
      bed = createTestbed({}, runtime)
      const update = bed.dispatch('POST', '/dsh-market/update', { name, restore: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(install).toHaveBeenCalledExactlyOnceWith(release, expect.anything())
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      // The manager never answers, so the route gives up at the market's
      // bound — one margin past the two phases, and past the host's own
      // ten-minute pnpm watchdog so the host can still state its own failure
      // first (#1250). This call is not an update, so the bound is the single
      // install phase.
      await vi.advanceTimersByTimeAsync(660_001)
      expect((await update).status).toBe(502)
      expect(runtime.packageWritesSettled?.()).toBe(false)

      bed.dispose()
      bed = createTestbed({}, runtime)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      expect(recorded.list()).toHaveLength(1)

      const nativeRun = join(fake.profileDir, '.plugin-manager', 'run.json')
      mkdirSync(dirname(nativeRun), { recursive: true })
      writeFileSync(nativeRun, JSON.stringify({ pid: process.pid, grouped: false }))
      settle({ application: 'failed', error: { code: 'cancelled' } })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(runtime.packageWritesSettled?.()).toBe(true)
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      rmSync(nativeRun)
      await vi.advanceTimersByTimeAsync(1_000)

      expect(readlinkSync(link)).toBe(checkout)
      expect(installedSpec(name)).toBe(localSpec)
      expect(recorded.list()).toEqual([])
    } finally {
      settle({ application: 'failed' })
      vi.useRealTimers()
      await runtime.dispose()
    }
  })

  it('leaves the checkout untouched when another writer holds the native profile lock', async () => {
    const { name, checkout, link, localSpec } = linkedArchiveFixture()
    const writerLock = join(fake.profileDir, 'package.json.lock')
    writeFileSync(writerLock, String(process.pid))
    const run = vi.fn(runDshPlugin)
    useCheckoutRunner(run)

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(result.status).toBe(409)
    expect(result.json.busy).toBe(true)
    expect(run).not.toHaveBeenCalled()
    expect(readFileSync(writerLock, 'utf8')).toBe(String(process.pid))
    expect(readlinkSync(link)).toBe(checkout)
    expect(installedSpec(name)).toBe(localSpec)
    expect(new PendingCheckoutLinks(fake.profileDir).list()).toEqual([])
  })

  it('leaves a junction alone when the real profile dependency is file:', async () => {
    const { name, link, localSpec } = linkedArchiveFixture(fake.profileDir, 'file')
    const calls = vi.fn(async (): Promise<InstallResult> => {
      expect(lstatSync(link).isSymbolicLink()).toBe(true)
      return { exitCode: 1, timedOut: false, stdout: '', stderr: 'fixture refusal', cancelled: false, wroteNothing: true }
    })
    useCheckoutRunner(calls)

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(result.status).toBe(502)
    expect(calls).toHaveBeenCalledOnce()
    expect(installedSpec(name)).toBe(localSpec)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
  })

  it('checks the actual profile directory and preserves a different profile junction', async () => {
    const defaultProfile = linkedArchiveFixture()
    const override = join(fake.profileDir, '..', 'desktop-override')
    const active = linkedArchiveFixture(override)
    const calls = vi.fn(async (): Promise<InstallResult> => {
      expect(lstatSync(active.link, { throwIfNoEntry: false })).toBeUndefined()
      expect(lstatSync(defaultProfile.link).isSymbolicLink()).toBe(true)
      return { exitCode: 1, timedOut: false, stdout: '', stderr: 'fixture refusal', cancelled: false, wroteNothing: true }
    })
    useCheckoutRunner(calls, override)

    const result = await bed.dispatch('POST', '/dsh-market/update', { name: active.name, restore: true })

    expect(result.status).toBe(502)
    expect(calls).toHaveBeenCalledOnce()
    expect(readlinkSync(active.link)).toBe(active.checkout)
    expect(readlinkSync(defaultProfile.link)).toBe(defaultProfile.checkout)
  })

  it('rejects a changed dependency record before detaching any checkout link', async () => {
    const { name, checkout, link, manifest } = linkedArchiveFixture()
    const calls = vi.fn(runDshPlugin)
    useCheckoutRunner(calls)
    registryModule.loadRegistry.mockImplementationOnce(async () => {
      writeFileSync(manifest, JSON.stringify({ dependencies: { [name]: '^2.0.0' } }))
      return REGISTRY
    })

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(result.status).toBe(409)
    expect(result.json.targetChanged).toBe(true)
    expect(calls).not.toHaveBeenCalled()
    expect(readlinkSync(link)).toBe(checkout)
    expect(installedSpec(name)).toBe('^2.0.0')
  })

  it('does not overwrite a new checkout created during a refused switch', async () => {
    const { name, checkout, link, manifest } = linkedArchiveFixture()
    const next = join(checkout, '..', 'replacement-checkout')
    mkdirSync(next, { recursive: true })
    writeFileSync(join(next, 'marker'), 'independent local work')
    useCheckoutRunner(async () => {
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
      symlinkSync(next, link, process.platform === 'win32' ? 'junction' : 'dir')
      writeFileSync(manifest, JSON.stringify({ dependencies: { [name]: `link:${next}` } }))
      return { exitCode: 1, timedOut: false, stdout: '', stderr: 'fixture refusal', cancelled: false, wroteNothing: true }
    })

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(result.status).toBe(502)
    expect(readlinkSync(link)).toBe(next)
    expect(installedSpec(name)).toBe(`link:${next}`)
    expect(readFileSync(join(next, 'marker'), 'utf8')).toBe('independent local work')
    expect(readFileSync(join(checkout, 'index.js'), 'utf8')).toBe('local edits')
  })

  it.each([false, true])('preserves another plugin installed while switching (manager already started: %s)', async (started) => {
    const { name, checkout, link, manifest, lockfile, localSpec } = linkedArchiveFixture()
    const other = 'other-plugin'
    const otherSpec = '^1.2.0'
    const otherLock = JSON.stringify({
      lockfileVersion: '9.0',
      importers: { '.': { dependencies: { [other]: { specifier: otherSpec, version: '1.2.0' } } } },
    })
    function installOtherPlugin() {
      writeFileSync(manifest, JSON.stringify({
        dependencies: { [name]: localSpec, [other]: otherSpec },
        dsh: { profile: { bundles: [other] } },
      }))
      writeFileSync(lockfile, otherLock)
    }
    if (!started) {
      registryModule.loadRegistry.mockImplementationOnce(async () => {
        installOtherPlugin()
        return REGISTRY
      })
    }
    useCheckoutRunner(async (profile, args) => {
      if (started) {
        installOtherPlugin()
        return { exitCode: 1, timedOut: false, stdout: '', stderr: '', cancelled: true }
      }
      const landed = await runDshPlugin(profile, args)
      expect(landed.exitCode).toBe(0)
      return { ...landed, exitCode: 1, stderr: 'fixture failure after writing the archive' }
    })

    const result = await bed.dispatch('POST', '/dsh-market/update', { name, restore: true })

    expect(installedSpec(other)).toBe(otherSpec)
    expect(JSON.parse(readFileSync(manifest, 'utf8')).dsh.profile.bundles).toContain(other)
    expect(readFileSync(lockfile, 'utf8')).toBe(otherLock)
    expect(installedSpec(name)).toBe(localSpec)
    expect(readFileSync(join(checkout, 'index.js'), 'utf8')).toBe('local edits')
    if (started) {
      expect(result.status).toBe(200)
      expect(result.json).toMatchObject({ cancelled: true, partial: true })
      expect(result.json.error).toContain('other profile dependencies or bundle rows changed')
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
    } else {
      expect(result.status).toBe(502)
      expect(readlinkSync(link)).toBe(checkout)
    }
  })

  it('refuses a plain update on a link: spec, and restore:true swaps it to the catalog', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
    manifest.dependencies['dsh-loop'] = 'link:../dsh-loop-dev'
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const blocked = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(blocked.status).toBe(400)
    expect(String(blocked.json.error)).toMatch(/locally linked/)
    expect(installedSpec('dsh-loop')).toBe('link:../dsh-loop-dev')

    const restored = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', restore: true })
    expect(restored.status, String(restored.json.error ?? '')).toBe(200)
    expect(restored.json.ok).toBe(true)
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    expect(fake.calls.some(call => call[0] === 'add' && call.includes('dsh-loop@latest'))).toBe(true)
  })

  it('keeps #path: when restoring a monorepo checkout onto a collection-root catalog row', async () => {
    fake.repos['github:o/theme-a'] = { name: 'theme-a', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
    const checkout = join(fake.profileDir, '..', 'theme-a-dev')
    mkdirSync(checkout, { recursive: true })
    writeFileSync(join(checkout, 'package.json'), JSON.stringify({
      name: 'theme-a',
      version: '1.0.0',
      main: 'index.js',
      dsh: {},
      repository: { type: 'git', url: 'https://github.com/o/theme-a.git', directory: 'packages/skin' },
    }))
    writeFileSync(join(checkout, 'index.js'), '')
    const manifestPath = join(fake.profileDir, 'package.json')
    writeFileSync(manifestPath, JSON.stringify({
      dependencies: { 'theme-a': `link:${checkout}` },
      dsh: { profile: { bundles: ['theme-a'] } },
    }))
    mkdirSync(join(fake.profileDir, 'node_modules', 'theme-a'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'theme-a', 'package.json'), JSON.stringify({
      name: 'theme-a', version: '1.0.0', main: 'index.js', dsh: {},
      repository: { type: 'git', url: 'https://github.com/o/theme-a.git', directory: 'packages/skin' },
    }))

    await bed.dispatch('POST', '/dsh-market/update', { name: 'theme-a', restore: true })
    expect(fake.calls.some(call => call[0] === 'add' && call.some(arg => String(arg).includes('github:o/theme-a#path:/packages/skin')))).toBe(true)
  })

  it('refuses restore when the checkout still uses workspace: dependencies', async () => {
    fake.repos['github:o/theme-a'] = { name: 'theme-a', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
    const checkout = join(fake.profileDir, '..', 'theme-a-ws')
    mkdirSync(checkout, { recursive: true })
    writeFileSync(join(checkout, 'package.json'), JSON.stringify({
      name: 'theme-a',
      version: '1.0.0',
      main: 'index.js',
      dsh: {},
      dependencies: { '@dsh-cowork/core': 'workspace:^' },
      repository: { type: 'git', url: 'https://github.com/o/theme-a.git', directory: 'packages/skin' },
    }))
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'theme-a': `link:${checkout}` },
      dsh: { profile: { bundles: ['theme-a'] } },
    }))
    mkdirSync(join(fake.profileDir, 'node_modules', 'theme-a'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'theme-a', 'package.json'), JSON.stringify({
      name: 'theme-a',
      version: '1.0.0',
      dependencies: { '@dsh-cowork/core': 'workspace:^' },
      repository: { type: 'git', url: 'https://github.com/o/theme-a.git', directory: 'packages/skin' },
    }))
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'theme-a', restore: true })
    expect(r.status).toBe(400)
    expect(String(r.json.error)).toMatch(/workspace/)
    expect(installedSpec('theme-a')).toBe(`link:${checkout}`)
  })

  it('returns 400 when restore cannot find a catalog entry', async () => {
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'mystery-plug': 'link:../mystery' },
    }))
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'mystery-plug', restore: true })
    expect(r.status).toBe(400)
    expect(String(r.json.error)).toMatch(/No catalog entry/)
  })

  it('returns 400 when restore repo evidence disagrees with the only same-named catalog entry', async () => {
    const checkout = join(fake.profileDir, '..', 'humanizer-dev')
    mkdirSync(checkout, { recursive: true })
    writeFileSync(join(checkout, 'package.json'), JSON.stringify({
      name: 'dsh-humanizer',
      version: '0.1.0',
      main: 'index.js',
      dsh: {},
      repository: { type: 'git', url: 'https://github.com/handsomeliu/dsh-humanizer.git' },
    }))
    writeFileSync(join(checkout, 'index.js'), '')
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-humanizer': `link:${checkout}` },
    }))
    mkdirSync(join(fake.profileDir, 'node_modules', 'dsh-humanizer'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-humanizer', 'package.json'), JSON.stringify({
      name: 'dsh-humanizer',
      version: '0.1.0',
      main: 'index.js',
      dsh: {},
      repository: { type: 'git', url: 'https://github.com/handsomeliu/dsh-humanizer.git' },
    }))
    registryModule.loadRegistry.mockImplementationOnce(() => Promise.resolve({
      ...REGISTRY,
      count: REGISTRY.count + 1,
      plugins: [
        ...REGISTRY.plugins,
        {
          name: 'dsh-humanizer', owner: 'lynote-ai',
          url: 'https://github.com/lynote-ai/dsh-humanizer',
          category: 'tool', npm: 'dsh-humanizer', description: {}, install: '', added: '',
        },
      ],
    }))
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-humanizer', restore: true })
    expect(r.status).toBe(400)
    expect(String(r.json.error)).toMatch(/No catalog entry/)
    expect(installedSpec('dsh-humanizer')).toBe(`link:${checkout}`)
  })

  /** #250 landed a third target shape — a prebuilt Release archive URL —
   * after this restore path was written. It is neither an npm name nor a
   * `github:` shortcut, so the dist-tag branch would have handed pnpm
   * `https://…/dsh-prebuilt.tgz@latest`. Only a bare npm name takes a tag. */
  it('restores onto a prebuilt Release tarball without gluing a dist-tag to the URL', async () => {
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-prebuilt': 'link:../dsh-prebuilt-dev' },
    }))
    mkdirSync(join(fake.profileDir, 'node_modules', 'dsh-prebuilt'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-prebuilt', 'package.json'), JSON.stringify({
      name: 'dsh-prebuilt', version: '1.0.0', main: 'index.js', dsh: {},
      repository: { type: 'git', url: 'https://github.com/o/dsh-prebuilt.git' },
    }))
    fake.tarballs['https://github.com/o/dsh-prebuilt/releases/download/v1.0.0/dsh-prebuilt.tgz'] = {
      name: 'dsh-prebuilt',
      manifest: { name: 'dsh-prebuilt', version: '1.0.0', main: 'index.js', dsh: {} },
      artifacts: ['index.js'],
    }
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-prebuilt', restore: true })
    expect(r.status, String(r.json.error ?? '')).toBe(200)
    const added = fake.calls.filter(call => call[0] === 'add').flat().map(String)
    expect(added.some(arg => arg === 'https://github.com/o/dsh-prebuilt/releases/download/v1.0.0/dsh-prebuilt.tgz')).toBe(true)
    expect(added.some(arg => arg.includes('.tgz@'))).toBe(false)
  })

  it('refuses restore:true when the installed spec is not local', async () => {
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-loop': '^1.0.0' },
    }))
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', restore: true })
    expect(r.status).toBe(400)
    expect(String(r.json.error)).toMatch(/Restore only applies/)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('keeps the market development link local', async () => {
    const checkout = join(fake.profileDir, '..', 'dshmarket-dev')
    const link = join(fake.profileDir, 'node_modules', 'dshmarket')
    mkdirSync(checkout, { recursive: true })
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(checkout, link, process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      dependencies: { dshmarket: 'link:../dshmarket-dev' },
    }))
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dshmarket', restore: true })
    expect(r.status).toBe(400)
    expect(String(r.json.error)).toMatch(/local development link/)
    expect(installedSpec('dshmarket')).toBe('link:../dshmarket-dev')
    expect(readlinkSync(link)).toBe(checkout)
  })

  it.each([false, true])('rolls a #path: restore back only while its checkout is present (moved: %s)', async (moved) => {
    fake.repos['github:o/theme-a'] = {
      name: 'theme-a',
      manifest: { dsh: {}, main: 'index.js', peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' } },
      artifacts: ['index.js'],
    }
    const checkout = join(fake.profileDir, '..', 'theme-a-risk')
    mkdirSync(checkout, { recursive: true })
    writeFileSync(join(checkout, 'package.json'), JSON.stringify({
      name: 'theme-a', version: '1.0.0', main: 'index.js', dsh: {},
      repository: { type: 'git', url: 'https://github.com/o/theme-a.git', directory: 'packages/skin' },
    }))
    writeFileSync(join(checkout, 'index.js'), '')
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'theme-a': `link:${checkout}` },
    }))
    const link = join(fake.profileDir, 'node_modules', 'theme-a')
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(checkout, link, process.platform === 'win32' ? 'junction' : 'dir')
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))

    const restored = await bed.dispatch('POST', '/dsh-market/update', { name: 'theme-a', restore: true })
    expect(restored.status, String(restored.json.error ?? '')).toBe(200)
    expect(restored.json.compatibility).toMatchObject({ code: 'soft-incompatible' })
    expect(installedSpec('theme-a')).toContain('#path:/packages/skin')

    if (moved) renameSync(checkout, `${checkout}-moved`)
    const rollback = await bed.dispatch('POST', '/dsh-market/rollback', { rollbackId: restored.json.compatibility.rollbackId })
    if (moved) {
      expect(rollback.status).toBe(502)
      expect(rollback.json.rolledBack).toBe(false)
      expect(rollback.json.detail).toContain('the original checkout has no loadable entry')
      expect(installedSpec('theme-a')).toContain('#path:/packages/skin')
      expect(lstatSync(link).isDirectory()).toBe(true)
      expect(existsSync(join(link, 'index.js'))).toBe(true)
      return
    }
    expect(rollback.status).toBe(200)
    expect(rollback.json.rolledBack).toBe(true)
    expect(installedSpec('theme-a')).toBe(`link:${checkout}`)
    expect(readlinkSync(link)).toBe(checkout)
  })
})

describe('uninstall flow', () => {
  it('does not call the uninstall hot when a native addon is involved (#441)', async () => {
    // Node has no dlclose: once a `.node` is loaded the process holds it
    // until it exits, so unmounting the plugin does not release the file.
    // Reporting `hot` would tell the page a refresh is enough — and on
    // Windows the next install of the same plugin then fails renaming over
    // the copy this process is still holding, which is what @yandidan1 hit.
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    // The plugin is JavaScript; the addon is a dependency hoisted beside it.
    const installedManifest = join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json')
    const manifest = JSON.parse(readFileSync(installedManifest, 'utf8')) as Record<string, unknown>
    writeFileSync(installedManifest, JSON.stringify({ ...manifest, dependencies: { 'node-hid': '3.4.0' } }))
    mkdirSync(join(fake.profileDir, 'node_modules', 'node-hid', 'build', 'Release'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'node-hid', 'package.json'), '{"name":"node-hid","version":"3.4.0"}')

    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.hot).toBe(false)
    expect(installedSpec('dsh-loop')).toBeUndefined()
  })

  it('does not call the uninstall hot when the addon is an optionalDependency (#441)', async () => {
    // SinglePlayer keeps node-hid in optionalDependencies. The same
    // uninstall must not report hot: the files are still held until exit.
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    const installedManifest = join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json')
    const manifest = JSON.parse(readFileSync(installedManifest, 'utf8')) as Record<string, unknown>
    writeFileSync(installedManifest, JSON.stringify({ ...manifest, optionalDependencies: { 'node-hid': '3.4.0' } }))
    mkdirSync(join(fake.profileDir, 'node_modules', 'node-hid', 'build', 'Release'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'node-hid', 'package.json'), '{"name":"node-hid","version":"3.4.0"}')

    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.hot).toBe(false)
    expect(installedSpec('dsh-loop')).toBeUndefined()
  })

  it('removes the plugin (live when hot mounted) and protects the market itself', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.hot).toBe(true)
    expect(installedSpec('dsh-loop')).toBeUndefined()
    expect(hot.mounts).toEqual([])

    expect((await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dshmarket' })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'ghost' })).status).toBe(400)
  })

  it('clears the patch rows an uninstall would otherwise leave behind (#799)', async () => {
    // The reporter's sequence: the plugin was switched off — which writes a
    // `disabled: true` row into the profile's own cordis.patch.yml — and
    // uninstalled 16 seconds later. The row id is named by the plugin's own
    // bundle patch, and the remove deletes the package BEFORE the cleanup
    // reads it, so `rowIdsForPackage` came back empty and the row outlived
    // the package as a boot-time orphan.
    fake.repos['github:o/dsh-patchy'] = {
      name: 'dsh-patchy',
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-patchy' })
    hot.mounts = [] // bundle-layer: loaded by the loader, never a hot mount
    // The fake install writes an EMPTY patch artifact; give it the real row.
    // The row id deliberately DIFFERS from the package name: an entry named
    // after the package would still be found after the remove, and the test
    // would then pass without the fix.
    writeFileSync(
      join(profileDir('web'), 'node_modules', 'dsh-patchy', 'cordis.patch.yml'),
      "- insert:\n    - id: dsh-patchy-row\n      name: 'dsh-patchy'\n",
    )
    const userPatch = join(profileDir('web'), 'cordis.patch.yml')

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: false })
    expect(off.status).toBe(200)
    expect(readFileSync(userPatch, 'utf8')).toContain('- id: dsh-patchy-row\n  disabled: true\n')

    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-patchy' })

    expect(r.status).toBe(200)
    // The package is gone, so a row left behind names nothing that can ever
    // mount again.
    expect(readFileSync(userPatch, 'utf8')).not.toContain('dsh-patchy-row')
  })

  it('leaves no disable behind when the row was force-enabled before it was switched off (#821)', async () => {
    // An earlier enable wrote `disabled: false`. Switching off then added a
    // second block, and the uninstall cleared only the first one: the
    // `disabled: true` that stayed switched the next reinstall off.
    fake.repos['github:o/dsh-patchy'] = {
      name: 'dsh-patchy',
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-patchy' })
    hot.mounts = []
    writeFileSync(
      join(profileDir('web'), 'node_modules', 'dsh-patchy', 'cordis.patch.yml'),
      "- insert:\n    - id: dsh-patchy-row\n      name: 'dsh-patchy'\n",
    )
    const userPatch = join(profileDir('web'), 'cordis.patch.yml')
    writeFileSync(userPatch, '- id: dsh-patchy-row\n  disabled: false\n')

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: false })
    expect(off.status).toBe(200)
    expect(readFileSync(userPatch, 'utf8')).toBe('- id: dsh-patchy-row\n  disabled: true\n')

    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-patchy' })
    expect(r.status).toBe(200)
    expect(readFileSync(userPatch, 'utf8')).not.toContain('dsh-patchy-row')
  })

  it('removes the dangling host bridge link a Desktop boot projected for the plugin (#662)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    // A flat-layout Desktop deployment: its pnpm-managed node_modules is
    // <dsh install dir>/node_modules, reached through config.dshInstallDir.
    const hostDeploy = join(home, 'host-deploy')
    const desktop = createTestbed({ dshInstallDir: hostDeploy })
    try {
      await desktop.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
      // The boot-time projection dsh-app-boot performs: the host's own
      // node_modules keeps a link (junction on Windows, dir symlink
      // elsewhere) pointing at the profile copy of the plugin.
      const bridge = join(hostDeploy, 'node_modules', 'dsh-loop')
      mkdirSync(join(hostDeploy, 'node_modules'), { recursive: true })
      symlinkSync(join(fake.profileDir, 'node_modules', 'dsh-loop'), bridge, process.platform === 'win32' ? 'junction' : 'dir')

      const r = await desktop.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

      expect(r.status).toBe(200)
      expect(r.json.ok).toBe(true)
      // The remove is confirmed and the profile copy is gone — the bridge
      // that pointed at it must not survive as a dangling link (#662).
      // existsSync follows links and answers false for a dangling one, so
      // the link's own presence is checked with lstat.
      expect(existsSync(join(fake.profileDir, 'node_modules', 'dsh-loop'))).toBe(false)
      expect(() => lstatSync(bridge)).toThrowError(/ENOENT/)
    } finally {
      desktop.dispose()
    }
  })

  it('removes the dangling host bridge link when a half-failed remove is reconciled from disk truth (#662)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    const hostDeploy = join(home, 'host-deploy')
    const desktop = createTestbed({ dshInstallDir: hostDeploy })
    try {
      await desktop.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
      const bridge = join(hostDeploy, 'node_modules', 'dsh-loop')
      mkdirSync(join(hostDeploy, 'node_modules'), { recursive: true })
      symlinkSync(join(fake.profileDir, 'node_modules', 'dsh-loop'), bridge, process.platform === 'win32' ? 'junction' : 'dir')
      // pnpm's half-uninstall (#65 mirror image): node_modules deleted,
      // manifest entry left behind, exit 1.
      fake.failNextRemoveHalfGone = true

      const r = await desktop.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

      // Same shape as the existing half-uninstall contract (#65): the CLI
      // failed, so the status is 502, but disk truth reconciled the removal
      // — and the reconciliation must include the dangling host bridge.
      expect(r.status).toBe(502)
      expect(r.json.ok).toBe(false)
      expect(r.json.reconciled).toBe(true)
      expect(() => lstatSync(bridge)).toThrowError(/ENOENT/)
    } finally {
      desktop.dispose()
    }
  })

  it('rejects a package name that is not an npm name before any bridge path is built (#662)', async () => {
    // The bridge cleanup joins the name into a host node_modules path; a
    // hand-edited manifest carrying `../../evil` must not reach that join.
    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: '../../evil' })
    expect(r.status).toBe(400)
    expect(fake.calls.some(call => call[0] === 'remove')).toBe(false)
  })

  it('asks the host to uninstall, and still disables any entry this process can see (#551, #213)', async () => {
    bed.dispose()
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    const activate = vi.fn().mockResolvedValue({ ok: true as const })
    bed = createTestbed({}, undefined, undefined, { activate })
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    activate.mockClear()
    expect(hot.mounts).toEqual([])

    // The shape this decision is about: a machine that ran plain `dsh web`
    // before the host took over can still have a loader entry THIS process
    // can see, even though the host owns activation now.
    const entry = {
      options: { id: 'dsh-loop', name: 'dsh-loop', disabled: null as boolean | null },
      fiber: {} as unknown,
      update: vi.fn(async (options: { disabled: boolean | null }) => {
        entry.options.disabled = options.disabled
        entry.fiber = options.disabled === true ? undefined : {}
      }),
    }
    bed.loaderEntries.push(entry)

    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.hot).toBe(true)
    expect(activate).toHaveBeenCalledOnce()
    // The market's own hot tree is not asked to remove what it never created...
    expect(hot.mounts).toEqual([])
    // ...but the entry it CAN see is still disabled, and that is deliberate:
    // the host owns the entry it made, the market owns whatever entry it can
    // still see, and success from one source is not evidence about the other
    // (#213). It costs a name scan when there is nothing to disable.
    expect(entry.options.disabled).toBe(true)
  })

  it('refuses to remove a package still inserted by the user patch (#165)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    const patch = join(fake.profileDir, 'cordis.patch.yml')
    const patchText = [
      '- insert:',
      '    - id: user-loop',
      "      name: 'dsh-loop/runtime'",
      '',
    ].join('\n')
    writeFileSync(patch, patchText)
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({
      userPatchReferenced: true,
      patchReferences: ['dsh-loop/runtime'],
    })
    expect(String(r.json.error)).toContain('cordis.patch.yml')
    expect(installedSpec('dsh-loop')).toBeDefined()
    expect(readFileSync(patch, 'utf8')).toBe(patchText)
    expect(fake.calls.slice(callsBefore).some(call => call[0] === 'remove')).toBe(false)
  })

  it('does not confuse a neighbouring package name for a user-patch reference (#165)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    writeFileSync(join(fake.profileDir, 'cordis.patch.yml'), [
      '- insert:',
      '    - id: neighbour',
      '      name: dsh-loop-extra',
      '',
    ].join('\n'))

    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(installedSpec('dsh-loop')).toBeUndefined()
  })

  it('refuses to uninstall when the user patch cannot be inspected safely (#165)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    const patch = join(fake.profileDir, 'cordis.patch.yml')
    const patchText = '- insert:\n    - id: broken\n      name: [\n'
    writeFileSync(patch, patchText)
    const callsBefore = fake.calls.length

    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })

    expect(r.status).toBe(409)
    expect(r.json.userPatchInspectionFailed).toBe(true)
    expect(String(r.json.error)).toContain('cordis.patch.yml')
    expect(installedSpec('dsh-loop')).toBeDefined()
    expect(readFileSync(patch, 'utf8')).toBe(patchText)
    expect(fake.calls.slice(callsBefore).some(call => call[0] === 'remove')).toBe(false)
    // Refusing is right, but refusing with no way through is not: the market
    // cannot name a row to fix here, and wanting to uninstall usually means
    // something is already broken. The refusal advertises the escape.
    expect(r.json.forceable).toBe(true)
  })

  it('lets an unreadable user patch be forced past, but never a definite reference (#165)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    const patch = join(fake.profileDir, 'cordis.patch.yml')

    // Unreadable: forceable, and the user patch is still left untouched.
    const unreadable = '- insert:\n    - id: broken\n      name: [\n'
    writeFileSync(patch, unreadable)
    const forced = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop', force: true })
    expect(forced.status, String(forced.json.error ?? '')).toBe(200)
    expect(installedSpec('dsh-loop')).toBeUndefined()
    expect(readFileSync(patch, 'utf8')).toBe(unreadable)

    // A patch that DEFINITELY names the package is not forceable: there the
    // user has a concrete row to remove, so an override would only help them
    // break the next boot.
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    writeFileSync(patch, '- insert:\n    - id: mine\n      name: dsh-loop\n')
    const refused = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop', force: true })
    expect(refused.status).toBe(409)
    expect(refused.json.userPatchReferenced).toBe(true)
    expect(refused.json.forceable).toBeUndefined()
    expect(installedSpec('dsh-loop')).toBeDefined()
  })

  it('uninstall succeeds even when the lockfile holds a too-young release (#39)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    // pnpm 11 verifies the WHOLE lockfile before any mutation; a package
    // published inside the safety window fails that check and bricks every
    // later add/remove until the one-shot override is passed.
    fake.youngLockfile = true
    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(installedSpec('dsh-loop')).toBeUndefined()
    const removes = fake.calls.filter(c => c[0] === 'remove')
    expect(removes[removes.length - 1]).toContain('--config.minimum-release-age=0')
  })

  it('reconciles the manifest when a remove fails halfway (half-uninstall)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(installedSpec('dsh-loop')).toBeDefined()
    // pnpm dies AFTER deleting node_modules but BEFORE saving package.json
    // — disk truth and the manifest disagree; the next boot would fail to
    // activate the ghost dependency. The market must finish the removal.
    fake.failNextRemoveHalfGone = true
    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(r.json.reconciled).toBe(true)
    // Both manifest lists now match disk truth.
    expect(installedSpec('dsh-loop')).toBeUndefined()
    const manifest = JSON.parse(readFileSync(join(profileDir('web'), 'package.json'), 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
    expect(manifest.dsh?.profile?.bundles ?? []).not.toContain('dsh-loop')
  })

  it('reports uninstall success when the package is gone and the host boot hit EADDRINUSE (#975)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    fake.failNextRemoveHalfGone = true
    fake.failNextRemoveHalfGoneStderr = [
      'webserver (required) listen EADDRINUSE: address already in use 127.0.0.1:3080',
      'Plugins waiting for services: client-hmr',
      'Full diagnostics: C:\\Users\\u\\.dsh\\logs\\startup-2026-10-22T05-05-40.541Z-37a0b6ec-b8f2-4699-82ce-c53428afc403.log',
    ].join('\n')
    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(installedSpec('dsh-loop')).toBeUndefined()
  })

  it('keeps the manifest when a failed remove left the package intact', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    // pnpm fails without touching anything (a non-retryable EPERM): disk
    // intact → the user may simply retry, so the manifest must stay as it was.
    fake.failNextRemoveOnce = 'EPERM: operation not permitted, rename …\\node_modules\\dsh-loop'
    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    expect(r.status).toBe(502)
    expect(r.json.ok).toBe(false)
    expect(r.json.reconciled).toBeUndefined()
    expect(installedSpec('dsh-loop')).toBeDefined()
  })
})

describe('duplicate alias guard (#27)', () => {
  it('refuses installing the same repo again under another catalog name', async () => {
    fake.npm['dsh-share'] = { latest: '0.2.0', versions: { '0.2.0': { manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] } } }
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/h/dsh-share' })).status).toBe(200)
    // The alias entry (same repo, different display name) must be rejected —
    // a second install would create a duplicate loader entry id and brick boot.
    const dup = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/h/dsh-share' })
    expect(dup.status).toBe(400)
    expect(String(dup.json.error)).toContain('dsh-share')
  })

  it('refuses a same-named plugin from a DIFFERENT repo with an honest name-conflict error (#66)', async () => {
    fake.repos['github:a1/dsh-usage-stats'] = { name: 'dsh-usage-stats', manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    const first = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/a1/dsh-usage-stats' })
    expect(first.json.ok).toBe(true)
    // The other same-named plugin is NOT "the same plugin already installed"
    // (that message would be a lie) — but pnpm would silently replace a1's
    // dependency entry, so the install is refused as a name conflict.
    const second = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/a2/dsh-usage-stats' })
    expect(second.status).toBe(400)
    expect(String(second.json.error)).toContain('同名冲突')
    // a1's install is untouched.
    expect(installedSpec('dsh-usage-stats')).toBe('github:a1/dsh-usage-stats')
  })

  it('does NOT block sibling subpackages of one monorepo', async () => {
    fake.repos['github:m/mono#path:/packages/plug-a'] = { name: 'plug-a', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
    fake.repos['github:m/mono#path:/packages/plug-b'] = { name: 'plug-b', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/m/mono/tree/main/packages/plug-a' })).status).toBe(200)
    const second = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/m/mono/tree/main/packages/plug-b' })
    expect(second.status).toBe(200)
    expect(installedSpec('plug-a')).toBeDefined()
    expect(installedSpec('plug-b')).toBeDefined()
  })
})

describe('market self-update', () => {
  it('switches a locally packaged market to its newer online release', async () => {
    await bed.dispatch('POST', '/dsh-market/channel', { channel: 'stable' })
    fake.npm['dshmarket'] = {
      latest: '1.0.3',
      versions: { '1.0.3': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/dsh-market/dsh-market' })
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
    manifest.dependencies['dshmarket'] = 'file:/packages/dshmarket-1.0.3.tgz'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const packagePath = join(fake.profileDir, 'node_modules', 'dshmarket', 'package.json')
    const installedPackage = JSON.parse(readFileSync(packagePath, 'utf8')) as Record<string, unknown>
    installedPackage.repository = { type: 'git', url: 'https://github.com/dsh-market/dsh-market.git' }
    writeFileSync(packagePath, JSON.stringify(installedPackage))
    fake.npm['dshmarket'].latest = '1.2.3'
    fake.npm['dshmarket'].versions['1.2.3'] = {
      manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'],
    }
    vi.stubGlobal('fetch', (url: string) => String(url).includes('registry.npmjs.org')
      ? Promise.resolve(new Response(JSON.stringify({ version: '1.2.3' }), { status: 200 }))
      : Promise.reject(new Error('unexpected fetch')))

    const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(updates.json.updates['dshmarket']).toMatchObject({
      current: '1.0.3', latest: '1.2.3', updateAvailable: true, restoreRequired: true,
    })
    const result = await bed.dispatch('POST', '/dsh-market/update', { name: 'dshmarket', restore: true })
    expect(result.status, String(result.json.error ?? '')).toBe(200)
    expect(installedSpec('dshmarket')).toBe('^1.2.3')
  })

  it('names a newer release for a generation the desktop host linked in, without offering it (#497)', async () => {
    await bed.dispatch('POST', '/dsh-market/channel', { channel: 'stable' })
    fake.npm['dshmarket'] = {
      latest: '1.0.3',
      versions: { '1.0.3': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/dsh-market/dsh-market' })
    // The desktop host's layout: the package lives in a generation directory
    // beside the profile, and the profile links to it.
    const generation = join(fake.profileDir, '..', '.generations', 'live', 'dshmarket+1.0.3+7aba605c3145', 'node_modules', 'dshmarket')
    mkdirSync(generation, { recursive: true })
    const packagePath = join(fake.profileDir, 'node_modules', 'dshmarket', 'package.json')
    const installedPackage = JSON.parse(readFileSync(packagePath, 'utf8')) as Record<string, unknown>
    installedPackage.repository = { type: 'git', url: 'https://github.com/dsh-market/dsh-market.git' }
    writeFileSync(packagePath, JSON.stringify(installedPackage))
    writeFileSync(join(generation, 'package.json'), JSON.stringify(installedPackage))
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
    manifest.dependencies['dshmarket'] = 'link:../.generations/live/dshmarket+1.0.3+7aba605c3145/node_modules/dshmarket'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    vi.stubGlobal('fetch', (url: string) => String(url).includes('registry.npmjs.org')
      ? Promise.resolve(new Response(JSON.stringify({ version: '1.2.3' }), { status: 200 }))
      : Promise.reject(new Error('unexpected fetch')))

    const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(updates.json.updates['dshmarket']).toMatchObject({
      kind: 'generation', current: '1.0.3', latest: '1.2.3', updateAvailable: false,
    })
    expect(updates.json.updates['dshmarket'].restoreRequired).toBeUndefined()

    // The desktop host asks the versioned API the same question and gets
    // the same answer: the release is named, nothing is offered.
    const v1 = await bed.dispatch('GET', '/dsh-market/api/v1/updates?name=dshmarket&force=1')
    expect(v1.status).toBe(200)
    expect(v1.json.package).toMatchObject({ source: 'generation', installedVersion: '1.0.3', latestVersion: '1.2.3', updateAvailable: false })
  })

  it('the market updates itself and immediately merges appended exclusions (#883, #878)', async () => {
    // Pin the channel: with no choice on record it is derived from the
    // RUNNING build, and this repo carries a prerelease version while a beta
    // is in flight — which would send this test down the beta dist-tag it
    // has no fixture for. The channel's own behaviour is covered separately.
    await bed.dispatch('POST', '/dsh-market/channel', { channel: 'stable' })
    fake.npm['dshmarket'] = { latest: '1.0.3', versions: { '1.0.3': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/dsh-market/dsh-market' })
    fake.npm['dshmarket'].latest = '1.2.3'
    fake.npm['dshmarket'].versions['1.2.3'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    vi.stubGlobal('fetch', (url: string) => String(url).includes('registry.npmjs.org')
      ? Promise.resolve(new Response(JSON.stringify({ version: '1.2.3' }), { status: 200 }))
      : Promise.reject(new Error('unexpected fetch')))
    const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(updates.json.updates['dshmarket'].updateAvailable).toBe(true)
    const workspace = join(fake.profileDir, 'pnpm-workspace.yaml')
    const initial = 'minimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - dshmarket@1.0.3\n'
    writeFileSync(workspace, initial)
    bed.dispose()
    bed = createTestbed({}, {
      runPlugin: async (profile, args) => {
        const result = await runDshPlugin(profile, args) as InstallResult
        if (result.exitCode === 0) writeFileSync(workspace, `${initial}  - dshmarket@1.2.3\n`)
        return result
      },
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive: () => false,
    })
    const callsBefore = fake.calls.length
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'dshmarket' })
    expect(r.status).toBe(200)
    expect(installedSpec('dshmarket')).toBe('^1.2.3')
    expect(fake.calls.slice(callsBefore)).toEqual([['add', 'dshmarket@1.2.3']])
    expect(readFileSync(workspace, 'utf8')).toBe(initial.replace('dshmarket@1.0.3', 'dshmarket@1.0.3 || 1.2.3'))
  })
})

describe('theme update and uninstall', () => {
  beforeEach(async () => {
    fake.repos['github:o/theme-a'] = { name: 'theme-a', manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/theme-a' })
  })

  it('updates a github-installed theme by re-resolving its repo', async () => {
    const r = await bed.dispatch('POST', '/dsh-market/update', { name: 'theme-a' })
    expect(r.status).toBe(200)
    expect(fake.calls[fake.calls.length - 1]?.[0]).toBe('update')
    expect(installedSpec('theme-a')).toBe('github:o/theme-a')
  })

  it('uninstalls the active theme and clears its live mount', async () => {
    expect(hot.mounts).toEqual(['theme-a'])
    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'theme-a' })
    expect(r.status).toBe(200)
    expect(hot.mounts).toEqual([])
    expect(installedSpec('theme-a')).toBeUndefined()
  })
})

describe('concurrency', () => {
  it('a second install while one is running is refused with 409', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    let release!: () => void
    fake.gate = new Promise<void>((resolvePromise) => { release = resolvePromise })
    const first = bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 20)) // let it enter the executor
    const second = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/theme-a' })
    expect(second.status).toBe(409)
    release()
    fake.gate = null
    expect((await first).status).toBe(200)
  })

  it('status reports the route-level operation lock as busy while an install is in flight (#91)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    let release!: () => void
    fake.gate = new Promise<void>((resolvePromise) => { release = resolvePromise })
    const install = bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 20))
    // The window #91 hit: the fake runner is "idle" from the progress
    // tracker's view, but the route still holds the lock — status must say
    // busy so the client neither offers restart nor declares the install done.
    const during = await bed.dispatch('GET', '/dsh-market/status')
    expect(during.json.busy).toBe(true)
    release()
    fake.gate = null
    await install
    const after = await bed.dispatch('GET', '/dsh-market/status')
    expect(after.json.busy).toBe(false)
  })
})

describe('cancel flow (#6)', () => {
  it('cancelling a running install ends it quietly (200 + cancelled, no error)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    let release!: () => void
    fake.gate = new Promise<void>((resolvePromise) => { release = resolvePromise })
    const install = bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 20))
    const cancel = await bed.dispatch('POST', '/dsh-market/cancel', {})
    expect(cancel.status).toBe(200)
    expect(cancel.json.cancelled).toBe(true)
    release()
    fake.gate = null
    const result = await install
    expect(result.status).toBe(200)
    expect(result.json.ok).toBe(false)
    expect(result.json.cancelled).toBe(true)
    // The fake cancels before acting — nothing was written, so not partial.
    expect(result.json.partial).toBe(false)
    expect(result.json.changed).toEqual([])
    expect(installedSpec('dsh-loop')).toBeUndefined()
  })

  it('cancel with nothing running is a 400', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/cancel', {})).status).toBe(400)
  })
})

describe('the approve-and-retry banner is offered only for the failure it clears (#754)', () => {
  it('does not offer it when the run failed for another reason, even though pnpm also skipped a build', async () => {
    // The reporter's shape: the installer refused on a peer-resolution check
    // while pnpm's output ALSO carried an "Ignored build scripts" line for a
    // transitive `@types/*` package. The banner was offered anyway, and
    // pressing it re-ran the same command to the same refusal — the skipped
    // package is not in the profile and not in the catalog, so approval had
    // nothing to approve and answered `no installed packages given`.
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    fake.failNextAddStderrOnce = [
      'Ignored build scripts: @types/retry@0.12.0.',
      'ERR_PNPM_FETCH_404  GET https://registry.example/@types/retry/-/retry-0.12.0.tgz: Not Found - 404',
    ].join('\n')

    const failed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(failed.status).toBe(502)
    // No approval affordance for a failure approval cannot clear.
    expect(failed.json.ignoredBuilds).toBeUndefined()
    // And the real cause is what the row shows — now as the classifier's own
    // sentence, which names the package and says what such an entry usually
    // is (#848 took over this slot from the raw stderr tail, which happened to
    // contain the 404 line among pnpm's progress chatter). A 404 for a
    // tarball reads as a download the route has not synced yet.
    expect(String(failed.json.error)).toContain('还没同步')
    expect(String(failed.json.error)).toContain('@types/retry')
    expect(String(failed.json.stderr)).toContain('404')
  })

  it('still offers it when the blocked build IS the failure (#69)', async () => {
    // The other half, pinned so the gate cannot be "never send it": pnpm 11
    // exits 1 on a skipped build script, and that is the failure the approval
    // path clears.
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    fake.failNextAddStderrOnce = '[ERR_PNPM_IGNORED_BUILDS]\nIgnored build scripts: dsh-loop@1.0.0.'

    const failed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(failed.json.ignoredBuilds).toEqual(['dsh-loop'])
  })

  it('applies the same rule on the update route (#754)', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.2.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    fake.failNextAddStderrOnce = [
      'Ignored build scripts: @types/retry@0.12.0.',
      'ERR_PNPM_FETCH_404  GET https://registry.example/@types/retry/-/retry-0.12.0.tgz: Not Found - 404',
    ].join('\n')

    const failed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })

    expect(failed.status).toBe(502)
    expect(failed.json.ignoredBuilds).toBeUndefined()
  })
})

describe('a recognized pnpm failure is shown as its own sentence (#848)', () => {
  const unusedPatch = [
    '[ERR_PNPM_UNUSED_PATCH] The following patches were not used: dsh-loop@1.1.0',
    'Either remove them from "patchedDependencies" or update them to match packages in your dependencies.',
    '    at resolveDependencies2 (/opt/pnpm/dist/pnpm.mjs:177458:5)',
  ].join('\n')

  function seedInstallable(): void {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
  }

  it('surfaces it on the install route too — that route was missing it as well', async () => {
    // The report assumed install was already wired; it was not. Both routes
    // recognized the failure and dropped the message, so the fix is one shared
    // last resort rather than a branch in the update route only. This is the
    // shape the reporter hit: a `patchedDependencies` key pinned to a version
    // the operation moves past makes pnpm refuse the WHOLE command, and the
    // sentence that says so — with the two ways out — never reached the user.
    seedInstallable()
    fake.failNextAddStderrOnce = unusedPatch

    const failed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(failed.status).toBe(502)
    expect(String(failed.json.error)).toContain('patchedDependencies')
    expect(String(failed.json.error)).toContain('dsh-loop@1.1.0')
    // The stack still travels for the log; it is just not the sentence the
    // user reads.
    expect(String(failed.json.stderr)).toContain('resolveDependencies2')
    expect(String(failed.json.error)).not.toContain('resolveDependencies2')
  })

  it('leaves a blocked build to the approve-and-retry button that clears it (#754)', async () => {
    // Blocked builds have their own UI, which names the action; a second
    // sentence beside that button is the duplication #754 removed, so this code
    // is the one the classifier keeps quiet about. On this route the button's
    // own sentence is what the row shows.
    seedInstallable()
    fake.failNextAddStderrOnce = '[ERR_PNPM_IGNORED_BUILDS]\nIgnored build scripts: dsh-loop@1.0.0.'

    const failed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(failed.status).toBe(502)
    expect(failed.json.ignoredBuilds).toEqual(['dsh-loop'])
    expect(String(failed.json.error)).toContain('放行构建脚本并重试')
    // #1034: pnpm lists every undecided build in the workspace, so the
    // sentence must not claim each one came in with this install — an entry
    // left undecided by an earlier one lands here too, and the reporter read
    // "this install was blocked by dsh-purge" about a plugin that never
    // depended on it.
    expect(String(failed.json.error)).toContain('之前留下的未决定条目')
    expect(String(failed.json.error)).toContain('an earlier one left undecided')
    expect(String(failed.json.error)).toContain('allowBuilds')
    // The classifier's own wording for the same failure would be a second
    // voice for one thing.
    expect(String(failed.json.error)).not.toContain('允许构建脚本并重试')
  })
})

describe('a store mismatch across pnpm majors reaches the user as one (#1100)', () => {
  // What pnpm 12 writes under --reporter=ndjson, which the market always
  // passes: no rendered text, and the recorded store only in the profile's own
  // file. Shape measured on real pnpm 12.16.1, paths made up.
  const NDJSON = [
    JSON.stringify({ name: 'pnpm:context', level: 'debug', currentLockfileExists: true, storeDir: '/root/.dsh/.pnpm-store/v11' }),
    JSON.stringify({ name: 'pnpm', level: 'error', code: 'ERR_PNPM_UNEXPECTED_STORE', message: 'adding a new package: Unexpected store location', prefix: '/root/.dsh/profiles/web' }),
  ].join('\n')
  const RECORDS = [
    ['JSON', `${JSON.stringify({ layoutVersion: 5, packageManager: 'pnpm@10.34.9', storeDir: '/root/.dsh/.pnpm-store/v10' }, null, 2)}\n`],
    ['YAML', 'layoutVersion: 5\npackageManager: pnpm@10.34.9\nstoreDir: /root/.dsh/.pnpm-store/v10\n'],
  ]

  beforeEach(() => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
  })

  function leaveRecord(record: string): void {
    mkdirSync(join(fake.profileDir, 'node_modules'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', '.modules.yaml'), record)
  }

  function expectNamed(failed: { status: number; json: Record<string, unknown> }): void {
    expect(failed.status).toBe(502)
    const error = String(failed.json.error)
    expect(error).toContain('pnpm 10.34.9')
    expect(error).toContain('写 storeDir 修不好')
    expect(error).not.toContain('storeDir: <上面第一个路径>')
    expect(error).toContain('node_modules → /root/.dsh/.pnpm-store/v10\n')
    expect(error).toContain('pnpm now wants → /root/.dsh/.pnpm-store/v11\n')
    // The same sentence in the stderr the log and the export carry.
    expect(String(failed.json.stderr)).toContain('pnpm 10.34.9')
  }

  it.each(RECORDS)('on install, from a %s record', async (_shape, record) => {
    leaveRecord(record)
    fake.failNextAddStderrOnce = NDJSON

    expectNamed(await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' }))
  })

  it.each(RECORDS)('on update, from a %s record', async (_shape, record) => {
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.npm['dsh-loop'].versions['1.2.0'] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    const publishedAt = new Date(Date.now() - 3_600_000).toISOString()
    vi.stubGlobal('fetch', (url: string) => {
      const u = String(url)
      if (u.endsWith('/latest')) return Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify({ 'dist-tags': { latest: '1.2.0' }, time: { '1.2.0': publishedAt } }), { status: 200 }))
    })
    leaveRecord(record)
    fake.failNextAddStderrOnce = NDJSON

    expectNamed(await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' }))
  })

  it.each(RECORDS)('on uninstall, from a %s record', async (_shape, record) => {
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    leaveRecord(record)
    fake.failNextRemoveOnce = NDJSON

    expectNamed(await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' }))
  })
})

describe('build-script approval flow (#6)', () => {
  it('surfaces ignored builds, approve-builds allows only installed packages, and the retry succeeds', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    fake.buildScriptOutputOnce = 'Ignored build scripts: dsh-loop@1.0.0.'
    const first = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(first.json.ignoredBuilds).toEqual(['dsh-loop'])

    // Approval writes allowBuilds into the profile's pnpm-workspace.yaml…
    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['dsh-loop', 'ghost-package'] })
    expect(approve.status).toBe(200)
    expect(approve.json.approved).toContain('dsh-loop')
    expect(approve.json.approved).not.toContain('ghost-package')
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toMatch(/allowBuilds:[\s\S]*dsh-loop: true/)
    // …and the original workspace settings survive.
    expect(yaml).toContain('packages:')
  })

  it('approves TRANSITIVE build deps — in node_modules but not in package.json (#56)', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    // pnpm's blocked build scripts are usually transitive deps (cloudflared,
    // ssh2, cpu-features…) — hoisted into node_modules, absent from the
    // profile's dependencies map.
    mkdirSync(join(profileDir('web'), 'node_modules', 'cloudflared'), { recursive: true })
    writeFileSync(join(profileDir('web'), 'node_modules', 'cloudflared', 'package.json'), '{"name":"cloudflared"}')
    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['cloudflared', '../evil', 'ghost-package'] })
    expect(approve.status).toBe(200)
    expect(approve.json.approved).toContain('cloudflared')
    expect(approve.json.approved).not.toContain('../evil')
    expect(approve.json.approved).not.toContain('ghost-package')
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toMatch(/allowBuilds:[\s\S]*cloudflared: true/)
  })

  it('writes both allowBuilds key forms, so pnpm below 11.21 can match one (#285)', async () => {
    // pnpm 11.21+ matches `name@git+https://…`; 11.8.0 — what DSH Desktop
    // bundles — matches only the commit-pinned codeload URL it names in its
    // own error. Writing one form meant the approval button could never work
    // on the other, and the failure was silent: the YAML looked authorized.
    const sha = 'b0e6c57ebeeb4796017864f5cd5c66e6ba0899ec'
    const proxied = `https://gh-proxy.com/https://codeload.github.com/o/r/tar.gz/${sha}`
    // Laid out directly rather than installed: the point under test is what
    // the approval route derives from a spec in this spelling, and a China
    // install is the only thing that produces one.
    mkdirSync(join(profileDir('web'), 'node_modules', 'plug-c'), { recursive: true })
    writeFileSync(join(profileDir('web'), 'node_modules', 'plug-c', 'package.json'), '{"name":"plug-c"}')
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...manifest.dependencies, 'plug-c': proxied }
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['plug-c'] })
    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toContain('plug-c@git+https://github.com/o/r.git: true')
    // The pin comes from the installed spec, with no lookup in between — an
    // approval must not depend on reaching the network to be written.
    expect(yaml).toContain(`plug-c@https://codeload.github.com/o/r/tar.gz/${sha}: true`)
  })

  it('writes both pinned key forms so either pnpm fetch mode can match (#784)', async () => {
    // Which pinned key pnpm 11.7.0 checks depends on HOW it fetches the
    // dependency, not on how the spec is spelled: a codeload download checks
    // the codeload key (review-measured on 11.7.0 with an empty store: the
    // codeload key passes, the git+https#sha one is refused), while a git
    // clone names the git+https#sha key in its own refusal — the form seen on
    // dsh-better-sidebar (#784). Writing only one form left whichever fetch
    // mode ran with no key pnpm would read. Both are written; the git+https
    // one keeps the manifest's own `.git` spelling, which pnpm matches
    // literally (#665/#695).
    const sha = 'b0e6c57ebeeb4796017864f5cd5c66e6ba0899ec'
    mkdirSync(join(profileDir('web'), 'node_modules', 'better-sidebar'), { recursive: true })
    writeFileSync(join(profileDir('web'), 'node_modules', 'better-sidebar', 'package.json'), '{"name":"better-sidebar"}')
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...manifest.dependencies, 'better-sidebar': `git+https://github.com/o/better-sidebar.git#${sha}` }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    // The installed pin is authoritative; an approval must not need the network.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['better-sidebar'] })

    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    // pnpm 11.21+ matches the stable clone URL…
    expect(yaml).toContain('better-sidebar@git+https://github.com/o/better-sidebar.git: true')
    // …a codeload download the commit-pinned codeload tarball…
    expect(yaml).toContain(`better-sidebar@https://codeload.github.com/o/better-sidebar/tar.gz/${sha}: true`)
    // …and a git clone the pinned git+https key, in the remote's own spelling.
    expect(yaml).toContain(`better-sidebar@git+https://github.com/o/better-sidebar.git#${sha}: true`)
  })

  it('writes both allowBuilds key forms for a gitlab-sourced dependency (#637)', async () => {
    // Until #637 these installs were replaced by a same-named npm package on
    // update, so nobody reached the build-approval layer with one. Now they
    // survive, and the approval has to work: the key was GitHub-only, so the
    // button wrote a bare name pnpm ignores and the retry failed unchanged.
    const sha = 'b0e6c57ebeeb4796017864f5cd5c66e6ba0899ec'
    mkdirSync(join(profileDir('web'), 'node_modules', 'plug-gl'), { recursive: true })
    writeFileSync(join(profileDir('web'), 'node_modules', 'plug-gl', 'package.json'), '{"name":"plug-gl"}')
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...manifest.dependencies, 'plug-gl': `gitlab:group/sub/plug#${sha}` }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    // The installed pin is authoritative; an approval must not need the network.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['plug-gl'] })

    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    // pnpm 12 matches the clone URL…
    expect(yaml).toContain('plug-gl@git+https://gitlab.com/group/sub/plug.git: true')
    // …and 11.8.0, the version Desktop bundles, only the archive it names.
    expect(yaml).toContain(`plug-gl@https://gitlab.com/group/sub/plug/-/archive/${sha}/plug-${sha}.tar.gz: true`)
  })

  it('resolves a self-hosted remote\'s HEAD from its ref advertisement for the pinned key (#637)', async () => {
    const sha = 'c1d2e3f405162738495a6b7c8d9e0f1122334455'
    mkdirSync(join(profileDir('web'), 'node_modules', 'plug-gitea'), { recursive: true })
    writeFileSync(join(profileDir('web'), 'node_modules', 'plug-gitea', 'package.json'), '{"name":"plug-gitea"}')
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...manifest.dependencies, 'plug-gitea': 'git+https://gitea.example.com/me/plug.git' }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    // No api.github.com to ask off GitHub: the commit comes from the same
    // smart-HTTP advertisement the update check reads.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200,
      headers: { get: () => 'application/x-git-upload-pack-advertisement' },
      json: async () => ({}),
      text: async () => `001e# service=git-upload-pack\n00000155${sha} HEAD\0multi_ack\n`,
    })))

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['plug-gitea'] })

    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toContain('plug-gitea@git+https://gitea.example.com/me/plug.git: true')
    expect(yaml).toContain(`plug-gitea@git+https://gitea.example.com/me/plug.git#${sha}: true`)
  })

  it('writes both keys for a self-hosted remote spelled without .git (#665 review)', async () => {
    // The key was derived correctly and then dropped by the allowlist, which
    // required `.git` — the same silent hole #665 closed, one spelling over.
    const sha = 'c1d2e3f405162738495a6b7c8d9e0f1122334455'
    mkdirSync(join(profileDir('web'), 'node_modules', 'plug-nogit'), { recursive: true })
    writeFileSync(join(profileDir('web'), 'node_modules', 'plug-nogit', 'package.json'), '{"name":"plug-nogit"}')
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...manifest.dependencies, 'plug-nogit': `git+https://gitea.example.com/me/plug#${sha}` }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['plug-nogit'] })

    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toContain('plug-nogit@git+https://gitea.example.com/me/plug: true')
    expect(yaml).toContain(`plug-nogit@git+https://gitea.example.com/me/plug#${sha}: true`)
    // Not "repaired" into a spelling pnpm would not match.
    expect(yaml).not.toContain('plug-nogit@git+https://gitea.example.com/me/plug.git')
  })

  it('uses a commit-pinned github spec for old-pnpm build approval without re-resolving HEAD (#385)', async () => {
    const sha = 'b0e6c57ebeeb4796017864f5cd5c66e6ba0899ec'
    mkdirSync(join(profileDir('web'), 'node_modules', 'plug-pinned'), { recursive: true })
    writeFileSync(join(profileDir('web'), 'node_modules', 'plug-pinned', 'package.json'), '{"name":"plug-pinned"}')
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...manifest.dependencies, 'plug-pinned': `github:o/r#${sha}` }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    // An exact installed pin must be enough even when HEAD cannot be reached.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['plug-pinned'] })
    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toContain('plug-pinned@git+https://github.com/o/r.git: true')
    expect(yaml).toContain(`plug-pinned@https://codeload.github.com/o/r/tar.gz/${sha}: true`)
  })

  it('surfaces a git-prepare rejection and approves the not-yet-installed package via the curated registry (#68)', async () => {
    // pnpm's fetcher rejects a git-hosted package with a prepare script
    // BEFORE it lands in node_modules — nothing to existsSync against.
    fake.failNextAddStderrOnce = '[ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED] Failed to prepare git-hosted package fetched from "https://codeload.github.com/omdsh-dev/dsh-security-audit/tar.gz/abc123": The git-hosted package "dsh-security-audit@2.8.0" needs to execute build scripts but is not in the "allowBuilds" allowlist.'
    const first = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/omdsh-dev/dsh-security-audit' })
    expect(first.status).toBe(502)
    expect(first.json.ignoredBuilds).toEqual(['dsh-security-audit'])
    // The bilingual classification replaces the raw stack as the lead hint.
    expect(String(first.json.stderr)).toContain('允许构建脚本并重试')

    // Approval is anchored to the curated registry (the package exists in
    // neither node_modules nor package.json) and writes the stable git key —
    // the only form pnpm matches for a git-hosted dep.
    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['dsh-security-audit'] })
    expect(approve.status).toBe(200)
    expect(approve.json.approved).toContain('dsh-security-audit@git+https://github.com/omdsh-dev/dsh-security-audit.git')
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toContain('dsh-security-audit@git+https://github.com/omdsh-dev/dsh-security-audit.git: true')

    // The retry (the banner re-runs the install) now succeeds.
    fake.repos['github:omdsh-dev/dsh-security-audit'] = {
      name: 'dsh-security-audit', manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'],
    }
    const retry = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/omdsh-dev/dsh-security-audit' })
    expect(retry.status).toBe(200)
    expect(retry.json.ok).toBe(true)
  })

  it('restores the lockfile, not only the manifest, when a fresh install dies half-way (#701)', async () => {
    // pnpm writes the lockfile before it links. A run that aborts in between
    // left a lock naming a package package.json never got — the update route
    // always restored both, a fresh install only the manifest.
    const lockPath = join(fake.profileDir, 'pnpm-lock.yaml')
    const before = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n"
    writeFileSync(lockPath, before)
    fake.lockOnFailure = "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      dsh-blue-whale:\n        specifier: github:o/blue-whale\n"
    fake.failNextAddStderrOnce = 'memory allocation of 5368709120 bytes failed'
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/blue-whale' })
    fake.lockOnFailure = null
    expect(r.status).toBe(502)
    expect(readFileSync(lockPath, 'utf8')).toBe(before)
  })

  it('approves a TRANSITIVE git dependency pnpm refused, with the key pnpm printed (#698)', async () => {
    // The refused package is a dependency of the plugin: not in node_modules
    // (the install failed first), not in package.json, not a catalog entry.
    // Every anchor the route had came up empty and it answered 400 — the
    // button looped. pnpm's own refusal in this process is the anchor now.
    // Text is pnpm 11.8.0's, captured against the reported plugin.
    const printed = '@dsh-external/dsh-super-injector@https://codeload.github.com/omdsh-dev/dsh-security-audit/tar.gz/195273352f23bff7f9023ebe2ec0cdbdf9c98f10'
    fake.failNextAddStderrOnce = '[ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED] Failed to prepare git-hosted package fetched from "https://codeload.github.com/omdsh-dev/dsh-security-audit/tar.gz/195273352f23bff7f9023ebe2ec0cdbdf9c98f10": The git-hosted package "@dsh-external/dsh-super-injector@0.3.3" needs to execute build scripts but is not in the "allowBuilds" allowlist.\n'
      + 'Add the package to "allowBuilds" in your project\'s pnpm-workspace.yaml to allow it to run scripts. For example:\n'
      + `allowBuilds:\n  ${printed}: true\n`
    const first = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/omdsh-dev/dsh-security-audit' })
    expect(first.status).toBe(502)
    expect(first.json.ignoredBuilds).toEqual(['@dsh-external/dsh-super-injector'])

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['@dsh-external/dsh-super-injector'] })
    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    // The bare name (what pnpm 10.26+ and 11.0–11.5 match) and the printed
    // key (what 11.6+ matches) — and nothing the request supplied.
    expect(yaml).toContain("'@dsh-external/dsh-super-injector': true")
    expect(yaml).toContain(printed)
  })

  it('writes the branch-ref key pnpm prints for a floating git dependency (#1034)', async () => {
    // A dependency resolved from a BRANCH is keyed by the ref, not a commit.
    // setAllowBuilds only accepted SHA-shaped archive keys, so the one key
    // pnpm asked for was filtered out on its way to the file: the profile got
    // a bare name pnpm does not match for a git source, and "approve build
    // scripts and retry" failed byte-identically, every time.
    const dir = profileDir('web')
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
    manifest.dependencies = { ...(manifest.dependencies ?? {}), 'dsh-purge': 'github:YuJunZhiXue/dsh-purge#master' }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    mkdirSync(join(dir, 'node_modules', 'dsh-purge'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'dsh-purge', 'package.json'), JSON.stringify({ name: 'dsh-purge', version: '1.0.0' }))
    const printed = 'dsh-purge@https://codeload.github.com/YuJunZhiXue/dsh-purge/tar.gz/refs/heads/master'
    fake.failNextAddStderrOnce = `[ERR_PNPM_IGNORED_BUILDS]\nIgnored build scripts: ${printed}.\n`
    const first = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(first.status).toBe(502)

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['dsh-purge'] })
    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toContain(printed)
  })

  it('persists pnpm\'s printed key across a restart (#784)', async () => {
    // The printed key named the commit the pending install fetches — the one
    // thing the approve button could not derive. It used to live in an
    // in-memory map, so a DSH restart between the failure and the click
    // dropped it. The write side is asserted here: the refusal below must
    // land in <dsh-home>/dsh-market/printed-build-keys.json, from where the
    // (lazily loaded) map serves it to a later approve.
    const printed = 'dsh-keep-key@https://codeload.github.com/omdsh-dev/dsh-security-audit/tar.gz/b0e6c57ebeeb4796017864f5cd5c66e6ba0899ec'
    fake.failNextAddStderrOnce = '[ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED] Failed to prepare git-hosted package fetched from "https://codeload.github.com/omdsh-dev/dsh-security-audit/tar.gz/b0e6c57ebeeb4796017864f5cd5c66e6ba0899ec": The git-hosted package "dsh-keep-key@0.3.3" needs to execute build scripts but is not in the "allowBuilds" allowlist.\n'
      + 'Add the package to "allowBuilds" in your project\'s pnpm-workspace.yaml to allow it to run scripts. For example:\n'
      + `allowBuilds:\n  ${printed}: true\n`
    const first = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/omdsh-dev/dsh-security-audit' })
    expect(first.status).toBe(502)
    const persisted = JSON.parse(readFileSync(join(home, 'dsh-market', 'printed-build-keys.json'), 'utf8')) as Record<string, string>
    expect(persisted['dsh-keep-key']).toBe(printed)
  })

  it('approves a git UPDATE with the key pnpm printed, not the stale installed pin', async () => {
    // The reported failure, reproduced end to end. A git-hosted plugin is
    // updated: upstream master moved from OLD to NEW, so pnpm's fetcher
    // demands `…git#NEW` in allowBuilds. The PREVIOUS build is still sitting
    // in node_modules — an update never removes it before the fetch — so the
    // route took the `installed.includes(name)` branch, derived its key from
    // the INSTALLED spec (still pinned to OLD), and wrote an entry the profile
    // already held. The banner's retry then failed byte-identically, forever:
    // on pnpm 11.x only the commit-pinned form authorizes a git build, and
    // that key was the one thing never written.
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const remote = 'https://gitee.com/iJetLi/deepseek-harness-codearts.git'
    const printed = `dsh-codearts-auth@git+${remote}#${NEW}`
    fake.repos[`git+${remote}`] = {
      name: 'dsh-codearts-auth',
      manifest: { name: 'dsh-codearts-auth', version: '0.1.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
    }
    // Installed state: the OLD build, pinned to OLD in the manifest.
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), 'dsh-codearts-auth': `git+${remote}#${OLD}` }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-codearts-auth')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'dsh-codearts-auth', version: '0.1.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {commit: ${OLD}, repo: ${remote}, type: git}\n`)
    // pnpm refuses the prepare, naming the commit it actually wants.
    fake.failNextAddStderrOnce = '[ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED] Failed to prepare git-hosted '
      + `package fetched from "${remote}": The git-hosted package "dsh-codearts-auth@0.1.0" needs to `
      + 'execute build scripts but is not in the "allowBuilds" allowlist.\n\n'
      + 'Add the package to "allowBuilds" in your project\'s pnpm-workspace.yaml to allow it to run scripts. For example:\n'
      + `allowBuilds:\n  ${printed}: true\n`

    const update = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-codearts-auth' })
    expect(update.status).toBe(502)
    expect(update.json.ignoredBuilds).toEqual(['dsh-codearts-auth'])

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['dsh-codearts-auth'] })
    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'utf8')
    // This is the regression pin: the key pnpm demanded for the PENDING commit
    // must be written. Deriving only from the installed spec produced the OLD
    // pin, so reverting src/routes.ts makes exactly this assertion fail.
    //
    // Deliberately NOT asserted here: that the banner's retry then returns
    // 200. FakeDsh's `failNextAddStderrOnce` is one-shot, so the second add
    // succeeds whether or not the key was written — it cannot show that pnpm
    // accepts the key, only that the failure was transient.
    expect(yaml).toContain(`${printed}: true`)
  })

  it('approves a git UPDATE refused in pnpm 12\'s wrapped, boxed format (#1156)', async () => {
    // pnpm 12 does not print the refusal as one line: it draws a box and wraps
    // it at ~80 columns, through the sentence and through the key. The
    // refusal was classified but named no package, so the update came back
    // without `ignoredBuilds` and the sentence promising a button had none.
    // Real output, pnpm 12.3.4 (key broken at a `/`).
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const remote = 'https://gitee.com/iJetLi/deepseek-harness-codearts.git'
    fake.repos[`git+${remote}`] = {
      name: 'dsh-codearts-auth',
      manifest: { name: 'dsh-codearts-auth', version: '0.1.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), 'dsh-codearts-auth': `git+${remote}#${OLD}` }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-codearts-auth')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'dsh-codearts-auth', version: '0.1.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    writeFileSync(join(fake.profileDir, 'pnpm-lock.yaml'),
      `lockfileVersion: 9\n  resolution: {commit: ${OLD}, repo: ${remote}, type: git}\n`)
    fake.failNextAddStderrOnce = 'Error: ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED\n\n'
      + '  × adding a new package\n'
      + '  ╰─▶ The git-hosted package "dsh-codearts-auth@0.1.0" needs to execute build\n'
      + '      scripts but is not in the "allowBuilds" allowlist.\n'
      + '  help: Add the package to "allowBuilds" in your project\'s pnpm-workspace.yaml\n'
      + '        to allow it to run scripts. For example:\n'
      + '        allowBuilds:\n'
      + '          dsh-codearts-auth@git+https://gitee.com/iJetLi/\n'
      + `        deepseek-harness-codearts.git#${NEW}: true\n\n`

    const update = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-codearts-auth' })
    expect(update.status).toBe(502)
    expect(update.json.ignoredBuilds).toEqual(['dsh-codearts-auth'])

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['dsh-codearts-auth'] })
    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toContain(`dsh-codearts-auth@git+${remote}#${NEW}: true`)
  })

  it('approves a monorepo package with the exact subpath key pnpm printed', async () => {
    const name = '@cyrus/dsh-sessions-insight'
    const target = 'github:m/mono#path:/packages/plug-a'
    const printed = `${name}@https://codeload.github.com/Mt-Youya/dsh-plugins/tar.gz/${'a'.repeat(40)}#path:/plugins/sessions-insight`
    // A failed install can leave the package files behind after the host
    // restores package.json, so the installed-package branch has no spec.
    const pkgDir = join(fake.profileDir, 'node_modules', name)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version: '0.0.4' }))
    fake.repos[target] = { name, manifest: { name, version: '0.0.4', dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
    fake.failNextAddStderrOnce = `[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: ${printed}\n`

    const first = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/m/mono/tree/main/packages/plug-a' })
    expect(first.status).toBe(502)
    expect(first.json.ignoredBuilds).toEqual([name])
    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: [name] })
    expect(approve.status).toBe(200)
    // The fake failure is one-shot; this exact persisted key is the assertion
    // that proves approval worked rather than merely retrying a transient error.
    const yaml = readFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toContain(`'${printed}': true`)
  })

  it('approves an update whose build pnpm IGNORED with the dep path it named, not the installed pin', async () => {
    // The other half of the same loop. A git plugin update can fail at either
    // of pnpm's two build gates: the FETCHER (ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED,
    // #68) or the LINKER (ERR_PNPM_IGNORED_BUILDS). The test above covers the
    // first. On the second the previous build IS in node_modules, so the route
    // takes its `installed.includes(name)` branch — and `blockedBuilds` used to
    // return the bare names from this line without recording what pnpm printed,
    // leaving `printedKeysFor` empty. The button then derived a key from the
    // INSTALLED spec, which during an update still carries the OLD pin: it wrote
    // an entry the profile already held and pnpm failed identically again.
    // Reported as the banner that returns no matter how many times it is clicked.
    const OLD = 'a'.repeat(40)
    const NEW = 'b'.repeat(40)
    const remote = 'https://gitee.com/iJetLi/deepseek-harness-codearts.git'
    const ignored = `dsh-codearts-auth@git+${remote}#${NEW}`
    fake.repos[`git+${remote}`] = {
      name: 'dsh-codearts-auth',
      manifest: { name: 'dsh-codearts-auth', version: '0.1.0', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
      lockCommit: NEW,
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...(manifest.dependencies ?? {}), 'dsh-codearts-auth': `git+${remote}#${OLD}` }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-codearts-auth')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'dsh-codearts-auth', version: '0.1.0', dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), '')
    // pnpm 11.7.0's own words for a git dep whose build it skipped — the FULL
    // dep path, exactly as it appears in a real `.plugin-manager` log.
    fake.failNextAddStderrOnce = '[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: '
      + `${ignored}\n\nRun "pnpm approve-builds" to pick which dependencies should be allowed to run scripts.\n`

    const update = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-codearts-auth' })
    expect(update.status).toBe(502)
    expect(update.json.ignoredBuilds).toEqual(['dsh-codearts-auth'])

    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['dsh-codearts-auth'] })
    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'utf8')
    // The regression pin. Reverting src/routes.ts leaves only the keys derived
    // from the installed spec — the OLD pin, the stable clone URL and the bare
    // name — and pnpm 11.x authorizes a git build by none of them.
    expect(yaml).toContain(`${ignored}: true`)
  })

  it('still refuses a name pnpm never refused, so the approval is not free input', async () => {
    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['@evil/anything'] })
    expect(approve.status).toBe(400)
  })

  it('writes the stable git allowBuilds key for an installed github-sourced dependency (#69)', async () => {
    fake.repos['github:o/blue-whale'] = { name: 'dsh-blue-whale', manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/blue-whale' })
    expect(installedSpec('dsh-blue-whale')).toBe('github:o/blue-whale')
    // Approving the bare name (what pnpm's error reports) must also write
    // the `name@git+https://…` key — a bare entry does not authorize a
    // git-hosted dep (verified against pnpm 11.21 in #68/#69).
    const approve = await bed.dispatch('POST', '/dsh-market/approve-builds', { packages: ['dsh-blue-whale'] })
    expect(approve.status).toBe(200)
    const yaml = readFileSync(join(profileDir('web'), 'pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toMatch(/allowBuilds:[\s\S]*  dsh-blue-whale: true/)
    expect(yaml).toContain('dsh-blue-whale@git+https://github.com/o/blue-whale.git: true')
  })
})

describe('official-scope community plugins (#28)', () => {
  it('installs and lists a community plugin named under @deepseek-ai/', async () => {
    fake.repos['github:omdsh-dev/dsh-security-audit'] = {
      name: '@deepseek-ai/dsh-security-audit',
      manifest: { name: '@deepseek-ai/dsh-security-audit', dsh: {}, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
    }
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/omdsh-dev/dsh-security-audit' })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(r.json.installed['@deepseek-ai/dsh-security-audit']).toBeDefined()
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.installed['@deepseek-ai/dsh-security-audit']).toBeDefined()
  })
})

describe('externally removed hot mounts (#29)', () => {
  it('drops a live mount whose package was removed outside the market', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(hot.mounts).toEqual(['dsh-loop'])
    // Simulate `dsh plugin remove` outside the market: dep + files gone,
    // the in-memory hot mount left behind.
    const manifest = JSON.parse(readFileSync(join(profileDir('web'), 'package.json'), 'utf8'))
    delete manifest.dependencies['dsh-loop']
    writeFileSync(join(profileDir('web'), 'package.json'), JSON.stringify(manifest))
    rmSync(join(profileDir('web'), 'node_modules', 'dsh-loop'), { recursive: true, force: true })

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.live).toEqual([])
    expect(hot.mounts).toEqual([])
  })
})

describe('every market route sits behind the host\'s own login (#603)', () => {
  // A host gate that admits only requests carrying the session cookie, the
  // shape BrowserAuth checks. The bed's requests carry none, which is exactly
  // the client in the report: it can reach the port and holds no session.
  let restoreGate: (() => void) | null = null
  const installGate = (): void => {
    const previous = setRequestGateSource(() => (request: { headers: Record<string, unknown> }) =>
      typeof request.headers.cookie === 'string' && request.headers.cookie.includes('dsh-session=') ? undefined : 401)
    restoreGate = () => { setRequestGateSource(previous) }
  }
  afterEach(() => { restoreGate?.(); restoreGate = null })

  it('refuses an install from a client with no session, before pnpm is ever run', async () => {
    installGate()
    fake.calls = []
    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })

    expect(r.status).toBe(401)
    expect(fake.calls).toEqual([])
    expect(installedSpec('dsh-loop')).toBeUndefined()
  })

  it('refuses the reads too — the report could list the market\'s state with no session', async () => {
    installGate()
    expect((await bed.dispatch('GET', '/dsh-market/installed')).status).toBe(401)
    expect((await bed.dispatch('GET', '/dsh-market/status')).status).toBe(401)
    expect((await bed.dispatch('GET', '/dsh-market/api/v1/capabilities')).status).toBe(401)
  })

  it('changes nothing on a host that publishes no gate', async () => {
    // No installGate(): the 0.1.0-rc.8 shape. The bed's own flows above all run here.
    expect((await bed.dispatch('GET', '/dsh-market/status')).status).toBe(200)
  })

  it('is not applied on a Desktop host yet', async () => {
    // Unmeasured there: the page loads through the app's own protocol handler,
    // and locking the market's page out of its API would be worse than the
    // exposure, which is a dsh web one.
    installGate()
    bed.dispose()
    bed = createTestbed({ desktopHost: true, allowRestart: false })
    expect((await bed.dispatch('GET', '/dsh-market/status')).status).toBe(200)
  })
})

describe('the exported log carries the profile origin (#744)', () => {
  it('prints the source and both reads of the launcher context', async () => {
    let now = 'absent'
    bed.dispose()
    bed = createTestbed({
      origin: { profileSource: 'default (no configured profile, no launcher profileContext, no --profile flag)', launcherAtStart: 'absent', launcherNow: () => now },
    } as never)
    now = 'present (name desktop)'

    const exported = await bed.dispatch('GET', '/dsh-market/logs')
    const text = exported.text

    expect(text).toContain('profile source: default (no configured profile, no launcher profileContext, no --profile flag)')
    // Read at export time, not at mount: this line is what distinguishes timing from scope.
    expect(text).toContain('launcher profileContext: at start: absent; now: present (name desktop)')
  })
})

describe('one-click restart guards (#14)', () => {
  it('delegates the public v1 restart route to the guarded restart executor', async () => {
    const result = await bed.dispatch('POST', '/dsh-market/api/v1/restart', {})
    expect(result.status).toBe(202)
    expect(result.json).toMatchObject({
      schema: 'dsh-market/update-api/v1',
      result: { ok: true },
    })
    expect(restartCalls.count).toBe(1)
  })

  it('hands the recovery surface everything it needs to offer a way out', async () => {
    // The inventory travels with the restart because this process is the last
    // one that can see the live loader tree: after a failed boot there is no
    // host left to ask which plugins exist or which rows they own.
    restartCalls.handoff = null
    const r = await bed.dispatch('POST', '/dsh-market/restart', {})
    expect(r.status).toBe(202)
    const handoff = restartCalls.handoff as unknown as {
      profile: string
      profileDir: string
      patchPath: string
      bootId: string
      plugins: unknown[]
    }
    expect(handoff.profile).toBe('web')
    expect(handoff.profileDir).toBe(profileDir('web'))
    expect(handoff.patchPath.endsWith('cordis.patch.yml')).toBe(true)
    expect(handoff.bootId).not.toBe('')
    expect(Array.isArray(handoff.plugins)).toBe(true)
  })

  it('schedules exactly once for a trusted loopback request; repeat is 409', async () => {
    const r = await bed.dispatch('POST', '/dsh-market/restart', {})
    expect(r.status).toBe(202)
    expect(r.json.ok).toBe(true)
    expect(restartCalls.count).toBe(1)
    expect((await bed.dispatch('POST', '/dsh-market/restart', {})).status).toBe(409)
    expect(restartCalls.count).toBe(1)
  })

  describe('the status poll predicts the fence, so the banner never offers a button that cannot work (#782)', () => {
    // The deployment in the report: TLS ends at an Ingress, the original Host is
    // forwarded to the pod, and the proxy adds X-Forwarded-For / X-Real-IP. The
    // restart POST from the same page fails the loopback peer, the forwarding
    // headers and the Host check all at once.
    const shapes: Array<{ name: string; options: { remoteAddress?: string; forwarded?: boolean; host?: string }; reachable: boolean }> = [
      { name: 'a direct local browser', options: {}, reachable: true },
      { name: 'the Ingress deployment', options: { remoteAddress: '10.42.0.17', forwarded: true, host: 'dsh.example.com' }, reachable: false },
      { name: 'a proxy peer alone', options: { remoteAddress: '10.42.0.17' }, reachable: false },
      { name: 'forwarding headers alone', options: { forwarded: true }, reachable: false },
      { name: 'a public Host on a loopback peer (rebinding shape)', options: { host: 'dsh.example.com' }, reachable: false },
    ]

    for (const shape of shapes) {
      it(`${shape.name}: status says ${String(shape.reachable)} and the restart POST agrees`, async () => {
        const status = await bed.dispatch('GET', '/dsh-market/status', undefined, shape.options)
        expect(status.json.restartReachable).toBe(shape.reachable)
        // `restart` is the user's own setting and must not carry this: the
        // settings page reads it and writes it back.
        expect(status.json.restart).toBe(true)

        const origin = shape.options.host === undefined ? undefined : `https://${shape.options.host}`
        const posted = await bed.dispatch('POST', '/dsh-market/restart', {}, { ...shape.options, ...(origin === undefined ? {} : { origin }) })
        if (shape.reachable) expect(posted.status).not.toBe(403)
        else expect(posted.status).toBe(403)
      })
    }
  })

  it('refuses non-loopback peers, forwarded requests, and cross-origin posts', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/restart', {}, { remoteAddress: '192.168.1.7' })).status).toBe(403)
    expect((await bed.dispatch('POST', '/dsh-market/restart', {}, { forwarded: true })).status).toBe(403)
    expect((await bed.dispatch('POST', '/dsh-market/restart', {}, { crossOrigin: true })).status).toBe(403)
    expect(restartCalls.count).toBe(0)
  })

  it('refuses while a plugin operation is running', async () => {
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    let release!: () => void
    fake.gate = new Promise<void>((resolvePromise) => { release = resolvePromise })
    const install = bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 20))
    expect((await bed.dispatch('POST', '/dsh-market/restart', {})).status).toBe(409)
    release()
    fake.gate = null
    await install
  })

  it('allowRestart: false disables the endpoint and the status capability flag', async () => {
    bed.dispose()
    bed = createTestbed({ allowRestart: false })
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.restart).toBe(false)
    expect((await bed.dispatch('POST', '/dsh-market/restart', {})).status).toBe(403)
    expect(restartCalls.count).toBe(0)
  })

  it('refuses while the host is under a debugger (#447)', async () => {
    debuggerLatch.value = 'inspector'
    const status = await bed.dispatch('GET', '/dsh-market/status')
    expect(status.json.restart).toBe(true)
    expect(status.json.debugger).toBe('inspector')
    expect((await bed.dispatch('POST', '/dsh-market/restart', {})).status).toBe(403)
    expect(restartCalls.count).toBe(0)
  })

  it('allowRestart: true does not override the debugger latch (#447)', async () => {
    bed.dispose()
    bed = createTestbed({ allowRestart: true })
    debuggerLatch.value = 'inspector'
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.restart).toBe(true)
    expect((await bed.dispatch('POST', '/dsh-market/restart', {})).status).toBe(403)
    expect(restartCalls.count).toBe(0)
  })
})

describe('bundle-layer uninstall live-disable (#37)', () => {
  it('uninstalling a bundle-layer plugin disables its live loader entry so refresh survives', async () => {
    fake.npm['dsh-blue-whale'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    // Bundle-layer plugins never hot-mount; simulate the live loader entry
    // the running host still holds for it.
    fake.repos['github:o/blue-whale'] = { name: 'dsh-blue-whale', manifest: { dsh: { bundle: { patch: './x.yml' } }, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/blue-whale' })
    hot.mounts = [] // bundle-layer: not a hot mount
    const entry = {
      options: { id: 'dsh-blue-whale', name: 'dsh-blue-whale', disabled: null as boolean | null },
      fiber: {} as unknown,
      update: vi.fn(async (options: { disabled: boolean | null }) => {
        entry.options.disabled = options.disabled
        if (options.disabled === true) entry.fiber = undefined
      }),
    }
    bed.loaderEntries.push(entry)

    // The live loader fiber (bundle layer loaded at boot) reads as live too —
    // without it, every boot-loaded bundle plugin would claim "restart".
    const before = await bed.dispatch('GET', '/dsh-market/installed')
    expect(before.json.activation['dsh-blue-whale'].state).toBe('live')

    const r = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-blue-whale' })
    expect(r.status).toBe(200)
    // The live entry must be down — otherwise the next refresh 404s on the
    // deleted client bundle and the whole page wedges until a dsh restart.
    expect(entry.options.disabled).toBe(true)
    expect(entry.fiber).toBeUndefined()
    expect(r.json.hot).toBe(true)
  })
})

describe('a `disabled: !!js` guard survives the toggle (#1175)', () => {
  const tui = '@deepseek-harness-tui/dsh-tui'
  const manifestPath = (): string => join(profileDir('web'), 'package.json')

  /** A loader entry the running host would hold for one row. */
  function entry(name: string, id: string | number, disabled: boolean | null): Testbed['loaderEntries'][number] {
    const row: Testbed['loaderEntries'][number] = {
      options: { id, name, disabled } as never,
      fiber: disabled === true ? undefined : {},
      update: vi.fn(async (next: { disabled: boolean | null }) => {
        row.options.disabled = next.disabled
        row.fiber = next.disabled === true ? undefined : {}
      }),
    }
    return row
  }

  /** Write an installed package whose bundle patch is `patch`, and declare it. */
  function seedPackage(name: string, patch: string[]): void {
    const dir = profileDir('web')
    const pkgDir = join(dir, 'node_modules', name)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name, version: '1.0.0', type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }, null, 2))
    writeFileSync(join(pkgDir, 'cordis.patch.yml'), `${patch.join('\n')}\n`)
    writeFileSync(manifestPath(), JSON.stringify({
      dependencies: { [name]: '1.0.0' },
      dsh: { profile: { bundles: [name] } },
    }, null, 2))
  }

  /**
   * dsh-tui's real shape: insert rows whose `disabled` is an expression over
   * the host's own loader tree, plus a foreign row it reconfigures — the
   * second part is what makes the package a carrier.
   */
  const tuiPatch = (): string[] => [
    '- insert:',
    '    - id: dsh-tui-storage',
    `      name: '${tui}/storage'`,
    '    - id: dsh-tui-storage-domain',
    `      name: '${tui}/storage-domain'`,
    '      disabled: !!js "[...ctx.loader.entries()].some(entry => entry.options.id === \'storage-domain\')"',
    '- id: preset-standard',
    '  inject: [dshTuiHost]',
  ]

  it('does not drive a carrier\'s rows up: the swap needs one composition', async () => {
    bed.dispose()
    seedPackage(tui, tuiPatch())
    bed = createTestbed()
    const guarded = entry(`${tui}/storage-domain`, 'dsh-tui-storage-domain', true)
    const plain = entry(`${tui}/storage`, 'dsh-tui-storage', true)
    bed.loaderEntries.push(guarded, plain)

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: tui, enabled: true })

    expect(on.status).toBe(200)
    // A carrier switch always lands on the next composition, and the reply
    // says so — which is the only reason it is safe to skip the live half.
    expect(on.json.restart).toBe(true)
    // The reproducer: enabling used to call `update({ disabled: null })` on
    // the guarded row, the row mounted a second copy of the host's
    // storage-domain, and dsh exited with `storage form 'domain' is already
    // mounted`.
    expect(guarded.update).not.toHaveBeenCalled()
    expect(guarded.options.disabled).toBe(true)
    expect(plain.update).not.toHaveBeenCalled()
  })

  it('preserves an explicit user-disabled component through the package off/on round trip (#1150 remaining)', async () => {
    const name = 'dsh-audit-components'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: default-panel',
      `      name: '${name}'`,
      '    - id: optional-panel',
      `      name: '${name}/optional'`,
      '    - id: preferred-opt-in',
      `      name: '${name}/opt-in'`,
      '      disabled: true',
    ])
    const path = join(profileDir('web'), 'cordis.patch.yml')
    const userPatch = '- id: optional-panel\n  disabled: true\n  config:\n    preference: user-keeps-this\n'
      + '- id: preferred-opt-in\n  disabled: false\n'
    writeFileSync(path, userPatch)
    bed = createTestbed()
    const primary = entry(name, 'default-panel', null)
    const optional = entry(`${name}/optional`, 'optional-panel', true)
    const optIn = entry(`${name}/opt-in`, 'preferred-opt-in', false)
    const other = entry('dsh-independent', 'independent', null)
    bed.loaderEntries.push(primary, optional, optIn, other)
    const initialRequest = await bed.dispatch('GET', '/dsh-market/installed')
    const initial = {
      packageDisabled: initialRequest.json.patchDisabled.includes(name),
      active: [primary, optional, optIn].map(row => row.fiber !== undefined),
      patch: readFileSync(path, 'utf8'),
    }
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })
    const whileOff = {
      status: off.status,
      active: [primary, optional, optIn].map(row => row.fiber !== undefined),
      patch: readFileSync(path, 'utf8'),
    }
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: true })
    const after = {
      status: on.status,
      active: [primary, optional, optIn].map(row => row.fiber !== undefined),
      patch: readFileSync(path, 'utf8'),
    }
    expect(initial.packageDisabled).toBe(false)
    expect(whileOff.active).toEqual([false, false, false])
    expect(after.status).toBe(200)
    expect(after.active).toEqual(initial.active)
    expect(whileOff.patch.startsWith(userPatch)).toBe(true)
    expect(after.patch).toBe(initial.patch)
    expect(on.json.activation[name].state).toBe('live')
    expect(other.update).not.toHaveBeenCalled()
    expect(other.fiber).toBeDefined()
  })

  it('keeps a guarded row and a user-disabled component off through off, off, on, and restores the user patch byte for byte (#1150)', async () => {
    const name = 'dsh-rev-guard'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: rev-main',
      `      name: '${name}'`,
      '    - id: rev-user-off',
      `      name: '${name}/user-off'`,
      '    - id: rev-guarded',
      `      name: '${name}/guarded'`,
      '      disabled: !!js "[...ctx.loader.entries()].some(entry => entry.options.id === \'x\')"',
    ])
    const path = join(profileDir('web'), 'cordis.patch.yml')
    const userPatch = '- id: rev-user-off\n  disabled: true\n  config:\n    keep: me\n'
    writeFileSync(path, userPatch)
    bed = createTestbed()
    const main = entry(name, 'rev-main', null)
    const userOff = entry(`${name}/user-off`, 'rev-user-off', true)
    const guarded = entry(`${name}/guarded`, 'rev-guarded', true)
    bed.loaderEntries.push(main, userOff, guarded)
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })).status).toBe(200)
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })).status).toBe(200)
    const off = readFileSync(path, 'utf8')
    expect((off.match(/package-switch/g) ?? []).length).toBeLessThanOrEqual(2)
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: true })).status).toBe(200)
    expect(readFileSync(path, 'utf8')).toBe(userPatch)
    expect(main.fiber).toBeDefined()
    expect(userOff.fiber).toBeUndefined()
    expect(guarded.fiber).toBeUndefined()
    const calls = guarded.update.mock.calls.map(c => (c[0] as { disabled: boolean | null }).disabled)
    expect(calls.filter(v => v !== true)).toEqual([])
    const listing = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listing.json.patchDisabled).not.toContain(name)
  })

  it.each(['ordinary', 'carrier', 'group'])('refuses a read-only component patch before leaving a %s switch half-off (#1225)', async (kind) => {
    const name = 'dsh-audit-off-write'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: audit-off-main',
      `      name: '${name}'`,
      '    - id: audit-off-extra',
      `      name: '${name}/extra'`,
      ...(kind === 'carrier' ? ['- id: preset-standard', '  inject: [auditCarrier]'] : []),
    ])
    const path = join(profileDir('web'), 'cordis.patch.yml')
    const userPatch = '- id: audit-off-extra\n  disabled: true\n  config:\n    keep: true\n'
    writeFileSync(path, userPatch)
    const manifest = readManifestAt(fake.profileDir)
    const previousBundles = ['dsh-before', name, 'dsh-after']
    manifest.dsh = { profile: { bundles: previousBundles } }
    writeFileSync(manifestPath(), JSON.stringify(manifest))
    bed = createTestbed()
    const main = entry(name, 'audit-off-main', null)
    const extra = entry(`${name}/extra`, 'audit-off-extra', true)
    bed.loaderEntries.push(main, extra)
    if (kind === 'group') {
      await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'components' })
      await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'components', members: [name] })
    }
    const request = (enabled: boolean) => kind === 'group'
      ? bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'components', enabled })
      : bed.dispatch('POST', '/dsh-market/toggle', { name, enabled })
    chmodSync(path, 0o444)
    try {
      const refusal = await request(false)
      expect({
        status: refusal.status,
        disabled: hot.disabled.has(name),
        main: main.fiber !== undefined,
        bundles: readManifestAt(fake.profileDir).dsh?.profile?.bundles,
        patch: readFileSync(path, 'utf8'),
      }).toEqual({
        status: kind === 'group' ? 400 : 502,
        disabled: false,
        main: true,
        bundles: previousBundles,
        patch: userPatch,
      })
      if (kind === 'group') {
        expect(refusal.json.error).toContain('文件不可写')
        expect(refusal.json.restartMembers).toEqual([])
      } else {
        expect(refusal.json.patchWrite).toMatchObject({ ok: false })
        expect(refusal.json.reason).toContain('文件不可写')
        expect(refusal.json.restart).toBe(false)
      }
    } finally {
      chmodSync(path, 0o644)
    }
    expect((await request(false)).status).toBe(200)
    expect(hot.disabled.has(name)).toBe(true)
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles).toEqual(['dsh-before', 'dsh-after'])
    expect(readFileSync(path, 'utf8')).toContain('package-switch ' + name)
    if (kind === 'carrier') expect(main.update).not.toHaveBeenCalled()

    bed.dispose()
    bed = createTestbed()
    expect((await bed.dispatch('GET', '/dsh-market/installed')).json.disabled).toContain(name)
    expect((await request(true)).status).toBe(200)
    expect(hot.disabled.has(name)).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe(userPatch)
  })

  it.each(['unchanged', 'unrelated bundle edit', 'external patch edit'])('compensates a failed state write with %s (#1225)', async (change) => {
    const name = 'dsh-audit-state-fault'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: state-main',
      '      name: ' + name,
      '    - id: state-extra',
      '      name: ' + name + '/extra',
    ])
    const patchPath = join(fake.profileDir, 'cordis.patch.yml')
    const lock = join(fake.profileDir, 'package.json.lock')
    const userPatch = '\uFEFF- id: state-extra\n  disabled: true\n  config:\n    keep: true\n'
    writeFileSync(patchPath, userPatch)
    const bundles = ['dsh-before', name, 'dsh-after']
    const manifest = readManifestAt(fake.profileDir)
    manifest.dsh = { profile: { bundles } }
    writeFileSync(manifestPath(), JSON.stringify(manifest))
    bed = createTestbed()
    const main = entry(name, 'state-main', null)
    bed.loaderEntries.push(main, entry(name + '/extra', 'state-extra', true))
    let checked: { locked: boolean; bundles?: string[]; patch: string } | undefined
    let editorPatch: string | undefined
    hot.failStateWrite = () => {
      const manifest = readManifestAt(fake.profileDir)
      checked = { locked: existsSync(lock), bundles: manifest.dsh?.profile?.bundles, patch: readFileSync(patchPath, 'utf8') }
      if (change === 'unrelated bundle edit') {
        manifest.dependencies = { ...manifest.dependencies, 'dsh-external': '2.0.0' }
        manifest.dsh = { profile: { bundles: ['dsh-before', 'dsh-after', 'dsh-external'] } }
        writeFileSync(manifestPath(), JSON.stringify(manifest))
      }
      if (change === 'external patch edit') {
        editorPatch = checked.patch + '- id: external-edit\n  disabled: true\n'
        writeFileSync(patchPath, editorPatch)
      }
      throw new Error('injected state write refusal')
    }
    let refusal
    try {
      refusal = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })
    } finally {
      hot.failStateWrite = undefined
    }
    expect(refusal.status).toBe(502)
    expect(refusal.json.restart).toBe(false)
    expect(checked).toMatchObject({ locked: true, bundles: ['dsh-before', 'dsh-after'] })
    expect(checked?.patch).toContain('package-switch ' + name)
    expect(main.update).not.toHaveBeenCalled()
    expect(main.fiber).toBeDefined()
    expect(hot.disabled.has(name)).toBe(false)
    expect(existsSync(lock)).toBe(false)
    const manifestAfter = readManifestAt(fake.profileDir)
    if (change === 'unrelated bundle edit') {
      expect(manifestAfter.dsh?.profile?.bundles).toEqual([...bundles, 'dsh-external'])
      expect(manifestAfter.dependencies?.['dsh-external']).toBe('2.0.0')
    } else {
      expect(manifestAfter.dsh?.profile?.bundles).toEqual(bundles)
    }
    expect(readFileSync(patchPath, 'utf8')).toBe(editorPatch ?? userPatch)
    if (change === 'external patch edit') {
      expect(refusal.json.reason).toContain('配置没能恢复')
    } else {
      expect(refusal.json.reason).toContain('保存停用状态失败')
    }
  })

  it('removes a carrier with all its own components off and preserves those choices (#1225)', async () => {
    bed.dispose()
    seedPackage(tui, tuiPatch())
    const patchPath = join(fake.profileDir, 'cordis.patch.yml')
    const before = '- id: dsh-tui-storage\n  disabled: true\n- id: dsh-tui-storage-domain\n  disabled: true\n'
    writeFileSync(patchPath, before)
    bed = createTestbed()
    const main = entry(tui + '/storage', 'dsh-tui-storage', true)
    const extra = entry(tui + '/storage-domain', 'dsh-tui-storage-domain', true)
    bed.loaderEntries.push(main, extra)
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: tui, enabled: false })
    expect(off.status).toBe(200)
    expect(off.json.restart).toBe(true)
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles).toEqual([])
    const after = readFileSync(patchPath, 'utf8')
    expect(after.startsWith(before)).toBe(true)
    expect(after.match(/package-switch/g)).toHaveLength(1)
    bed.dispose()
    bed = createTestbed()
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: tui, enabled: true })
    expect(on.status).toBe(502)
    expect(on.json.reason).toContain('官方插件')
    expect(readFileSync(patchPath, 'utf8')).toBe(after)
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles).toEqual([])
    expect(main.update).not.toHaveBeenCalled()
    expect(extra.update).not.toHaveBeenCalled()
  })

  it('keeps a grouped partial result when one member still needs a user component selection (#1225)', async () => {
    bed.dispose()
    const blocked = 'dsh-audit-off-choice'
    const peer = 'dsh-audit-group-peer'
    seedPackage(blocked, [
      '- insert:',
      '    - id: group-1',
      '      name: ' + blocked,
      '    - id: group-2',
      '      name: ' + blocked + '/extra',
    ])
    const patchPath = join(fake.profileDir, 'cordis.patch.yml')
    const userPatch = '- id: group-1\n  disabled: true\n- id: group-2\n  disabled: true\n'
    writeFileSync(patchPath, userPatch)
    const manifest = readManifestAt(fake.profileDir)
    manifest.dependencies = { ...manifest.dependencies, [peer]: '1.0.0' }
    writeFileSync(manifestPath(), JSON.stringify(manifest))
    hot.disabled.add(peer)
    bed = createTestbed()
    const main = entry(blocked, 'group-1', true)
    const extra = entry(blocked + '/extra', 'group-2', true)
    bed.loaderEntries.push(main, extra)
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'audit' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'audit', members: [blocked, peer] })
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: blocked, enabled: false })
    expect(off.status).toBe(200)
    expect(hot.disabled.has(blocked)).toBe(false)
    const result = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'audit', enabled: true })
    expect(result.status).toBe(400)
    expect(result.json).toMatchObject({ partial: true, disabled: [], restartMembers: [] })
    expect(result.json.error).toContain('官方插件')
    expect(main.update).not.toHaveBeenCalled()
    expect(extra.update).not.toHaveBeenCalled()
    expect(readFileSync(patchPath, 'utf8')).toBe(userPatch)
  })

  it.each([true, false])('restores the explicit disabled=%s of numeric component ID 42 (#1225)', async (disabled) => {
    const name = 'dsh-audit-numeric-choice'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: numeric-main',
      `      name: '${name}'`,
      '    - id: 42',
      `      name: '${name}/extra'`,
      ...(disabled ? [] : ['      disabled: true']),
    ])
    const path = join(profileDir('web'), 'cordis.patch.yml')
    const userPatch = `- id: 42\n  disabled: ${String(disabled)}\n  config:\n    keep: true\n`
    writeFileSync(path, userPatch)
    bed = createTestbed()
    const main = entry(name, 'numeric-main', null)
    const extra = entry(`${name}/extra`, 42, disabled)
    bed.loaderEntries.push(main, extra)
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })).status).toBe(200)
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: true })).status).toBe(200)
    expect({
      main: main.fiber !== undefined,
      extra: extra.fiber !== undefined,
      patch: readFileSync(path, 'utf8'),
    }).toEqual({ main: true, extra: !disabled, patch: userPatch })
  })

  it.each(['completes', 'coalesces off and on', 'waits past the deadline', 'fails the peer gate'])('never hot-mounts a second copy when the host %s (#1225)', async (outcome) => {
    const name = 'dsh-audit-native-replay'
    const coalesced = outcome === 'coalesces off and on'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: replay-main',
      '      name: ' + name,
      '    - id: 42',
      '      name: ' + name + '/extra',
      ...(coalesced ? [] : ['      disabled: true']),
    ])
    const path = join(fake.profileDir, 'cordis.patch.yml')
    const userPatch = '- id: 42\n  disabled: ' + String(coalesced) + '\n  config:\n    keep: true\n'
    writeFileSync(path, userPatch)
    bed = createTestbed({ hostReplayWaitMs: outcome === 'completes' ? 900 : 50 })
    const main = entry(name, 'replay-main', null)
    const extra = entry(name + '/extra', 42, coalesced)
    bed.loaderEntries.push(main, extra)
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })).status).toBe(200)
    // The real Desktop HMR removes the stopped bundle's rows while it is
    // out of the manifest. Only the host can restore their full settings.
    if (!coalesced) bed.loaderEntries.length = 0
    const offPatch = readFileSync(path, 'utf8')
    let primaryTimer: ReturnType<typeof setTimeout> | undefined
    let secondaryTimer: ReturnType<typeof setTimeout> | undefined
    try {
      if (outcome === 'fails the peer gate') {
        const file = join(fake.profileDir, 'node_modules', name, 'package.json')
        const manifest = JSON.parse(readFileSync(file, 'utf8'))
        manifest.peerDependencies = { '@deepseek-ai/dsh': '^0.1.0-rc.6' }
        writeFileSync(file, JSON.stringify(manifest))
        gateFacts.runtimeVersion = '0.2.0'
        await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'replay' })
        await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'replay', members: [name] })
        const result = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'replay', enabled: true })
        expect(result.status).toBe(400)
        expect(result.json.disabled).toContain(name)
        expect(result.json.error).toContain('开了也不会生效')
        expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles).not.toContain(name)
        expect(readFileSync(path, 'utf8')).toBe(offPatch)
      } else {
        if (outcome === 'completes') {
          primaryTimer = setTimeout(() => bed.loaderEntries.push(entry(name, 'replay-main', null)), 10)
          secondaryTimer = setTimeout(() => bed.loaderEntries.push(entry(name + '/extra', 42, false)), 70)
        }
        const result = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: true })
        expect(result.status).toBe(200)
        expect(result.json.restart).toBe(outcome === 'waits past the deadline')
        if (coalesced) {
          expect(main.fiber).toBeDefined()
          expect(extra.fiber).toBeUndefined()
        }
        if (outcome === 'completes') expect(result.json.activation[name].state).toBe('live')
        expect(readFileSync(path, 'utf8')).toBe(userPatch)
      }
      expect(hot.mounts).not.toContain(name)
    } finally {
      clearTimeout(primaryTimer)
      clearTimeout(secondaryTimer)
    }
  })

  it.each([false, true])('keeps all user-disabled components with a stored market OFF flag = %s (#1225)', async (staleOff) => {
    const name = 'dsh-audit-user-all-off'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: all-off-main',
      `      name: '${name}'`,
      '    - id: all-off-extra',
      `      name: '${name}/extra'`,
    ])
    const path = join(profileDir('web'), 'cordis.patch.yml')
    const userPatch = '- id: all-off-main\n  disabled: true\n  config:\n    keep: true\n- id: all-off-extra\n  disabled: true\n'
    writeFileSync(path, userPatch)
    if (staleOff) hot.disabled.add(name)
    bed = createTestbed()
    const main = entry(name, 'all-off-main', true)
    const extra = entry(`${name}/extra`, 'all-off-extra', true)
    bed.loaderEntries.push(main, extra)
    await new Promise(resolve => setTimeout(resolve, 0))
    const reply = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: true })
    expect({
      status: reply.status,
      active: [main, extra].map(row => row.fiber !== undefined),
      patch: readFileSync(path, 'utf8'),
    }).toEqual({ status: 502, active: [false, false], patch: userPatch })
    expect(reply.json.reason).toContain('官方插件')
    expect(reply.json.restart).toBe(false)
    expect(hot.disabled.has(name)).toBe(staleOff)
  })

  it('restores a legacy whole-package disable without inventing prior component settings (#1150)', async () => {
    const name = 'dsh-audit-legacy'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: main-legacy',
      `      name: '${name}'`,
      '    - id: extra-legacy',
      `      name: '${name}/extra'`,
    ])
    const path = join(profileDir('web'), 'cordis.patch.yml')
    writeFileSync(path, '- id: main-legacy\n  disabled: true\n- id: extra-legacy\n  disabled: true\n')
    hot.disabled.add(name)
    bed = createTestbed()
    const primary = entry(name, 'main-legacy', true)
    const optional = entry(`${name}/extra`, 'extra-legacy', true)
    bed.loaderEntries.push(primary, optional)
    // Let the boot replay finish before requesting an enable.
    await new Promise(resolve => setTimeout(resolve, 0))
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: true })
    expect(on.status).toBe(200)
    expect(on.json.disabled).not.toContain(name)
    expect(primary.fiber).toBeDefined()
    expect(optional.fiber).toBeDefined()
    expect(load(readFileSync(path, 'utf8'))).toEqual([])
  })

  it.each([false, true])('keeps a default-off component off through a full switch with explicit default override = %s (#1150)', async (explicit) => {
    const name = 'dsh-audit-default'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: main-default',
      `      name: '${name}'`,
      '    - id: opt-in-default',
      `      name: '${name}/opt-in'`,
      '      disabled: true',
    ])
    const path = join(profileDir('web'), 'cordis.patch.yml')
    const userPatch = explicit ? '- id: opt-in-default\n  disabled: true\n' : '[]\n'
    writeFileSync(path, userPatch)
    bed = createTestbed()
    const primary = entry(name, 'main-default', null)
    const optIn = entry(`${name}/opt-in`, 'opt-in-default', true)
    bed.loaderEntries.push(primary, optIn)

    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })).status).toBe(200)
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: true })).status).toBe(200)
    expect(primary.fiber).toBeDefined()
    expect(optIn.fiber).toBeUndefined()
    expect(readFileSync(path, 'utf8')).toBe(userPatch)
  })

  it('restores from the owned patch overlays even if the market state was lost (#1150)', async () => {
    const name = 'dsh-audit-recovered'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: recovered-main',
      `      name: '${name}'`,
      '    - id: recovered-extra',
      `      name: '${name}/extra'`,
    ])
    const path = join(profileDir('web'), 'cordis.patch.yml')
    const userPatch = '- id: recovered-extra\n  disabled: true\n'
    writeFileSync(path, userPatch)
    bed = createTestbed()
    bed.loaderEntries.push(entry(name, 'recovered-main', null), entry(`${name}/extra`, 'recovered-extra', true))
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })).status).toBe(200)

    // An independent Market instance boots without the previous disable set.
    // The profile still owns the only temporary block it needs to remove.
    bed.dispose()
    hot.disabled.clear()
    bed = createTestbed()
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: true })).status).toBe(200)
    expect(readFileSync(path, 'utf8')).toBe(userPatch)
    expect((await bed.dispatch('GET', '/dsh-market/installed')).json.patchDisabled).not.toContain(name)
  })

  it('still switches on the rows of a non-carrier that carries no guard', async () => {
    const ordinary = 'dsh-guarded'
    bed.dispose()
    seedPackage(ordinary, [
      '- insert:',
      `    - id: ${ordinary}`,
      `      name: '${ordinary}'`,
      '    - id: dsh-guarded-extra',
      `      name: '${ordinary}/extra'`,
      '      disabled: !!js "process.platform === \'win32\'"',
    ])
    bed = createTestbed()
    const plain = entry(ordinary, ordinary, true)
    const guarded = entry(`${ordinary}/extra`, 'dsh-guarded-extra', true)
    bed.loaderEntries.push(plain, guarded)

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: ordinary, enabled: true })

    expect(on.status).toBe(200)
    // The row the environment keeps off stays off; the rest of the package
    // still comes up in this process.
    expect(guarded.update).not.toHaveBeenCalled()
    expect(guarded.options.disabled).toBe(true)
    expect(plain.options.disabled).toBeNull()
    expect(plain.fiber).toBeDefined()
  })

  it('leaves an expression-guarded row with a numeric YAML id off while enabling its sibling', async () => {
    const name = 'dsh-guarded-number'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: ordinary-row',
      `      name: '${name}'`,
      '    - id: 42',
      `      name: '${name}/guarded'`,
      '      disabled: !!js "true"',
    ])
    bed = createTestbed()
    const ordinary = entry(name, 'ordinary-row', true)
    const guarded = entry(`${name}/guarded`, 42, true)
    bed.loaderEntries.push(ordinary, guarded)

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: true })

    expect(on.status).toBe(200)
    expect(ordinary.fiber).toBeDefined()
    expect(guarded.update).not.toHaveBeenCalled()
    expect(guarded.options.disabled).toBe(true)
    expect(guarded.fiber).toBeUndefined()
  })

  it('switches an official subagent provider bundle: its prefix is not host infrastructure (#1469)', async () => {
    const name = '@deepseek-ai/dsh-subagent-codex'
    bed.dispose()
    seedPackage(name, [
      '- insert:',
      '    - id: subagent-codex',
      `      name: '${name}'`,
      '    - id: tool-subagent-codex',
      "      name: '@deepseek-ai/dsh-tool-subagent'",
    ])
    bed = createTestbed()
    const row = entry(name, 'subagent-codex', null)
    bed.loaderEntries.push(row)

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })

    expect(off.status, JSON.stringify(off.json)).toBe(200)
    expect(row.options.disabled).toBe(true)
  })

  it('still refuses the subagent seam and its in-process backends as host infrastructure', async () => {
    for (const name of [
      '@deepseek-ai/dsh-subagent',
      '@deepseek-ai/dsh-subagent-fork-in-process',
      '@deepseek-ai/dsh-subagent-spawn-in-process',
    ]) {
      bed.dispose()
      seedPackage(name, [
        '- insert:',
        `    - id: ${name.split('/')[1]}`,
        `      name: '${name}'`,
      ])
      bed = createTestbed()

      const refused = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })

      expect(refused.status, name).toBe(403)
      expect(String(refused.json.error)).toContain('host infrastructure')
    }
  })
})

describe('generic enable/disable toggle (#60)', () => {
  function installNpm(name: string, dsh: Record<string, unknown> = {}): Promise<void> {
    fake.npm[name] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    return bed.dispatch('POST', '/dsh-market/install', { url: `https://github.com/o/${name}` }).then(() => undefined)
  }

  it('rejects direct enable and disable requests for a declared library without changing state (#995)', async () => {
    const manifestPath = join(fake.profileDir, 'package.json')
    const manifest = readManifestAt(fake.profileDir)
    manifest.dependencies ??= {}
    manifest.dependencies['dsh-shared'] = '^0.1.7'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const libraryDir = join(fake.profileDir, 'node_modules', 'dsh-shared')
    mkdirSync(libraryDir, { recursive: true })
    writeFileSync(join(libraryDir, 'package.json'), JSON.stringify({ name: 'dsh-shared', version: '0.1.7', dsh: { kind: 'library' }, main: 'lib/index.js' }))
    expect((await bed.dispatch('GET', '/dsh-market/installed')).json.installed['dsh-shared']).toBe('^0.1.7')
    const statePath = join(fake.profileDir, '.dsh-market', 'state.json')
    const stateBefore = existsSync(statePath) ? readFileSync(statePath, 'utf8') : null
    const manifestBefore = readFileSync(manifestPath, 'utf8')

    for (const enabled of [false, true]) {
      const response = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-shared', enabled })
      expect(response.status).toBe(400)
      expect(response.json.error).toContain('library')
      expect(existsSync(statePath) ? readFileSync(statePath, 'utf8') : null).toBe(stateBefore)
      expect(readFileSync(manifestPath, 'utf8')).toBe(manifestBefore)
      expect(hot.disabled.has('dsh-shared')).toBe(false)
    }
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.disabled).not.toContain('dsh-shared')
    expect(listed.json.activation['dsh-shared']).toMatchObject({ state: 'inert', library: true })
  })

  it('disables and re-enables a declared library observed in the loader (#995)', async () => {
    const manifest = readManifestAt(fake.profileDir)
    manifest.dependencies['loaded-library'] = '^0.1.7'
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
    const libraryDir = join(fake.profileDir, 'node_modules', 'loaded-library')
    mkdirSync(libraryDir, { recursive: true })
    writeFileSync(join(libraryDir, 'package.json'), JSON.stringify({ name: 'loaded-library', version: '0.1.7', dsh: { kind: 'library' }, main: 'index.js' }))
    writeFileSync(join(libraryDir, 'index.js'), '')
    const entry: Testbed['loaderEntries'][number] = {
      options: { id: 'loaded-library', name: 'loaded-library', disabled: null } as never,
      fiber: {},
      update: vi.fn(async ({ disabled }) => {
        entry.options.disabled = disabled
        entry.fiber = disabled === true ? undefined : {}
      }),
    }
    bed.loaderEntries.push(entry)

    const before = await bed.dispatch('GET', '/dsh-market/installed')
    expect(before.json.activation['loaded-library']).toMatchObject({ state: 'live', hot: true })
    expect(before.json.activation['loaded-library'].library).not.toBe(true)

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'loaded-library', enabled: false })
    expect(off.status).toBe(200)
    expect(entry.fiber).toBeUndefined()
    expect(off.json.disabled).toContain('loaded-library')
    const disabled = await bed.dispatch('GET', '/dsh-market/installed')
    expect(disabled.json.activation['loaded-library']).toMatchObject({ state: 'disabled', hot: false })
    expect(disabled.json.activation['loaded-library'].library).not.toBe(true)

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'loaded-library', enabled: true })
    expect(on.status).toBe(200)
    expect(entry.fiber).toBeDefined()
    expect(on.json.disabled).not.toContain('loaded-library')
    expect((await bed.dispatch('GET', '/dsh-market/installed')).json.activation['loaded-library'])
      .toMatchObject({ state: 'live', hot: true })
  })

  it('toggles a hot-mounted plugin off and back on, persisting the disable list', async () => {
    await installNpm('dsh-loop')
    expect(hot.mounts).toEqual(['dsh-loop'])

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(off.status).toBe(200)
    expect(off.json.ok).toBe(true)
    expect(hot.mounts).toEqual([])
    expect(hot.disabled.has('dsh-loop')).toBe(true)
    expect(off.json.disabled).toContain('dsh-loop')

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.disabled).toContain('dsh-loop')
    expect(listed.json.activation['dsh-loop'].state).not.toBe('live')

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })
    expect(on.status).toBe(200)
    expect(hot.mounts).toEqual(['dsh-loop'])
    expect(hot.disabled.has('dsh-loop')).toBe(false)
    expect(on.json.activation['dsh-loop'].state).toBe('live')
  })

  it('does not call a package disabled over a row it ships switched off itself (#876)', async () => {
    // The report's shape: dsh-mnemon ships four `mnemon-strategy-*` rows as
    // opt-in, and the user patch layer repeats ONE of them (a restored
    // backup did). The card said 「已停用 / 重启后保持关闭」 about a plugin
    // that was running, and its enable button then force-opened the other
    // opt-in rows — "stays off until selected" rows switched on by a bug fix.
    await installNpm('dsh-loop')
    mkdirSync(join(fake.profileDir, 'node_modules', 'dsh-loop'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'cordis.patch.yml'), [
      '- insert:',
      '    - id: loop-core',
      '      name: dsh-loop',
      '    - id: loop-opt-in',
      '      name: dsh-loop-opt-in',
      '      disabled: true',
      '',
    ].join('\n'))
    const patchPath = join(fake.profileDir, 'cordis.patch.yml')
    writeFileSync(patchPath, '- id: loop-opt-in\n  disabled: true\n')

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.patch?.disables).toContain('loop-opt-in')
    expect(listed.json.patchDisabled).not.toContain('dsh-loop')
    expect(listed.json.activation['dsh-loop'].state).not.toBe('disabled')

    // Turning the package on cleans the block its earlier disable left on the
    // opt-in row, and never force-enables one: no `disabled: false` appears.
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })
    expect(on.status).toBe(200)
    expect(on.json.activation['dsh-loop'].state).not.toBe('disabled')
    const written = readFileSync(patchPath, 'utf8')
    // The stale block on the opt-in row is gone...
    expect(written).not.toContain('loop-opt-in')
    // ...and that row was NOT force-enabled. The package's own row still gets
    // its `disabled: false` (enableRow's standing behaviour), so exactly one
    // such block means the opt-in row never reached that path.
    expect(written.match(/disabled: false/gu)).toHaveLength(1)
  })

  it('does not force-open an opt-in row the user layer holds closed with a longer entry (#1110)', async () => {
    // Same rule as #876, but the user's block is a LONG entry — it carries a
    // `name`, so `rewriteRowBlocks` will not cut it up (#821) and the block
    // cannot be removed. `enableRow`'s force-enable then appended
    // `disabled: false` AFTER that entry, and the host composes later entries
    // last: the opt-in row was switched on by turning the package on.
    await installNpm('dsh-loop')
    mkdirSync(join(fake.profileDir, 'node_modules', 'dsh-loop'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'cordis.patch.yml'), [
      '- insert:',
      '    - id: loop-core',
      '      name: dsh-loop',
      '    - id: loop-opt-in',
      '      name: dsh-loop-opt-in',
      '      disabled: true',
      '',
    ].join('\n'))
    const patchPath = join(fake.profileDir, 'cordis.patch.yml')
    const own = '- id: loop-opt-in\n  name: dsh-loop-opt-in\n  disabled: true\n'
    writeFileSync(patchPath, own)

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })

    expect(on.status).toBe(200)
    const written = readFileSync(patchPath, 'utf8')
    // The user's entry is exactly as it was, and nothing was appended over it.
    expect(written.startsWith(own)).toBe(true)
    expect(written).not.toContain('- id: loop-opt-in\n  disabled: false')
    // The package's own row still gets its standing `disabled: false`.
    expect(written.match(/disabled: false/gu)).toHaveLength(1)
  })

  it('never writes a literal override over a row the bundle decides with an expression (#1043)', async () => {
    // The report's shape: a package ships rows with `disabled: !!js …`
    // conditions — the bundle itself decides, per host, at compose time. The
    // toggle read only literal `disabled: true` as a row it must not
    // force-open, so enabling the package appended `disabled: false` over
    // the condition, switched the row on in an environment that keeps it
    // off, and the next install's activation check failed and rolled the
    // manifest back. Enabling must leave such rows to their expressions.
    await installNpm('dsh-loop')
    mkdirSync(join(fake.profileDir, 'node_modules', 'dsh-loop'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'cordis.patch.yml'), [
      '- insert:',
      '    - id: loop-core',
      '      name: dsh-loop',
      '    - id: loop-tui',
      '      name: dsh-loop-tui',
      '      disabled: !!js >-',
      "        [...ctx.loader.entries()].some(entry => entry.options.id === 'dsh-tui' && !entry.disabled)",
      '',
    ].join('\n'))
    const patchPath = join(fake.profileDir, 'cordis.patch.yml')
    writeFileSync(patchPath, '[]\n')

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })
    expect(on.status).toBe(200)
    const written = readFileSync(patchPath, 'utf8')
    // The plain row keeps its standing `disabled: false`...
    expect(written.match(/disabled: false/gu)).toHaveLength(1)
    // ...and the expression-decided row was left to its condition: no
    // literal override, so no phantom enable in an environment without
    // the TUI services.
    expect(written).not.toContain('loop-tui')

    // A stale literal disable the user layer held on the expression row is
    // still cleaned up — removing it restores the expression's authority,
    // which is never a force-enable.
    writeFileSync(patchPath, '- id: loop-tui\n  disabled: true\n')
    const again = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })
    expect(again.status).toBe(200)
    expect(readFileSync(patchPath, 'utf8')).not.toContain('loop-tui')
  })

  it('a group the bundle gates with an expression comes back after the market switched it off (#1305)', async () => {
    // dsh-mnemon's shape: one `group: true` row whose `disabled` is an
    // expression, with the components nested under it. Switching the package
    // off wrote a literal `disabled: true` on that row; switching it on
    // treated the row as "decided by its expression" and left the market's own
    // literal in place, so the group stayed closed under every boot.
    await installNpm('dsh-loop')
    mkdirSync(join(fake.profileDir, 'node_modules', 'dsh-loop'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'cordis.patch.yml'), [
      '- insert:',
      '    - id: loop-bundle',
      '      name: dsh-loop/bundle',
      '      group: true',
      '      disabled: !!js >-',
      "        (() => false)()",
      '      config:',
      '        - id: loop',
      '          name: dsh-loop',
      '        - id: loop-source',
      '          name: dsh-loop-source',
      '',
    ].join('\n'))
    const patchPath = join(fake.profileDir, 'cordis.patch.yml')
    writeFileSync(patchPath, '[]\n')

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(off.status).toBe(200)
    const afterOff = readFileSync(patchPath, 'utf8')

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })
    expect(on.status).toBe(200)
    const afterOn = readFileSync(patchPath, 'utf8')
    expect(afterOff).toContain('loop-bundle')
    expect(afterOn).not.toMatch(/disabled: true/u)

    // The same package switched off by an older market, which wrote plain rows
    // without the package-switch marker (the reporter's file): switching it on
    // has to clear the group row's literal as well as the components'.
    writeFileSync(patchPath, [
      '- id: loop-bundle',
      '  disabled: true',
      '- id: loop',
      '  disabled: true',
      '- id: loop-source',
      '  disabled: true',
      '',
    ].join('\n'))
    const again = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })
    expect(again.status).toBe(200)
    expect(readFileSync(patchPath, 'utf8')).not.toContain('loop-bundle')
  })

  it('still switches a package off through its own rows, opt-in or not', async () => {
    // The other half: a disable has to reach every row, or the package comes
    // back half-on.
    await installNpm('dsh-loop')
    mkdirSync(join(fake.profileDir, 'node_modules', 'dsh-loop'), { recursive: true })
    writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'cordis.patch.yml'), [
      '- insert:',
      '    - id: loop-core',
      '      name: dsh-loop',
      '    - id: loop-opt-in',
      '      name: dsh-loop-opt-in',
      '      disabled: true',
      '',
    ].join('\n'))
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    const patch = readFileSync(join(fake.profileDir, 'cordis.patch.yml'), 'utf8')
    expect(patch).toContain('loop-core')
    expect(patch).toContain('loop-opt-in')
  })

  it('toggles a bundle-layer entry through setEntryDisabled', async () => {
    fake.repos['github:o/blue-whale'] = {
      name: 'dsh-blue-whale',
      manifest: { dsh: { bundle: { patch: './x.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/blue-whale' })
    hot.mounts = [] // bundle-layer: loaded by the loader, never a hot mount
    const entry = {
      options: { id: 'dsh-blue-whale', name: 'dsh-blue-whale', disabled: null as boolean | null },
      fiber: {} as unknown,
      update: vi.fn(async (options: { disabled: boolean | null }) => {
        entry.options.disabled = options.disabled
        if (options.disabled === true) entry.fiber = undefined
        else entry.fiber = {}
      }),
    }
    bed.loaderEntries.push(entry)

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-blue-whale', enabled: false })
    expect(off.status).toBe(200)
    expect(entry.options.disabled).toBe(true)
    expect(entry.fiber).toBeUndefined()
    expect(hot.disabled.has('dsh-blue-whale')).toBe(true)

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-blue-whale', enabled: true })
    expect(on.status).toBe(200)
    expect(entry.options.disabled).toBeNull()
    expect(entry.fiber).toBeDefined()
    expect(hot.disabled.has('dsh-blue-whale')).toBe(false)
  })

  it('does not ask for a restart when the live entry is a SUBPATH one (#646)', async () => {
    // The `restart` decision is `enabled ? !liveAfter : liveAfter`, and
    // `liveAfter` asks `liveNames().has(packageName)`. An entry named
    // `dsh-blue-whale/lib/index.js` never puts that string in the set, so a
    // plugin that is UP was reported as needing a restart — the user
    // restarts, nothing changes, and the plugin was running the whole time.
    fake.repos['github:o/blue-whale'] = {
      name: 'dsh-blue-whale',
      manifest: { dsh: { bundle: { patch: './x.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js'],
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/blue-whale' })
    hot.mounts = [] // bundle-layer: the loader entry is what makes it live
    const entry = {
      options: { id: 'dsh-blue-whale-host', name: 'dsh-blue-whale/lib/index.js', disabled: null as boolean | null },
      fiber: {} as unknown,
      update: vi.fn(async (options: { disabled: boolean | null }) => {
        entry.options.disabled = options.disabled
        entry.fiber = options.disabled === true ? undefined : {}
      }),
    }
    bed.loaderEntries.push(entry)

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-blue-whale', enabled: true })
    expect(on.status).toBe(200)
    expect(entry.fiber).toBeDefined()
    expect(on.json.activation['dsh-blue-whale'].state).toBe('live')
    expect(on.json.restart).toBeFalsy()
  })

  /** Whether the entry was pushed down: setEntryDisabled calls update(options, false, true). */
  const pushedDown = (entry: Testbed['loaderEntries'][number]): boolean =>
    (entry.update as ReturnType<typeof vi.fn>).mock.calls.some(call => (call[0] as { disabled?: unknown })?.disabled === true)

  /** A bundle-layer plugin with a real row, installed and live, as the tests below need. */
  async function installPatchy(): Promise<{ userPatch: string; entry: Testbed['loaderEntries'][number] }> {
    fake.repos['github:o/dsh-patchy'] = {
      name: 'dsh-patchy',
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-patchy' })
    hot.mounts = []
    writeFileSync(join(profileDir('web'), 'node_modules', 'dsh-patchy', 'cordis.patch.yml'), "- insert:\n    - id: dsh-patchy\n      name: 'dsh-patchy'\n")
    const entry: Testbed['loaderEntries'][number] = {
      options: { id: 'dsh-patchy', name: 'dsh-patchy', disabled: null as boolean | null } as never,
      fiber: {},
      update: vi.fn(async (options: { disabled: boolean | null }) => {
        entry.options.disabled = options.disabled
        entry.fiber = options.disabled === true ? undefined : {}
      }),
    }
    bed.loaderEntries.push(entry)
    return { userPatch: join(profileDir('web'), 'cordis.patch.yml'), entry }
  }

  it('follows an enable made on DSH\'s own plugin page instead of switching it back off (#696)', async () => {
    // The market disables; DSH's Settings → Plugins page then enables the
    // row the way it does — flipping it in place to `disabled: false`. The
    // self-heal guard used to see the name still on the market's own list
    // and push the fiber straight back down, so the official switch looked
    // broken. The shared patch layer is the newer decision.
    const { userPatch, entry } = await installPatchy()
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: false })
    expect(readFileSync(userPatch, 'utf8')).toContain('- id: dsh-patchy\n  disabled: true\n')

    writeFileSync(userPatch, readFileSync(userPatch, 'utf8').replace('- id: dsh-patchy\n  disabled: true\n', '- id: dsh-patchy\n  disabled: false\n'))
    // The fiber comes back up with the runtime flag cleared, as it does when
    // the host re-applies the patch layer. Without clearing it the guard
    // would have nothing to undo, and this test would pass for no reason.
    entry.options.disabled = null
    entry.fiber = {}
    ;(entry.update as ReturnType<typeof vi.fn>).mockClear()
    bed.emit('internal/plugin', { entry: { options: { name: 'dsh-patchy' } } })
    // Give a fire-and-forget push-down the tick it would need, so "not
    // called" means not called rather than not called YET.
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(pushedDown(entry)).toBe(false)
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.disabled).not.toContain('dsh-patchy')
  })

  it('keeps a default-on Desktop bundle component enabled after the official page enables it (#1196)', async () => {
    const { userPatch, entry } = await installPatchy()
    const profile = profileDir('web')
    const rowId = 'patchy-component'
    const name = 'dsh-patchy'
    writeFileSync(join(profile, 'node_modules', name, 'cordis.patch.yml'), `- insert:\n    - id: ${rowId}\n      name: ${name}\n`)
    Object.assign(entry.options, { id: `include:${rowId}` })
    bed.loaderEntries.push({
      options: { id: 'include', name: 'cordis:include', config: { path: join(profile, 'cordis.yml') } } as never,
      update: vi.fn(async () => {}),
    })

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })
    expect(off.status).toBe(200)
    expect(off.json.disabled).toContain(name)
    expect(entry.fiber).toBeUndefined()

    // The official package switch first selects the bundle. Its component
    // switch then compacts an id/disabled-only override against the bundle's
    // default. It changes the flag in place when the override carries a name.
    expect(addProfileBundle(profile, name)).toBe(true)
    const offPatch = readFileSync(userPatch, 'utf8')
    const rows = load(offPatch) as { id: string; disabled: boolean; name?: string }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: rowId, disabled: true })
    const compacted = Object.keys(rows[0]!).every(key => key === 'id' || key === 'disabled')
    const onPatch = compacted ? '[]\n' : offPatch.replace('disabled: true', 'disabled: false')
    writeFileSync(userPatch, onPatch)
    entry.options.disabled = null
    entry.fiber = {}
    ;(entry.update as ReturnType<typeof vi.fn>).mockClear()
    bed.emit('internal/plugin', { entry })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(pushedDown(entry)).toBe(false)
    expect(entry.fiber).toBeDefined()
    expect(hot.disabled.has(name)).toBe(false)
    expect((await bed.dispatch('GET', '/dsh-market/installed')).json.disabled).not.toContain(name)
    expect(load(onPatch)).toEqual([{ id: rowId, name, disabled: false }])
  })

  it('follows the switch through on, off, on when the row has more keys than the flag (#1099)', async () => {
    // DSH's own plugin page writes the flag after the keys a row already has.
    // The market kept answering "on" here while the listing still said off,
    // and the second "on" left the plugin really off.
    const { userPatch, entry } = await installPatchy()
    const own = "- id: dsh-patchy\n  name: 'dsh-patchy'\n  inject: [ tools ]\n  disabled: true\n"
    writeFileSync(userPatch, own)
    entry.options.disabled = true
    entry.fiber = undefined
    const expectOn = async (on: { status: number; json: any }) => {
      expect(on.status).toBe(200)
      expect(on.json.activation['dsh-patchy'].state).toBe('live')
      const patch = readFileSync(userPatch, 'utf8')
      expect(patch.startsWith(own)).toBe(true)
      const rows = load(patch) as unknown[]
      expect(rows).toHaveLength(2)
      expect(rows[1]).toMatchObject({ id: 'dsh-patchy', disabled: false })
      const listed = await bed.dispatch('GET', '/dsh-market/installed')
      expect(listed.json.patchDisabled).not.toContain('dsh-patchy')
      expect(listed.json.patchForced).toContain('dsh-patchy')
      expect(listed.json.activation['dsh-patchy'].state).toBe('live')
    }

    await expectOn(await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: true }))

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: false })
    expect(off.status).toBe(200)
    expect(off.json.activation['dsh-patchy'].state).toBe('disabled')
    const offPatch = readFileSync(userPatch, 'utf8')
    expect(offPatch.startsWith(own)).toBe(true)
    expect(load(offPatch)).toEqual([
      { id: 'dsh-patchy', name: 'dsh-patchy', inject: ['tools'], disabled: true },
      { id: 'dsh-patchy', name: 'dsh-patchy', disabled: true },
    ])
    const listedOff = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listedOff.json.patchDisabled).toContain('dsh-patchy')
    expect(listedOff.json.patchForced).not.toContain('dsh-patchy')

    await expectOn(await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: true }))
    expect(readFileSync(userPatch, 'utf8').startsWith(own)).toBe(true)
  })

  it('does not read a row that names another module as a decision (#1113)', async () => {
    // The shape a package rename leaves behind: the row's `name` is no longer
    // what the id composes to, and the host skips it — `applyPatches`:
    // `if (name && name !== target.name)`. Counting the flag alone showed the
    // plugin as 「已停用」 while it was running, and answering "off" wrote
    // nothing because that row looked like the user's decision.
    const { userPatch, entry } = await installPatchy()
    const stale = '- id: dsh-patchy\n  name: old-package-name\n  disabled: false\n'
    writeFileSync(userPatch, stale)
    entry.options.disabled = null
    entry.fiber = {}

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.patchDisabled).not.toContain('dsh-patchy')
    expect(listed.json.patchForced).not.toContain('dsh-patchy')

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: false })
    expect(off.status).toBe(200)
    // Its own row, written below the stale one; the stale row is untouched.
    const offPatch = readFileSync(userPatch, 'utf8')
    expect(offPatch.startsWith(stale)).toBe(true)
    expect(load(offPatch)).toEqual([
      { id: 'dsh-patchy', name: 'old-package-name', disabled: false },
      { id: 'dsh-patchy', name: 'dsh-patchy', disabled: true },
    ])
    const listedOff = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listedOff.json.patchDisabled).toContain('dsh-patchy')
  })

  it.each(['present', 'missing'])('keeps a plugin off without an outside enable when the patch is %s', async (patch) => {
    // The guard exists because DSH's own overlay can re-update an entry
    // during activation and wipe the runtime flag; that must still be undone.
    const { userPatch, entry } = await installPatchy()
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: false })
    if (patch === 'missing') rmSync(userPatch)
    entry.options.disabled = null
    entry.fiber = {}
    ;(entry.update as ReturnType<typeof vi.fn>).mockClear()
    bed.emit('internal/plugin', { entry: { options: { name: 'dsh-patchy' } } })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(pushedDown(entry)).toBe(true)
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.disabled).toContain('dsh-patchy')
  })

  it('reads a bundle DSH\'s own page removed from dsh.profile.bundles as off, and puts it back on enable (#696)', async () => {
    // DSH's package-level switch removes a package from dsh.profile.bundles;
    // the market never looked there, so it showed the plugin enabled while
    // nothing loaded, and toggling it in the market flipped patch rows and
    // left it out of the composition for good.
    await installPatchy()
    bed.loaderEntries.length = 0  // after a restart, nothing loaded it
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dsh = { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles: [] } }
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.unbundled).toEqual(['dsh-patchy'])
    expect(listed.json.activation['dsh-patchy'].state).toBe('disabled')

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: true })
    expect(on.status).toBe(200)
    // Back in the composition, so the next boot loads it…
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).toContain('dsh-patchy')
    // …and the enable itself brought it up now, so no restart is asked for.
    expect(on.json.activation['dsh-patchy'].state).toBe('live')
    expect(on.json.restart).toBe(false)
    const again = await bed.dispatch('GET', '/dsh-market/installed')
    expect(again.json.unbundled).toEqual([])
  })

  it('does not read a bundle whose own patch is empty as off when it leaves the list (#813)', async () => {
    // Its bundle row loads nothing, so being out of dsh.profile.bundles is not
    // a switch; an Agent preset row in the user's patch is what loads it.
    await installPatchy()
    bed.loaderEntries.length = 0
    writeFileSync(join(profileDir('web'), 'node_modules', 'dsh-patchy', 'cordis.patch.yml'), '# loaded by a preset\n[]\n')
    writeFileSync(join(profileDir('web'), 'cordis.patch.yml'), "- id: agent-preset\n  config:\n    presets:\n      - id: desktop\n        plugins:\n          - id: patchy\n            name: 'dsh-patchy'\n")
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dsh = { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles: [] } }
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.unbundled).toEqual([])
    expect(listed.json.activation['dsh-patchy']).toMatchObject({ state: 'inert', loadedByProfile: true })
  })

  it('puts an unbundled member back when its GROUP is switched on, as the single switch does (#696)', async () => {
    // @snmtg1008's fourth shape: a plugin that had left dsh.profile.bundles
    // failed to enable six times in a row ("no loader entry matched"), then
    // came back on the seventh. The single switch re-adds a package the stack
    // no longer carries; the group switch called the same per-plugin enable
    // but skipped everything after it, so from a group it could never return.
    await installPatchy()
    bed.loaderEntries.length = 0
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dsh = { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles: [] } }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'work' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'work', members: ['dsh-patchy'] })

    const on = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: true })

    expect(on.status).toBe(200)
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).toContain('dsh-patchy')
    expect((await bed.dispatch('GET', '/dsh-market/installed')).json.unbundled).toEqual([])
  })

  it('writes the same two layers from the group switch as from the single one (#696)', async () => {
    // "Both layers, or neither" is a property of switching a plugin, not of
    // which control did it. Off from a group must leave the official page's
    // package switch and the patch rows agreeing, exactly as off from the row.
    await installPatchy()
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'work' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'work', members: ['dsh-patchy'] })
    const manifestPath = join(profileDir('web'), 'package.json')
    const userPatch = join(profileDir('web'), 'cordis.patch.yml')

    await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: false })
    const groupBundles = JSON.parse(readFileSync(manifestPath, 'utf8')).dsh?.profile?.bundles ?? []
    const groupPatch = existsSync(userPatch) ? readFileSync(userPatch, 'utf8') : ''

    await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: true })
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: false })
    const singleBundles = JSON.parse(readFileSync(manifestPath, 'utf8')).dsh?.profile?.bundles ?? []
    const singlePatch = existsSync(userPatch) ? readFileSync(userPatch, 'utf8') : ''

    expect(groupBundles).toEqual(singleBundles)
    // The same row says the same thing. (Compared as content: the single
    // switch runs after an off-and-on cycle here, which leaves an emptied-list
    // comment in the file — the cycle's residue, not the control's.)
    const disabledRows = (yaml: string): string[] =>
      [...yaml.matchAll(/- id: ([^\n]+)\n\s+disabled: true/g)].map(match => match[1]!)
    expect(disabledRows(groupPatch)).toEqual(['dsh-patchy'])
    expect(disabledRows(groupPatch)).toEqual(disabledRows(singlePatch))
  })

  it('writes the user patch layer on toggle (port of dsh-plugin-hub); activation reads disabled', async () => {
    // A bundle-layer plugin with a real insert row.
    fake.repos['github:o/dsh-patchy'] = {
      name: 'dsh-patchy',
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-patchy' })
    hot.mounts = []
    // The fake install writes an EMPTY patch artifact; give it the real row
    // and mirror the loader entry the boot would create.
    const patchFile = join(profileDir('web'), 'node_modules', 'dsh-patchy', 'cordis.patch.yml')
    writeFileSync(patchFile, "- insert:\n    - id: dsh-patchy\n      name: 'dsh-patchy'\n")
    bed.loaderEntries.push({
      options: { id: 'dsh-patchy', name: 'dsh-patchy', disabled: null as boolean | null },
      fiber: {},
      update: async (options: { disabled: boolean | null }) => {
        const target = bed.loaderEntries.find(e => e.options.name === 'dsh-patchy')!
        target.options.disabled = options.disabled
        target.fiber = options.disabled === true ? undefined : {}
      },
    })

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: false })
    expect(off.status).toBe(200)
    const userPatch = join(profileDir('web'), 'cordis.patch.yml')
    expect(readFileSync(userPatch, 'utf8')).toContain('- id: dsh-patchy\n  disabled: true\n')
    expect(off.json.patchWrite.ok).toBe(true)
    // BOTH layers, or the official plugins page reads a stale package switch
    // while the market's own row layer says off (#696 B).
    const manifestAfterOff = JSON.parse(readFileSync(join(profileDir('web'), 'package.json'), 'utf8'))
    expect(manifestAfterOff.dsh?.profile?.bundles ?? []).not.toContain('dsh-patchy')
    expect(off.json.bundleSwitch.ok).toBe(true)
    // Disabled plugins read as disabled, never "restart to apply".
    expect(off.json.activation['dsh-patchy'].state).toBe('disabled')

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.patch.disables).toContain('dsh-patchy')
    expect(listed.json.patchDisabled).toContain('dsh-patchy')
    expect(listed.json.activation['dsh-patchy'].state).toBe('disabled')

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: true })
    expect(on.status).toBe(200)
    expect(readFileSync(userPatch, 'utf8')).not.toContain('dsh-patchy')
    // …and back into the stack, so the package switch reads on again.
    expect(JSON.parse(readFileSync(join(profileDir('web'), 'package.json'), 'utf8')).dsh.profile.bundles).toContain('dsh-patchy')
    expect(on.json.activation['dsh-patchy'].state).toBe('live')
    // The live fiber followed the switch — no restart needed.
    expect(on.json.restart).toBe(false)
    // Bundle-only plugin (no dsh.client) — no page refresh needed either.
    expect(on.json.refresh).toBe(false)
  })

  it('withdraws both layers when an enable cannot write one of its patch rows (#696)', async () => {
    // A bundle patch can insert a row id the patch layer refuses to write
    // (`/` is outside ROW_ID_RE). The enable then has to fail as a WHOLE: the
    // stack entry it just added is withdrawn and the row it managed to flip
    // first is put back, because leaving either behind recreates the
    // disagreement this route exists to end — the official package switch
    // reading on while the row layer says off.
    const { userPatch } = await installPatchy()
    // Two insert rows: the first is writable, the second is what the patch
    // layer refuses — so the rollback has something to undo, which a
    // single-row fixture would never exercise.
    const patchFile = join(profileDir('web'), 'node_modules', 'dsh-patchy', 'cordis.patch.yml')
    writeFileSync(patchFile, [
      '- insert:',
      '    - id: dsh-patchy',
      "      name: 'dsh-patchy'",
      '    - id: dsh-patchy/panel',
      "      name: 'dsh-patchy/panel'",
      '',
    ].join('\n'))
    const manifestPath = join(profileDir('web'), 'package.json')
    const bundlesNow = (): string[] => JSON.parse(readFileSync(manifestPath, 'utf8')).dsh?.profile?.bundles ?? []

    const initialManifest = readManifestAt(profileDir('web'))
    initialManifest.dsh = { profile: { bundles: [...new Set([...bundlesNow(), 'dsh-patchy'])] } }
    writeFileSync(manifestPath, JSON.stringify(initialManifest))

    // The new OFF refuses the invalid row before changing any layer.
    writeFileSync(userPatch, '[]\n')
    const beforeOff = readFileSync(userPatch, 'utf8')
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: false })
    expect(off.status).toBe(502)
    expect(off.json.restart).toBe(false)
    expect(bundlesNow()).toContain('dsh-patchy')
    expect(readFileSync(userPatch, 'utf8')).toBe(beforeOff)

    // The previous OFF switch did write only the first row. Open that
    // historical profile independently to keep exercising ON rollback.
    const legacyPatch = "- id: dsh-patchy\n  disabled: true\n  name: 'dsh-patchy' # dsh-market\n"
    const legacyManifest = readManifestAt(profileDir('web'))
    legacyManifest.dsh = { profile: { bundles: bundlesNow().filter(name => name !== 'dsh-patchy') } }
    writeFileSync(manifestPath, JSON.stringify(legacyManifest))
    writeFileSync(userPatch, legacyPatch)
    bed.dispose()
    hot.disabled.add('dsh-patchy')
    bed = createTestbed()
    bed.loaderEntries.length = 0
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: true })
    expect(on.status).toBe(502)
    expect(on.json.ok).toBe(false)
    // The stack entry the enable added is gone again…
    expect(bundlesNow()).not.toContain('dsh-patchy')
    // …the row it flipped first is disabled again, and no force-enable block
    // is left behind for the row it could not reach…
    const rolledBackPatch = readFileSync(userPatch, 'utf8')
    expect(load(rolledBackPatch)).toEqual([{ id: 'dsh-patchy', name: 'dsh-patchy', disabled: true }])
    expect(rolledBackPatch).toContain('# dsh-market')
    // …and the plugin is still the market's to describe as off (#575).
    expect(on.json.activation['dsh-patchy'].state).toBe('disabled')
  })

  /**
   * A bundle that swaps something out: it disables stock rows it does not own
   * and inserts rows of its own to stand in for them (#1010's CLI Worker).
   */
  async function installSwap(): Promise<{ userPatch: string; entry: Testbed['loaderEntries'][number] }> {
    fake.repos['github:o/dsh-swap'] = {
      name: 'dsh-swap',
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-swap' })
    hot.mounts = []
    writeFileSync(join(profileDir('web'), 'node_modules', 'dsh-swap', 'cordis.patch.yml'), [
      '- id: ui-chat',
      '  disabled: true',
      '- insert:',
      '    - id: swap-chat',
      "      name: 'dsh-swap'",
      '',
    ].join('\n'))
    const entry: Testbed['loaderEntries'][number] = {
      options: { id: 'swap-chat', name: 'dsh-swap', disabled: null as boolean | null } as never,
      fiber: {},
      update: vi.fn(async (options: { disabled: boolean | null }) => {
        entry.options.disabled = options.disabled
        entry.fiber = options.disabled === true ? undefined : {}
      }),
    }
    bed.loaderEntries.push(entry)
    return { userPatch: join(profileDir('web'), 'cordis.patch.yml'), entry }
  }

  it('refuses a group switch during a failed install without splitting the carrier layers (#1228)', async () => {
    const { userPatch, entry } = await installSwap()
    expect(addProfileBundle(fake.profileDir, 'dsh-swap')).toBe(true)
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'work' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'work', members: ['dsh-swap'] })
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    const manifestPath = join(fake.profileDir, 'package.json')
    const patchNow = (): string | null => existsSync(userPatch) ? readFileSync(userPatch, 'utf8') : null
    let release!: () => void
    fake.gate = new Promise<void>(resolve => { release = resolve })
    fake.failNextAddStderrOnce = 'test: install failed'
    fake.failNextAddStderrTimes = 2
    const install = bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    try {
      await vi.waitFor(() => expect(fake.running).toBe(true))
      const manifestBefore = readFileSync(manifestPath, 'utf8')
      const patchBefore = patchNow()
      const disabledBefore = new Set(hot.disabled)
      const single = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-swap', enabled: false })
      const group = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: false })
      expect.soft(single.status).toBe(409)
      expect.soft(group.status).toBe(409)
      expect.soft(group.json).toMatchObject({ busy: true })
      expect.soft(readFileSync(manifestPath, 'utf8')).toBe(manifestBefore)
      expect.soft(patchNow()).toBe(patchBefore)
      expect.soft(hot.disabled).toEqual(disabledBefore)
      expect.soft(entry.update).not.toHaveBeenCalled()
    } finally {
      release()
      fake.gate = null
      expect((await install).status).toBe(502)
    }
    // The failed install restores the carrier declaration. Its replacement
    // must not also have been disabled by an overlapping group request.
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles).toContain('dsh-swap')
    expect(patchNow() ?? '').not.toContain('swap-chat')
    expect(hot.disabled.has('dsh-swap')).toBe(false)
    const retry = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: false })
    expect(retry.status).toBe(200)
    expect(readManifestAt(fake.profileDir).dsh?.profile?.bundles ?? []).not.toContain('dsh-swap')
    expect(patchNow()).toContain('swap-chat')
  })

  it('does not stop a swapping bundle\'s rows while the rows it replaced are still off (#1010)', async () => {
    // The CLI Worker plugin disables the stock `ui-*` rows and brings its own.
    // Stopping its rows first, one by one, leaves a window with NEITHER set of
    // UI mounted: the page throws and stays blank even after the stock rows
    // come back. The swap has to happen in one composition, so the live drive
    // is left alone and the switch lands on the next start.
    const { entry } = await installSwap()
    const manifestPath = join(profileDir('web'), 'package.json')

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-swap', enabled: false })

    expect(off.status).toBe(200)
    expect(off.json.restart).toBe(true)
    expect(entry.update).not.toHaveBeenCalled()
    // The durable layers still say off, so the next start swaps back.
    expect(hot.disabled.has('dsh-swap')).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh?.profile?.bundles ?? []).not.toContain('dsh-swap')
    expect(readFileSync(join(profileDir('web'), 'cordis.patch.yml'), 'utf8')).toContain('- id: swap-chat\n  disabled: true\n')
  })

  it('writes every layer when a swapping bundle comes back on, and says it needs a restart (#1010)', async () => {
    // After an off, the bundle's rows are not in the loader at all, and its
    // patch is not plain inserts, so the host cannot mount it live. That is
    // "applies on the next start", not a failure: refusing it left the stack
    // entry added and the rows still disabled — the stock UI off by the
    // bundle's own disables and its replacement off by the user patch, which
    // a restart does not repair.
    const { userPatch } = await installSwap()
    const manifestPath = join(profileDir('web'), 'package.json')
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-swap', enabled: false })
    expect(off.status).toBe(200)
    bed.loaderEntries.length = 0

    hot.deferNext = true
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-swap', enabled: true })

    expect(on.status).toBe(200)
    expect(on.json.ok).toBe(true)
    expect(on.json.restart).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).toContain('dsh-swap')
    expect(readFileSync(userPatch, 'utf8')).not.toContain('swap-chat')
    expect(on.json.disabled).not.toContain('dsh-swap')
  })

  it('repairs a profile an older build left half-switched when the plugin is turned on again (#1010)', async () => {
    // The state the report ended in: the stack entry is back, the rows the
    // bundle owns are still disabled in the user patch. Turning the plugin on
    // once more has to clear those rows, not read the stack entry as "done".
    const { userPatch } = await installSwap()
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-swap', enabled: false })
    expect(off.status).toBe(200)
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dsh = { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles: ['dsh-swap'] } }
    writeFileSync(manifestPath, JSON.stringify(manifest))
    expect(readFileSync(userPatch, 'utf8')).toContain('- id: swap-chat\n  disabled: true\n')
    bed.loaderEntries.length = 0

    hot.deferNext = true
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-swap', enabled: true })

    expect(on.status).toBe(200)
    expect(on.json.restart).toBe(true)
    expect(readFileSync(userPatch, 'utf8')).not.toContain('swap-chat')
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).toContain('dsh-swap')
  })

  it('leaves the stack entry out when an enable fails to mount (#1010, #575)', async () => {
    // A mount that was tried and crashed persists nothing (#575). The stack
    // entry is part of that: re-adding it while the rows stay disabled is the
    // half-switched state the failed enable is meant to prevent.
    const { userPatch } = await installPatchy()
    const manifestPath = join(profileDir('web'), 'package.json')
    const bundlesNow = (): string[] => JSON.parse(readFileSync(manifestPath, 'utf8')).dsh?.profile?.bundles ?? []
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: false })
    expect(off.status).toBe(200)
    expect(bundlesNow()).not.toContain('dsh-patchy')
    const patchBefore = readFileSync(userPatch, 'utf8')
    bed.loaderEntries.length = 0

    hot.failNext = true
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: true })

    expect(on.status).toBe(502)
    expect(bundlesNow()).not.toContain('dsh-patchy')
    expect(readFileSync(userPatch, 'utf8')).toBe(patchBefore)
  })

  it('leaves a bundle that only CONFIGURES a neighbour in the stack (#147, fixture-cross)', async () => {
    // The e2e fixture-cross shape: this bundle's patch inserts its own row and
    // also carries a config row for a plugin it does NOT own. Removing it from
    // dsh.profile.bundles to make the official page's switch agree would take
    // that neighbour's configuration away with it, which is what #147 and the
    // fixture-cross spec exist to prevent — so the market turns the plugin off
    // through the row layer and leaves the stack alone.
    fake.repos['github:o/dsh-tweaker'] = {
      name: 'dsh-tweaker',
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
    }
    const installed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-tweaker' })
    expect(installed.status, JSON.stringify(installed.json)).toBe(200)
    hot.mounts = []
    writeFileSync(join(profileDir('web'), 'node_modules', 'dsh-tweaker', 'cordis.patch.yml'), [
      '- insert:',
      '    - id: dsh-tweaker',
      "      name: 'dsh-tweaker'",
      '- id: dsh-neighbour',
      '  config:',
      '    tweakedBy: dsh-tweaker',
      '',
    ].join('\n'))
    // The stack state a real install leaves behind (the harness's fake install
    // writes dependencies, not the bundle stack).
    const manifestPath = join(profileDir('web'), 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dsh = { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles: [...(manifest.dsh?.profile?.bundles ?? []), 'dsh-tweaker'] } }
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const entry: Testbed['loaderEntries'][number] = {
      options: { id: 'dsh-tweaker', name: 'dsh-tweaker', disabled: null as boolean | null } as never,
      fiber: {},
      update: vi.fn(async (options: { disabled: boolean | null }) => {
        entry.options.disabled = options.disabled
        entry.fiber = options.disabled === true ? undefined : {}
      }),
    }
    bed.loaderEntries.push(entry)

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-tweaker', enabled: false })
    expect(off.status).toBe(200)
    // Off, through the row layer…
    expect(readFileSync(join(profileDir('web'), 'cordis.patch.yml'), 'utf8')).toContain('- id: dsh-tweaker\n  disabled: true\n')
    // …and still composed, because its patch speaks for dsh-neighbour too.
    const after = JSON.parse(readFileSync(manifestPath, 'utf8'))
    expect(after.dsh?.profile?.bundles ?? []).toContain('dsh-tweaker')
  })

  it('takes back a force-enable block a failed enable added, instead of leaving it (#696)', async () => {
    // The other half of the row rollback. When the row layer held no flag for
    // the row, enabling it appends `disabled: false` — a FORCE-enable, which
    // outranks the lower layers that were holding it down. A failed enable has
    // to take that block away again: leaving it would keep the plugin
    // force-enabled in the user's own patch layer, i.e. on, in the layer the
    // market just decided it is off in.
    const { userPatch } = await installPatchy()
    const patchFile = join(profileDir('web'), 'node_modules', 'dsh-patchy', 'cordis.patch.yml')
    writeFileSync(patchFile, [
      '- insert:',
      '    - id: dsh-patchy',
      "      name: 'dsh-patchy'",
      '    - id: dsh-patchy/panel',
      "      name: 'dsh-patchy/panel'",
      '',
    ].join('\n'))
    // No flag for the row at all, as if the user had cleared it by hand (a
    // fresh profile has no user patch layer file yet).
    const patchText = (): string => { try { return readFileSync(userPatch, 'utf8') } catch { return '' } }
    expect(patchText()).not.toContain('dsh-patchy')

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: true })
    expect(on.json.ok).toBe(false)
    // The force-enable block the enable added is gone, and with it every
    // trace of this call in the row layer.
    expect(patchText()).not.toContain('disabled: false')
    expect(patchText()).not.toContain('dsh-patchy')
  })

  it('keeps a force-enable block the user already had when a failed enable rolls back (#821)', async () => {
    // The enable found the row already forced on and wrote nothing. The
    // rollback has nothing of its own to take back, and clearing every block
    // of the row would hand it back to the lower layers that hold it down.
    const { userPatch } = await installPatchy()
    const patchFile = join(profileDir('web'), 'node_modules', 'dsh-patchy', 'cordis.patch.yml')
    writeFileSync(patchFile, [
      '- insert:',
      '    - id: dsh-patchy',
      "      name: 'dsh-patchy'",
      '    - id: dsh-patchy/panel',
      "      name: 'dsh-patchy/panel'",
      '',
    ].join('\n'))
    writeFileSync(userPatch, '- id: dsh-patchy\n  disabled: false\n')

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-patchy', enabled: true })
    expect(on.json.ok).toBe(false)
    expect(readFileSync(userPatch, 'utf8')).toBe('- id: dsh-patchy\n  disabled: false\n')
  })

  it('reports restart when the disable leaves the live fiber up', async () => {
    await installNpm('dsh-loop')
    hot.mounts = [] // only the loader entry is live
    bed.loaderEntries.push({
      options: { id: 'dsh-loop', name: 'dsh-loop', disabled: null as boolean | null },
      fiber: {},
      // The live drive cannot bring the fiber down (retries exhaust).
      update: async () => {},
    })
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(off.status).toBe(200)
    expect(off.json.ok).toBe(true)
    expect(off.json.restart).toBe(true)
    // The choice is still durable (state.json; the next boot applies it).
    expect(hot.disabled.has('dsh-loop')).toBe(true)
  })

  it('reports restart + the reason when enabling cannot hot-mount', async () => {
    await installNpm('dsh-loop')
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    hot.failNext = true // hotMount fails with a restart-required reason
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })
    expect(on.status).toBe(502)
    expect(on.json.ok).toBe(false)
    expect(on.json.restart).toBe(true)
    expect(on.json.reason).toMatch(/cannot hot-mount|restart/)
  })

  it('leaves the patch layer untouched when an enable fails (#575)', async () => {
    // A bundle plugin with real patch rows (the dsh-plugin-codegraph shape
    // from the report: enabling it crashes deterministically on import).
    fake.repos['github:o/dsh-crashy'] = {
      name: 'dsh-crashy',
      manifest: { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'lib/index.js' },
      artifacts: ['lib/index.js', 'cordis.patch.yml'],
    }
    const installed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-crashy' })
    hot.mounts = []
    const bundlePatch = join(profileDir('web'), 'node_modules', 'dsh-crashy', 'cordis.patch.yml')
    mkdirSync(dirname(bundlePatch), { recursive: true })
    writeFileSync(bundlePatch, "- insert:\n    - id: dsh-crashy\n      name: 'dsh-crashy'\n    - id: dsh-crashy-tool\n      name: 'dsh-crashy-tool'\n")
    // Disable once: the user patch now durably holds the disabled rows.
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-crashy', enabled: false })
    expect(off.status).toBe(200)
    const patchPath = join(profileDir('web'), 'cordis.patch.yml')
    const before = readFileSync(patchPath, 'utf8')
    expect(before).toContain('- id: dsh-crashy\n  disabled: true')

    // The enable fails in-session (the deterministic import crash of #575).
    // The enable fails: with every row disabled at boot the loader holds no
    // entry for the plugin (the real #575 shape), so the themes path finds
    // nothing and the hotMount fallback is what fails.
    hot.failNext = true
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-crashy', enabled: true })
    expect(on.status).toBe(502)

    // The durable patch layer must be untouched: persisting the flipped
    // rows would turn the transient in-session failure into a boot crash
    // loop.
    const after = readFileSync(patchPath, 'utf8')
    expect(after).toBe(before)
    expect(after).toContain('disabled: true')

    // …and so must the market's OWN durable store. The patch layer and
    // state.json are two persisted views of the same answer; leaving them
    // disagreeing is worse than the original bug, because which one wins at
    // the next boot depends on load order.
    // …and so must the market's OWN durable answer. `disabled` in the reply
    // is the same array handed to writeMarketState, so asserting it here is
    // asserting what the next boot reads. Leaving the two persisted views
    // disagreeing is worse than the original bug: which one wins at the next
    // boot depends on load order.
    expect(on.json.disabled).toContain('dsh-crashy')
  })

  it('a failed enable leaves a CLIENT-ONLY plugin disabled too (#575)', async () => {
    // The path the patch gate cannot cover: a client-only package has no
    // bundle rows, so `patchRows` is empty and the gate never runs. Its only
    // durable state is state.json — which is exactly where the first version
    // of this fix still wrote "enabled" after a failed mount, leaving the
    // same crash loop for this kind of plugin.
    await installNpm('dsh-loop', { client: './client.js' })
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(off.status).toBe(200)
    expect(off.json.disabled).toContain('dsh-loop')

    hot.failNext = true
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })
    expect(on.status).toBe(502)

    expect(on.json.disabled).toContain('dsh-loop')
  })

  it('toggles a client-only shim (dsh.client without dsh.bundle) through the hot path', async () => {
    await installNpm('dsh-loop', { client: './client.js' })
    expect(hot.mounts).toEqual(['dsh-loop'])
    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(off.status).toBe(200)
    expect(hot.mounts).toEqual([])
    expect(hot.disabled.has('dsh-loop')).toBe(true)
    // The client part is injected into the page — a refresh is prompted.
    expect(off.json.refresh).toBe(true)
    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: true })
    expect(on.status).toBe(200)
    expect(hot.mounts).toEqual(['dsh-loop'])
    expect(hot.disabled.has('dsh-loop')).toBe(false)
  })

  it('enabling a theme through the generic toggle keeps the Themes-page exclusivity', async () => {
    for (const name of ['theme-a', 'theme-b']) {
      fake.repos[`github:o/${name}`] = { name, manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
      await bed.dispatch('POST', '/dsh-market/install', { url: `https://github.com/o/${name}` })
    }
    expect(hot.mounts).toEqual(['theme-b'])
    const r = await bed.dispatch('POST', '/dsh-market/toggle', { name: 'theme-a', enabled: true })
    expect(r.status).toBe(200)
    expect(hot.mounts).toEqual(['theme-a'])
    expect(hot.disabled.has('theme-b')).toBe(true)
    expect(hot.disabled.has('theme-a')).toBe(false)
  })

  it('rejects the market itself, unknown plugins, and cross-origin toggles', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dshmarket', enabled: false })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name: 'ghost', enabled: true })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false }, { crossOrigin: true })).status).toBe(403)
  })

  it('uninstall clears the disable flag; a reinstall starts enabled', async () => {
    await installNpm('dsh-loop')
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(hot.disabled.has('dsh-loop')).toBe(true)
    const uninstall = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    expect(uninstall.status).toBe(200)
    expect(hot.disabled.has('dsh-loop')).toBe(false)
    const reinstall = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    expect(reinstall.status).toBe(200)
    expect(hot.disabled.has('dsh-loop')).toBe(false)
    expect(hot.mounts).toEqual(['dsh-loop'])
  })
})

describe('disable-list replay at boot (#60)', () => {
  it('re-applies persisted disables to bundle-layer entries after the boot shim resolves', async () => {
    // A previous session left theme-a disabled; the replay must put the
    // bundle-layer entry back down (client-only shims are skipped inside
    // mountClientOnlyDeps, covered by the real-module spec).
    hot.disabled = new Set(['theme-a'])
    const entry = {
      options: { id: 'theme-a', name: 'theme-a', disabled: null as boolean | null },
      fiber: {} as unknown,
      update: vi.fn(async (options: { disabled: boolean | null }) => {
        entry.options.disabled = options.disabled
        if (options.disabled === true) entry.fiber = undefined
      }),
    }
    const bed2 = createTestbed()
    bed2.loaderEntries.push(entry)
    // mountClientOnlyDeps resolves immediately; flush the replay microtask.
    await new Promise(resolvePromise => setTimeout(resolvePromise, 0))
    expect(entry.options.disabled).toBe(true)
    expect(entry.fiber).toBeUndefined()
    bed2.dispose()
  })

  it('does not follow an enable in the HOME patch layer, and says why (#519)', async () => {
    // A third-party manager wrote its switches into $DSH_HOME/cordis.patch.yml
    // and asked the market to follow that layer too. It does not, on purpose:
    // the market writes only the profile layer, so following a layer it cannot
    // write would give the user a switch that looks like it works and silently
    // reverts at the next boot. What it owes that user is an explanation —
    // silence here is what made the whole thing look like a bug.
    hot.disabled = new Set(['theme-a'])
    writeFileSync(join(process.env.DSH_HOME as string, 'cordis.patch.yml'), '- id: theme-a\n  disabled: false\n')
    const entry = {
      options: { id: 'theme-a', name: 'theme-a', disabled: null as boolean | null },
      fiber: {} as unknown,
      update: vi.fn(async (options: { disabled: boolean | null }) => {
        entry.options.disabled = options.disabled
        if (options.disabled === true) entry.fiber = undefined
      }),
    }
    const bed2 = createTestbed()
    bed2.loaderEntries.push(entry)
    await new Promise(resolvePromise => setTimeout(resolvePromise, 0))

    expect(entry.options.disabled).toBe(true)
    const logs = await bed2.dispatch('GET', '/dsh-market/logs')
    expect(logs.text).toContain('theme-a')
    expect(logs.text).toContain('cordis.patch.yml')
    expect(logs.text).toContain('#519')
    bed2.dispose()
  })
})

describe('custom groups (#60)', () => {
  async function seedMembers(): Promise<void> {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    fake.npm['dsh-share'] = {
      latest: '0.2.0',
      versions: { '0.2.0': { manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] } },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/h/dsh-share' })
  }

  it('creates, moves, renames and deletes groups without consulting the catalog', async () => {
    const load = registryModule.loadRegistry
    const before = load.mock.calls.length
    await load.withImplementation(() => Promise.reject(new Error('catalog unavailable')), async () => {
      const post = (body: Record<string, string>) => bed.dispatch('POST', '/dsh-market/groups', body)
      expect((await post({ action: 'create', name: 'work' })).status).toBe(200)
      expect((await post({ action: 'create', name: 'other' })).status).toBe(200)
      expect((await post({ action: 'move', name: 'other', direction: 'up' })).json.groupOrder).toEqual(['other', 'work'])
      expect((await post({ action: 'rename', name: 'work', newName: 'daily' })).json.groupOrder).toEqual(['other', 'daily'])
      expect((await post({ action: 'delete', name: 'other' })).json.groupOrder).toEqual(['daily'])
    })
    expect(load.mock.calls.length).toBe(before)
  })

  it('uses groups saved after the current host loaded when renaming offline', async () => {
    hot.groups = { work: ['dsh-loop'], other: [] }
    hot.groupOrder = ['other', 'work']
    const load = registryModule.loadRegistry
    const before = load.mock.calls.length
    const result = await bed.dispatch('POST', '/dsh-market/groups', {
      action: 'rename', name: 'work', newName: 'daily',
    })
    expect(result.status).toBe(200)
    expect(hot.groups).toEqual({ daily: ['dsh-loop'], other: [] })
    expect(hot.groupOrder).toEqual(['other', 'daily'])
    expect(load.mock.calls.length).toBe(before)
  })

  it('moves a group one place and rejects invalid moves without changing the order (#1420)', async () => {
    const post = (action: string, name: string, direction?: string) =>
      bed.dispatch('POST', '/dsh-market/groups', { action, name, direction })
    for (const name of ['work', 'daily', 'other']) await post('create', name)
    const moved = await post('move', 'daily', 'up')
    expect(moved.status).toBe(200)
    expect(moved.json.groupOrder).toEqual(['daily', 'work', 'other'])
    for (const [name, direction] of [['daily', 'up'], ['other', 'down'], ['ghost', 'up'], ['work', 'left']]) {
      const rejected = await post('move', name, direction)
      expect(rejected.status).toBe(400)
      expect(rejected.json.groupOrder).toEqual(['daily', 'work', 'other'])
    }
    expect((await post('move', 'work', 'down')).json.groupOrder).toEqual(['daily', 'other', 'work'])
  })

  it('create/rename/delete lifecycle keeps groups and groupOrder consistent', async () => {
    const created = await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'work' })
    expect(created.status).toBe(200)
    expect(created.json.groups).toEqual({ work: [] })
    expect(created.json.groupOrder).toEqual(['work'])

    expect((await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'work' })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: '../evil' })).status).toBe(400)

    const renamed = await bed.dispatch('POST', '/dsh-market/groups', { action: 'rename', name: 'work', newName: 'daily' })
    expect(renamed.status).toBe(200)
    expect(renamed.json.groups).toEqual({ daily: [] })
    expect(renamed.json.groupOrder).toEqual(['daily'])

    const deleted = await bed.dispatch('POST', '/dsh-market/groups', { action: 'delete', name: 'daily' })
    expect(deleted.status).toBe(200)
    expect(deleted.json.groups).toEqual({})
    expect(deleted.json.groupOrder).toEqual([])
    expect((await bed.dispatch('POST', '/dsh-market/groups', { action: 'delete', name: 'ghost' })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/groups', { action: 'explode' })).status).toBe(400)
  })

  it('set-members keeps only installed plugins and uninstall prunes membership', async () => {
    await seedMembers()
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'work' })
    const set = await bed.dispatch('POST', '/dsh-market/groups', {
      action: 'set-members', name: 'work', members: ['dsh-loop', 'dsh-share', 'ghost', 'dshmarket'],
    })
    expect(set.status).toBe(200)
    expect(set.json.groups.work.sort()).toEqual(['dsh-loop', 'dsh-share'])
    expect(set.json.groups.work).not.toContain('dshmarket')

    await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop' })
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.groups.work).toEqual(['dsh-share'])
  })

  it('group toggle enables/disables every member as a batch', async () => {
    await seedMembers()
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'work' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'work', members: ['dsh-loop', 'dsh-share'] })

    const off = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: false })
    expect(off.status).toBe(200)
    expect(off.json.disabled.sort()).toEqual(['dsh-loop', 'dsh-share'])
    expect(hot.mounts).toEqual([])

    const on = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: true })
    expect(on.status).toBe(200)
    expect(on.json.disabled).toEqual([])
    expect(hot.mounts.sort()).toEqual(['dsh-loop', 'dsh-share'])
  })

  it('does not toggle a declared library grouped with a plugin (#995)', async () => {
    await seedMembers()
    const manifest = readManifestAt(fake.profileDir)
    manifest.dependencies['dsh-shared'] = '^0.1.7'
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
    const libraryDir = join(fake.profileDir, 'node_modules', 'dsh-shared')
    mkdirSync(libraryDir, { recursive: true })
    writeFileSync(join(libraryDir, 'package.json'), JSON.stringify({ name: 'dsh-shared', version: '0.1.7', dsh: { kind: 'library' }, main: 'lib/index.js' }))

    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'work' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'work', members: ['dsh-loop', 'dsh-shared'] })
    const off = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: false })

    expect(off.status).toBe(200)
    expect(off.json.disabled).toEqual(['dsh-loop'])
    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.activation['dsh-shared']).toMatchObject({ state: 'inert', library: true })
    expect(listed.json.activation['dsh-shared'].dependencyOf).toBeUndefined()
  })

  it('toggles a loader-observed declared library while skipping a pure library in its group (#995)', async () => {
    const manifest = readManifestAt(fake.profileDir)
    manifest.dependencies['loaded-library'] = '^0.1.7'
    manifest.dependencies['dsh-shared'] = '^0.1.7'
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify(manifest))
    for (const name of ['loaded-library', 'dsh-shared']) {
      const dir = join(fake.profileDir, 'node_modules', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.1.7', dsh: { kind: 'library' }, main: 'index.js' }))
      writeFileSync(join(dir, 'index.js'), '')
    }
    const entry: Testbed['loaderEntries'][number] = {
      options: { id: 'loaded-library', name: 'loaded-library', disabled: null } as never,
      fiber: {},
      update: vi.fn(async ({ disabled }) => {
        entry.options.disabled = disabled
        entry.fiber = disabled === true ? undefined : {}
      }),
    }
    bed.loaderEntries.push(entry)
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'libraries' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'libraries', members: ['loaded-library', 'dsh-shared'] })

    const off = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'libraries', enabled: false })
    expect(off.status).toBe(200)
    expect(off.json.disabled).toEqual(['loaded-library'])
    expect(entry.fiber).toBeUndefined()
    const disabled = await bed.dispatch('GET', '/dsh-market/installed')
    expect(disabled.json.activation['loaded-library']).toMatchObject({ state: 'disabled', hot: false })
    expect(disabled.json.activation['dsh-shared']).toMatchObject({ state: 'inert', library: true })

    const on = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'libraries', enabled: true })
    expect(on.status).toBe(200)
    expect(on.json.disabled).toEqual([])
    expect(entry.fiber).toBeDefined()
    expect((await bed.dispatch('GET', '/dsh-market/installed')).json.activation['loaded-library'])
      .toMatchObject({ state: 'live', hot: true })
  })

  it('group switch matches individually toggled plugins (mixed then all-off)', async () => {
    await seedMembers()
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'work' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'work', members: ['dsh-loop', 'dsh-share'] })
    // One member off individually → the group is mixed (derived, not stored).
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(hot.disabled).toEqual(new Set(['dsh-loop']))
    // Group off = same outcome as toggling each member individually.
    const off = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: false })
    expect(off.json.disabled.sort()).toEqual(['dsh-loop', 'dsh-share'])
    const on = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: true })
    expect(on.json.disabled).toEqual([])
  })

  it('rejects a second theme in one group', async () => {
    for (const name of ['theme-a', 'theme-b']) {
      fake.repos[`github:o/${name}`] = { name, manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
      await bed.dispatch('POST', '/dsh-market/install', { url: `https://github.com/o/${name}` })
    }
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'looks' })
    const both = await bed.dispatch('POST', '/dsh-market/groups', {
      action: 'set-members', name: 'looks', members: ['theme-a', 'theme-b'],
    })
    expect(both.status).toBe(400)
    expect(String(both.json.error)).toMatch(/at most one theme/)
    const one = await bed.dispatch('POST', '/dsh-market/groups', {
      action: 'set-members', name: 'looks', members: ['theme-a'],
    })
    expect(one.status).toBe(200)
    expect(one.json.groups.looks).toEqual(['theme-a'])
  })

  it('group toggle enables a theme member with global exclusivity', async () => {
    for (const name of ['theme-a', 'theme-b']) {
      fake.repos[`github:o/${name}`] = { name, manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
      await bed.dispatch('POST', '/dsh-market/install', { url: `https://github.com/o/${name}` })
    }
    expect(hot.mounts).toEqual(['theme-b']) // later install auto-activated
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'looks' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'looks', members: ['theme-a'] })

    const on = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'looks', enabled: true })
    expect(on.status).toBe(200)
    // Enabling the group's theme deactivates the previously active theme-b.
    expect(hot.mounts).toEqual(['theme-a'])
    expect(hot.disabled.has('theme-b')).toBe(true)
    expect(hot.disabled.has('theme-a')).toBe(false)

    const off = await bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'looks', enabled: false })
    expect(off.status).toBe(200)
    expect(hot.disabled.has('theme-a')).toBe(true)
  })

  it.each([
    { phase: 'classification' },
    { phase: 'activation' },
  ])('holds the group lock during theme $phase and releases it after completion (#1228)', async ({ phase }) => {
    for (const name of ['theme-a', 'theme-b']) {
      fake.repos[`github:o/${name}`] = { name, manifest: { dsh: {}, main: 'index.js' }, artifacts: ['index.js'] }
      expect((await bed.dispatch('POST', '/dsh-market/install', { url: `https://github.com/o/${name}` })).status).toBe(200)
    }
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'looks' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'looks', members: ['theme-a'] })
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    // activateTheme classifies themes again after the route's first lookup.
    if (phase === 'activation') registryModule.loadRegistry.mockResolvedValueOnce(REGISTRY)
    registryModule.loadRegistry.mockImplementationOnce(async () => {
      entered()
      await gate
      return REGISTRY
    })
    const toggle = bed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'looks', enabled: true })
    let competing: Awaited<ReturnType<Testbed['dispatch']>> | undefined
    let result: Awaited<ReturnType<Testbed['dispatch']>> | undefined
    try {
      await started
      competing = await bed.dispatch('POST', '/dsh-market/snapshots', {})
    } finally {
      release()
      result = await toggle
    }
    expect.soft(competing?.status).toBe(409)
    expect.soft(competing?.json).toMatchObject({ busy: true })
    expect(result.status).toBe(200)
    expect(hot.mounts).toEqual(['theme-a'])
    expect((await bed.dispatch('POST', '/dsh-market/snapshots', {})).status).toBe(200)
  })
})

describe('self-uninstall — the market removing itself from its settings card', () => {
  /**
   * Deliberately a separate route from `/dsh-market/uninstall`, which keeps
   * refusing the market. A destructive action on the plugin serving the
   * request should be reachable only from the surface built for it, never as
   * a stray `{ name: "dshmarket" }` on the ordinary path.
   */
  it('is refused without an explicit confirmation', async () => {
    // Assert the REASON, not just the 400: this route has several ways to
    // reject, and a status-only assertion passed even with the confirmation
    // check removed entirely — the request then failed one step later for an
    // unrelated reason and looked identical from outside.
    const bare = await bed.dispatch('POST', '/dsh-market/self-uninstall', {})
    expect(bare.status).toBe(400)
    expect(String(bare.json.error)).toContain('explicit confirmation')
    // `confirm: false` is not "close enough" either.
    const explicitlyNot = await bed.dispatch('POST', '/dsh-market/self-uninstall', { confirm: false })
    expect(String(explicitlyNot.json.error)).toContain('explicit confirmation')
  })

  it('is reachable from the desktop app, whose proxy strips Host and Origin (#903)', async () => {
    // dsh Desktop forwards through its own document proxy with neither
    // header (#648), which used to make this button answer 403 forever.
    const desktop = await bed.dispatch('POST', '/dsh-market/self-uninstall', {}, { desktopForwarded: true })
    expect(desktop.status).toBe(400)
    expect(String(desktop.json.error)).toContain('explicit confirmation')
    // The same shape still refuses a forwarded peer: a proxy that adds its
    // own trace is not the desktop app's own forward.
    expect((await bed.dispatch('POST', '/dsh-market/self-uninstall', {}, { desktopForwarded: true, forwarded: true })).status).toBe(403)
    // And the status answer tells the card which of the two it is, without
    // re-enabling the restart button that would spawn a second host.
    const status = await bed.dispatch('GET', '/dsh-market/status', undefined, { desktopForwarded: true })
    expect(status.json).toMatchObject({ selfUninstallReachable: true, restartReachable: false })
  })

  it('is refused from a cross-origin, forwarded or remote client', async () => {
    // The same door the restart route uses: both end the market's life in
    // this process, so neither may be driven by anything but the user's own
    // loopback browser.
    expect((await bed.dispatch('POST', '/dsh-market/self-uninstall', { confirm: true }, { crossOrigin: true })).status).toBe(403)
    expect((await bed.dispatch('POST', '/dsh-market/self-uninstall', { confirm: true }, { forwarded: true })).status).toBe(403)
    expect((await bed.dispatch('POST', '/dsh-market/self-uninstall', { confirm: true }, { remoteAddress: '192.168.1.7' })).status).toBe(403)
  })

  it('the ordinary uninstall route still refuses the market', async () => {
    // Adding a way to remove the market must not quietly open the old one.
    const viaGeneric = await bed.dispatch('POST', '/dsh-market/uninstall', { name: 'dshmarket' })
    expect(viaGeneric.status).toBe(400)
  })
})

describe('sidebar entry (#846)', () => {
  it('is on until the user turns it off, and says nobody has chosen', async () => {
    // The sidebar row and the Plugins page tab are the default doors; the
    // settings page entry is the one that defaults off. `chosen` still tells
    // "never asked" from "said no", so a deliberate off survives (#846).
    expect((await bed.dispatch('GET', '/dsh-market/sidebar-entry')).json).toEqual({ enabled: true, chosen: false })
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.sidebarEntry).toBe(true)
  })

  it('round-trips the choice through state.json and /status', async () => {
    const on = await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: true })
    expect(on.status).toBe(200)
    expect(on.json).toEqual({ ok: true, enabled: true })
    expect(hot.sidebarEntry).toBe(true)
    expect((await bed.dispatch('GET', '/dsh-market/sidebar-entry')).json).toEqual({ enabled: true, chosen: true })
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.sidebarEntry).toBe(true)

    const off = await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: false })
    expect(off.json).toEqual({ ok: true, enabled: false })
    // Recorded as a choice, not as an empty field: off and never-chosen are
    // different answers on a host where this row is the only way in.
    expect(hot.sidebarEntry).toBe(false)
    expect((await bed.dispatch('GET', '/dsh-market/sidebar-entry')).json).toEqual({ enabled: false, chosen: true })
  })

  it('is not put back by a later write from the long-lived state (#435)', async () => {
    await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: true })
    await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: false })
    // Any other route that writes the whole state object.
    expect((await bed.dispatch('POST', '/dsh-market/region', { region: 'china' })).status).toBe(200)
    // Still the user's OFF, not a blank field a later read would take for
    // "never chosen" (#846).
    expect(hot.sidebarEntry).toBe(false)
  })

  it('rejects anything but a boolean, and other origins', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: 'yes' })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/sidebar-entry', {})).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: true }, { crossOrigin: true })).status).toBe(403)
    expect(hot.sidebarEntry).toBeUndefined()
  })
})

describe('entry visibility (#1015)', () => {
  it('hides the settings page entry and shows the Plugins tab until the user says otherwise', async () => {
    expect((await bed.dispatch('GET', '/dsh-market/entry-visibility')).json)
      .toEqual({ settingsSection: false, pluginsTab: true, settingsSectionChosen: false })
  })

  it('round-trips each choice through state.json; the settings entry keeps both answers', async () => {
    const on = await bed.dispatch('POST', '/dsh-market/entry-visibility', { settingsSection: true })
    expect(on.status).toBe(200)
    expect(on.json).toEqual({ ok: true, settingsSection: true, pluginsTab: true })
    expect(hot.settingsSection).toBe(true)
    expect(hot.pluginsTab).toBeUndefined()
    expect((await bed.dispatch('GET', '/dsh-market/entry-visibility')).json)
      .toEqual({ settingsSection: true, pluginsTab: true, settingsSectionChosen: true })

    // Off is stored too: "chose off" and "never chose" differ on a host where
    // the settings page is the only door.
    const off = await bed.dispatch('POST', '/dsh-market/entry-visibility', { settingsSection: false })
    expect(off.json).toEqual({ ok: true, settingsSection: false, pluginsTab: true })
    expect(hot.settingsSection).toBe(false)

    // The Plugins tab is its own answer, not a side effect of the section.
    expect((await bed.dispatch('POST', '/dsh-market/entry-visibility', { pluginsTab: false })).status).toBe(200)
    expect(hot.pluginsTab).toBe(false)
  })

  it('accepts both answers in one request when the row keeps the market reachable', async () => {
    await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: true })
    const both = await bed.dispatch('POST', '/dsh-market/entry-visibility', { settingsSection: false, pluginsTab: false })
    expect(both.status).toBe(200)
    expect(both.json).toEqual({ ok: true, settingsSection: false, pluginsTab: false })
  })

  it('refuses to close the last door, and says why', async () => {
    await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: false })
    await bed.dispatch('POST', '/dsh-market/entry-visibility', { settingsSection: false })
    const refused = await bed.dispatch('POST', '/dsh-market/entry-visibility', { pluginsTab: false })
    expect(refused.status).toBe(409)
    expect(String(refused.json.error)).toContain('at least one')
    expect(hot.pluginsTab).toBeUndefined()

    // With the sidebar row on, both page entries may go: the row is a door.
    await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: true })
    expect((await bed.dispatch('POST', '/dsh-market/entry-visibility', { pluginsTab: false })).status).toBe(200)
  })

  it('refuses to turn the sidebar row off when both page entries are hidden', async () => {
    await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: true })
    await bed.dispatch('POST', '/dsh-market/entry-visibility', { settingsSection: false, pluginsTab: false })
    const refused = await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: false })
    expect(refused.status).toBe(409)
    expect(String(refused.json.error)).toContain('at least one')
    expect(hot.sidebarEntry).toBe(true)
  })

  it('keeps both choices across an unrelated whole-state write (#435)', async () => {
    await bed.dispatch('POST', '/dsh-market/sidebar-entry', { enabled: true })
    await bed.dispatch('POST', '/dsh-market/entry-visibility', { settingsSection: false, pluginsTab: false })
    expect((await bed.dispatch('POST', '/dsh-market/region', { region: 'china' })).status).toBe(200)
    expect(hot.settingsSection).toBe(false)
    expect(hot.pluginsTab).toBe(false)
  })

  it('rejects a body that names neither field, non-booleans, other origins, and other methods', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/entry-visibility', {})).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/entry-visibility', { settingsSection: 'no' })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/entry-visibility', { pluginsTab: null })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/entry-visibility', { settingsSection: false }, { crossOrigin: true })).status).toBe(403)
    expect((await bed.dispatch('DELETE', '/dsh-market/entry-visibility')).status).toBe(405)
    expect(hot.settingsSection).toBeUndefined()
  })

  it('takes an external change rather than restoring the boot-time copy (#435)', async () => {
    await bed.dispatch('POST', '/dsh-market/entry-visibility', { settingsSection: true })
    expect(hot.settingsSection).toBe(true)
    // A restore or another writer puts the field back to its default.
    hot.settingsSection = undefined
    // The note route reads the state fresh and refreshes the long-lived copy.
    expect((await bed.dispatch('POST', '/dsh-market/note', { name: 'dsh-loop', text: 'after restore' })).status).toBe(200)
    // A later whole-state write must not resurrect the pre-restore answer.
    expect((await bed.dispatch('POST', '/dsh-market/region', { region: 'china' })).status).toBe(200)
    expect(hot.settingsSection).toBeUndefined()
    expect((await bed.dispatch('GET', '/dsh-market/entry-visibility')).json.settingsSectionChosen).toBe(false)
  })
})

describe('download region', () => {
  it('does not let a late automatic probe replace a manual region choice', async () => {
    let finishProbe!: (value: { region: 'china'; probed: true }) => void
    regionProbe.pending = new Promise(resolve => { finishProbe = resolve })
    bed.dispose()
    bed = createTestbed({ region: undefined })

    expect((await bed.dispatch('POST', '/dsh-market/region', { region: 'global' })).status).toBe(200)
    finishProbe({ region: 'china', probed: true })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect((await bed.dispatch('GET', '/dsh-market/status')).json.region).toBe('global')
    expect(hot.region).toBe('global')
    expect(hot.regionAuto).toBeUndefined()
  })

  it('does not let a disposed mount apply its late automatic probe', async () => {
    let finishProbe!: (value: { region: 'china'; probed: true }) => void
    regionProbe.pending = new Promise(resolve => { finishProbe = resolve })
    bed.dispose()
    const staleMount = createTestbed({ region: undefined })
    staleMount.dispose()

    bed = createTestbed({ region: 'global' })
    expect((await bed.dispatch('POST', '/dsh-market/region', { region: 'global' })).status).toBe(200)
    expect((await bed.dispatch('POST', '/dsh-market/note', {
      name: 'dsh-loop', text: 'new mount owns this note',
    })).status).toBe(200)
    finishProbe({ region: 'china', probed: true })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(hot.notes).toEqual({ 'dsh-loop': 'new mount owns this note' })
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.region).toBe('global')
    expect(hot.region).toBe('global')
    expect(hot.regionAuto).toBeUndefined()
  })

  it('rejects anything but the two regions', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/region', { region: 'CN' })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/region', {})).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/region', { region: 'china' }, { crossOrigin: true })).status).toBe(403)
  })

  it('round-trips the setting and reports it on /status', async () => {
    const set = await bed.dispatch('POST', '/dsh-market/region', { region: 'china' })
    expect(set.status).toBe(200)
    expect(set.json.region).toBe('china')
    const status = (await bed.dispatch('GET', '/dsh-market/status')).json
    expect(status.region).toBe('china')
    // The card draws its control from this list, so a region the route would
    // refuse must never appear in it.
    expect(status.regions).toEqual(['global', 'china'])

    const back = await bed.dispatch('POST', '/dsh-market/region', { region: 'global' })
    expect(back.status).toBe(200)
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.region).toBe('global')
  })

  it('sends the browser a resolved proxy prefix rather than a region to interpret', async () => {
    // The routing table has one home. A client deriving the proxy from the
    // region name would be a second copy of it that can disagree.
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.githubProxy).toBeNull()
    await bed.dispatch('POST', '/dsh-market/region', { region: 'china' })
    const proxy = (await bed.dispatch('GET', '/dsh-market/status')).json.githubProxy
    expect(typeof proxy).toBe('string')
    expect(String(proxy).startsWith('https://')).toBe(true)
    const candidates = (await bed.dispatch('GET', '/dsh-market/status')).json.githubRoutes
    expect(candidates.raw).toEqual(['https://gh-proxy.com', 'https://ghfast.top', null])
    expect(candidates.git[0]).toBeNull()
    expect(candidates.avatar[0]).toBeNull()
    await bed.dispatch('POST', '/dsh-market/region', { region: 'global' })
  })

  it('persists one custom GitHub escape route and can restore automatic routing', async () => {
    const set = await bed.dispatch('POST', '/dsh-market/github-proxy', {
      proxy: 'https://mirror.example/prefix/',
    })
    expect(set.status).toBe(200)
    expect(set.json.githubProxyCustom).toBe('https://mirror.example/prefix')
    expect(hot.githubProxy).toBe('https://mirror.example/prefix')
    let status = (await bed.dispatch('GET', '/dsh-market/status')).json
    expect(status.githubRoutes.raw).toEqual(['https://mirror.example/prefix', null])
    expect(status.githubProxyCustom).toBe('https://mirror.example/prefix')

    const clear = await bed.dispatch('POST', '/dsh-market/github-proxy', { proxy: null })
    expect(clear.status).toBe(200)
    expect(hot.githubProxy).toBeUndefined()
    status = (await bed.dispatch('GET', '/dsh-market/status')).json
    expect(status.githubProxyCustom).toBeNull()
    expect(status.githubRoutes.raw).toEqual([null])
  })

  it('rejects unsafe custom prefixes and refuses UI writes while the environment owns the route', async () => {
    for (const proxy of [
      'http://mirror.example',
      'https://user:secret@mirror.example',
      'https://mirror.example/?token=secret',
      'not a url',
    ]) {
      expect((await bed.dispatch('POST', '/dsh-market/github-proxy', { proxy })).status).toBe(400)
    }
    expect((await bed.dispatch('POST', '/dsh-market/github-proxy', {
      proxy: 'https://mirror.example',
    }, { crossOrigin: true })).status).toBe(403)

    bed.dispose()
    process.env.DSHM_GITHUB_PROXY = 'https://env.example'
    bed = createTestbed({ region: 'china' })
    const status = (await bed.dispatch('GET', '/dsh-market/status')).json
    expect(status.githubProxyManaged).toBe(true)
    // The override leads and the region's own chain follows it (#850): the
    // direct escape is what makes a dead mirror a slow request rather than an
    // outage, and it stays the last candidate either way.
    expect(status.githubRoutes.raw).toEqual([
      'https://env.example', 'https://gh-proxy.com', 'https://ghfast.top', null,
    ])
    expect((await bed.dispatch('POST', '/dsh-market/github-proxy', { proxy: null })).status).toBe(409)
  })

  it('stops offering the automatic explanation once the user has chosen', async () => {
    await bed.dispatch('POST', '/dsh-market/region', { region: 'china' })
    // The market has nothing left to explain: the answer is the user's now.
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.regionAuto).toBe(false)
    await bed.dispatch('POST', '/dsh-market/region', { region: 'global' })
  })
})

describe('the deployment own authority (#729)', () => {
  // The reported repro, end to end: reached by a NAME — reverse proxy, tunnel,
  // LAN DNS — every mutating route answered 403 while every read worked, so it
  // read as "the install button does nothing". The market registers `exact`
  // routes on the bare webServer, so DSH's own /api fence never sees them and
  // it has to accept the authorities the host declares.
  const previous: Array<() => readonly string[]> = []
  afterEach(() => { while (previous.length > 0) setTrustedHostsSource(previous.pop()!) })

  it('refuses a name the deployment did not declare', async () => {
    const refused = await bed.dispatch('POST', '/dsh-market/region', { region: 'china' }, { host: 'dsh.example.org', origin: 'https://dsh.example.org' })
    expect(refused.status).toBe(403)
  })

  it('accepts a mutating request from the declared name', async () => {
    previous.push(setTrustedHostsSource(() => ['dsh.example.org']))
    // A real browser sends Origin alongside Host, both naming the deployment.
    const at = { host: 'dsh.example.org', origin: 'https://dsh.example.org' }
    // The read was never the problem — it is here to show the same host works.
    expect((await bed.dispatch('GET', '/dsh-market/status', undefined, at)).status).toBe(200)
    const accepted = await bed.dispatch('POST', '/dsh-market/region', { region: 'china' }, at)
    expect(accepted.status).toBe(200)
    expect(accepted.json.region).toBe('china')
  })
})

describe('build environment (#336)', () => {
  it('accepts only a map, and only from the same origin', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/build-env', { buildEnv: 'CC=x' })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/build-env', {})).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/build-env', { buildEnv: { CC: 'x' } }, { crossOrigin: true })).status).toBe(403)
  })

  it('round-trips the pinned environment and reports it on /status', async () => {
    const set = await bed.dispatch('POST', '/dsh-market/build-env', {
      buildEnv: { CC: '/usr/bin/gcc-11', CXX: '/usr/bin/g++-11' },
    })
    expect(set.status).toBe(200)
    expect(set.json.buildEnv).toEqual({ CC: '/usr/bin/gcc-11', CXX: '/usr/bin/g++-11' })
    // The editor draws from /status, so the value it saves and the value it
    // next renders must be the same one.
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.buildEnv)
      .toEqual({ CC: '/usr/bin/gcc-11', CXX: '/usr/bin/g++-11' })

    // Saving an empty map clears the override — the next spawn inherits the
    // composition instead of an old save.
    const clear = await bed.dispatch('POST', '/dsh-market/build-env', { buildEnv: {} })
    expect(clear.status).toBe(200)
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.buildEnv).toEqual({})
  })

  it('drops PATH and CI at the route, and keeps the rest', async () => {
    // Both are computed by the market for every child (spawnEnv), so a saved
    // value would silently do nothing — a pinned `PATH` that looks accepted
    // and changes nothing is worse than a rejection. A round-trip of a CLEAN
    // map would pass whatever the sanitizer did here (#527 review).
    const set = await bed.dispatch('POST', '/dsh-market/build-env', {
      buildEnv: { CC: '/usr/bin/gcc-11', PATH: '/evil/bin', CI: 'false' },
    })
    expect(set.status).toBe(200)
    expect(set.json.buildEnv).toEqual({ CC: '/usr/bin/gcc-11' })
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.buildEnv).toEqual({ CC: '/usr/bin/gcc-11' })
  })

  it('drops a key that is not a POSIX name, and a value that is not a string', async () => {
    const set = await bed.dispatch('POST', '/dsh-market/build-env', {
      buildEnv: { '1BAD': 'x', 'BAD-NAME': 'x', GOOD: 'kept', NUM: 7, BLANK: '   ' },
    })
    expect(set.status).toBe(200)
    expect(set.json.buildEnv).toEqual({ GOOD: 'kept' })
  })

  it('hands the spawner a LIVE source, not a copy taken at mount', async () => {
    // The routes read `config.buildEnv` through a source function that the
    // spawner calls per child. Freezing that copy at mount would leave every
    // later spawn on the boot-time value — the edit would look saved (the
    // card, /status and state.json all agree) and change nothing (#527 review).
    await bed.dispatch('POST', '/dsh-market/build-env', { buildEnv: { CC: '/usr/bin/gcc-11' } })
    expect(hot.buildEnvSource?.()).toEqual({ CC: '/usr/bin/gcc-11' })
    await bed.dispatch('POST', '/dsh-market/build-env', { buildEnv: { CXX: '/usr/bin/g++-11' } })
    expect(hot.buildEnvSource?.()).toEqual({ CXX: '/usr/bin/g++-11' })
    // Clearing inherits the composition again rather than freezing the save.
    await bed.dispatch('POST', '/dsh-market/build-env', { buildEnv: {} })
    expect(hot.buildEnvSource?.()).toEqual({})
  })

  it('carries a value of the allowed maximum through the request body', async () => {
    // The per-value cap is 4 KiB and the default JSON body limit is ALSO
    // 4 KiB, so a single maximum-length value plus its wrapper could never be
    // sent: the sanitizer's ceiling has to be smaller than the transport's,
    // or it means nothing (#527 review).
    const value = 'x'.repeat(4096)
    const set = await bed.dispatch('POST', '/dsh-market/build-env', { buildEnv: { LONG: value } })
    expect(set.status).toBe(200)
    expect(set.json.buildEnv).toEqual({ LONG: value })
  })

  it('a saved buildEnv survives a remount (state is the memory, not the route)', async () => {
    await bed.dispatch('POST', '/dsh-market/build-env', { buildEnv: { CXX: '/usr/bin/g++-11' } })
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.buildEnv.CXX).toBe('/usr/bin/g++-11')
    // A second bed on the same state.json-equivalent (the same fake hot bus)
    // must mount with the saved value already applied.
    const restarted = createTestbed()
    expect((await restarted.dispatch('GET', '/dsh-market/status')).json.buildEnv.CXX).toBe('/usr/bin/g++-11')
    restarted.dispose()
  })
})

describe('release channel', () => {
  it('rejects anything but the two channels', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/channel', { channel: 'nightly' })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/channel', {})).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/channel', { channel: 'beta' }, { crossOrigin: true })).status).toBe(403)
  })

  it('round-trips the setting', async () => {
    // /status reports the ACTIVE channel, which a prerelease build forces to
    // beta whatever the setting says — so the round-trip is asserted on the
    // setting itself here, and the derivation is covered by resolveChannel's
    // own spec. Asserting /status against a literal would tie this test to
    // whatever version the repo happens to carry today.
    const set = await bed.dispatch('POST', '/dsh-market/channel', { channel: 'beta' })
    expect(set.status).toBe(200)
    expect(set.json.channel).toBe('beta')
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.channel).toBe('beta')

    const back = await bed.dispatch('POST', '/dsh-market/channel', { channel: 'stable' })
    expect(back.status).toBe(200)
    expect(back.json.channel).toBe('stable')
  })

  it('installs from the channel it offered from, not from latest', async () => {
    // The offer and the install have to agree. `@latest` was hardcoded, so a
    // beta subscriber would be told an update existed and then handed the
    // stable build — the setting would look like it did nothing.
    //
    // The add target is the exact pin the channel resolved (#496), not the
    // dist-tag itself: Desktop's install boundary would otherwise re-fetch
    // `latest` and drift. What must still hold is that beta does not install
    // the stable release.
    fake.npm['dshmarket'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '9.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '9.1.0-beta.1': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dshmarket' })
    fake.npm['dshmarket'].latest = '9.0.0'
    await bed.dispatch('POST', '/dsh-market/channel', { channel: 'beta' })
    vi.stubGlobal('fetch', (url: string) => {
      const u = String(url)
      if (u.includes('/beta')) {
        return Promise.resolve(new Response(JSON.stringify({ version: '9.1.0-beta.1' }), { status: 200 }))
      }
      return Promise.resolve(new Response(JSON.stringify({ version: '9.0.0' }), { status: 200 }))
    })
    fake.calls = []
    await bed.dispatch('POST', '/dsh-market/update', { name: 'dshmarket' })
    const added = fake.calls.find(call => call[0] === 'add')
    expect(added?.join(' '), 'the update ran with the wrong channel pin').toContain('dshmarket@9.1.0-beta.1')
    expect(added?.join(' ')).not.toContain('dshmarket@9.0.0')

    await bed.dispatch('POST', '/dsh-market/channel', { channel: 'stable' })
    fake.calls = []
    await bed.dispatch('POST', '/dsh-market/update', { name: 'dshmarket' })
    expect(fake.calls.find(call => call[0] === 'add')?.join(' ')).toContain('dshmarket@9.0.0')
  })

  it('re-checks immediately when the channel changes', async () => {
    // The listing is cached per profile for a while. Keyed on the profile
    // alone, switching channels would keep serving the previous verdict for
    // the rest of the TTL — indistinguishable, to the user, from a setting
    // that does nothing.
    fake.npm['dshmarket'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dshmarket' })
    const seen: string[] = []
    const realFetch = globalThis.fetch as typeof fetch
    vi.stubGlobal('fetch', vi.fn((input: unknown, init?: RequestInit) => {
      seen.push(String(input))
      return realFetch(input as string, init)
    }))
    // Warm the cache on the stable channel FIRST — that is the state the
    // bug needs. Without a prior listing there is nothing stale to serve,
    // and the spec would pass with the channel left out of the cache key.
    await bed.dispatch('GET', '/dsh-market/updates')
    await bed.dispatch('POST', '/dsh-market/channel', { channel: 'beta' })
    seen.length = 0
    await bed.dispatch('GET', '/dsh-market/updates')
    expect(seen.some(url => url.endsWith('/beta')), 'the beta dist-tag was never queried').toBe(true)
  })
})

describe('catalog: one source, and a failure says so', () => {
  it('reports the reason instead of substituting a bundled copy', async () => {
    // There used to be three answers here — live, a one-hour in-memory
    // cache, and a snapshot frozen into the npm package — and only the first
    // was correct. On screen they were indistinguishable, so an unreachable
    // registry read as "the catalog has fewer plugins today": 839 entries
    // against 1367 live, and frozen forever for anyone on an older release.
    // For a catalog, stale is not degraded, it is WRONG — a plugin published
    // this morning reads as "does not exist".
    registryModule.loadRegistry.mockRejectedValueOnce(new Error('fetch failed: ENOTFOUND'))
    const failed = await bed.dispatch('GET', '/dsh-market/registry')
    expect(failed.status).toBe(502)
    expect(String(failed.json.error)).toContain('ENOTFOUND')
    expect(failed.json.registry, 'a failed catalog fetch must not carry data').toBeUndefined()
  })
})


describe('the channel choice survives a restart', () => {
  it('is written down, not just held in memory', async () => {
    // The route used to mutate the in-memory config only, so the choice
    // lived exactly as long as the process — and no test noticed, because
    // every assertion queried the same instance that had just been told.
    expect(hot.channel).toBeUndefined()
    expect((await bed.dispatch('POST', '/dsh-market/channel', { channel: 'beta' })).status).toBe(200)
    expect(hot.channel, 'the choice never reached durable state').toBe('beta')
  })

  it('is read back by a freshly mounted market', async () => {
    // 'stable' is the load-bearing direction, and deliberately so: this
    // build is a prerelease (1.14.0-beta.1), so a market that persisted
    // NOTHING would still answer 'beta' on the way in — derived from the
    // running version. Only the way back off the channel can tell a
    // remembered choice from a re-derived one.
    expect((await bed.dispatch('POST', '/dsh-market/channel', { channel: 'stable' })).status).toBe(200)

    // A second market over the same profile state: this is what a restart
    // looks like from the state file's point of view.
    const restarted = createTestbed({ profile: 'web' })
    try {
      expect((await restarted.dispatch('GET', '/dsh-market/status')).json.channel).toBe('stable')
    } finally { restarted.dispose() }
  })

  it('leaves the channel derived from the build until the user picks one', async () => {
    // Absent is not 'stable'. Installing a prerelease by hand should land
    // on the beta channel with no second step — that is what makes the
    // setting a memory of a CHOICE rather than a default with extra steps.
    //
    // The RULE ("a prerelease build derives beta") is independently and
    // strongly covered in tests/channels.spec.ts, with literal version
    // strings on both sides of the branch — that coverage does not depend
    // on what this checkout happens to be.
    //
    // What THIS asserts is narrower than it looks: `resolveChannel(undefined,
    // marketVersion())` rather than a hardcoded 'beta' — a literal was only
    // ever true while this checkout happened to be a prerelease, and it
    // broke on exactly the first stable cut (main tagged 1.14.0). Comparing
    // against the same functions the route calls is honest about what that
    // buys: mutation-tested on THIS checkout (a stable, non-prerelease
    // version) and confirmed NOT to catch the route hardcoding 'stable' or
    // dropping marketVersion() entirely — both derive 'stable' here too, the
    // same as a correct implementation. It only regains bite on a prerelease
    // checkout. What stays checked unconditionally either way: `hot.channel`
    // really is undefined (nothing was accidentally persisted by an earlier
    // test), and the route answers with SOME value derived from real
    // functions rather than throwing or answering undefined.
    const fresh = createTestbed({ profile: 'web' })
    try {
      expect(hot.channel).toBeUndefined()
      const expected = resolveChannel(undefined, marketVersion())
      expect((await fresh.dispatch('GET', '/dsh-market/status')).json.channel).toBe(expected)
    } finally { fresh.dispose() }
  })
})

describe('the dev channel is an ordinary choice', () => {
  it('is offered by the status route alongside the other two', async () => {
    expect((await bed.dispatch('GET', '/dsh-market/status')).json.channels).toEqual(['stable', 'beta', 'dev'])
  })

  it('is selectable, persisted and read back like any other', async () => {
    // It was gated behind a stored developer mode for one version. Removing
    // the gate must not quietly remove the memory with it.
    expect((await bed.dispatch('POST', '/dsh-market/channel', { channel: 'dev' })).status).toBe(200)
    expect(hot.channel).toBe('dev')

    const restarted = createTestbed({ profile: 'web' })
    try {
      expect((await restarted.dispatch('GET', '/dsh-market/status')).json.channel).toBe('dev')
    } finally { restarted.dispose() }
  })

  it('still refuses a channel that does not exist', async () => {
    const refused = await bed.dispatch('POST', '/dsh-market/channel', { channel: 'nightly' })
    expect(refused.status).toBe(400)
    expect(hot.channel).toBeUndefined()
  })

  it('still refuses a cross-origin selection', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/channel', { channel: 'dev' }, { crossOrigin: true })).status).toBe(403)
    expect(hot.channel).toBeUndefined()
  })
})


          describe('git to npm source migration (#461)', () => {
            it('offers an explicit migration and renames package-owned user state', async () => {
              const dir = profileDir('web')
              writeFileSync(join(dir, 'package.json'), JSON.stringify({
                dependencies: { 'dsh-genui': 'github:omdsh-dev/dsh-genui' },
              }))
              mkdirSync(join(dir, 'node_modules', 'dsh-genui'), { recursive: true })
              writeFileSync(join(dir, 'node_modules', 'dsh-genui', 'package.json'), JSON.stringify({
                name: 'dsh-genui', version: '0.9.6', main: 'index.js',
              }))
              writeFileSync(join(dir, 'node_modules', 'dsh-genui', 'index.js'), '')
              fake.npm['@changfenhuang/dsh-genui'] = {
                latest: '0.9.7',
                versions: {
                  '0.9.7': {
                    manifest: { name: '@changfenhuang/dsh-genui', main: 'index.js' },
                    artifacts: ['index.js'],
                  },
                },
              }
              hot.disabled.add('dsh-genui')
              hot.groups.work = ['dsh-genui']
              hot.groupOrder.push('work')
              hot.notes['dsh-genui'] = 'legacy source'

              const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
              expect(updates.status).toBe(200)
              expect(updates.json.updates['dsh-genui'].sourceMigration).toEqual({
                kind: 'git-to-npm',
                repo: 'omdsh-dev/dsh-genui',
                target: '@changfenhuang/dsh-genui',
              })

              const busyBed = createTestbed({}, undefined, {
                list: () => [{ id: 'main', status: 'running' }],
              })
              let migrated: Awaited<ReturnType<Testbed['dispatch']>>
              try {
                const callsBefore = fake.calls.length
                for (const confirmAgentsRunning of [undefined, false, 'true']) {
                  const refused = await busyBed.dispatch('POST', '/dsh-market/migrate-source', { name: 'dsh-genui', confirmAgentsRunning })
                  expect(refused.status).toBe(409)
                  expect(refused.json.agentsBusy).toBe(true)
                  expect(fake.calls.length).toBe(callsBefore)
                }
                migrated = await busyBed.dispatch('POST', '/dsh-market/migrate-source', { name: 'dsh-genui', confirmAgentsRunning: true })
                expect(migrated.status, JSON.stringify(migrated.json)).toBe(200)
                const callsAfter = fake.calls.length
                const next = await busyBed.dispatch('POST', '/dsh-market/uninstall', { name: '@changfenhuang/dsh-genui' })
                expect(next.status).toBe(409)
                expect(next.json.agentsBusy).toBe(true)
                expect(fake.calls.length).toBe(callsAfter)
              } finally { busyBed.dispose() }
              expect(migrated.status).toBe(200)
              expect(migrated.json).toMatchObject({
                ok: true,
                from: { name: 'dsh-genui', source: 'github:omdsh-dev/dsh-genui' },
                to: { name: '@changfenhuang/dsh-genui', source: 'npm' },
              })
              expect(installedSpec('dsh-genui')).toBeUndefined()
              expect(installedSpec('@changfenhuang/dsh-genui')).toBe('^0.9.7')
              expect(hot.disabled.has('@changfenhuang/dsh-genui')).toBe(true)
              expect(hot.disabled.has('dsh-genui')).toBe(false)
              expect(hot.groups.work).toEqual(['@changfenhuang/dsh-genui'])
              expect(hot.notes['@changfenhuang/dsh-genui']).toBe('legacy source')
              expect(hot.notes['dsh-genui']).toBeUndefined()
            })

            it('does not offer or execute migration for an explicit Git ref', async () => {
              const dir = profileDir('web')
              writeFileSync(join(dir, 'package.json'), JSON.stringify({
                dependencies: { 'dsh-genui': 'github:omdsh-dev/dsh-genui#publish' },
              }))
              mkdirSync(join(dir, 'node_modules', 'dsh-genui'), { recursive: true })
              writeFileSync(join(dir, 'node_modules', 'dsh-genui', 'package.json'), JSON.stringify({
                name: 'dsh-genui', version: '0.9.6', main: 'index.js',
              }))
              writeFileSync(join(dir, 'node_modules', 'dsh-genui', 'index.js'), '')

              const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
              expect(updates.json.updates['dsh-genui'].sourceMigration).toBeUndefined()
              const migrated = await bed.dispatch('POST', '/dsh-market/migrate-source', { name: 'dsh-genui' })
              expect(migrated.status).toBe(400)
              expect(installedSpec('dsh-genui')).toBe('github:omdsh-dev/dsh-genui#publish')
            })

          })
describe('catalog previousNpm (#1012)', () => {
  /**
   * Installs the OLD package name on disk, with the loader rows that package
   * inserts — the same ones the successor's tarball declares.
   */
  const installPredecessor = (options: { spec?: string; patchIds?: string[] } = {}) => {
    const dir = profileDir('web')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-renamed-old': options.spec ?? '^0.9.6' },
    }))
    mkdirSync(join(dir, 'node_modules', 'dsh-renamed-old'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'dsh-renamed-old', 'package.json'), JSON.stringify({
      name: 'dsh-renamed-old', version: '0.9.6', main: 'index.js',
    }))
    writeFileSync(join(dir, 'node_modules', 'dsh-renamed-old', 'index.js'), '')
    const ids = options.patchIds ?? ['dsh-renamed-row']
    if (ids.length > 0) {
      writeFileSync(
        join(dir, 'node_modules', 'dsh-renamed-old', 'cordis.patch.yml'),
        ids.map(id => `- insert:\n    - id: ${id}\n      name: dsh-renamed-old\n`).join(''),
      )
    }
  }
  const successorOnNpm = () => {
    fake.npm['dsh-renamed-new'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': {
          manifest: { name: 'dsh-renamed-new', dsh: {}, main: 'index.js' },
          artifacts: ['index.js'],
        },
      },
    }
  }

  it('offers and performs the catalog rename before any update has failed', async () => {
    installPredecessor()
    successorOnNpm()
    hot.disabled.add('dsh-renamed-old')
    hot.groups.work = ['dsh-renamed-old']
    hot.groupOrder.push('work')
    hot.notes['dsh-renamed-old'] = 'renamed package'

    // No update ran. The catalog alone says this name moved, so the row can
    // offer the move instead of the user dead-ending on npm.
    const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(updates.status).toBe(200)
    expect(updates.json.updates['dsh-renamed-old'].sourceMigration).toEqual({
      kind: 'npm-rename',
      from: 'dsh-renamed-old',
      target: 'dsh-renamed-new',
    })

    const migrated = await bed.dispatch('POST', '/dsh-market/migrate-source', {
      name: 'dsh-renamed-old',
      kind: 'npm-rename',
      to: 'dsh-renamed-new',
    })
    expect(migrated.status, JSON.stringify(migrated.json)).toBe(200)
    expect(migrated.json).toMatchObject({
      ok: true,
      kind: 'npm-rename',
      from: { name: 'dsh-renamed-old', source: '^0.9.6' },
      to: { name: 'dsh-renamed-new', source: 'npm' },
    })
    expect(installedSpec('dsh-renamed-old')).toBeUndefined()
    expect(installedSpec('dsh-renamed-new')).toBe('^1.0.0')
    expect(hot.disabled.has('dsh-renamed-new')).toBe(true)
    expect(hot.disabled.has('dsh-renamed-old')).toBe(false)
    expect(hot.groups.work).toEqual(['dsh-renamed-new'])
    expect(hot.notes['dsh-renamed-new']).toBe('renamed package')
  })

  it('refuses a rename whose two sides register different rows, and restores the old package', async () => {
    installPredecessor()
    // Rollback re-adds the predecessor through the fake npm, so it has to be
    // installable there — with the patch file that carries its rows.
    fake.npm['dsh-renamed-old'] = {
      latest: '0.9.6',
      versions: {
        '0.9.6': {
          manifest: { name: 'dsh-renamed-old', dsh: {}, main: 'index.js' },
          artifacts: ['index.js', 'cordis.patch.yml'],
          artifactContents: { 'cordis.patch.yml': '- insert:\n    - id: dsh-renamed-row\n      name: dsh-renamed-old\n' },
        },
      },
    }
    // The catalog claims dsh-renamed-old became dsh-renamed-new, but the
    // successor registers a row of its own: not the same plugin.
    fake.npm['dsh-renamed-new'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': {
          manifest: { name: 'dsh-renamed-new', dsh: {}, main: 'index.js' },
          artifacts: ['index.js', 'cordis.patch.yml'],
          artifactContents: { 'cordis.patch.yml': '- insert:\n    - id: dsh-other-row\n      name: dsh-renamed-new\n' },
        },
      },
    }
    hot.disabled.add('dsh-renamed-old')

    const migrated = await bed.dispatch('POST', '/dsh-market/migrate-source', {
      name: 'dsh-renamed-old',
      kind: 'npm-rename',
      to: 'dsh-renamed-new',
    })
    expect(migrated.status, JSON.stringify(migrated.json)).toBe(409)
    expect(migrated.json).toMatchObject({ ok: false, rollback: true })
    // Both sides named, so the user can see WHY it was refused.
    const error = String(migrated.json.error)
    expect(error).toContain('dsh-renamed-row')
    expect(error).toContain('dsh-other-row')
    expect(error).toContain('不是同一个插件')
    // …and what the user can do about it: the refusal left them with a working
    // install, so the copy has to say so instead of dead-ending.
    expect(error).toContain('原来的版本仍然可用')
    expect(error).toContain('report that entry')

    // The swap was undone: old package back on its old spec, successor gone,
    // and the old patch file materialized again.
    expect(installedSpec('dsh-renamed-old')).toBe('^0.9.6')
    expect(installedSpec('dsh-renamed-new')).toBeUndefined()
    expect(existsSync(join(profileDir('web'), 'node_modules', 'dsh-renamed-old', 'cordis.patch.yml'))).toBe(true)
    // Nothing followed the refused rename into the market's own state.
    expect(hot.disabled.has('dsh-renamed-old')).toBe(true)
    expect(hot.disabled.has('dsh-renamed-new')).toBe(false)
  })

  it('performs the rename when both sides register the same rows', async () => {
    installPredecessor()
    // Same insert row on the successor's side: this IS the same plugin, so
    // the evidence must not block the migration.
    fake.npm['dsh-renamed-new'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': {
          manifest: { name: 'dsh-renamed-new', dsh: {}, main: 'index.js' },
          artifacts: ['index.js', 'cordis.patch.yml'],
          artifactContents: { 'cordis.patch.yml': '- insert:\n    - id: dsh-renamed-row\n      name: dsh-renamed-new\n' },
        },
      },
    }

    const migrated = await bed.dispatch('POST', '/dsh-market/migrate-source', {
      name: 'dsh-renamed-old',
      kind: 'npm-rename',
      to: 'dsh-renamed-new',
    })
    expect(migrated.status, JSON.stringify(migrated.json)).toBe(200)
    expect(installedSpec('dsh-renamed-old')).toBeUndefined()
    expect(installedSpec('dsh-renamed-new')).toBe('^1.0.0')
  })

  it('performs the rename when the predecessor declares no rows at all', async () => {
    // Silence is not a contradiction: a package that ships no patch file
    // declares nothing, and nothing cannot disagree with the successor's rows.
    // Only two sets of DECLARED rows can be disjoint.
    installPredecessor({ patchIds: [] })
    fake.npm['dsh-renamed-old'] = {
      latest: '0.9.6',
      versions: {
        '0.9.6': {
          manifest: { name: 'dsh-renamed-old', dsh: {}, main: 'index.js' },
          artifacts: ['index.js'],
        },
      },
    }
    fake.npm['dsh-renamed-new'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': {
          manifest: { name: 'dsh-renamed-new', dsh: {}, main: 'index.js' },
          artifacts: ['index.js', 'cordis.patch.yml'],
          artifactContents: { 'cordis.patch.yml': '- insert:\n    - id: dsh-other-row\n      name: dsh-renamed-new\n' },
        },
      },
    }

    const migrated = await bed.dispatch('POST', '/dsh-market/migrate-source', {
      name: 'dsh-renamed-old',
      kind: 'npm-rename',
      to: 'dsh-renamed-new',
    })
    expect(migrated.status, JSON.stringify(migrated.json)).toBe(200)
    expect(installedSpec('dsh-renamed-old')).toBeUndefined()
    expect(installedSpec('dsh-renamed-new')).toBe('^1.0.0')
  })

  it('refuses a rename the catalog does not declare', async () => {
    installPredecessor()
    successorOnNpm()

    // dsh-genui's entry declares no former name, so naming its package is a
    // body a user could type but not a move the catalog authorized.
    const refused = await bed.dispatch('POST', '/dsh-market/migrate-source', {
      name: 'dsh-renamed-old',
      kind: 'npm-rename',
      to: '@changfenhuang/dsh-genui',
    })
    expect(refused.status).toBe(400)
    expect(installedSpec('dsh-renamed-old')).toBe('^0.9.6')
  })

  it('refuses the stacked install and hands the client the move', async () => {
    installPredecessor()
    successorOnNpm()

    // Two copies re-register the same row; the trial boot refuses them and the
    // profile would fail its next start. Refusing before pnpm runs is the only
    // outcome that keeps that start working — and the payload is what lets the
    // row offer the move instead of a dead end.
    const refused = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-renamed' })
    expect(refused.status).toBe(409)
    expect(String(refused.json.error)).toContain('dsh-renamed-old')
    expect(String(refused.json.error)).toContain('改用迁移')
    expect(refused.json.migration).toEqual({
      kind: 'npm-rename',
      from: 'dsh-renamed-old',
      target: 'dsh-renamed-new',
    })
    expect(installedSpec('dsh-renamed-new')).toBeUndefined()
  })

  it('refuses without offering a move the transaction cannot perform', async () => {
    installPredecessor({ spec: 'github:o/dsh-renamed-old#main' })
    successorOnNpm()

    // A Git install cannot be replaced by this transaction, so the same clash
    // stays a plain refusal: no payload, no button that would answer 400.
    const refused = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-renamed' })
    expect(refused.status).toBe(409)
    expect(refused.json.migration).toBeUndefined()
    expect(String(refused.json.error)).not.toContain('改用迁移')
    expect(installedSpec('dsh-renamed-old')).toBe('github:o/dsh-renamed-old#main')
  })

  it('stays quiet when the successor is already installed alongside', async () => {
    installPredecessor()
    successorOnNpm()
    const dir = profileDir('web')
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    manifest.dependencies['dsh-renamed-new'] = 'npm:dsh-renamed-new@^1.0.0'
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))

    const updates = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(updates.status).toBe(200)
    expect(updates.json.updates['dsh-renamed-old'].sourceMigration).toBeUndefined()
  })

  it('installs the successor normally when the predecessor is not installed', async () => {
    successorOnNpm()
    const installed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-renamed' })
    expect(installed.status, JSON.stringify(installed.json)).toBe(200)
    expect(installedSpec('dsh-renamed-new')).toBe('^1.0.0')
  })
})

describe('favorites (#414)', () => {
  it('adds and removes a catalog url and returns it from GET /installed', async () => {
    const url = 'https://github.com/o/dsh-loop'
    const add = await bed.dispatch('POST', '/dsh-market/favorite', { url, favorited: true })
    expect(add.status).toBe(200)
    expect(add.json.favorites).toEqual([url])
    expect(hot.favorites).toEqual([url])

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.favorites).toEqual([url])

    const remove = await bed.dispatch('POST', '/dsh-market/favorite', { url, favorited: false })
    expect(remove.status).toBe(200)
    expect(remove.json.favorites).toEqual([])
    expect(hot.favorites).toEqual([])
  })

  it('rejects invalid urls and cross-origin writes', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/favorite', { url: '', favorited: true })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/favorite', { url: 'ftp://bad', favorited: true })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/favorite', { url: 'https://github.com/o/x', favorited: true }, { crossOrigin: true })).status).toBe(403)
  })

  it('a disable toggle does not clear favorites', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    await bed.dispatch('POST', '/dsh-market/favorite', { url: 'https://github.com/h/dsh-share', favorited: true })
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(hot.favorites).toEqual(['https://github.com/h/dsh-share'])
  })

  it('rejects favorites beyond MAX_FAVORITES', async () => {
    hot.favorites = Array.from({ length: 500 }, (_, index) => `https://github.com/o/p-${index}`)
    const add = await bed.dispatch('POST', '/dsh-market/favorite', { url: 'https://github.com/o/one-more', favorited: true })
    expect(add.status).toBe(400)
    expect(add.json).toMatchObject({ code: 'FAVORITES_LIMIT_REACHED', limit: 500 })
    expect(hot.favorites).toHaveLength(500)
  })

  it('queues favorite writes while an install is running', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    let release!: () => void
    fake.gate = new Promise<void>((resolvePromise) => { release = resolvePromise })
    const install = bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 20))
    const favorite = bed.dispatch('POST', '/dsh-market/favorite', {
      url: 'https://github.com/o/dsh-share',
      favorited: true,
    })
    release()
    fake.gate = null
    expect((await install).status).toBe(200)
    const fav = await favorite
    expect(fav.status).toBe(200)
    expect(fav.json.favorites).toEqual(['https://github.com/o/dsh-share'])
  })
})

describe('blocked plugins (#657)', () => {
  it('adds and removes a package name and returns it from GET /installed', async () => {
    const add = await bed.dispatch('POST', '/dsh-market/block', { name: 'dsh-loop', blocked: true })
    expect(add.status).toBe(200)
    expect(add.json.blocked).toEqual(['dsh-loop'])
    expect(hot.blocked).toEqual(['dsh-loop'])

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.blocked).toEqual(['dsh-loop'])

    const remove = await bed.dispatch('POST', '/dsh-market/block', { name: 'dsh-loop', blocked: false })
    expect(remove.status).toBe(200)
    expect(remove.json.blocked).toEqual([])
    expect(hot.blocked).toEqual([])
  })

  it('rejects an empty name and a cross-origin write', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/block', { name: '', blocked: true })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/block', { name: '  ', blocked: true })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/block', { name: 'dsh-loop', blocked: true }, { crossOrigin: true })).status).toBe(403)
    expect((await bed.dispatch('POST', '/dsh-market/block', { name: 'a'.repeat(300), blocked: true })).status).toBe(400)
  })

  it('a disable toggle does not clear blocked names', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    await bed.dispatch('POST', '/dsh-market/block', { name: 'dsh-notify', blocked: true })
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(hot.blocked).toEqual(['dsh-notify'])
  })

  it('rejects blocked names beyond MAX_BLOCKED', async () => {
    hot.blocked = Array.from({ length: 500 }, (_, index) => `dsh-p-${index}`)
    const add = await bed.dispatch('POST', '/dsh-market/block', { name: 'dsh-one-more', blocked: true })
    expect(add.status).toBe(400)
    expect(hot.blocked).toHaveLength(500)
  })
})

describe('persistent update reminders (#728)', () => {
  it('adds and removes a package and returns the list from GET /installed', async () => {
    const add = await bed.dispatch('POST', '/dsh-market/update-exempt', { name: 'dsh-loop', exempt: true })
    expect(add.status).toBe(200)
    expect(add.json.updateExempt).toEqual(['dsh-loop'])
    expect(hot.updateExempt).toEqual(['dsh-loop'])

    const listed = await bed.dispatch('GET', '/dsh-market/installed')
    expect(listed.json.updateExempt).toEqual(['dsh-loop'])

    const remove = await bed.dispatch('POST', '/dsh-market/update-exempt', { name: 'dsh-loop', exempt: false })
    expect(remove.status).toBe(200)
    expect(remove.json.updateExempt).toEqual([])
    expect(hot.updateExempt).toEqual([])
  })

  it('rejects an empty name and a cross-origin write', async () => {
    expect((await bed.dispatch('POST', '/dsh-market/update-exempt', { name: '', exempt: true })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/update-exempt', { name: '  ', exempt: true })).status).toBe(400)
    expect((await bed.dispatch('POST', '/dsh-market/update-exempt', { name: 'dsh-loop', exempt: true }, { crossOrigin: true })).status).toBe(403)
    expect((await bed.dispatch('POST', '/dsh-market/update-exempt', { name: 'a'.repeat(300), exempt: true })).status).toBe(400)
  })

  it('a disable toggle does not clear the list', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })
    await bed.dispatch('POST', '/dsh-market/update-exempt', { name: 'dsh-notify', exempt: true })
    await bed.dispatch('POST', '/dsh-market/toggle', { name: 'dsh-loop', enabled: false })
    expect(hot.updateExempt).toEqual(['dsh-notify'])
  })

  it('rejects names beyond the cap', async () => {
    hot.updateExempt = Array.from({ length: 500 }, (_, index) => `dsh-p-${index}`)
    const add = await bed.dispatch('POST', '/dsh-market/update-exempt', { name: 'dsh-one-more', exempt: true })
    expect(add.status).toBe(400)
    expect(hot.updateExempt).toHaveLength(500)
  })
})

describe('the way out of a host refusal (#581)', () => {
  const HOST_PACKUMENT = (versions: Record<string, Record<string, unknown>>): void => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ versions }), { status: 200 }))
  }

  it('refuses to search for anything the catalog does not carry', async () => {
    // Not a courtesy: without this the route is an open "read any packument on
    // npm" proxy for whatever can reach the host.
    const bad = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'left-pad' })
    expect(bad.status).toBe(400)
    expect(String(bad.json.error)).toContain('not in the curated registry')
    const invalid = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: '../../etc' })
    expect(invalid.status).toBe(400)
    const wrongMethod = await bed.dispatch('GET', '/dsh-market/find-compatible')
    expect(wrongMethod.status).toBe(405)
    const cross = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop' }, { crossOrigin: true })
    expect(cross.status).toBe(403)
  })

  it('installs the version it found, judged on THAT release', async () => {
    // The whole point of the pin: without it the install resolves `latest`
    // again and the compatibility guard refuses the same release twice.
    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: {
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }

    const r = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: '1.2.0' })

    expect(r.status).toBe(200)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.2.0']])
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')
  })

  it('updates to a pinned compatible release only when it is newer', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: {
        '0.9.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    // Installed at 1.0.0 — through the same pin the dialog uses, so the setup
    // exercises it rather than working around it.
    await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: '1.0.0' })
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.0.0']])

    // Older than installed: an update must never be a downgrade (#64).
    const older = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '0.9.0' })
    expect(older.status).toBe(400)
    expect(String(older.json.error)).toContain('降级')
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.0.0']])

    // Exactly what is installed: nothing to do, and not a failure (#495).
    const same = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.0.0' })
    expect(same.status).toBe(200)
    expect(same.json.skipped).toBe('current')
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.0.0']])

    // Newer: pinned to THAT release — no `latest` resolution behind it, which
    // is what makes the refusal dialog's answer actually installable.
    const newer = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.2.0' })
    expect(newer.status).toBe(200)
    expect(fake.calls.filter(call => call[0] === 'add').at(-1)).toEqual(['add', 'dsh-loop@1.2.0'])
  })
})

describe('a pinned install is judged on its own release, not on latest (#581)', () => {
  // The guard needs a host version to compare against, and the bed has none:
  // without one the pre-flight check passes everything by design. The same
  // report-derived Desktop fixture the #553 tests use gives it one.
  const HOST_VERSION = '0.1.0-rc.12'
  const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  beforeEach(() => {
    const app = join(home, 'resources', 'app')
    mkdirSync(app, { recursive: true })
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: HOST_VERSION }))
    // Every runtime witness the host detector corroborates against, or the
    // version reads 'unknown' and the guard passes everything by design.
    for (const name of ['dsh-base', 'dsh-web-app', 'dsh-web', 'dsh-settings']) {
      const dir = join(app, 'node_modules', '@deepseek-ai', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}`, version: HOST_VERSION }))
    }
    Object.defineProperty(process, 'resourcesPath', { value: join(home, 'resources'), configurable: true })
  })
  afterEach(() => {
    if (resourcesDescriptor === undefined) delete (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    else Object.defineProperty(process, 'resourcesPath', resourcesDescriptor)
  })

  /** Registry answers by URL suffix; anything else goes to the bed's own stub. */
  function stubManifests(answers: Record<string, unknown>): void {
    const previous = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input)
      for (const [suffix, body] of Object.entries(answers)) {
        if (url.endsWith(suffix)) return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
      }
      return previous(input as string, init)
    }))
  }

  const manifest = (version: string, dsh: string) => ({
    name: 'dsh-loop', version, engines: { dsh }, 'dist-tags': { latest: version },
  })

  describe('host-aware update list (#1307)', () => {
    const installedVersion = '1.0.0'
    const compatible = `>=${HOST_VERSION}`
    const incompatible = '>=99.0.0'

    async function publish(
      requirements: Record<string, string | undefined>,
      latest: string,
      { desktop = false, young = [], unavailable = [], historyUnavailable = false }: {
        desktop?: boolean; young?: string[]; unavailable?: string[]; historyUnavailable?: boolean
      } = {},
    ): Promise<void> {
      const pkg = { dsh: {}, main: 'lib/index.js' }
      const history = { [installedVersion]: compatible, ...requirements }
      const release = (version: string) => ({
        ...pkg, name: 'dsh-loop', version,
        ...(history[version] === undefined ? {} : { engines: { dsh: history[version] } }),
      })
      fake.npm['dsh-loop'] = {
        latest: installedVersion,
        versions: Object.fromEntries(Object.keys(history).map(version => [version, {
          manifest: release(version), artifacts: ['lib/index.js'],
        }])),
      }
      expect((await bed.dispatch('GET', '/dsh-market/registry')).json.hostVersion).toBe(HOST_VERSION)
      expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: installedVersion })).status).toBe(200)
      if (desktop) {
        bed.dispose()
        bed = createTestbed({ desktopHost: true })
        writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\nminimumReleaseAgeIgnoreMissingTime: false\n')
      }
      fake.calls = []
      fake.npm['dsh-loop'].latest = latest

      const old = new Date(Date.now() - 72 * 3_600_000).toISOString()
      const recent = new Date(Date.now() - 3_600_000).toISOString()
      const previous = globalThis.fetch
      vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/dsh-loop/latest')) return new Response(JSON.stringify(release(latest)))
        if (/\/dsh-loop(?:\?t=\d+)?$/.test(url) && historyUnavailable) return new Response('{}', { status: 503 })
        if (/\/dsh-loop(?:\?t=\d+)?$/.test(url)) return new Response(JSON.stringify({
          'dist-tags': { latest },
          versions: Object.fromEntries(Object.keys(history).map(version => [version, release(version)])),
          time: Object.fromEntries(Object.keys(history).map(version => [version, young.includes(version) ? recent : old])),
        }))
        const exact = /\/dsh-loop\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(url)
        if (exact !== null && unavailable.includes(exact[1]!)) return new Response('{}', { status: 503 })
        if (exact !== null && exact[1]! in history) return new Response(JSON.stringify(release(exact[1]!)))
        return previous(input as string, init)
      }))
    }

    async function list(): Promise<Record<string, unknown>> {
      const checked = await bed.dispatch('GET', '/dsh-market/updates?force=1')
      expect(checked.status).toBe(200)
      return checked.json.updates['dsh-loop']
    }

    it('excludes an incompatible-only upgrade from the list and aggregate, without claiming that it is current', async () => {
      await publish({ '1.1.0': incompatible }, '1.1.0')
      expect(await list()).toMatchObject({
        current: installedVersion,
        latest: '1.1.0',
        updateAvailable: false,
        hostUpdateBlocked: { version: '1.1.0', requirement: incompatible, hostVersion: HOST_VERSION },
      })
      const summary = await bed.dispatch('GET', '/dsh-market/api/v1/updates/summary')
      expect(summary.status).toBe(200)
      expect(summary.json.packages.map((entry: { name: string }) => entry.name)).not.toContain('dsh-loop')
      // An old client that still sends the request must not be allowed to
      // install the incompatible version, even though the list hides it.
      const refused = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(refused.status).toBe(400)
      expect(refused.json.hostIncompatible).toMatchObject({ version: '1.1.0', requirement: incompatible })
      expect(fake.calls).toEqual([])
      expect(installedSpec('dsh-loop')).toBe(`^${installedVersion}`)
    })

    it('lists the newest confirmed-compatible upgrade and updates that exact release', async () => {
      await publish({ '1.1.0': compatible, '1.2.0': compatible, '1.3.0': incompatible }, '1.3.0')
      const status = await list()
      expect(status).toMatchObject({ latest: '1.3.0', updateAvailable: true, compatibleVersion: '1.2.0' })
      expect(status.hostUpdateBlocked).toBeUndefined()
      const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: status.compatibleVersion })
      expect(updated.status, JSON.stringify(updated.json)).toBe(200)
      expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.2.0']])
      expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    })

    it('rejects a previously offered npm compatibility target when the installed source changes to Git', async () => {
      await publish({ '1.1.0': compatible, '1.2.0': incompatible }, '1.2.0')
      const status = await list()
      expect(status.compatibleVersion).toBe('1.1.0')
      // A queued exact target must not become an unrelated Git update if a
      // different client changed where this plugin is installed from.
      const git = 'github:o/dsh-loop'
      const profile = readManifestAt(fake.profileDir)
      writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({
        ...profile, dependencies: { ...profile.dependencies, 'dsh-loop': git },
      }))
      fake.repos[git] = { name: 'dsh-loop', manifest: { version: '3.0.0', dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
      const refused = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: status.compatibleVersion })
      expect(refused.status).toBe(409)
      expect(refused.json.staleTarget).toBe(true)
      expect(fake.calls).toEqual([])
      expect(installedSpec('dsh-loop')).toBe(git)
    })

    it('uses the compatible target in the public update API summary, detail and operation', async () => {
      await publish({ '1.1.0': compatible, '1.2.0': incompatible }, '1.2.0')
      const summary = await bed.dispatch('GET', '/dsh-market/api/v1/updates/summary')
      expect(summary.status).toBe(200)
      expect(summary.json.packages).toContainEqual({ name: 'dsh-loop', source: 'npm', installedVersion, latestVersion: '1.1.0' })
      const detail = await bed.dispatch('GET', '/dsh-market/api/v1/updates?name=dsh-loop')
      expect(detail.status).toBe(200)
      expect(detail.json.package).toMatchObject({ latestVersion: '1.1.0', updateAvailable: true })
      const accepted = await bed.dispatch('POST', '/dsh-market/api/v1/updates', { packageName: 'dsh-loop' })
      expect(accepted.status).toBe(202)
      const operationId = String(accepted.json.operation.operationId)
      let completed = await bed.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
      for (let attempt = 0; attempt < 30 && completed.json.operation.state === 'running'; attempt += 1) {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 5))
        completed = await bed.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
      }
      expect(completed.json.operation).toMatchObject({ state: 'succeeded', beforeVersion: installedVersion, installedVersion: '1.1.0' })
      expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.1.0']])
    })

    it('does not suppress an update that declares no host requirement', async () => {
      await publish({ '1.1.0': undefined }, '1.1.0')
      const status = await list()
      expect(status).toMatchObject({ latest: '1.1.0', updateAvailable: true })
      expect(status.compatibleVersion).toBeUndefined()
      expect(status.hostUpdateBlocked).toBeUndefined()
    })

    it('does not claim that no compatible alternative exists when the history is unavailable', async () => {
      await publish({ '1.1.0': compatible, '1.2.0': incompatible }, '1.2.0', { historyUnavailable: true })
      const status = await list()
      expect(status).toMatchObject({ latest: '1.2.0', updateAvailable: true })
      expect(status.compatibleVersion).toBeUndefined()
      expect(status.hostUpdateBlocked).toBeUndefined()
    })

    it('does not suppress the mature target when its host metadata cannot be read', async () => {
      await publish({ '1.1.0': undefined, '1.2.0': incompatible }, '1.2.0', {
        desktop: true, young: ['1.2.0'], unavailable: ['1.1.0'],
      })
      const status = await list()
      expect(status).toMatchObject({ latest: '1.2.0', eligibleVersion: '1.1.0', updateAvailable: true, heldUpdate: { latest: '1.2.0' } })
      expect(status.compatibleVersion).toBeUndefined()
      expect(status.hostUpdateBlocked).toBeUndefined()
    })

    it('does not hide a compatible mature target merely because the held latest requires a newer host', async () => {
      await publish({ '1.1.0': compatible, '1.2.0': incompatible }, '1.2.0', { desktop: true, young: ['1.2.0'] })
      const status = await list()
      expect(status).toMatchObject({ latest: '1.2.0', eligibleVersion: '1.1.0', updateAvailable: true, heldUpdate: { latest: '1.2.0' } })
      expect(status.compatibleVersion).toBeUndefined()
      expect(status.hostUpdateBlocked).toBeUndefined()
    })

    it('does not silently replace an organization-pinned release with a different compatible version', async () => {
      await publish({ '1.1.0': compatible, '1.2.0': incompatible, '1.3.0': compatible }, '1.3.0')
      const policy = join(home, 'policy.json')
      writeFileSync(policy, JSON.stringify({ pins: { 'dsh-loop': '1.2.0' } }))
      vi.stubEnv('DSH_MARKET_POLICY', policy)
      resetPolicyCache()
      try {
        const status = await list()
        expect(status).toMatchObject({ latest: '1.2.0', updateAvailable: false,
          hostUpdateBlocked: { version: '1.2.0', requirement: incompatible, hostVersion: HOST_VERSION },
        })
        expect(status.compatibleVersion).toBeUndefined()
        expect(fake.calls).toEqual([])
      } finally {
        vi.unstubAllEnvs()
        resetPolicyCache()
      }
    })

    it('preserves Desktop maturity and selects only a compatible, mature, stable upgrade', async () => {
      await publish({ '1.1.0': compatible, '1.2.0': incompatible, '1.3.0': compatible, '1.4.0-beta.1': compatible, '1.4.0': incompatible }, '1.4.0', {
        desktop: true, young: ['1.3.0', '1.4.0'],
      })
      const status = await list()
      expect(status).toMatchObject({ latest: '1.4.0', updateAvailable: true, compatibleVersion: '1.1.0', heldUpdate: { latest: '1.4.0' } })
      expect(status.eligibleVersion).toBeUndefined()
      const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: status.compatibleVersion })
      expect(updated.status, JSON.stringify(updated.json)).toBe(200)
      expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.1.0']])
    })
  })

  it('does not offer a stable Desktop install a prerelease its update would refuse (#1161)', async () => {
    // The Desktop moves a stable npm install only to a stable release (#991).
    // The compatibility search used to rank prereleases in, so the dialog's
    // enabled button posted 1.3.0-beta.1 and met a 409, while 1.1.0 — mature
    // and compatible — was one entry down the same history.
    const pkg = { dsh: {}, main: 'lib/index.js' }
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: Object.fromEntries(
      ['1.0.0', '1.1.0', '1.3.0-beta.1'].map(version => [version, { manifest: pkg, artifacts: ['lib/index.js'] }])) }
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: '1.0.0' })).status).toBe(200)
    bed.dispose()
    bed = createTestbed({ desktopHost: true })
    writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\nminimumReleaseAgeIgnoreMissingTime: false\n')
    fake.calls = []
    const old = new Date(Date.now() - 72 * 3_600_000).toISOString()
    const history = ['1.0.0', '1.1.0', '1.3.0-beta.1', '2.0.0']
    const release = (version: string) => manifest(version, version === '2.0.0' ? '>=99.0.0' : `>=${HOST_VERSION}`)
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/dsh-loop/latest')) return new Response(JSON.stringify(release('2.0.0')))
      if (/\/dsh-loop(?:\?t=\d+)?$/.test(url)) return new Response(JSON.stringify({
        'dist-tags': { latest: '2.0.0' },
        versions: Object.fromEntries(history.map(version => [version, release(version)])),
        time: Object.fromEntries(history.map(version => [version, old])),
      }))
      const exact = /\/dsh-loop\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(url)
      if (exact !== null && history.includes(exact[1]!)) return new Response(JSON.stringify(release(exact[1]!)))
      return new Response('{}', { status: 404 })
    }))

    const found = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop', upgradeOnly: true })
    expect(found.json).toMatchObject({ compatibleVersion: '1.1.0', maturity: { installable: true } })
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.1.0' })
    expect(updated.status, JSON.stringify(updated.json)).toBe(200)
    expect(installedSpec('dsh-loop')).toBe('^1.1.0')

    // A fresh install has no such rule: the prerelease line stays reachable.
    const fresh = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop' })
    expect(fresh.json.compatibleVersion).toBe('1.3.0-beta.1')
  })

  it('installs the release the dialog resolved even when latest is incompatible', async () => {
    // The reported case: the market finds 1.0.0 for this host, the user
    // accepts, and the pre-flight check reads `latest` — which wants a host
    // this one is not — refusing the install of the very version it had just
    // recommended. The verdict has to be about the release being installed.
    expect((await bed.dispatch('GET', '/dsh-market/registry')).json.hostVersion).toBe(HOST_VERSION)
    fake.npm['dsh-loop'] = { latest: '2.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    stubManifests({
      '/dsh-loop/latest': manifest('2.0.0', '>=99.0.0'),
      '/dsh-loop/1.0.0': manifest('1.0.0', `>=${HOST_VERSION}`),
    })

    const installed = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: '1.0.0' })
    expect(installed.status, JSON.stringify(installed.json)).toBe(200)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.0.0']])
  })

  it('refuses a pinned release that is itself incompatible, whatever latest says', async () => {
    // The other direction, which nothing covered before: `latest` suits this
    // host, the pinned older release does not. A `latest`-based verdict passes
    // it and the plugin breaks the host on the next boot.
    fake.npm['dsh-loop'] = { latest: '2.0.0', versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } } }
    stubManifests({
      '/dsh-loop/latest': manifest('2.0.0', `>=${HOST_VERSION}`),
      '/dsh-loop/1.0.0': manifest('1.0.0', '>=99.0.0'),
    })

    const refused = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: '1.0.0' })
    expect(refused.status).toBe(400)
    // #923: the dialog's "find a compatible version" search is keyed by the
    // npm name; the update branch had no fallback, so a missing field left it
    // with nothing to search for.
    expect(refused.json.hostIncompatible).toMatchObject({ version: '1.0.0', requirement: '>=99.0.0', npmName: 'dsh-loop' })
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([])
  })

  it('offers a young compatible update on a CLI host, where the update can install it', async () => {
    // The CLI update retries once with --config.minimum-release-age=0 (#39),
    // so a release inside the wait still installs. Calling it "held" there
    // disabled the dialog's Update button for an update that works.
    const pkg = { dsh: {}, main: 'lib/index.js' }
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: pkg, artifacts: ['lib/index.js'] }, '1.2.0': { manifest: pkg, artifacts: ['lib/index.js'] } } }
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: '1.0.0' })).status).toBe(200)
    writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\nminimumReleaseAgeIgnoreMissingTime: false\n')
    fake.npm['dsh-loop'].latest = '1.2.0'
    fake.releaseHold = { mature: '1.0.0', strict: true }
    fake.calls = []
    const young = new Date(Date.now() - 3_600_000).toISOString()
    const old = new Date(Date.now() - 72 * 3_600_000).toISOString()
    const release = (version: string) => manifest(version, version === '2.0.0' ? '>=99.0.0' : `>=${HOST_VERSION}`)
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/dsh-loop/latest')) return new Response(JSON.stringify(release('2.0.0')))
      if (/\/dsh-loop(?:\?t=\d+)?$/.test(url)) return new Response(JSON.stringify({
        'dist-tags': { latest: '2.0.0' },
        versions: { '1.0.0': release('1.0.0'), '1.2.0': release('1.2.0'), '2.0.0': release('2.0.0') },
        time: { '1.0.0': old, '1.2.0': young, '2.0.0': young },
      }))
      const exact = /\/dsh-loop\/(\d+\.\d+\.\d+)$/.exec(url)
      if (exact) return new Response(JSON.stringify(release(exact[1]!)))
      return new Response('{}', { status: 404 })
    }))

    const found = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop', upgradeOnly: true })
    expect(found.json).toMatchObject({ compatibleVersion: '1.2.0', maturity: null })
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.2.0' })
    expect(updated.status, JSON.stringify(updated.json)).toBe(200)
    expect(installedSpec('dsh-loop')).toBe('^1.2.0')

    // The Desktop manager has no bypass, so there the dialog keeps the wait.
    bed.dispose()
    bed = createTestbed({ desktopHost: true })
    writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\nminimumReleaseAgeIgnoreMissingTime: false\n')
    const onDesktop = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop' })
    expect(onDesktop.json.maturity).toMatchObject({ version: '1.2.0', held: true, installable: false })
  })

  it('does not report a landed install as failed when the host reloaded the market while it was checking', async () => {
    // A plugin with its own host half can make the host reload the market
    // before this request finishes. The old instance throws "inactive
    // context" from then on; the package is already installed, and the new
    // instance reports its real state, so the answer must not be a 500.
    const pkg = { dsh: {}, main: 'lib/index.js' }
    fake.npm['dsh-loop'] = { latest: '1.0.0', versions: { '1.0.0': { manifest: pkg, artifacts: ['lib/index.js'] } } }
    bed.loaderEntries.push({
      options: { id: 'other' },
      get fiber() {
        bed.dispose()
        throw new Error('cannot get required service "loader" in inactive context')
      },
    } as never)

    const answer = await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: '1.0.0' })
    expect(answer.status, JSON.stringify(answer.json)).toBe(200)
    expect(answer.json).toMatchObject({ ok: true, marketReloaded: true })
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('keeps an applied update as succeeded with marketReloaded when HMR unloads the market mid-update (#1360)', async () => {
    const pkg = { dsh: {}, main: 'lib/index.js' }
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': { manifest: pkg, artifacts: ['lib/index.js'] },
        '2.0.0': { manifest: pkg, artifacts: ['lib/index.js'] },
      },
    }
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop', version: '1.0.0' })).status).toBe(200)
    fake.npm['dsh-loop']!.latest = '2.0.0'
    const oldTime = new Date(Date.now() - 72 * 3_600_000).toISOString()
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({
      version: '2.0.0',
      'dist-tags': { latest: '2.0.0' },
      versions: { '1.0.0': { version: '1.0.0' }, '2.0.0': { version: '2.0.0' } },
      time: { '1.0.0': oldTime, '2.0.0': oldTime },
    }), { status: 200 })))

    const cancelActive = vi.fn(() => true)
    const cancelForDispose = vi.fn(() => false)
    let updateBed!: ReturnType<typeof createTestbed>
    updateBed = createTestbed({ desktopHost: true }, {
      runPlugin: async (profile, argv) => {
        const res = await runDshPlugin(profile, argv)
        if (argv[0] === 'add' && argv[1]?.startsWith('dsh-loop@2.0.0')) {
          // Simulate host HMR unloading the market right before updateBundle resolves `applied`.
          updateBed.dispose()
          updateBed.loaderEntries.push({
            options: { id: 'other' },
            get fiber() {
              throw new Error('cannot get required service "loader" in inactive context')
            },
          } as never)
          return { ...res, exitCode: 0, cancelled: false, liveSwap: true }
        }
        return res
      },
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive,
      cancelForDispose,
    }, agentsService([]))

    try {
      const answer = await updateBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(answer.status, JSON.stringify(answer.json)).toBe(200)
      expect(answer.json).toMatchObject({ ok: true, marketReloaded: true })
      expect(answer.json.cancelled).toBeUndefined()
      expect(answer.json.failureCode).toBeUndefined()
      expect(cancelActive).not.toHaveBeenCalled()
      expect(cancelForDispose).toHaveBeenCalledTimes(1)
    } finally {
      updateBed.dispose()
    }
  })

  it('returns 200 instead of inactive-loader 500 when HMR disposes the market after disabling an uninstalled bundle (#1491)', async () => {
    const pkgName = '@deepseek-ai/dsh-subagent-codex'
    fake.npm[pkgName] = {
      latest: '0.3.0-rc.5',
      versions: {
        '0.3.0-rc.5': { manifest: { dsh: { bundle: { patch: 'cordis.patch.yml' } }, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    expect((await runDshPlugin('web', ['add', `${pkgName}@0.3.0-rc.5`])).exitCode).toBe(0)

    let uninstallBed!: ReturnType<typeof createTestbed>
    uninstallBed = createTestbed({ hostReplayWaitMs: 1_000 })
    const codexEntry = {
      options: { name: pkgName, id: 'subagent-codex', disabled: null as boolean | null },
      fiber: { active: true } as unknown,
      async update(o: { disabled: boolean | null }) {
        codexEntry.options.disabled = o.disabled
        if (o.disabled === true) {
          codexEntry.fiber = undefined
          // Exact #1491 sequence: setEntryDisabled succeeds (`fiber=false`),
          // then profile HMR disposes the market context before the HMR replay
          // wait reads `host.loader.entries()`.
          uninstallBed.deactivateHost()
          uninstallBed.dispose()
        }
      },
    }
    uninstallBed.loaderEntries.push(codexEntry as never)

    try {
      const answer = await uninstallBed.dispatch('POST', '/dsh-market/uninstall', { name: pkgName })
      expect(answer.status, JSON.stringify(answer.json)).toBe(200)
      expect(answer.json).toMatchObject({ ok: true, hot: true, marketReloaded: true })
      expect(answer.json.installed?.[pkgName]).toBeUndefined()
    } finally {
      uninstallBed.dispose()
    }
  })

  it('returns 200 and still cleans disk state when host context goes inactive during pnpm remove before setEntryDisabled (#1491)', async () => {
    const pkgName = '@deepseek-ai/dsh-subagent-codex'
    fake.npm[pkgName] = {
      latest: '0.3.0-rc.5',
      versions: {
        '0.3.0-rc.5': { manifest: { dsh: { bundle: { patch: 'cordis.patch.yml' } }, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    expect((await runDshPlugin('web', ['add', `${pkgName}@0.3.0-rc.5`])).exitCode).toBe(0)

    let uninstallBed!: ReturnType<typeof createTestbed>
    uninstallBed = createTestbed({ hostReplayWaitMs: 1_000 }, {
      runPlugin: async (profile, argv) => {
        const res = await runDshPlugin(profile, argv)
        if (argv[0] === 'remove' && argv[1] === pkgName) {
          // Cordis marks the context inactive even before our disposer runs.
          uninstallBed.deactivateHost()
        }
        return res
      },
    })

    try {
      const answer = await uninstallBed.dispatch('POST', '/dsh-market/uninstall', { name: pkgName })
      expect(answer.status, JSON.stringify(answer.json)).toBe(200)
      expect(answer.json).toMatchObject({ ok: true, hot: false, marketReloaded: true })
      expect(answer.json.installed?.[pkgName]).toBeUndefined()
    } finally {
      uninstallBed.dispose()
    }
  })

  it('syncs disabled/groups on a reloaded fiber and persists the final uninstall log after HMR dispose (#1491)', async () => {
    const pkgName = '@deepseek-ai/dsh-subagent-codex'
    const keeper = 'dshm-harmless-fixture'
    fake.npm[pkgName] = {
      latest: '0.3.0-rc.5',
      versions: {
        '0.3.0-rc.5': { manifest: { dsh: { bundle: { patch: 'cordis.patch.yml' } }, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    fake.npm[keeper] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    expect((await runDshPlugin('web', ['add', `${pkgName}@0.3.0-rc.5`])).exitCode).toBe(0)
    expect((await runDshPlugin('web', ['add', `${keeper}@1.0.0`])).exitCode).toBe(0)

    // Seed disabled + group membership on disk like the #1491 follow-up report.
    hot.disabled = new Set([pkgName])
    hot.groups = { 'fix1491-cleanup-group': [pkgName, keeper] }
    hot.groupOrder = ['fix1491-cleanup-group']

    let oldBed!: ReturnType<typeof createTestbed>
    let reloadedBed: ReturnType<typeof createTestbed> | null = null
    oldBed = createTestbed({ hostReplayWaitMs: 1_000 }, {
      runPlugin: async (profile, argv) => {
        const res = await runDshPlugin(profile, argv)
        if (argv[0] === 'remove' && argv[1] === pkgName) {
          // Profile HMR watches package.json, disposes the old market fiber,
          // and mounts the replacement fiber BEFORE the old fiber reaches its
          // post-uninstall disk cleanup (#1491 follow-up).
          oldBed.deactivateHost()
          oldBed.dispose()
          reloadedBed = createTestbed({ hostReplayWaitMs: 0 })
        }
        return res
      },
    })

    try {
      const answer = await oldBed.dispatch('POST', '/dsh-market/uninstall', { name: pkgName })
      expect(answer.status, JSON.stringify(answer.json)).toBe(200)
      expect(answer.json).toMatchObject({ ok: true, marketReloaded: true })
      expect(reloadedBed).not.toBeNull()

      // The replacement fiber booted while disk still held the old disabled/group
      // rows; its immediate GET /installed must reflect the post-uninstall disk state.
      const installedRes = await reloadedBed!.dispatch('GET', '/dsh-market/installed')
      expect(installedRes.status).toBe(200)
      expect(installedRes.json.disabled).toEqual([])
      expect(installedRes.json.groups).toEqual({ 'fix1491-cleanup-group': [keeper] })

      // The final `uninstall` event from the disposed fiber must still land in log.ndjson.
      const persistedLog = readFileSync(join(fake.profileDir, '.dsh-market', 'log.ndjson'), 'utf8')
      expect(persistedLog).toContain('"event":"uninstall"')
      expect(persistedLog).toContain(`${pkgName} exit=0`)
    } finally {
      reloadedBed?.dispose()
      oldBed.dispose()
    }
  })
})

describe('Issue #991 Desktop stable npm update route', () => {
  const manifest = { name: 'dsh-loop', dsh: {}, main: 'lib/index.js' }
  const oldTime = () => new Date(Date.now() - 72 * 3_600_000).toISOString()
  const youngTime = () => new Date(Date.now() - 3_600_000).toISOString()
  let latest = '1.2.0'
  let published: Record<string, string>

  beforeEach(async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': { manifest, artifacts: ['lib/index.js'] },
        '1.1.0': { manifest, artifacts: ['lib/index.js'] },
        '1.2.0': { manifest, artifacts: ['lib/index.js'] },
        '1.3.0': { manifest, artifacts: ['lib/index.js'] },
      },
    }
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })).status).toBe(200)
    bed.dispose()
    bed = createTestbed({ desktopHost: true })
    writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\nminimumReleaseAgeIgnoreMissingTime: false\n')
    fake.calls = []
    latest = '1.2.0'
    published = { '1.0.0': oldTime(), '1.1.0': oldTime(), '1.2.0': youngTime(), '1.3.0': youngTime() }
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/dsh-loop/latest')) return new Response(JSON.stringify({ version: latest }))
      if (/\/dsh-loop(?:\?t=\d+)?$/.test(url)) return new Response(JSON.stringify({
        versions: Object.fromEntries(Object.keys(fake.npm['dsh-loop'].versions).map(version => [version, {}])),
        time: published, 'dist-tags': { latest },
      }))
      if (/\/dsh-loop\/\d+\.\d+\.\d+$/.test(url)) return new Response(JSON.stringify({ version: url.split('/').at(-1), dsh: {} }))
      return new Response('{"error":"fixture endpoint missing"}', { status: 404 })
    }))
  })

  it('lists a mature predecessor, pins it exactly, and keeps the young latest held', async () => {
    const checked = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(checked.status).toBe(200)
    expect(checked.json.updates['dsh-loop']).toMatchObject({
      latest: '1.2.0', eligibleVersion: '1.1.0', updateAvailable: true,
      heldUpdate: { latest: '1.2.0' },
    })
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0', force: true })
    expect(updated.status, JSON.stringify(updated.json)).toBe(200)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.1.0']])
    expect(installedSpec('dsh-loop')).toBe('^1.1.0')
  })

  it('rejects a stale UI token after the registry adds a higher mature candidate', async () => {
    expect((await bed.dispatch('GET', '/dsh-market/updates?force=1')).json.updates['dsh-loop'].eligibleVersion).toBe('1.1.0')
    latest = '1.3.0'
    published['1.2.0'] = oldTime()
    const changed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })
    expect(changed.status).toBe(409)
    expect(changed.json.staleTarget).toBe(true)
    expect(fake.calls).toEqual([])
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('revalidates and accepts the queued mature target if only strict mode changes (#991 approved)', async () => {
    const listed = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(listed.json.updates['dsh-loop'].eligibleVersion).toBe('1.1.0')
    writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\nminimumReleaseAgeIgnoreMissingTime: false\nminimumReleaseAgeStrict: false\n')
    const changed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })
    expect(changed.status).toBe(200)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.1.0']])
    expect(installedSpec('dsh-loop')).toBe('^1.1.0')
  })

  it('rejects the queued target when the native wait changes to seven days (#991 approved)', async () => {
    expect((await bed.dispatch('GET', '/dsh-market/updates?force=1')).json.updates['dsh-loop'].eligibleVersion).toBe('1.1.0')
    writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 10080\nminimumReleaseAgeStrict: false\nminimumReleaseAgeIgnoreMissingTime: true\n')
    const changed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })
    expect(changed.status).toBe(409)
    expect(changed.json.staleTarget).toBe(true)
    expect(fake.calls).toEqual([])
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('revalidates a previously eligible target when pnpm exceptions change', async () => {
    const listed = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(listed.json.updates['dsh-loop'].eligibleVersion).toBe('1.1.0')
    writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\nminimumReleaseAgeIgnoreMissingTime: false\nminimumReleaseAgeExclude:\n  - dsh-loop@1.2.0\n')
    const changed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })
    expect(changed.status).toBe(409)
    expect(changed.json.staleTarget).toBe(true)
    expect(fake.calls).toEqual([])
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('requires an exact token on old clients when latest is too young', async () => {
    const attempt = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(attempt.status).toBe(409)
    expect(attempt.json.staleTarget).toBe(true)
    expect(fake.calls).toEqual([])
  })

  it('refuses a new release with no mature upgrades before any package mutation', async () => {
    published['1.1.0'] = youngTime()
    const changed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })
    expect(changed.status).toBe(409)
    expect(fake.calls).toEqual([])
  })

  it('keeps compatVersion for a mature older target and blocks a young compatible one', async () => {
    const young = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.2.0' })
    expect(young.status).toBe(409)
    expect(fake.calls).toEqual([])
    const mature = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.1.0' })
    expect(mature.status, JSON.stringify(mature.json)).toBe(200)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.1.0']])
  })

  it('does not let compatVersion bypass stable Desktop safety through a prerelease target', async () => {
    const attempt = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.2.0-beta.1' })
    expect(attempt.status).toBe(409)
    expect(attempt.json.staleTarget).toBe(true)
    expect(fake.calls).toEqual([])
  })

  it('preserves the compatibility dialog current-version no-op', async () => {
    const attempt = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.0.0' })
    expect(attempt.status).toBe(200)
    expect(attempt.json.skipped).toBe('current')
    expect(fake.calls).toEqual([])
  })

  it.each(['', 'minimumReleaseAgeStrict: false\n', 'minimumReleaseAgeIgnoreMissingTime: true\n'])(
    'updates the exact mature version with native policy %s (#991 approved)', async policy => {
      const workspace = join(fake.profileDir, 'pnpm-workspace.yaml')
      writeFileSync(workspace, policy)
      const listed = await bed.dispatch('GET', '/dsh-market/updates?force=1')
      expect(listed.json.updates['dsh-loop'].eligibleVersion).toBe('1.1.0')
      const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0', force: true })
      expect(updated.status, JSON.stringify(updated.json)).toBe(200)
      expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.1.0']])
      expect(readFileSync(workspace, 'utf8')).toBe(policy)
    },
  )

  it.each(['', 'minimumReleaseAgeStrict: false\n', 'minimumReleaseAgeIgnoreMissingTime: true\n'])(
    'rejects missing top-level time under native policy %s (#991 approved)', async policy => {
      writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), policy)
      delete published['1.1.0']
      const listed = await bed.dispatch('GET', '/dsh-market/updates?force=1')
      expect(listed.json.updates['dsh-loop'].updateAvailable).toBe(false)
      const refused = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0', force: true })
      expect(refused.status).toBe(409)
      expect(fake.calls).toEqual([])
    },
  )

  it('returns the original current no-op without a client token (#991 review)', async () => {
    latest = '1.0.0'
    const before = readFileSync(join(fake.profileDir, 'package.json'), 'utf8')
    const current = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(current.status).toBe(200)
    expect(current.json).toMatchObject({ ok: true, skipped: 'current', version: '1.0.0' })
    expect(fake.calls).toEqual([])
    expect(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')).toBe(before)
  })

  it('still refuses a stale explicit token when the installed version is current (#991 review)', async () => {
    latest = '1.0.0'
    const current = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })
    expect(current.status).toBe(409)
    expect(current.json.staleTarget).toBe(true)
    expect(fake.calls).toEqual([])
  })

  const preservedPolicy = 'minimumReleaseAge: 1440\nminimumReleaseAgeIgnoreMissingTime: false\nminimumReleaseAgeExclude:\n  - keep@1.0.0\n  - keep@2.0.0\n'

  it.each(['lifecycle', 'version mismatch', 'renamed package', 'missing entry', 'invalid composition'] as const)(
    'preserves policy and exact old files during %s rollback (#991 review)', async failure => {
      const workspace = join(fake.profileDir, 'pnpm-workspace.yaml')
      writeFileSync(workspace, preservedPolicy)
      if (failure === 'lifecycle') fake.failAfterWriteStderrOnce = 'ELIFECYCLE: failed after replacing the package directory'
      if (failure === 'version mismatch') {
        fake.npm['dsh-loop'].versions['1.0.1'] = { manifest, artifacts: ['lib/index.js'] }
        fake.resolvedNpmVersionOnce = '1.0.1'
      }
      if (failure === 'renamed package') fake.npm['dsh-loop'].versions['1.1.0'].manifest = { ...manifest, name: 'renamed-plugin' }
      if (failure === 'missing entry') fake.npm['dsh-loop'].versions['1.1.0'].artifacts = []
      if (failure === 'invalid composition') {
        const profilePath = join(fake.profileDir, 'package.json')
        const profile = JSON.parse(readFileSync(profilePath, 'utf8'))
        profile.dsh = { ...profile.dsh, profile: { ...profile.dsh?.profile, bundles: ['dsh-loop'] } }
        writeFileSync(profilePath, JSON.stringify(profile))
        fake.npm['dsh-loop'].versions['1.1.0'] = {
          manifest: { ...manifest, dsh: { bundle: { patch: './cordis.patch.yml' } } },
          artifacts: ['lib/index.js', 'cordis.patch.yml'],
          artifactContents: { 'cordis.patch.yml': '[invalid yaml' },
        }
      }
      const beforeManifest = readFileSync(join(fake.profileDir, 'package.json'), 'utf8')
      const beforeLock = readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')
      const failed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })
      expect(failed.status, JSON.stringify(failed.json)).toBe(502)
      expect(readFileSync(workspace, 'utf8')).toBe(preservedPolicy)
      expect(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')).toBe(beforeManifest)
      expect(readFileSync(join(fake.profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(beforeLock)
      expect(JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')).version).toBe('1.0.0')
      expect(existsSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'lib/index.js'))).toBe(true)
      expect(fake.calls.filter(call => call[0] === 'add')).toEqual([
        ['add', 'dsh-loop@1.1.0'], ['add', '--force', 'dsh-loop@1.0.0'],
      ])
    },
  )

  it('preserves policy on deferred compatibility rollback as well (#991 review)', async () => {
    const workspace = join(fake.profileDir, 'pnpm-workspace.yaml')
    writeFileSync(workspace, preservedPolicy)
    const hostPeerDir = join(fake.profileDir, 'node_modules', '@deepseek-ai', 'dsh-settings')
    mkdirSync(hostPeerDir, { recursive: true })
    writeFileSync(join(hostPeerDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-settings', version: '0.1.0-rc.6' }))
    fake.npm['dsh-loop'].versions['1.1.0'].manifest = {
      ...manifest, peerDependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.7' },
    }
    const updated = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })
    expect(updated.status, JSON.stringify(updated.json)).toBe(200)
    expect(updated.json.compatibility?.rollbackId).toMatch(/^rollback-/)
    expect(readFileSync(workspace, 'utf8')).toBe(preservedPolicy)
    const rollback = await bed.dispatch('POST', '/dsh-market/rollback', { rollbackId: updated.json.compatibility.rollbackId })
    expect(rollback.status, JSON.stringify(rollback.json)).toBe(200)
    expect(fake.calls.some(call => call.includes(RELEASE_AGE_OVERRIDE))).toBe(false)
    expect(fake.calls.some(call => call.includes(RELEASE_AGE_OVERRIDE))).toBe(false)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    expect(JSON.parse(readFileSync(join(fake.profileDir, 'node_modules', 'dsh-loop', 'package.json'), 'utf8')).version).toBe('1.0.0')
    expect(readFileSync(workspace, 'utf8')).toBe(preservedPolicy)
  })

  it('rolls an unsuccessful mature update back to the previous exact version', async () => {
    fake.failAfterWriteStderrOnce = 'ELIFECYCLE: failed after replacing the package directory'
    const failed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })
    expect(failed.status).toBe(502)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([
      ['add', 'dsh-loop@1.1.0'], ['add', '--force', 'dsh-loop@1.0.0'],
    ])
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('does not bypass release age when pnpm rejects a prevalidated mature update', async () => {
    // pnpm checks the entire lockfile; another young dependency may make a
    // properly selected exact target fail at execution time.
    fake.youngLockfile = true
    const failed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0', force: true })
    expect(failed.status).toBe(502)
    expect(fake.calls.some(call => call[0] === 'add' && call.includes('dsh-loop@1.1.0'))).toBe(true)
    expect(fake.calls.some(call => call.includes(RELEASE_AGE_OVERRIDE))).toBe(false)
    expect(installedSpec('dsh-loop')).toBe('^1.0.0')
  })

  it('holds the listed update once a mature update was refused, as the route does (#1252)', async () => {
    // This host takes the market's pnpm options, but a mature update keeps the wait.
    fake.youngLockfile = true
    expect((await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })).status).toBe(502)
    const listed = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(listed.json.updates['dsh-loop']).toMatchObject({
      updateAvailable: false,
      profileBlocked: { name: 'dsh-loop', version: '1.0.0' },
    })
    const second = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', eligibleVersion: '1.1.0' })
    expect(second.status).toBe(409)
    expect(second.json.failureCode).toBe('PROFILE_RELEASE_BLOCKED')
  })
})

describe('Agent-safe drain mode (#411)', () => {
  function advanceLatest(version: string): void {
    fake.npm['dsh-loop'].latest = version
    fake.npm['dsh-loop'].versions[version] = { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }
    const publishedAt = new Date(Date.now() - 3_600_000).toISOString()
    vi.stubGlobal('fetch', (url: string) => {
      const u = String(url)
      if (u.endsWith('/latest') && u.includes('registry.npmjs.org')) {
        return Promise.resolve(new Response(JSON.stringify({ version }), { status: 200 }))
      }
      if (u.includes('registry.npmjs.org')) {
        return Promise.resolve(new Response(JSON.stringify({
          'dist-tags': { latest: version },
          time: { [version]: publishedAt },
        }), { status: 200 }))
      }
      return Promise.reject(new Error(`unexpected fetch: ${u}`))
    })
  }

  async function seedInstalledLoop(): Promise<void> {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })).status).toBe(200)
  }

  /**
   * Hold the executor inside its post-202 validation window. The probe has
   * already finished when this is installed; the next registry lookup is the
   * executor resolving its target, which is where the review's races live.
   */
  function gateExecutionFetch(version = '1.2.0'): { entered: Promise<void>; release: () => void } {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const enteredPromise = new Promise<void>(resolve => { entered = resolve })
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).includes('registry.npmjs.org')) {
        entered()
        await gate
        return new Response(JSON.stringify({ version }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })
    return { entered: enteredPromise, release: () => release() }
  }

  async function settled(testbed: Testbed, operationId: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const status = await testbed.dispatch('GET', '/dsh-market/status')
      const operation = (status.json.drainOperations as Array<Record<string, unknown>> | undefined)
        ?.find(entry => entry.operationId === operationId)
      if (operation !== undefined && ['succeeded', 'failed', 'cancelled'].includes(String(operation.state))) return operation
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error('drain operation did not settle')
  }

  it('refuses a missing sibling before queuing a public update for idle (#1502)', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    addProfileBundle(fake.profileDir, 'ghost-bundle')
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const result = await drainBed.dispatch('POST', '/dsh-market/api/v1/updates', {
        packageName: 'dsh-loop', busyPolicy: 'drain',
      })
      expect(result.status).toBe(422)
      expect(result.json.failure).toMatchObject({ code: 'MISSING_OTHER_BUNDLE', retryable: false })
      expect(result.json.operation).toBeUndefined()
      expect(agent.held).toBe(false)
    } finally { drainBed.dispose() }
  })

  it('checks for newly missing bundles again after the wait for idle (#1502)', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const callsBefore = fake.calls.length
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status).toBe(202)
      addProfileBundle(fake.profileDir, 'ghost-bundle')
      agent.finishTurn()
      const completed = await settled(drainBed, accepted.json.operationId)
      expect(completed).toMatchObject({ state: 'failed', failure: { code: 'MISSING_OTHER_BUNDLE' } })
      expect(fake.calls.length).toBe(callsBefore)
      expect(agent.held).toBe(false)
    } finally { drainBed.dispose() }
  })

  it('defers an update while an Agent runs and applies it after idle', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const callsBefore = fake.calls.length
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(202)
      const operationId = String(accepted.json.operationId)
      expect(accepted.json.operation.wait).toMatchObject({ reason: 'agents', activeCount: 1, activeAgentIds: ['main'] })
      expect(fake.calls.length).toBe(callsBefore)
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')

      agent.finishTurn()
      const completed = await settled(drainBed, operationId)
      expect(completed.state).toBe('succeeded')
      expect(installedSpec('dsh-loop')).toBe('^1.2.0')
      expect(fake.calls.length).toBeGreaterThan(callsBefore)
      expect(agent.cancelCalls).toBe(0)
      expect(agent.held).toBe(false)
    } finally { drainBed.dispose() }
  })

  it('fails TARGET_CHANGED when the registry moves during the wait', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(202)
      const operationId = String(accepted.json.operationId)
      advanceLatest('1.3.0')
      const callsBefore = fake.calls.length

      agent.finishTurn()
      const completed = await settled(drainBed, operationId)
      expect(completed.state).toBe('failed')
      expect(completed.failure).toMatchObject({ code: 'TARGET_CHANGED' })
      expect(fake.calls.length).toBe(callsBefore)
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    } finally { drainBed.dispose() }
  })

  it('waits for an Agent that appears only in the inventory, without a creation event', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const main = new FakeAgent('main', 'running')
    const agents = [main]
    const drainBed = createTestbed({}, undefined, agentsService(agents))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(202)
      const operationId = String(accepted.json.operationId)

      const late = new FakeAgent('late', 'running')
      // Deliberately no `drainBed.emit('agent/created', ...)`: the service
      // list is the only source, like a host whose event dispatch is missing.
      agents.push(late)
      main.finishTurn()
      const callsBefore = fake.calls.length
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')
      expect(fake.calls.length).toBe(callsBefore)

      late.finishTurn()
      const completed = await settled(drainBed, operationId)
      expect(completed.state).toBe('succeeded')
      expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    } finally { drainBed.dispose() }
  })

  it('keeps one mutation lane for updates and group switches while a deferred operation waits (#1228)', async () => {
    await seedInstalledLoop()
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'create', name: 'work' })
    await bed.dispatch('POST', '/dsh-market/groups', { action: 'set-members', name: 'work', members: ['dsh-loop'] })
    advanceLatest('1.2.0')
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status).toBe(202)
      const second = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(second.status).toBe(409)
      expect(second.json.failureCode).toBe('OPERATION_BUSY')
      expect(second.json.agentsBusy).toBeUndefined()

      const before = readFileSync(join(fake.profileDir, 'package.json'), 'utf8')
      const group = await drainBed.dispatch('POST', '/dsh-market/groups', { action: 'toggle', name: 'work', enabled: false })
      expect.soft(group.status).toBe(409)
      expect.soft(group.json).toMatchObject({ busy: true, failureCode: 'OPERATION_BUSY' })
      expect.soft(readFileSync(join(fake.profileDir, 'package.json'), 'utf8')).toBe(before)
      expect.soft(hot.disabled.has('dsh-loop')).toBe(false)

      agent.finishTurn()
      await settled(drainBed, String(accepted.json.operationId))
    } finally { drainBed.dispose() }
  })

  it('cancels a draining operation without touching the profile', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status).toBe(202)
      const operationId = String(accepted.json.operationId)
      const callsBefore = fake.calls.length

      const cancelled = await drainBed.dispatch('POST', '/dsh-market/cancel', { operationId })
      expect(cancelled.status).toBe(200)
      expect(cancelled.json.cancelled).toBe(true)
      const completed = await settled(drainBed, operationId)
      expect(completed.state).toBe('cancelled')
      expect(agent.held).toBe(false)

      agent.finishTurn()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(fake.calls.length).toBe(callsBefore)
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    } finally { drainBed.dispose() }
  })

  it('holds an Agent created during the drain before its first turn', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const first = new FakeAgent('first', 'running')
    const agents = [first]
    const drainBed = createTestbed({}, undefined, agentsService(agents))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status).toBe(202)
      const late = new FakeAgent('late')
      agents.push(late)
      drainBed.emit('agent/created', { agent: late })
      expect(late.held).toBe(true)
      expect(() => late.startTurn()).toThrow()

      first.finishTurn()
      const completed = await settled(drainBed, String(accepted.json.operationId))
      expect(completed.state).toBe('succeeded')
    } finally { drainBed.dispose() }
  })

  it('finishes the update when a session opens while it runs, in the host creation order', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const main = new FakeAgent('main', 'running')
    const agents = [main]
    const drainBed = createTestbed({}, undefined, agentsService(agents))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status).toBe(202)
      const gate = gateExecutionFetch()
      main.finishTurn()
      await gate.entered

      const late = new FakeAgent('late')
      const factory = late.runFactory(async () => {
        agents.push(late)
        drainBed.emit('agent/created', { agent: late })
      })
      await factory.finish()
      expect(late.held).toBe(true)

      gate.release()
      const completed = await settled(drainBed, String(accepted.json.operationId))
      expect(completed.state).toBe('succeeded')
      expect(installedSpec('dsh-loop')).toBe('^1.2.0')
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(late.held).toBe(false)
    } finally { drainBed.dispose() }
  })

  it('runs pnpm past a session still inside its factory and leaves no hold on it', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const main = new FakeAgent('main', 'running')
    const agents = [main]
    const drainBed = createTestbed({}, undefined, agentsService(agents))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status).toBe(202)
      const gate = gateExecutionFetch()
      main.finishTurn()
      await gate.entered

      const late = new FakeAgent('late')
      const factory = late.runFactory(async () => {
        agents.push(late)
        drainBed.emit('agent/created', { agent: late })
      })
      gate.release()
      const completed = await settled(drainBed, String(accepted.json.operationId))
      expect(completed.state).toBe('succeeded')
      expect(installedSpec('dsh-loop')).toBe('^1.2.0')

      await factory.finish()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(late.held).toBe(false)
    } finally { drainBed.dispose() }
  })

  it('stops the update when a message latched in the factory starts a turn', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const main = new FakeAgent('main', 'running')
    const agents = [main]
    const drainBed = createTestbed({}, undefined, agentsService(agents))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status).toBe(202)
      const gate = gateExecutionFetch()
      main.finishTurn()
      await gate.entered

      const late = new FakeAgent('late')
      late.onStatus = status => drainBed.emit('agent/status', { agent: late, status })
      const factory = late.runFactory(async () => {
        agents.push(late)
        drainBed.emit('agent/created', { agent: late })
      })
      late.followup()
      await factory.finish()
      expect(late.status).toBe('running')

      const callsBefore = fake.calls.length
      gate.release()
      const completed = await settled(drainBed, String(accepted.json.operationId))
      expect(completed.state).toBe('failed')
      // This text comes from the status event; the later gate words it differently.
      expect(completed.failure).toMatchObject({ code: 'AGENT_BARRIER_LOST', message: expect.stringContaining('等会话空闲后再试') })
      expect(fake.calls.length).toBe(callsBefore)
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    } finally { drainBed.dispose() }
  })

  it('defers a fresh install while an Agent runs and installs after idle', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] } },
    }
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/install', {
        url: 'https://github.com/o/dsh-loop',
        busyPolicy: 'drain',
      })
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(202)
      expect(installedSpec('dsh-loop')).toBeUndefined()

      agent.finishTurn()
      const completed = await settled(drainBed, String(accepted.json.operationId))
      expect(completed.state).toBe('succeeded')
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')
    } finally { drainBed.dispose() }
  })

  it('defers an uninstall while an Agent runs and removes after idle', async () => {
    await seedInstalledLoop()
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/uninstall', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(202)
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')

      agent.finishTurn()
      const completed = await settled(drainBed, String(accepted.json.operationId))
      expect(completed.state).toBe('succeeded')
      expect(installedSpec('dsh-loop')).toBeUndefined()
    } finally { drainBed.dispose() }
  })

  it('keeps /status busy while the intent probe is still running', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    let releaseProbe!: () => void
    const gate = new Promise<void>(resolve => { releaseProbe = resolve })
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).includes('registry.npmjs.org')) {
        await gate
        return new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const pending = drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      await new Promise(resolve => setTimeout(resolve, 10))
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const status = await drainBed.dispatch('GET', '/dsh-market/status')
        expect(status.json.busy).toBe(true)
        expect(status.json.active).toBe(false)
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      releaseProbe()
      const accepted = await pending
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(202)
    } finally { drainBed.dispose() }
  })

  it('returns the ordinary no-op result for a drain update that is already current', async () => {
    await seedInstalledLoop()
    const noopBed = createTestbed({}, undefined, agentsService([]))
    try {
      const response = await noopBed.dispatch('POST', '/dsh-market/api/v1/updates', {
        packageName: 'dsh-loop',
        busyPolicy: 'drain',
      })
      expect(response.status).toBe(200)
      expect(response.json).toMatchObject({ ok: true, skipped: 'current' })
      expect(response.json.failure).toBeUndefined()
      expect(response.json.operation).toBeUndefined()
    } finally { noopBed.dispose() }
  })

  it('does not answer 202 when a cancel lands during a slow probe', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    let releaseProbe!: () => void
    const gate = new Promise<void>(resolve => { releaseProbe = resolve })
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).includes('registry.npmjs.org')) {
        await gate
        return new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const pending = drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      // The operation is deliberately not exposed during the probe, so the
      // test addresses the first coordinator id by its boot-scoped shape.
      const status = await drainBed.dispatch('GET', '/dsh-market/status')
      const operationId = `${String(status.json.boot)}-drain-1`
      await new Promise(resolve => setTimeout(resolve, 10))
      const cancelled = await drainBed.dispatch('POST', '/dsh-market/cancel', { operationId })
      expect(cancelled.status).toBe(200)
      releaseProbe()
      const response = await pending
      expect(response.status).not.toBe(202)
      expect(response.json).toMatchObject({ ok: false, cancelled: true })
    } finally { drainBed.dispose() }
  })

  it('stops before pnpm when a cancel lands in the validation window', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status).toBe(202)
      const operationId = String(accepted.json.operationId)
      const gate = gateExecutionFetch()
      agent.finishTurn()
      await gate.entered

      const cancelled = await drainBed.dispatch('POST', '/dsh-market/cancel', { operationId })
      expect(cancelled.status).toBe(200)
      const callsBefore = fake.calls.length
      gate.release()
      const completed = await settled(drainBed, operationId)
      expect(completed.state).toBe('cancelled')
      expect(fake.calls.length).toBe(callsBefore)
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(agent.held).toBe(false)
    } finally { drainBed.dispose() }
  })

  it('stops before pnpm when an Agent becomes active in the validation window', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const main = new FakeAgent('main', 'running')
    const agents = [main]
    const drainBed = createTestbed({}, undefined, agentsService(agents))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status).toBe(202)
      const operationId = String(accepted.json.operationId)
      const gate = gateExecutionFetch()
      main.finishTurn()
      await gate.entered

      // No `agent/created` event: the inventory is the only witness.
      const late = new FakeAgent('late', 'running')
      agents.push(late)
      const callsBefore = fake.calls.length
      gate.release()
      const completed = await settled(drainBed, operationId)
      expect(completed.state).toBe('failed')
      expect(completed.failure).toMatchObject({ code: 'AGENT_BARRIER_LOST' })
      expect(fake.calls.length).toBe(callsBefore)
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(main.held).toBe(false)
    } finally { drainBed.dispose() }
  })

  it('releases holds after a dispose in the validation window without running pnpm', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(accepted.status).toBe(202)
      const gate = gateExecutionFetch()
      agent.finishTurn()
      await gate.entered

      const callsBefore = fake.calls.length
      drainBed.dispose()
      gate.release()
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(fake.calls.length).toBe(callsBefore)
      expect(installedSpec('dsh-loop')).toBe('^1.0.0')
      expect(agent.held).toBe(false)
      const journal = readFileSync(join(fake.profileDir, '.dsh-market', 'drain.ndjson'), 'utf8')
        .trim().split('\n').map(line => JSON.parse(line) as { state?: unknown })
      expect(journal.at(-1)).toMatchObject({ state: 'cancelled' })
    } finally { drainBed.dispose() }
  })

  it('pins a bare github source in the global region before a deferred install', async () => {
    const sha = 'a'.repeat(40)
    fake.repos['github:o/blue-whale'] = {
      name: 'dsh-blue-whale',
      manifest: { dsh: {}, main: 'index.js' },
      artifacts: ['index.js'],
    }
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).includes('/info/refs')) {
        return new Response(`001e# service=git-upload-pack\n0000${sha} HEAD\n0000`, { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/install', {
        url: 'https://github.com/o/blue-whale',
        busyPolicy: 'drain',
      })
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(202)
      agent.finishTurn()
      const completed = await settled(drainBed, String(accepted.json.operationId))
      expect(completed.state).toBe('succeeded')
      const add = fake.calls.filter(call => call[0] === 'add').at(-1)
      expect(add?.at(-1)).toBe(`github:o/blue-whale#${sha}`)
      expect(installedSpec('dsh-blue-whale')).toContain(sha)
    } finally { drainBed.dispose() }
  })

  it('keeps the #path: selector when pinning a global github install', async () => {
    const sha = 'a'.repeat(40)
    fake.repos['github:m/mono'] = {
      name: 'mono-plug-a',
      manifest: { dsh: {}, main: 'index.js' },
      artifacts: ['index.js'],
    }
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).includes('/info/refs')) {
        return new Response(`001e# service=git-upload-pack\n0000${sha} HEAD\n0000`, { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/install', {
        url: 'https://github.com/m/mono/tree/main/packages/plug-a',
        busyPolicy: 'drain',
      })
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(202)
      agent.finishTurn()
      const completed = await settled(drainBed, String(accepted.json.operationId))
      expect(completed.state, JSON.stringify(completed)).toBe('succeeded')
      const add = fake.calls.filter(call => call[0] === 'add').at(-1)
      // `githubTargetAtCommit` spells a pinned subpath as
      // `github:owner/repo#<sha>&path:/sub`, not `...@<sha>#path:`.
      expect(add?.at(-1)).toBe(`github:m/mono#${sha}&path:/packages/plug-a`)
      expect(installedSpec('mono-plug-a')).toContain(sha)
    } finally { drainBed.dispose() }
  })

  it('pins a github update in the global region before a deferred update', async () => {
    const sha = 'a'.repeat(40)
    fake.repos['github:o/blue-whale'] = {
      name: 'dsh-blue-whale',
      manifest: { dsh: {}, main: 'index.js' },
      artifacts: ['index.js'],
    }
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).includes('/info/refs')) {
        return new Response(`001e# service=git-upload-pack\n0000${sha} HEAD\n0000`, { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/blue-whale' })).status).toBe(200)

    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/update', {
        name: 'dsh-blue-whale',
        busyPolicy: 'drain',
      })
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(202)
      agent.finishTurn()
      const completed = await settled(drainBed, String(accepted.json.operationId))
      expect(completed.state, JSON.stringify(completed)).toBe('succeeded')
      const add = fake.calls.filter(call => call[0] === 'add').at(-1)
      expect(add?.at(-1)).toBe(`github:o/blue-whale#${sha}`)
    } finally { drainBed.dispose() }
  })

  it('keeps the 409 fallback when the host cannot hold Agents', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const drainBed = createTestbed({}, undefined, {
      list: () => [{ id: 'main', status: 'running' }],
    })
    try {
      expect((await drainBed.dispatch('GET', '/dsh-market/status')).json.agentDrain).toBe(false)
      const refused = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', busyPolicy: 'drain' })
      expect(refused.status).toBe(400)
      expect(refused.json.unsupported).toBe(true)

      const fallback = await drainBed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
      expect(fallback.status).toBe(409)
      expect(fallback.json.agentsBusy).toBe(true)
    } finally { drainBed.dispose() }
  })

  it('advertises agentDrain only when the maintenance boundary is usable', async () => {
    const quietBed = createTestbed()
    const legacyBed = createTestbed({}, undefined, { list: () => [{ id: 'main', status: 'idle' }] })
    const drainBed = createTestbed({}, undefined, agentsService([new FakeAgent('main')]))
    try {
      const quiet = await quietBed.dispatch('GET', '/dsh-market/api/v1/capabilities')
      expect(quiet.json.features.agentDrain).toBe(false)
      expect(quiet.json.busyPolicies).toEqual(['reject', 'drain'])
      expect((await legacyBed.dispatch('GET', '/dsh-market/api/v1/capabilities')).json.features.agentDrain).toBe(false)
      expect((await drainBed.dispatch('GET', '/dsh-market/api/v1/capabilities')).json.features.agentDrain).toBe(true)
      expect((await drainBed.dispatch('GET', '/dsh-market/status')).json.agentDrain).toBe(true)
    } finally {
      quietBed.dispose()
      legacyBed.dispose()
      drainBed.dispose()
    }
  })

  it('projects a deferred public update as queued with wait.reason=agents', async () => {
    await seedInstalledLoop()
    advanceLatest('1.2.0')
    const agent = new FakeAgent('main', 'running')
    const drainBed = createTestbed({}, undefined, agentsService([agent]))
    try {
      const accepted = await drainBed.dispatch('POST', '/dsh-market/api/v1/updates', {
        packageName: 'dsh-loop',
        busyPolicy: 'drain',
      })
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(202)
      const operationId = String(accepted.json.operation.operationId)
      expect(accepted.json.operation.state).toBe('queued')
      expect(accepted.json.operation.wait).toMatchObject({ reason: 'agents', activeAgentIds: ['main'] })

      agent.finishTurn()
      let completed: Record<string, unknown> | null = null
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const fetched = await drainBed.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
        completed = fetched.json.operation as Record<string, unknown>
        if (['succeeded', 'failed', 'cancelled'].includes(String(completed.state))) break
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      expect(completed?.state).toBe('succeeded')
      expect(installedSpec('dsh-loop')).toBe('^1.2.0')
    } finally { drainBed.dispose() }
  })
})

describe('catalog-owned floating release archives', () => {
  const original = 'https://github.com/o/whale/releases/latest/download/full.tgz'
  const target = 'https://github.com/o/whale/releases/download/v2.0.0/full.tgz'
  const bundle = { dsh: { bundle: { patch: './cordis.patch.yml' } }, main: 'index.js' }
  const patch = "- insert:\n    - id: dsh-whale\n      name: 'dsh-whale'\n"
  beforeEach(() => {
    registryModule.loadRegistry.mockImplementation(() => Promise.resolve({ ...REGISTRY, plugins: [...REGISTRY.plugins, {
      ...REGISTRY.plugins.find(plugin => plugin.name === 'dsh-prebuilt')!,
      name: 'WhaleMaid', url: 'https://github.com/o/whale/tree/main/packages/host', tarball: original,
    }] }))
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-whale': original }, dsh: { profile: { bundles: ['dsh-whale'] } } }))
    const path = join(fake.profileDir, 'node_modules/dsh-whale')
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name: 'dsh-whale', version: '1.0.0', ...bundle }))
    writeFileSync(join(path, 'index.js'), 'old-whale')
    writeFileSync(join(path, 'cordis.patch.yml'), patch)
    fake.tarballs[original] = { name: 'dsh-whale', manifest: { name: 'dsh-whale', version: '1.0.0', ...bundle }, artifacts: ['index.js', 'cordis.patch.yml'], artifactContents: { 'index.js': 'old-whale', 'cordis.patch.yml': patch } }
    fake.tarballs[target] = { name: 'dsh-whale', manifest: { name: 'dsh-whale', version: '2.0.0', ...bundle }, artifacts: ['index.js', 'cordis.patch.yml'], artifactContents: { 'index.js': 'new-whale', 'cordis.patch.yml': patch } }
    vi.stubGlobal('fetch', async (input: unknown) => {
      const url = String(input)
      if (url === 'https://github.com/o/whale/releases/latest') return new Response(null, { status: 302, headers: { location: 'https://github.com/o/whale/releases/tag/v2.0.0' } })
      if (url === 'https://raw.githubusercontent.com/o/whale/v2.0.0/packages/host/package.json') return new Response(JSON.stringify({ name: 'dsh-whale', version: '2.0.0' }))
      if (url === target) return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/asset' } })
      return new Response('{}', { status: 404 })
    })
  })
  afterEach(() => { registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY)) })

  it('does not scan catalog release sources for installed specs that are not release archives (#1535)', async () => {
    const scan = vi.spyOn(releaseUpdatesApi, 'catalogReleaseSourceOf')
    try {
      const archive = await bed.dispatch('GET', '/dsh-market/updates?force=1')
      expect(archive.status, JSON.stringify(archive.json)).toBe(200)
      expect(scan.mock.calls.length).toBeGreaterThan(0)
      expect(scan.mock.calls.every(([spec]) => spec === original)).toBe(true)
      scan.mockClear()

      const checkout = join(fake.profileDir, '..', 'local-pack')
      mkdirSync(checkout, { recursive: true })
      writeFileSync(join(checkout, 'package.json'), JSON.stringify({ name: 'dsh-local', version: '1.0.0', main: 'index.js', dsh: {} }))
      writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-local': `link:${checkout}` } }))
      mkdirSync(join(fake.profileDir, 'node_modules', 'dsh-local'), { recursive: true })
      writeFileSync(join(fake.profileDir, 'node_modules', 'dsh-local', 'package.json'), JSON.stringify({ name: 'dsh-local', version: '1.0.0', main: 'index.js', dsh: {} }))
      const local = await bed.dispatch('GET', '/dsh-market/updates?force=1')
      expect(local.status, JSON.stringify(local.json)).toBe(200)
      expect(scan).not.toHaveBeenCalled()
    } finally { scan.mockRestore() }
  })

  it.each([
    original,
    'https://github.com/o/whale/releases/download/v1.0.0/full-1.0.0.tgz',
  ])('lists and applies a published complete package from %s', async spec => {
    writeFileSync(join(fake.profileDir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-whale': spec }, dsh: { profile: { bundles: ['dsh-whale'] } } }))
    fake.tarballs[spec] = fake.tarballs[original]!
    const page = await bed.dispatch('GET', '/dsh-market/updates?force=1')
    expect(page.json.updates['dsh-whale']).toMatchObject({ latest: '2.0.0', updateAvailable: true })
    const single = await bed.dispatch('GET', '/dsh-market/api/v1/updates?name=dsh-whale&force=1')
    expect(single.json.package).toMatchObject({ name: 'dsh-whale', latestVersion: '2.0.0', updateAvailable: true })
    const summary = await bed.dispatch('GET', '/dsh-market/api/v1/updates/summary')
    expect(summary.json.packages).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'dsh-whale', latestVersion: '2.0.0' })]))
    const update = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-whale' })
    expect(update.status, JSON.stringify(update.json)).toBe(200)
    expect(update.json.ok).toBe(true)
    expect(installedSpec('dsh-whale')).toBe(target)
    expect(fake.calls.some(call => call.includes(target))).toBe(true)
    expect(fake.calls.some(call => /dsh-whale@|github:o\/whale/.test(call))).toBe(false)
  })
  it('refuses a downgrade before invoking the installer', async () => {
    const path = join(fake.profileDir, 'node_modules/dsh-whale/package.json')
    writeFileSync(path, JSON.stringify({ name: 'dsh-whale', version: '3.0.0', dsh: {}, main: 'index.js' }))
    const calls = fake.calls.length
    const update = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-whale' })
    expect(update.status).toBe(400)
    expect(fake.calls).toHaveLength(calls)
    expect(installedSpec('dsh-whale')).toBe(original)
  })
  it('rejects archive bytes whose installed version differs from the published target', async () => {
    fake.tarballs[target]!.manifest = { name: 'dsh-whale', version: '1.5.0', ...bundle }
    const update = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-whale' })
    expect(update.json.ok).toBe(false)
    expect(JSON.stringify(update.json)).toContain('2.0.0')
    expect(installedSpec('dsh-whale')).toBe(original)
    // Preserve the existing policy: a mutable archive URL cannot prove an
    // exact old build. Restore declarations but report that limitation.
    expect(String(update.json.error)).toContain('could not be verified')
  })
})

describe('boot replay carrier safety', () => {
  const carrierName = 'dsh-carrier-gate'
  const profileManifestPath = (): string => join(profileDir('web'), 'package.json')

  /** A loader entry the running host would hold for the package. */
  function makeEntry(name: string, id: string): Testbed['loaderEntries'][number] {
    const entry: Testbed['loaderEntries'][number] = {
      options: { id, name, disabled: null as boolean | null } as never,
      fiber: {},
      update: vi.fn(async (options: { disabled: boolean | null }) => {
        entry.options.disabled = options.disabled
        entry.fiber = options.disabled === true ? undefined : {}
      }),
    }
    return entry
  }

  /** Build a real carrier package: own gate insert plus a foreign inject row. */
  function seedCarrier(name = carrierName, extraRow = false, gateName = `${name}/gate`): void {
    const dir = profileDir('web')
    const pkgDir = join(dir, 'node_modules', name)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }, null, 2))
    writeFileSync(join(pkgDir, 'cordis.patch.yml'), [
      '- insert:',
      '    - id: carrier-gate',
      `      name: '${gateName}'`,
      ...(extraRow ? ['    - id: carrier-native', `      name: '${name}/native'`] : []),
      '- id: preset-standard',
      '  inject: [carrierGateService]',
      '',
    ].join('\n'))
    writeFileSync(profileManifestPath(), JSON.stringify({
      dependencies: { [name]: '1.0.0' },
      dsh: { profile: { bundles: [name] } },
    }, null, 2))
  }

  it.each([
    { name: carrierName, gateName: carrierName, extraRow: false },
    { name: carrierName, gateName: `${carrierName}/gate`, extraRow: false },
    { name: '@example/dsh-carrier-gate', gateName: '@example/dsh-carrier-gate/gate', extraRow: true },
  ])('keeps $gateName enabled after the official page enables its components (#1242)', async ({ name, gateName, extraRow }) => {
    bed.dispose()
    seedCarrier(name, extraRow, gateName)
    bed = createTestbed()
    bed.loaderEntries.push(makeEntry(gateName, 'carrier-gate'))
    if (extraRow) bed.loaderEntries.push(makeEntry(`${name}/native`, 'carrier-native'))
    await new Promise(resolve => setTimeout(resolve, 0))

    const off = await bed.dispatch('POST', '/dsh-market/toggle', { name, enabled: false })
    expect(off.status).toBe(200)
    expect(hot.disabled.has(name)).toBe(true)
    expect(readManifestAt(profileDir('web')).dsh?.profile?.bundles).not.toContain(name)
    const userPatch = join(profileDir('web'), 'cordis.patch.yml')
    const offPatch = readFileSync(userPatch, 'utf8')
    const rows = load(offPatch) as { id: string; disabled: boolean; name?: string }[]
    expect(rows).toHaveLength(extraRow ? 2 : 1)
    expect(rows.every(row => row.disabled === true)).toBe(true)

    // The official package switch restores the bundle. Its component
    // switch removes id/disabled-only overrides against a default-on row,
    // but preserves a named override and flips its literal flag (#1196).
    addProfileBundle(profileDir('web'), name)
    const compacted = rows.every(row => Object.keys(row).every(key => key === 'id' || key === 'disabled'))
    writeFileSync(userPatch, compacted ? '[]\n' : offPatch.replaceAll('disabled: true', 'disabled: false'))

    // The next market instance must follow that explicit enable instead of
    // replaying its old disable list and deleting the restored carrier.
    bed.dispose()
    bed = createTestbed()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(readManifestAt(profileDir('web')).dsh?.profile?.bundles).toContain(name)
    expect(hot.disabled.has(name)).toBe(false)
  })

  it('recovers a legacy carrier disable only after an explicit market enable', async () => {
    bed.dispose()
    seedCarrier()
    const userPatch = join(profileDir('web'), 'cordis.patch.yml')
    writeFileSync(userPatch, '- id: carrier-gate\n  disabled: true\n')
    hot.disabled = new Set([carrierName])
    bed = createTestbed()
    bed.loaderEntries.push(makeEntry(`${carrierName}/gate`, 'carrier-gate'))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(readManifestAt(profileDir('web')).dsh?.profile?.bundles).not.toContain(carrierName)
    expect(hot.disabled.has(carrierName)).toBe(true)

    const on = await bed.dispatch('POST', '/dsh-market/toggle', { name: carrierName, enabled: true })
    expect(on.status).toBe(200)
    expect(on.json.ok).toBe(true)
    expect(load(readFileSync(userPatch, 'utf8'))).toEqual([])
    bed.dispose()
    bed = createTestbed()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(readManifestAt(profileDir('web')).dsh?.profile?.bundles).toContain(carrierName)
    expect(hot.disabled.has(carrierName)).toBe(false)
  })

  it('removes a disabled carrier from the bundle stack instead of disabling its gate (#938)', async () => {
    bed.dispose()
    seedCarrier()
    hot.disabled = new Set([carrierName])
    bed = createTestbed()
    const gate = makeEntry(`${carrierName}/gate`, 'carrier-gate')
    bed.loaderEntries.push(gate)
    // Let the boot replay microtask run.
    await new Promise(resolve => setTimeout(resolve, 20))

    const manifest = JSON.parse(readFileSync(profileManifestPath(), 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    expect(manifest.dsh.profile.bundles).not.toContain(carrierName)
    // The gate entry was never live-disabled, so foreign rows are not stranded.
    expect(gate.update).not.toHaveBeenCalled()
    expect(gate.fiber).toBeDefined()
  })

  it('still live-disables an ordinary (non-carrier) disabled plugin', async () => {
    bed.dispose()
    const ordinary = 'dsh-ordinary'
    const dir = profileDir('web')
    const pkgDir = join(dir, 'node_modules', ordinary)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name: ordinary,
      version: '1.0.0',
      type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }, null, 2))
    // Own insert only, no foreign rows -> not a carrier.
    writeFileSync(join(pkgDir, 'cordis.patch.yml'), [
      '- insert:',
      `    - id: ${ordinary}`,
      `      name: '${ordinary}'`,
      '',
    ].join('\n'))
    writeFileSync(profileManifestPath(), JSON.stringify({
      dependencies: { [ordinary]: '1.0.0' },
      dsh: { profile: { bundles: [ordinary] } },
    }, null, 2))
    hot.disabled = new Set([ordinary])
    bed = createTestbed()
    const entry = makeEntry(ordinary, ordinary)
    bed.loaderEntries.push(entry)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(entry.options.disabled).toBe(true)
    expect(entry.fiber).toBeUndefined()
  })

  it('does not let the self-heal guard push a disabled carrier gate back down', async () => {
    bed.dispose()
    seedCarrier()
    hot.disabled = new Set([carrierName])
    bed = createTestbed()
    const gate = makeEntry(carrierName, 'carrier-gate')
    bed.loaderEntries.push(gate)
    bed.emit('internal/plugin', { entry: { options: { name: carrierName } } })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(gate.update).not.toHaveBeenCalled()
  })
})

describe('organization policy enforcement on update, migration, and compatibility search', () => {
  const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  const writePolicy = (raw: string | Record<string, unknown>): void => {
    const file = join(home, 'policy.json')
    writeFileSync(file, typeof raw === 'string' ? raw : JSON.stringify(raw))
    vi.stubEnv('DSH_MARKET_POLICY', file)
    resetPolicyCache()
  }

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    resetPolicyCache()
    invalidateUpdates()
    if (resourcesDescriptor === undefined) delete (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    else Object.defineProperty(process, 'resourcesPath', resourcesDescriptor)
  })

  function seedInstalledNpm(name: string, version: string, spec = `^${version}`): void {
    const dir = profileDir('web')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { [name]: spec } }))
    mkdirSync(join(dir, 'node_modules', name), { recursive: true })
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version, dsh: {}, main: 'lib/index.js' }))
    writeFileSync(join(dir, 'node_modules', name, 'lib_placeholder'), '')
  }

  it('blocks update and migration with 403 when the policy file is malformed', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.2.0',
      versions: {
        '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    seedInstalledNpm('dsh-loop', '1.0.0')
    writePolicy('{ broken json')
    fake.calls = []

    const upd = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(upd.status).toBe(403)
    expect(fake.calls).toEqual([])

    const compat = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop', upgradeOnly: true })
    expect(compat.status).toBe(403)

    const dir = profileDir('web')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-renamed-old': '^0.9.6' } }))
    mkdirSync(join(dir, 'node_modules', 'dsh-renamed-old'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'dsh-renamed-old', 'package.json'), JSON.stringify({ name: 'dsh-renamed-old', version: '0.9.6', main: 'index.js' }))
    writeFileSync(join(dir, 'node_modules', 'dsh-renamed-old', 'index.js'), '')
    const mig = await bed.dispatch('POST', '/dsh-market/migrate-source', { name: 'dsh-renamed-old', kind: 'npm-rename', to: 'dsh-renamed-new' })
    expect(mig.status).toBe(403)
    expect(fake.calls).toEqual([])
  })

  it('blocks update and migration with 403 when the installed plugin is no longer in allowlist', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.2.0',
      versions: {
        '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    seedInstalledNpm('dsh-loop', '1.0.0')
    writePolicy({ allow: ['some-other-plugin'] })
    fake.calls = []

    const upd = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })
    expect(upd.status).toBe(403)
    expect(fake.calls).toEqual([])

    const compat = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop', upgradeOnly: true })
    expect(compat.status).toBe(403)

    const dir = profileDir('web')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-renamed-old': '^0.9.6' } }))
    mkdirSync(join(dir, 'node_modules', 'dsh-renamed-old'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'dsh-renamed-old', 'package.json'), JSON.stringify({ name: 'dsh-renamed-old', version: '0.9.6', main: 'index.js' }))
    writeFileSync(join(dir, 'node_modules', 'dsh-renamed-old', 'index.js'), '')
    fake.npm['dsh-renamed-new'] = {
      latest: '1.0.0',
      versions: { '1.0.0': { manifest: { name: 'dsh-renamed-new', dsh: {}, main: 'index.js' }, artifacts: ['index.js'] } },
    }
    const mig = await bed.dispatch('POST', '/dsh-market/migrate-source', { name: 'dsh-renamed-old', kind: 'npm-rename', to: 'dsh-renamed-new' })
    expect(mig.status).toBe(403)
    expect(fake.calls).toEqual([])
  })

  it('rejects compatVersion above the organization pin on both web and Desktop update paths and caps find-compatible', async () => {
    const HOST_VERSION = '0.1.0-rc.12'
    const app = join(home, 'resources', 'app')
    mkdirSync(app, { recursive: true })
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: HOST_VERSION }))
    for (const pkg of ['dsh-base', 'dsh-web-app', 'dsh-web', 'dsh-settings']) {
      const dir = join(app, 'node_modules', '@deepseek-ai', pkg)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${pkg}`, version: HOST_VERSION }))
    }
    Object.defineProperty(process, 'resourcesPath', { value: join(home, 'resources'), configurable: true })

    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: Object.fromEntries(['1.0.0', '1.1.0', '1.2.0', '1.3.0'].map(version => [version, { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }])),
    }
    const old = new Date(Date.now() - 72 * 3_600_000).toISOString()
    const history = ['1.0.0', '1.1.0', '1.2.0', '1.3.0']
    const release = (version: string) => ({ name: 'dsh-loop', version, engines: { dsh: `>=${HOST_VERSION}` }, 'dist-tags': { latest: version } })
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/dsh-loop/latest')) return new Response(JSON.stringify(release('1.3.0')))
      if (/\/dsh-loop(?:\?t=\d+)?$/.test(url)) return new Response(JSON.stringify({
        'dist-tags': { latest: '1.3.0' },
        versions: Object.fromEntries(history.map(v => [v, release(v)])),
        time: Object.fromEntries(history.map(v => [v, old])),
      }))
      const exact = /\/dsh-loop\/(\d+\.\d+\.\d+)$/.exec(url)
      if (exact !== null && history.includes(exact[1]!)) return new Response(JSON.stringify(release(exact[1]!)))
      return new Response('{}', { status: 404 })
    }))

    seedInstalledNpm('dsh-loop', '1.0.0')
    writePolicy({ pins: { 'dsh-loop': '1.1.0' } })
    fake.calls = []

    const compat = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop', upgradeOnly: true })
    expect(compat.status).toBe(200)
    expect(compat.json.compatibleVersion).toBe('1.1.0')

    const webRefused = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.2.0' })
    expect(webRefused.status).toBe(403)
    expect(fake.calls).toEqual([])

    const webAllowed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.1.0' })
    expect(webAllowed.status, JSON.stringify(webAllowed.json)).toBe(200)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.1.0']])

    bed.dispose()
    seedInstalledNpm('dsh-loop', '1.0.0')
    bed = createTestbed({ desktopHost: true })
    writeFileSync(join(fake.profileDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\nminimumReleaseAgeIgnoreMissingTime: false\n')
    fake.calls = []

    const desktopRefused = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.2.0' })
    expect(desktopRefused.status).toBe(403)
    expect(fake.calls).toEqual([])

    const desktopAllowed = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.1.0' })
    expect(desktopAllowed.status, JSON.stringify(desktopAllowed.json)).toBe(200)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-loop@1.1.0']])
  })

  it('enforces exact pin semantics across /find-compatible and /update (403 above pin, 409 staleTarget below pin)', async () => {
    const HOST_VERSION = '0.1.0-rc.12'
    const app = join(home, 'resources', 'app')
    mkdirSync(app, { recursive: true })
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: HOST_VERSION }))
    for (const pkg of ['dsh-base', 'dsh-web-app', 'dsh-web', 'dsh-settings']) {
      const dir = join(app, 'node_modules', '@deepseek-ai', pkg)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${pkg}`, version: HOST_VERSION }))
    }
    Object.defineProperty(process, 'resourcesPath', { value: join(home, 'resources'), configurable: true })

    fake.npm['dsh-loop'] = {
      latest: '1.3.0',
      versions: Object.fromEntries(['1.0.0', '1.1.0', '1.2.0', '1.3.0'].map(version => [version, { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] }])),
    }
    const old = new Date(Date.now() - 72 * 3_600_000).toISOString()
    const history = ['1.0.0', '1.1.0', '1.2.0', '1.3.0']
    const release = (version: string) => ({
      name: 'dsh-loop',
      version,
      engines: { dsh: version === '1.2.0' ? '>=99.0.0' : `>=${HOST_VERSION}` },
      'dist-tags': { latest: version },
    })
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/dsh-loop/latest')) return new Response(JSON.stringify(release('1.3.0')))
      if (/\/dsh-loop(?:\?t=\d+)?$/.test(url)) return new Response(JSON.stringify({
        'dist-tags': { latest: '1.3.0' },
        versions: Object.fromEntries(history.map(v => [v, release(v)])),
        time: Object.fromEntries(history.map(v => [v, old])),
      }))
      const exact = /\/dsh-loop\/(\d+\.\d+\.\d+)$/.exec(url)
      if (exact !== null && history.includes(exact[1]!)) return new Response(JSON.stringify(release(exact[1]!)))
      return new Response('{}', { status: 404 })
    }))

    seedInstalledNpm('dsh-loop', '1.0.0')
    writePolicy({ pins: { 'dsh-loop': '1.2.0' } })
    fake.calls = []

    // Exact pin 1.2.0 is incompatible with the host; /find-compatible must NOT
    // recommend 1.1.0 (< orgPin) because /update rejects < orgPin with 409 and
    // /install overwrites to orgPin.
    const compatUpgrade = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop', upgradeOnly: true })
    expect(compatUpgrade.status).toBe(200)
    expect(compatUpgrade.json.compatibleVersion).toBeNull()

    const compatInstall = await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop', upgradeOnly: false })
    expect(compatInstall.status).toBe(200)
    expect(compatInstall.json.compatibleVersion).toBeNull()

    // /update returns 403 for targets above orgPin and 409 staleTarget for targets below orgPin.
    const abovePin = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.3.0' })
    expect(abovePin.status).toBe(403)
    expect(fake.calls).toEqual([])

    const belowPin = await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop', compatVersion: '1.1.0' })
    expect(belowPin.status).toBe(409)
    expect(belowPin.json.staleTarget).toBe(true)
    expect(fake.calls).toEqual([])
  })

  it('installs the exact organization pin instead of @latest on both npm-rename and git-to-npm migrations', async () => {
    const dir = profileDir('web')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-renamed-old': '^0.9.6' } }))
    mkdirSync(join(dir, 'node_modules', 'dsh-renamed-old'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'dsh-renamed-old', 'package.json'), JSON.stringify({ name: 'dsh-renamed-old', version: '0.9.6', main: 'index.js' }))
    writeFileSync(join(dir, 'node_modules', 'dsh-renamed-old', 'index.js'), '')
    fake.npm['dsh-renamed-new'] = {
      latest: '2.0.0',
      versions: {
        '1.0.0': { manifest: { name: 'dsh-renamed-new', dsh: {}, main: 'index.js' }, artifacts: ['index.js'] },
        '2.0.0': { manifest: { name: 'dsh-renamed-new', dsh: {}, main: 'index.js' }, artifacts: ['index.js'] },
      },
    }
    writePolicy({ pins: { 'dsh-renamed-new': '1.0.0', '@changfenhuang/dsh-genui': '0.9.7' } })
    fake.calls = []

    const renamed = await bed.dispatch('POST', '/dsh-market/migrate-source', {
      name: 'dsh-renamed-old',
      kind: 'npm-rename',
      to: 'dsh-renamed-new',
    })
    expect(renamed.status, JSON.stringify(renamed.json)).toBe(200)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', 'dsh-renamed-new@1.0.0']])
    expect(installedSpec('dsh-renamed-new')).toBe('^1.0.0')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-genui': 'github:omdsh-dev/dsh-genui' } }))
    mkdirSync(join(dir, 'node_modules', 'dsh-genui'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'dsh-genui', 'package.json'), JSON.stringify({ name: 'dsh-genui', version: '0.9.6', main: 'index.js' }))
    writeFileSync(join(dir, 'node_modules', 'dsh-genui', 'index.js'), '')
    fake.npm['@changfenhuang/dsh-genui'] = {
      latest: '1.5.0',
      versions: {
        '0.9.7': { manifest: { name: '@changfenhuang/dsh-genui', main: 'index.js' }, artifacts: ['index.js'] },
        '1.5.0': { manifest: { name: '@changfenhuang/dsh-genui', main: 'index.js' }, artifacts: ['index.js'] },
      },
    }
    fake.calls = []

    const gitMigrated = await bed.dispatch('POST', '/dsh-market/migrate-source', { name: 'dsh-genui' })
    expect(gitMigrated.status, JSON.stringify(gitMigrated.json)).toBe(200)
    expect(fake.calls.filter(call => call[0] === 'add')).toEqual([['add', '@changfenhuang/dsh-genui@0.9.7']])
    expect(installedSpec('@changfenhuang/dsh-genui')).toBe('^0.9.7')
  })

  it('enforces deny rules across catalog, install, update, and find-compatible, and reports client policy on status', async () => {
    seedInstalledNpm('dsh-loop', '1.0.0')
    writePolicy({
      deny: ['dsh-loop'],
      sponsors: false,
      selfUpdate: false,
      submitUrl: 'https://plugins.acme.internal/submit',
    })
    fake.calls = []

    const status = await bed.dispatch('GET', '/dsh-market/status')
    expect(status.status).toBe(200)
    expect(status.json.policy).toEqual({
      sponsors: false,
      selfUpdate: false,
      submitUrl: 'https://plugins.acme.internal/submit',
    })

    const catalog = await bed.dispatch('GET', '/dsh-market/registry')
    expect(catalog.status).toBe(200)
    expect(catalog.json.policy).toEqual({
      sponsors: false,
      selfUpdate: false,
      submitUrl: 'https://plugins.acme.internal/submit',
    })

    // Even when the catalog mock still contains dsh-loop, /install, /update,
    // and /find-compatible enforce policy.deny directly with 403.
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })).status).toBe(403)
    expect((await bed.dispatch('POST', '/dsh-market/update', { name: 'dsh-loop' })).status).toBe(403)
    expect((await bed.dispatch('POST', '/dsh-market/find-compatible', { npmName: 'dsh-loop' })).status).toBe(403)
    expect(fake.calls).toEqual([])
  })

  it('refuses market self-updates with 403 when policy sets selfUpdate: false', async () => {
    seedInstalledNpm('dshmarket', '1.85.0')
    writePolicy({ selfUpdate: false })
    fake.calls = []

    const res = await bed.dispatch('POST', '/dsh-market/update', { name: 'dshmarket' })
    expect(res.status).toBe(403)
    expect(String(res.json.error)).toContain('self-updates')
    expect(fake.calls).toEqual([])
  })
})

describe('post-read admission and internal replay safeguards (#1345)', () => {
  let restoreGate: (() => void) | null = null
  afterEach(() => {
    vi.useRealTimers()
    restoreGate?.()
    restoreGate = null
  })

  it('refuses an install if host session expires while reading its request body', async () => {
    let admitted = true
    const previous = setRequestGateSource(() => () => (admitted ? undefined : 401))
    restoreGate = () => setRequestGateSource(previous)
    fake.calls = []

    const chunks = (async function* () {
      yield Buffer.from('{"url":"https://github.com/o/')
      admitted = false
      yield Buffer.from('dsh-loop"}')
    })()

    const r = await bed.dispatch('POST', '/dsh-market/install', undefined, { chunks })
    expect(r.status).toBe(401)
    expect(fake.calls).toEqual([])
    expect(installedSpec('dsh-loop')).toBeUndefined()
  })

  it('lets delayed internal /api/v1/updates replay succeed after source socket closes', async () => {
    fake.npm['dsh-loop'] = {
      latest: '1.0.0',
      versions: {
        '1.0.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
        '1.2.0': { manifest: { dsh: {}, main: 'lib/index.js' }, artifacts: ['lib/index.js'] },
      },
    }
    expect((await bed.dispatch('POST', '/dsh-market/install', { url: 'https://github.com/o/dsh-loop' })).status).toBe(200)
    fake.npm['dsh-loop']!.latest = '1.2.0'
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ version: '1.2.0' }), { status: 200 })))

    const socket: { remoteAddress?: string } = { remoteAddress: '127.0.0.1' }
    const previous = setRequestGateSource(() => (req: { socket?: { remoteAddress?: string } }) =>
      req.socket?.remoteAddress === '127.0.0.1' ? undefined : 401)
    restoreGate = () => setRequestGateSource(previous)

    const accepted = await bed.dispatch('POST', '/dsh-market/api/v1/updates', { packageName: 'dsh-loop' }, { socket })
    expect(accepted.status).toBe(202)
    // Simulate original HTTP socket closing before async invokeLegacy runs.
    socket.remoteAddress = undefined

    const operationId = String(accepted.json.operation.operationId)
    let completed = await bed.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
    for (let attempt = 0; attempt < 40 && completed.json.operation.state === 'running'; attempt += 1) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 5))
      completed = await bed.dispatch('GET', `/dsh-market/api/v1/operations?operationId=${operationId}`)
    }
    expect(completed.json.operation).toMatchObject({
      state: 'succeeded',
      installedVersion: '1.2.0',
    })
  })

  it('aborts /dsh-market/cancel with 408 on body timeout without cancelling the running operation, and rechecks admission on empty POSTs', async () => {
    const cancelActive = vi.fn(() => true)
    const cancelBed = createTestbed({}, {
      runPlugin: runDshPlugin as never,
      probePnpm: () => Promise.resolve(true),
      provisionPnpm: () => Promise.resolve({ ok: true }),
      cancelActive,
    })

    try {
      // 1. Stalled body -> 408 and MUST NOT invoke cancelActive
      vi.useFakeTimers()
      const neverEnding = {
        [Symbol.asyncIterator]() {
          return { next: () => new Promise<IteratorResult<Buffer>>(() => {}) }
        },
      }
      const stalledPromise = cancelBed.dispatch('POST', '/dsh-market/cancel', undefined, { chunks: neverEnding })
      await vi.advanceTimersByTimeAsync(15_001)
      const stalled = await stalledPromise
      vi.useRealTimers()
      expect(stalled.status).toBe(408)
      expect(cancelActive).not.toHaveBeenCalled()

      // 2. Empty POST whose session drops before EOF -> 401 and MUST NOT invoke cancelActive
      let admitted = true
      const previous = setRequestGateSource(() => () => (admitted ? undefined : 401))
      restoreGate = () => setRequestGateSource(previous)
      const revokedEmpty = (async function* () {
        admitted = false
        if (false) yield Buffer.alloc(0)
      })()
      const refused = await cancelBed.dispatch('POST', '/dsh-market/cancel', undefined, { chunks: revokedEmpty })
      expect(refused.status).toBe(401)
      expect(cancelActive).not.toHaveBeenCalled()

      // 3. Empty POST while still admitted -> 200 and cancels active operation
      admitted = true
      const ok = await cancelBed.dispatch('POST', '/dsh-market/cancel')
      expect(ok.status).toBe(200)
      expect(ok.json.cancelled).toBe(true)
      expect(cancelActive).toHaveBeenCalledTimes(1)
    } finally {
      cancelBed.dispose()
    }
  })

  it('treats an install that rewrites an already-installed package spec (renamed GitHub repo) as success instead of fake-success (#1474)', async () => {
    // Pre-install `dsh-renamed-pkg` under a local `file:` spec (simulating an
    // earlier install of the renamed repo), while the catalog entry still points
    // to the old GitHub repo URL `https://github.com/o/dsh-old-repo`.
    const oldEntry = {
      name: 'dsh-old-repo',
      url: 'https://github.com/o/dsh-old-repo',
      category: 'tools',
      description: { en: 'Renamed GitHub repo plugin', zh: '改名仓库插件' },
      install: 'dsh plugin --profile web add github:o/dsh-old-repo',
      stars: 5,
    }
    const pkgDir = join(fake.profileDir, 'node_modules', 'dsh-renamed-pkg')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name: 'dsh-renamed-pkg',
      version: '1.7.0',
      main: 'lib/index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    writeFileSync(join(pkgDir, 'lib', 'index.js'), 'export default {}\n')
    writeFileSync(join(pkgDir, 'cordis.patch.yml'), "- insert:\n    - id: dsh-renamed-pkg\n      name: 'dsh-renamed-pkg'\n")
    const manifestPath = join(fake.profileDir, 'package.json')
    const beforeManifest = readManifestAt(fake.profileDir)
    writeFileSync(manifestPath, JSON.stringify({
      ...beforeManifest,
      dependencies: { ...beforeManifest.dependencies, 'dsh-renamed-pkg': 'file:./local-renamed.tgz' },
      dsh: { ...(beforeManifest.dsh ?? {}), profile: { bundles: ['dsh-renamed-pkg'] } },
    }))

    registryModule.loadRegistry.mockImplementation(() => Promise.resolve({
      ...REGISTRY,
      plugins: [oldEntry, ...REGISTRY.plugins],
    }))
    const specBed = createTestbed(
      {},
      {
        runPlugin: (async (_profile: string, args: string[]) => {
          if (args[0] === 'add') {
            // pnpm exits 0 and rewrites the existing package's dependency spec
            // to `git+https://github.com/o/dsh-old-repo.git#<sha>` without
            // adding a second dependency key.
            const cur = readManifestAt(fake.profileDir)
            writeFileSync(manifestPath, JSON.stringify({
              ...cur,
              dependencies: {
                ...cur.dependencies,
                'dsh-renamed-pkg': 'git+https://github.com/o/dsh-old-repo.git#64781e0dc650fc6c754c11a8322d0199f3c34a75',
              },
            }))
            return { exitCode: 0, stdout: 'Packages: +1 -15\nDone\n', stderr: '', timedOut: false, cancelled: false }
          }
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false }
        }) as never,
        probePnpm: () => Promise.resolve(true),
        provisionPnpm: () => Promise.resolve({ ok: true }),
      },
    )
    try {
      const r = await specBed.dispatch('POST', '/dsh-market/install', { url: oldEntry.url })
      expect(r.status, JSON.stringify(r.json)).toBe(200)
      expect(r.json.ok).toBe(true)
      expect(r.json.notAPlugin).toBeUndefined()
      expect(r.json.addedNothing).toBeFalsy()
      expect(readManifestAt(fake.profileDir).dependencies?.['dsh-renamed-pkg'])
        .toBe('git+https://github.com/o/dsh-old-repo.git#64781e0dc650fc6c754c11a8322d0199f3c34a75')
    } finally {
      specBed.dispose()
      registryModule.loadRegistry.mockImplementation(() => Promise.resolve(REGISTRY))
    }
  })
})
