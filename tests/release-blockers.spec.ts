/**
 * Profile-level fresh-release blockers (#1252): what the market learns from
 * the first pnpm refusal, how long it believes it, and how it is told.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  UNKNOWN_BLOCKER_TTL_MS, activeReleaseBlockers, clearReleaseBlockers, findDriftedManifestDeps,
  forgetReleaseBlockerMemory, headlineBlocker, inferDriftedReleaseBlockers,
  parseReleaseAgeBlockers, recordReleaseBlockers, releaseBlockedMessage,
} from '../src/release-blockers.ts'
import { applyProfileBlockers, type UpdateStatus } from '../src/updates.ts'

const DAY = 24 * 60 * 60 * 1000

/** pnpm 11.28.5's output from the report, as written in pnpm.log. */
const REPORTED = [
  '✗ Lockfile failed supply-chain policy check (229 entries in 3.8s)',
  '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 6 lockfile entries failed verification:',
  '  dsh-mobile-plugin@0.5.71 was published at 2026-11-18T04:56:47.000Z,',
  '  within the minimumReleaseAge cutoff',
  '  dsh-mobile-tailcat-darwin-arm64@1.1.4 was published at 2026-11-18T05:10:00.000Z,',
  '  within the minimumReleaseAge cutoff',
  '  dsh-mobile-tailcat-win32-x64@1.1.4 was published at 2026-11-18T05:10:00.000Z,',
  '  within the minimumReleaseAge cutoff',
].join('\n')

describe('parseReleaseAgeBlockers (#1252)', () => {
  const now = Date.parse('2026-11-18T09:00:00Z')

  it('reads every refused entry with its publish time and when its wait ends', () => {
    const blockers = parseReleaseAgeBlockers(REPORTED, DAY, now)
    expect(blockers).toEqual([
      { name: 'dsh-mobile-plugin', version: '0.5.71', publishedAt: '2026-11-18T04:56:47.000Z', readyAt: '2026-11-19T04:56:47.000Z' },
      { name: 'dsh-mobile-tailcat-darwin-arm64', version: '1.1.4', publishedAt: '2026-11-18T05:10:00.000Z', readyAt: '2026-11-19T05:10:00.000Z' },
      { name: 'dsh-mobile-tailcat-win32-x64', version: '1.1.4', publishedAt: '2026-11-18T05:10:00.000Z', readyAt: '2026-11-19T05:10:00.000Z' },
    ])
  })

  it('expands the brace form the report abbreviated and reads scoped names', () => {
    const output = [
      '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 3 lockfile entries failed verification:',
      '  dsh-mobile-tailcat-{darwin-arm64,linux-x64}@1.1.4 was published at 2026-11-18T05:10:00.000Z,',
      '  @scope/pkg@2.0.0-beta.1 was published at 2026-11-18T06:00:00.000Z,',
    ].join('\n')
    expect(parseReleaseAgeBlockers(output, DAY, now).map(b => `${b.name}@${b.version}`)).toEqual([
      'dsh-mobile-tailcat-darwin-arm64@1.1.4', 'dsh-mobile-tailcat-linux-x64@1.1.4', '@scope/pkg@2.0.0-beta.1',
    ])
  })

  it('records an unreadable time as unknown instead of guessing', () => {
    const output = [
      '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:',
      '  dsh-mobile-plugin@0.5.71 was published at yesterday-ish,',
    ].join('\n')
    expect(parseReleaseAgeBlockers(output, DAY, now)).toEqual([
      { name: 'dsh-mobile-plugin', version: '0.5.71', publishedAt: null, readyAt: null },
    ])
  })

  it.each([
    'undefined, within the minimumReleaseAge cutoff (2026-11-18T04:56:47.000Z)',
    '2026-02-30T04:56:47.000Z, within the minimumReleaseAge cutoff',
  ])('records invalid publication evidence as unknown (#1363): %s', suffix => {
    const output = [
      '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:',
      `  dsh-mobile-plugin@0.5.71 was published at ${suffix}`,
    ].join('\n')
    const blockers = parseReleaseAgeBlockers(output, DAY, now)
    expect(blockers).toEqual([
      { name: 'dsh-mobile-plugin', version: '0.5.71', publishedAt: null, readyAt: null },
    ])
    expect(releaseBlockedMessage(blockers[0]!)).toContain('发布时间信息可能缺失')
  })

  it('keeps the end unknown when the profile window cannot be read', () => {
    expect(parseReleaseAgeBlockers(REPORTED, null, now)[0]).toMatchObject({
      publishedAt: '2026-11-18T04:56:47.000Z', readyAt: null,
    })
  })

  it('does not trust a window that would already be over (the market and pnpm read different waits)', () => {
    expect(parseReleaseAgeBlockers(REPORTED, 60 * 1000, now)[0]).toMatchObject({ readyAt: null })
  })

  it('ignores refusals that are not about the lockfile', () => {
    expect(parseReleaseAgeBlockers('[ERR_PNPM_NO_MATURE_MATCHING_VERSION] Version 2.0.0 (released 5 minutes ago) of foo does not meet the minimumReleaseAge', DAY, now)).toEqual([])
    expect(parseReleaseAgeBlockers('  foo@1.0.0 was published at 2026-11-18T04:56:47.000Z', DAY, now)).toEqual([])
    expect(parseReleaseAgeBlockers('', DAY, now)).toEqual([])
  })
})

describe('the blocker store (#1252)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dshm-blockers-')); forgetReleaseBlockerMemory() })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); forgetReleaseBlockerMemory() })

  const blocker = (readyAt: string | null, name = 'dsh-mobile-plugin', version = '0.5.71') =>
    ({ name, version, publishedAt: null, readyAt })

  it('holds a blocker until its wait ends, then lets go on its own', () => {
    const t0 = Date.parse('2026-11-18T09:00:00Z')
    recordReleaseBlockers(dir, [blocker('2026-11-19T04:56:47.000Z')], t0)
    expect(activeReleaseBlockers(dir, t0 + 1000)).toHaveLength(1)
    expect(activeReleaseBlockers(dir, Date.parse('2026-11-19T04:56:46Z'))).toHaveLength(1)
    expect(activeReleaseBlockers(dir, Date.parse('2026-11-19T04:56:47Z'))).toEqual([])
  })

  it('believes an unknown end only for a short while (same as #961)', () => {
    const t0 = Date.parse('2026-11-18T09:00:00Z')
    recordReleaseBlockers(dir, [blocker(null)], t0)
    expect(activeReleaseBlockers(dir, t0 + UNKNOWN_BLOCKER_TTL_MS - 1)).toHaveLength(1)
    expect(activeReleaseBlockers(dir, t0 + UNKNOWN_BLOCKER_TTL_MS)).toEqual([])
  })

  it('is cleared by a mutation that went through', () => {
    recordReleaseBlockers(dir, [blocker('2999-01-01T00:00:00.000Z')])
    clearReleaseBlockers(dir)
    expect(activeReleaseBlockers(dir)).toEqual([])
  })

  it('lets go of a version the lockfile no longer pins, and keeps the rest', () => {
    writeFileSync(join(dir, 'pnpm-lock.yaml'), [
      "packages:",
      "  dsh-mobile-plugin@0.5.72:",
      "    resolution: {}",
      "  '@scope/pkg@2.0.0':",
      "    resolution: {}",
    ].join('\n'))
    recordReleaseBlockers(dir, [
      blocker('2999-01-01T00:00:00.000Z', 'dsh-mobile-plugin', '0.5.71'),
      blocker('2999-01-01T00:00:00.000Z', '@scope/pkg', '2.0.0'),
    ])
    // 0.5.71 is gone (the lockfile now says 0.5.72); a prefix of a longer version does not count as present either.
    expect(activeReleaseBlockers(dir).map(b => `${b.name}@${b.version}`)).toEqual(['@scope/pkg@2.0.0'])
  })

  it('survives a restart', () => {
    recordReleaseBlockers(dir, [blocker('2999-01-01T00:00:00.000Z')])
    forgetReleaseBlockerMemory()
    expect(activeReleaseBlockers(dir)).toMatchObject([{ name: 'dsh-mobile-plugin', version: '0.5.71' }])
  })

  it('names the unknown one first, otherwise the last to end', () => {
    expect(headlineBlocker([blocker('2999-01-01T00:00:00.000Z', 'a'), blocker('2999-06-01T00:00:00.000Z', 'b')])?.name).toBe('b')
    expect(headlineBlocker([blocker('2999-06-01T00:00:00.000Z', 'b'), blocker(null, 'c')])?.name).toBe('c')
    expect(headlineBlocker([])).toBeNull()
  })
})

describe('the words (#1252)', () => {
  it('names the package and the time, in both languages', () => {
    const message = releaseBlockedMessage({ name: 'dsh-mobile-plugin', version: '0.5.71', publishedAt: null, readyAt: '2026-11-19T04:56:47.000Z' })
    const [zh, en] = message.split(' / ')
    expect(zh).toMatch(/^要等 dsh-mobile-plugin 0\.5\.71 满安全等待期（约 \d\d-\d\d \d\d:\d\d）后才能更新/)
    expect(en).toMatch(/dsh-mobile-plugin 0\.5\.71 has passed the safety wait \(about \d\d-\d\d \d\d:\d\d\)/)
  })

  it('does not blame missing publication time when the end alone is unknown (#1363)', () => {
    const message = releaseBlockedMessage({ name: 'dsh-mobile-plugin', version: '0.5.71', publishedAt: '2026-11-19T04:56:47.000Z', readyAt: null })
    expect(message).toContain('发布时间已知')
    expect(message).not.toContain('发布时间信息可能缺失')
    expect(message).toContain('请导出日志反馈')
  })

  it('explains an unverified safety wait without promising a date (#1363)', () => {
    const message = releaseBlockedMessage({ name: 'dsh-mobile-plugin', version: '0.5.71', publishedAt: null, readyAt: null })
    expect(message).toContain('dsh-mobile-plugin 0.5.71')
    expect(message).toContain('发布时间信息可能缺失')
    expect(message).toContain('waiting alone may not help')
    expect(message).not.toMatch(/约 \d|Updates wait until/)
  })
})

describe('applyProfileBlockers (#1252)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dshm-blockers-')); forgetReleaseBlockerMemory() })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); forgetReleaseBlockerMemory() })

  const status = (over: Partial<UpdateStatus> = {}): UpdateStatus =>
    ({ kind: 'npm', version: '1.0.0', current: '1.0.0', latest: '1.2.0', updateAvailable: true, ...over })

  it('turns offered updates into a named wait, and leaves the rest alone', () => {
    recordReleaseBlockers(dir, [{ name: 'dsh-mobile-plugin', version: '0.5.71', publishedAt: null, readyAt: '2999-01-01T00:00:00.000Z' }])
    const upToDate = status({ updateAvailable: false, latest: '1.0.0' })
    const held = status({ updateAvailable: false, heldUpdate: { latest: '1.3.0', until: '2999-01-01T00:00:00.000Z' } })
    const out = applyProfileBlockers({ a: status(), b: upToDate, c: held }, dir)
    expect(out.a).toMatchObject({ updateAvailable: false, profileBlocked: { name: 'dsh-mobile-plugin', version: '0.5.71', readyAt: '2999-01-01T00:00:00.000Z' } })
    expect(out.b).toBe(upToDate)
    // The per-target hold (#945) keeps its own field and meaning.
    expect(out.c).toBe(held)
    expect(out.c!.profileBlocked).toBeUndefined()
  })

  it('offers the update again once the wait is over', () => {
    const t0 = Date.parse('2026-11-18T09:00:00Z')
    recordReleaseBlockers(dir, [{ name: 'x', version: '1.0.0', publishedAt: null, readyAt: '2026-11-18T10:00:00.000Z' }], t0)
    const offered = { a: status() }
    expect(applyProfileBlockers(offered, dir, t0 + 1000).a!.updateAvailable).toBe(false)
    expect(applyProfileBlockers(offered, dir, Date.parse('2026-11-18T10:00:01Z'))).toBe(offered)
  })

  it('does nothing when nothing is blocked', () => {
    const offered = { a: status() }
    expect(applyProfileBlockers(offered, dir)).toBe(offered)
  })

  it('holds only the offered updates the caller says the blocker stops', () => {
    recordReleaseBlockers(dir, [{ name: 'x', version: '1.0.0', publishedAt: null, readyAt: '2999-01-01T00:00:00.000Z' }])
    const offered = { a: status(), b: status({ kind: 'github' }) }
    const out = applyProfileBlockers(offered, dir, Date.now(), name => name === 'b')
    expect(out.a).toBe(offered.a)
    expect(out.b).toMatchObject({ updateAvailable: false, profileBlocked: { name: 'x', version: '1.0.0' } })
    expect(applyProfileBlockers(offered, dir, Date.now(), () => false)).toBe(offered)
  })
})

describe('drifted manifest/lockfile release blockers (#1323)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dshm-drift-')); forgetReleaseBlockerMemory() })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); forgetReleaseBlockerMemory() })

  function writeProfileFiles(
    pkg: Record<string, unknown>,
    lockYaml?: string,
    workspaceYaml?: string,
  ): void {
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
    if (lockYaml !== undefined) writeFileSync(join(dir, 'pnpm-lock.yaml'), lockYaml)
    if (workspaceYaml !== undefined) writeFileSync(join(dir, 'pnpm-workspace.yaml'), workspaceYaml)
  }

  const baseLock = [
    "lockfileVersion: '9.0'",
    'importers:',
    '  .:',
    '    dependencies:',
    '      dsh-context:',
    '        specifier: 0.87.1',
    '        version: 0.87.1',
    '      dsh-connect-workbuddy:',
    '        specifier: 5.31.6',
    '        version: 5.31.6',
    'packages:',
    '  dsh-context@0.87.1: {}',
    '  dsh-connect-workbuddy@5.31.6: {}',
  ].join('\n')

  it('finds drifted and newly added npm dependencies while skipping matched and non-registry entries', () => {
    writeProfileFiles({
      dependencies: {
        'dsh-context': '0.87.1',
        'dsh-connect-workbuddy': '5.32.0',
        'newly-added': '^1.4.0',
        'aliased': 'npm:@scope/real@2.1.0',
        'gh-dep': 'github:owner/repo',
        'gh-short': 'owner/repo',
        'local-dep': 'link:../local',
        'tar-dep': 'https://example.com/pkg.tgz',
      },
    }, baseLock)

    expect(findDriftedManifestDeps(dir)).toEqual([
      { section: 'dependencies', dep: 'dsh-connect-workbuddy', pkgName: 'dsh-connect-workbuddy', selector: '5.32.0', manifestSpec: '5.32.0' },
      { section: 'dependencies', dep: 'newly-added', pkgName: 'newly-added', selector: '^1.4.0', manifestSpec: '^1.4.0' },
      { section: 'dependencies', dep: 'aliased', pkgName: '@scope/real', selector: '2.1.0', manifestSpec: 'npm:@scope/real@2.1.0' },
    ])
  })

  it('returns no drifted deps when pnpm-lock.yaml is missing or unparseable', () => {
    writeProfileFiles({ dependencies: { 'dsh-connect-workbuddy': '5.32.0' } })
    expect(findDriftedManifestDeps(dir)).toEqual([])

    writeProfileFiles({ dependencies: { 'dsh-connect-workbuddy': '5.32.0' } }, ':\n  - [\ninvalid')
    expect(findDriftedManifestDeps(dir)).toEqual([])
  })

  it('infers the exact blocker and readyAt for the #1323 snapshot (19.5h old drifted release)', async () => {
    writeProfileFiles({
      dependencies: {
        'dsh-context': '0.87.1',
        'dsh-connect-workbuddy': '5.32.0',
      },
    }, baseLock)
    const now = Date.parse('2026-11-27T08:22:55.000Z')
    const queried: string[] = []
    const blockers = await inferDriftedReleaseBlockers(dir, DAY, {
      now,
      fetchPackument: async (name) => {
        queried.push(name)
        return {
          'dist-tags': { latest: '5.32.0' },
          versions: { '5.31.6': {}, '5.32.0': {} },
          time: {
            '5.31.6': '2026-11-20T12:00:00.000Z',
            '5.32.0': '2026-11-26T12:54:42.000Z',
          },
        }
      },
    })

    // Only the drifted dependency is queried; matched dsh-context is skipped.
    expect(queried).toEqual(['dsh-connect-workbuddy'])
    expect(blockers).toEqual([
      {
        name: 'dsh-connect-workbuddy',
        version: '5.32.0',
        publishedAt: '2026-11-26T12:54:42.000Z',
        readyAt: '2026-11-27T12:54:42.000Z',
        manifest: { section: 'dependencies', dep: 'dsh-connect-workbuddy', spec: '5.32.0' },
      },
    ])
  })

  it('handles drifted semver ranges: blocks only when no mature version satisfies the range, picking the soonest maturity', async () => {
    writeProfileFiles({
      dependencies: {
        'dsh-context': '0.87.1',
        'range-blocked': '^5.32.0',
        'range-mature': '^5.31.0',
        'tag-blocked': 'latest',
      },
    }, baseLock)
    const now = Date.parse('2026-11-27T08:00:00.000Z')
    const blockers = await inferDriftedReleaseBlockers(dir, DAY, {
      now,
      fetchPackument: async (name) => {
        if (name === 'range-blocked') {
          return {
            versions: { '5.31.6': {}, '5.32.0': {}, '5.32.1': {} },
            time: {
              '5.31.6': '2026-11-20T00:00:00.000Z',
              '5.32.0': '2026-11-26T13:00:00.000Z', // matures first (13:00Z)
              '5.32.1': '2026-11-27T06:00:00.000Z', // matures later (06:00Z next day)
            },
          }
        }
        if (name === 'range-mature') {
          return {
            versions: { '5.31.6': {}, '5.32.0': {} },
            time: {
              '5.31.6': '2026-11-20T00:00:00.000Z', // mature version satisfies ^5.31.0
              '5.32.0': '2026-11-26T13:00:00.000Z',
            },
          }
        }
        if (name === 'tag-blocked') {
          return {
            'dist-tags': { latest: '1.0.1' },
            versions: { '1.0.0': {}, '1.0.1': {} },
            time: {
              '1.0.0': '2026-11-20T00:00:00.000Z',
              '1.0.1': '2026-11-27T02:00:00.000Z',
            },
          }
        }
        return null
      },
    })

    expect(blockers.map(b => ({ name: b.name, version: b.version, readyAt: b.readyAt }))).toEqual([
      { name: 'range-blocked', version: '5.32.0', readyAt: '2026-11-27T13:00:00.000Z' },
      { name: 'tag-blocked', version: '1.0.1', readyAt: '2026-11-28T02:00:00.000Z' },
    ])
  })

  it('respects minimumReleaseAgeExclude rules and fails closed on unknown policy or disabled window', async () => {
    const now = Date.parse('2026-11-27T08:00:00.000Z')
    const youngPackument = async () => ({
      versions: { '5.32.0': {} },
      time: { '5.32.0': '2026-11-26T13:00:00.000Z' },
    })

    writeProfileFiles(
      { dependencies: { 'dsh-connect-workbuddy': '5.32.0' } },
      baseLock,
      'minimumReleaseAgeExclude:\n  - dsh-connect-workbuddy@5.32.0\n',
    )
    expect(await inferDriftedReleaseBlockers(dir, DAY, { now, fetchPackument: youngPackument })).toEqual([])

    // pnpm 11 first-match rule: a first row that does NOT list 5.32.0 shadows a later row that does.
    writeProfileFiles(
      { dependencies: { 'dsh-connect-workbuddy': '5.32.0' } },
      baseLock,
      'minimumReleaseAgeExclude:\n  - dsh-connect-workbuddy@5.31.6\n  - dsh-connect-workbuddy@5.32.0\n',
    )
    expect(await inferDriftedReleaseBlockers(dir, DAY, { now, fetchPackument: youngPackument })).toHaveLength(1)

    // Unknown/zero window refuses to guess.
    writeProfileFiles({ dependencies: { 'dsh-connect-workbuddy': '5.32.0' } }, baseLock, '')
    expect(await inferDriftedReleaseBlockers(dir, null, { now, fetchPackument: youngPackument })).toEqual([])
    expect(await inferDriftedReleaseBlockers(dir, 0, { now, fetchPackument: youngPackument })).toEqual([])

    // @scope/* wildcard exempts scoped drifted packages.
    writeProfileFiles(
      { dependencies: { '@myorg/plugin': '1.0.1' } },
      baseLock,
      'minimumReleaseAgeExclude:\n  - "@myorg/*"\n',
    )
    expect(await inferDriftedReleaseBlockers(dir, DAY, {
      now,
      fetchPackument: async () => ({ versions: { '1.0.1': {} }, time: { '1.0.1': '2026-11-26T13:00:00.000Z' } }),
    })).toEqual([])

    // Missing publish time fails closed (never guesses a blocker).
    writeProfileFiles({ dependencies: { 'dsh-connect-workbuddy': '5.32.0' } }, baseLock, '')
    expect(await inferDriftedReleaseBlockers(dir, DAY, {
      now,
      fetchPackument: async () => ({ versions: { '5.32.0': {} }, time: {} }),
    })).toEqual([])

    // Partial lockfile lacking importers or dependency sections does not invent drift.
    writeProfileFiles({ dependencies: { 'dsh-connect-workbuddy': '5.32.0' } }, 'packages:\n  dsh-connect-workbuddy@5.31.6: {}\n')
    expect(findDriftedManifestDeps(dir)).toEqual([])
  })

  it('keeps a manifest-drift blocker alive across restarts until drift is resolved or wait ends', () => {
    writeProfileFiles({ dependencies: { 'dsh-connect-workbuddy': '5.32.0' } }, baseLock)
    const t0 = Date.parse('2026-11-27T08:22:55.000Z')
    recordReleaseBlockers(dir, [{
      name: 'dsh-connect-workbuddy',
      version: '5.32.0',
      publishedAt: '2026-11-26T12:54:42.000Z',
      readyAt: '2026-11-27T12:54:42.000Z',
      manifest: { section: 'dependencies', dep: 'dsh-connect-workbuddy', spec: '5.32.0' },
    }], t0)

    // Active even though pnpm-lock.yaml only pins 5.31.6, and survives restart.
    forgetReleaseBlockerMemory()
    expect(activeReleaseBlockers(dir, t0 + 1000)).toEqual([{
      name: 'dsh-connect-workbuddy',
      version: '5.32.0',
      publishedAt: '2026-11-26T12:54:42.000Z',
      readyAt: '2026-11-27T12:54:42.000Z',
    }])

    // Expires once wait ends.
    expect(activeReleaseBlockers(dir, Date.parse('2026-11-27T12:54:42.000Z'))).toEqual([])

    // Re-record, then sync pnpm-lock.yaml to 5.32.0: blocker remains active via lockfileStillHas.
    recordReleaseBlockers(dir, [{
      name: 'dsh-connect-workbuddy',
      version: '5.32.0',
      publishedAt: '2026-11-26T12:54:42.000Z',
      readyAt: '2026-11-27T12:54:42.000Z',
      manifest: { section: 'dependencies', dep: 'dsh-connect-workbuddy', spec: '5.32.0' },
    }], t0)
    writeProfileFiles({ dependencies: { 'dsh-connect-workbuddy': '5.32.0' } }, [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      dsh-connect-workbuddy:',
      '        specifier: 5.32.0',
      '        version: 5.32.0',
      'packages:',
      '  dsh-connect-workbuddy@5.32.0: {}',
    ].join('\n'))
    expect(activeReleaseBlockers(dir, t0 + 1000)).toHaveLength(1)

    // Revert package.json and lockfile back to 5.31.6: blocker drops immediately.
    writeProfileFiles({ dependencies: { 'dsh-connect-workbuddy': '5.31.6' } }, baseLock)
    expect(activeReleaseBlockers(dir, t0 + 1000)).toEqual([])
  })
})
