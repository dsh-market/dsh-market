import { describe, expect, it } from 'vitest'
import { nextBuildVersion } from './web/market-build.ts'

describe('nextBuildVersion', () => {
  it('increments patch for stable and prerelease versions without producing NaN', () => {
    expect(nextBuildVersion('1.88.11', 1)).toBe('1.88.12')
    expect(nextBuildVersion('1.89.0-beta.2', 1)).toBe('1.89.1')
    expect(nextBuildVersion('1.89.0-beta.2', 2)).toBe('1.89.2')
    expect(nextBuildVersion('1.89.0-rc.1+build.3', 1)).toBe('1.89.1')
  })

  it('throws on an unparseable version', () => {
    expect(() => nextBuildVersion('invalid', 1)).toThrow(/unexpected package version/)
  })
})
