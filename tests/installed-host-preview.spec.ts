import { describe, expect, it } from 'vitest'
import { deriveHostCompatibility, type NpmManifestFacts } from '../src/discovery-compatibility.ts'

const hostPackages = new Set(['@deepseek-ai/dsh', '@deepseek-ai/dsh-tools'])

function facts(enginesDsh: string | null): NpmManifestFacts {
  return {
    version: '1.0.0',
    enginesDsh,
    peerDependencies: {},
    dependencies: {},
  }
}

describe('installed host preview arithmetic (#1451)', () => {
  it('marks a plugin incompatible against a higher host than its range allows', () => {
    const againstCurrent = deriveHostCompatibility(facts('>=0.2.0 <0.3.0-0'), '0.2.2-rc.5', hostPackages)
    const againstNext = deriveHostCompatibility(facts('>=0.2.0 <0.3.0-0'), '0.3.0-rc.4', hostPackages)
    expect(againstCurrent.status).toBe('compatible')
    expect(againstNext.status).toBe('incompatible')
  })

  it('keeps undeclared plugins unknown instead of treating them as supported', () => {
    const verdict = deriveHostCompatibility(facts(null), '0.3.0-rc.4', hostPackages)
    expect(verdict).toMatchObject({ status: 'unknown', basis: 'undeclared' })
  })

  it('keeps a missing manifest unavailable', () => {
    const verdict = deriveHostCompatibility(null, '0.3.0-rc.4', hostPackages)
    expect(verdict).toMatchObject({ status: 'unknown', basis: 'unavailable' })
  })
})
