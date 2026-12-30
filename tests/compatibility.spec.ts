import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { satisfiesRange } from '../src/check.ts'
import { INBOX_BUNDLES as ORDER_INBOX_BUNDLES } from '../src/order.ts'
import { INBOX_BUNDLES as PROFILE_INBOX_BUNDLES } from '../src/profile.ts'
import {
  classifyPeer,
  crossesImplicitCeiling,
  introducedDuplicateNames,
  introducedRisks,
  type CompatibilityAssessment,
} from '../src/compatibility.ts'

function risk(direction: 'belowMin' | 'aboveMax', over: Partial<{ plugin: string; peer: string; range: string; resolved: string }> = {}) {
  return {
    plugin: over.plugin ?? 'dsh-client-auto-continue',
    peer: over.peer ?? '@deepseek-ai/dsh-settings',
    range: over.range ?? '^0.1.0-rc.7',
    resolved: over.resolved ?? '0.1.0-rc.6',
    direction,
  }
}

describe('classifyPeer', () => {
  it('flags the environment as too old for the declared minimum (the rc.6/rc.7 incident)', () => {
    const verdict = classifyPeer(
      'dsh-client-auto-continue', '@deepseek-ai/dsh-settings',
      '^0.1.0-rc.7', '0.1.0-rc.6', false,
    )
    expect(verdict).toMatchObject({ kind: 'risk', risk: risk('belowMin') })
  })

  it('passes when the resolved version satisfies the declared range', () => {
    expect(classifyPeer('p', 'dsh-settings', '^0.1.0-rc.7', '0.1.0-rc.7', false)).toMatchObject({ kind: 'none' })
  })

  it('does not flag a newer environment against a sloppy caret range', () => {
    // ^0.0.1 resolves to 0.1.0-rc.6 in real profiles; it is a warning, not a risk.
    const verdict = classifyPeer('p', 'dsh-tools', '^0.0.1', '0.1.0-rc.6', false)
    expect(verdict).toMatchObject({
      kind: 'warning',
      warning: { reason: 'aboveMax' },
    })
  })

  it('ignores the npm star-range prerelease artifact', () => {
    expect(classifyPeer('p', 'dsh-agent', '*', '0.1.0-rc.7', false)).toMatchObject({ kind: 'none' })
  })

  it('flags an exact pin when the resolved version is newer', () => {
    const verdict = classifyPeer('p', 'dsh-invariants', '0.1.0-rc.6', '0.1.0-rc.7', false)
    expect(verdict).toMatchObject({ kind: 'risk', risk: risk('aboveMax', { plugin: 'p', peer: 'dsh-invariants', range: '0.1.0-rc.6', resolved: '0.1.0-rc.7' }) })
  })

  it('classifies explicit equality pins as exact lower and upper bounds', () => {
    const range = '=0.2.0-rc.2'
    expect(classifyPeer('p', 'dsh-tools', range, '0.2.0-rc.1', false))
      .toMatchObject({ kind: 'risk', risk: { range, direction: 'belowMin' } })
    expect(classifyPeer('p', 'dsh-tools', range, '0.2.0-rc.3', false))
      .toMatchObject({ kind: 'risk', risk: { range, direction: 'aboveMax' } })
    expect(classifyPeer('p', 'dsh-tools', range, '0.2.0-rc.2', false))
      .toEqual({ kind: 'none' })
  })

  it('flags an explicit upper bound when the resolved version exceeds it', () => {
    const verdict = classifyPeer('p', 'dsh-settings', '>=0.1.0-rc.7 <0.2.0', '0.2.0', false)
    expect(verdict).toMatchObject({ kind: 'risk', risk: risk('aboveMax', { plugin: 'p', peer: 'dsh-settings', range: '>=0.1.0-rc.7 <0.2.0', resolved: '0.2.0' }) })
  })

  it('never treats an optional peer as a risk', () => {
    const verdict = classifyPeer('p', 'dsh-tools', '^0.1.0-rc.8', '0.1.0-rc.6', true)
    expect(verdict).toMatchObject({ kind: 'warning', warning: { reason: 'optional' } })
  })

  it('returns none for unparseable ranges and missing resolutions', () => {
    expect(classifyPeer('p', 'x', 'workspace:*', '1.0.0', false)).toMatchObject({ kind: 'none' })
    expect(classifyPeer('p', 'x', '^1.0.0', null, false)).toMatchObject({ kind: 'none' })
  })
})

describe('crossesImplicitCeiling', () => {
  it('separates a host past the declared line from one merely outside the prerelease tuple', () => {
    // Past the line: ^0.1.x judged by a 0.2 host (or ^0.2.x by a 0.3 host) is the release-line break.
    expect(crossesImplicitCeiling('0.2.0-rc.2', '^0.1.1-rc.2')).toBe(true)
    expect(crossesImplicitCeiling('0.2.0-rc.1', '^0.1.0-rc.7')).toBe(true)
    expect(crossesImplicitCeiling('0.2.0-rc.2', '~0.1.7')).toBe(true)
    expect(crossesImplicitCeiling('0.3.0-alpha.1', '^0.2.3-alpha.1')).toBe(true)
    // Still on the declared line — the leftover failure is the prerelease gate.
    expect(crossesImplicitCeiling('0.1.2-alpha.2', '^0.1.1-rc.2')).toBe(false)
    expect(crossesImplicitCeiling('0.1.9', '^0.1.1-rc.2')).toBe(false)
  })

  it('reads a partial caret or tilde as the line it names', () => {
    expect(crossesImplicitCeiling('0.2.0-rc.2', '^0.1')).toBe(true)
    expect(crossesImplicitCeiling('0.2.0-rc.2', '~0.1')).toBe(true)
    expect(crossesImplicitCeiling('0.1.9', '^0.1')).toBe(false)
    // `^1` and `~1` name a major, not a minor line.
    expect(crossesImplicitCeiling('2.0.0', '^1')).toBe(false)
  })

  it('excludes sloppy ceilings, explicit bounds and exact pins', () => {
    // ^0.0.x names no minor line to fall behind, and has always been noise.
    expect(crossesImplicitCeiling('0.1.2-alpha.2', '^0.0.1')).toBe(false)
    // An explicit upper bound is already a risk, not a leniency question.
    expect(crossesImplicitCeiling('0.2.0', '>=0.1.0-rc.7 <0.2.0')).toBe(false)
    expect(crossesImplicitCeiling('0.1.0-rc.7', '0.1.0-rc.6')).toBe(false)
    // Open-ended and unparseable ranges declare no ceiling at all.
    expect(crossesImplicitCeiling('0.2.0-rc.2', '>=0.1.1-rc.2')).toBe(false)
    expect(crossesImplicitCeiling('0.2.0-rc.2', 'workspace:*')).toBe(false)
  })
})

describe('introducedRisks', () => {
  it('returns only risks that appear after the mutation', () => {
    const before: CompatibilityAssessment = { risks: [], warnings: [], duplicateNames: [] }
    const after: CompatibilityAssessment = {
      risks: [risk('belowMin')],
      warnings: [],
      duplicateNames: [],
    }
    expect(introducedRisks(before, after)).toHaveLength(1)
    expect(introducedRisks(after, after)).toHaveLength(0)
  })

  it('treats a risk that merely changed wording as pre-existing', () => {
    const before: CompatibilityAssessment = { risks: [risk('belowMin', { range: '^0.1.0-rc.7' })], warnings: [] }
    const after: CompatibilityAssessment = { risks: [risk('belowMin', { range: '^0.1.0-rc.7' })], warnings: [] }
    expect(introducedRisks(before, after)).toHaveLength(0)
  })
})

describe('introducedDuplicateNames (#230)', () => {
  const dup = (name: string, layers: string[], count = 2) => ({ name, layers, count })
  const assessment = (duplicateNames: ReturnType<typeof dup>[]): CompatibilityAssessment =>
    ({ risks: [], warnings: [], duplicateNames })

  it('reports a collision the operation introduced', () => {
    const before = assessment([])
    const after = assessment([dup('memory-evolve', ['bundle:dsh-web-app', 'user-patch'])])
    expect(introducedDuplicateNames(before, after)).toEqual([
      dup('memory-evolve', ['bundle:dsh-web-app', 'user-patch']),
    ])
  })

  it('stays silent about a collision the profile already had', () => {
    // duplicateNames is informational precisely because a messy-but-working
    // profile can carry these indefinitely. Re-reporting a pre-existing one
    // would put the operator in front of a problem they did not just cause
    // — and offer a rollback that would not remove it.
    const existing = assessment([dup('memory-evolve', ['bundle:a', 'user-patch'])])
    expect(introducedDuplicateNames(existing, existing)).toEqual([])
  })

  it('keys on the NAME, so a pre-existing collision spreading to another layer stays silent', () => {
    // Same collision, now across three layers. It is worse, but it is not
    // new, and rolling back this operation would not clear it.
    const before = assessment([dup('memory-evolve', ['bundle:a', 'user-patch'], 2)])
    const after = assessment([dup('memory-evolve', ['bundle:a', 'bundle:b', 'user-patch'], 3)])
    expect(introducedDuplicateNames(before, after)).toEqual([])
  })

  it('separates a newly introduced name from pre-existing ones in the same profile', () => {
    const before = assessment([dup('old-clash', ['bundle:a', 'user-patch'])])
    const after = assessment([
      dup('old-clash', ['bundle:a', 'user-patch']),
      dup('new-clash', ['bundle:b', 'user-patch']),
    ])
    expect(introducedDuplicateNames(before, after).map(entry => entry.name)).toEqual(['new-clash'])
  })
})

describe('manifest host compatibility matrix', () => {
  it('admits every DSH host version tested in CI, including 0.3.0-rc.5, 0.4.0-rc.1 and 0.4.0-rc.2 (#1481)', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      engines?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
    const range = manifest.peerDependencies?.['@deepseek-ai/dsh-settings'] ?? ''
    const enginesRange = manifest.engines?.dsh ?? ''
    const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
    const matrix = ci.match(/^\s+dsh:\s*\[([^\]]+)\]/m)?.[1] ?? ''
    const versions = [...matrix.matchAll(/'([^']+)'/g)].map(match => match[1])
    expect(versions).toContain('0.3.0-alpha.1')
    expect(versions).toContain('0.3.0-rc.2')
    expect(versions).toContain('0.3.0-rc.3')
    expect(versions).toContain('0.3.0-rc.5')
    expect(versions).toContain('0.4.0-rc.1')
    expect(versions).toContain('0.4.0-rc.2')
    for (const version of versions) {
      expect(satisfiesRange(version, range, { includePrerelease: true }), `${version} vs ${range}`).toBe(true)
      expect(satisfiesRange(version, enginesRange, { includePrerelease: true }), `${version} vs engines.dsh ${enginesRange}`).toBe(true)
    }
    expect(satisfiesRange('0.4.0', range, { includePrerelease: true })).toBe(true)
    expect(satisfiesRange('0.4.0', enginesRange, { includePrerelease: true })).toBe(true)
    expect(satisfiesRange('0.5.0-alpha.1', enginesRange, { includePrerelease: true })).toBe(true)
  })

  it('keeps profile and order INBOX_BUNDLES aligned with DSH 0.4.0-rc.2 template bundles', () => {
    expect([...PROFILE_INBOX_BUNDLES].sort()).toEqual([...ORDER_INBOX_BUNDLES].sort())
    for (const bundle of [
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      '@deepseek-ai/dsh-headless',
      '@deepseek-ai/dsh-acp-app',
      '@deepseek-ai/dsh-sdk-app',
      '@deepseek-ai/dsh-sdk-preset',
      '@deepseek-ai/dsh-sdk-minimal',
      '@deepseek-ai/dsh-cua-mcp',
    ]) {
      expect(PROFILE_INBOX_BUNDLES.has(bundle), bundle).toBe(true)
    }
  })
})
