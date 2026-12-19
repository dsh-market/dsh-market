// @vitest-environment jsdom
/**
 * Pre-upgrade compatibility dialog (#1451): pick a target DSH, list
 * installed plugins as 支持 / 不支持 / 不确定, and do not start an update
 * from this view.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InstalledHostPreviewDialog } from '../../src/client/InstalledHostPreview.tsx'
import { zh } from '../../src/client/locales.ts'

const t = (key: string) => (zh as Record<string, string>)[key] ?? key

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stubPreview() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/dsh-market/host-versions')) {
      return Response.json({
        current: '0.3.0-rc.3',
        versions: ['0.3.0-rc.4', '0.3.0-rc.3', '0.2.2-rc.5'],
        registryReached: true,
      })
    }
    if (url.includes('/dsh-market/installed-compatibility')) {
      const hostVersion = new URL(url, 'http://localhost').searchParams.get('hostVersion')
      return Response.json({
        currentHostVersion: '0.3.0-rc.3',
        targetHostVersion: hostVersion,
        plugins: {
          'dsh-loop': {
            status: hostVersion === '0.2.2-rc.5' ? 'compatible' : 'incompatible',
            basis: 'manifest',
            requirement: '<0.3.0',
            declarations: [],
            installedVersion: '1.0.0',
            updateChecked: true,
            updateVersion: '1.1.0',
            afterUpdate: { status: 'compatible', basis: 'manifest', requirement: '>=0.3.0', declarations: [] },
            heldUpdate: null,
          },
          'dsh-unknown': {
            status: 'unknown',
            basis: 'undeclared',
            requirement: null,
            declarations: [],
            installedVersion: '0.1.0',
            updateChecked: false,
            updateVersion: null,
            afterUpdate: null,
            heldUpdate: null,
          },
        },
      })
    }
    throw new Error(`unexpected ${url}`)
  }))
}

describe('InstalledHostPreviewDialog (#1451)', () => {
  it('opens history on an earlier build instead of keeping the newer target', async () => {
    stubPreview()
    render(
      <InstalledHostPreviewDialog open onClose={() => {}} t={t} currentHost="0.3.0-rc.3" />,
    )
    await waitFor(() => expect(screen.getByText('dsh-loop')).toBeTruthy())
    fireEvent.click(screen.getByRole('tab', { name: zh.hostPreviewHistory }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '0.2.2-rc.5' }).getAttribute('aria-pressed')).toBe('true')
    })
    const fetched = vi.mocked(fetch).mock.calls.map(call => String(call[0]))
    expect(fetched.some(url => url.includes('hostVersion=0.2.2-rc.5'))).toBe(true)
  })

  it('shows unknown plugins without an extra click, and does not offer update', async () => {
    stubPreview()
    render(
      <InstalledHostPreviewDialog open onClose={() => {}} t={t} currentHost="0.3.0-rc.3" />,
    )
    await waitFor(() => expect(screen.getByText('dsh-unknown')).toBeTruthy())
    expect(screen.queryByRole('button', { name: zh.update })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.updateAll })).toBeNull()
  })

  it('says why the version list failed and what to do next', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 500 })))
    render(
      <InstalledHostPreviewDialog open onClose={() => {}} t={t} currentHost="0.3.0-rc.3" />,
    )
    await waitFor(() => expect(screen.getByText(zh.hostPreviewVersionsFailed)).toBeTruthy())
  })
})
