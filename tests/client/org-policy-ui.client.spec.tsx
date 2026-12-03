// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { SponsorMark } from '../../src/client/MarketCardParts.tsx'
import { setOrgPolicy } from '../../src/client/org-policy.ts'
import type { Translate } from '../../src/client/market-data.ts'

const t = ((key: string) => key) as Translate

describe('SponsorMark under organization policy', () => {
  afterEach(() => {
    setOrgPolicy(undefined)
    cleanup()
  })

  it('renders sponsors by default and hides reactively when sponsors: false is applied', () => {
    const { container } = render(<SponsorMark lang="en" t={t} />)
    expect(container.querySelectorAll('a').length).toBeGreaterThan(0)

    act(() => {
      setOrgPolicy({ sponsors: false })
    })
    expect(container.innerHTML).toBe('')

    act(() => {
      setOrgPolicy(undefined)
    })
    expect(container.querySelectorAll('a').length).toBeGreaterThan(0)
  })
})
