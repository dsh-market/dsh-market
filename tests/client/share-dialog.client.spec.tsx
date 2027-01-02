// @vitest-environment jsdom
/**
 * The share dialog: only installed public plugins can be sent; codes are
 * resolved by the market before anything can be installed; a batch stops at
 * the first plugin that needs the user and leaves the rest for later.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ShareDialog } from '../../src/client/ShareDialog.tsx'
import { en } from '../../src/client/locales.ts'
import type { RegistryPlugin } from '../../src/client/market-data.ts'
import type { InstallOutcome } from '../../src/client/market-install.ts'

const t = (key: string) => en[key as keyof typeof en] ?? key

function plugin(name: string, id: string, extra: Partial<RegistryPlugin> = {}): RegistryPlugin {
  return {
    name, owner: 'acme', url: `https://github.com/acme/${id}`, npm: id, category: 'workflow',
    description: {}, install: '', added: '2026-11-13', ...extra,
  }
}

const alpha = plugin('Alpha', 'alpha')
const beta = plugin('Beta', 'beta')
const hidden = plugin('Gamma', 'gamma', { source: { id: 'private', label: 'Private catalog' } })

function open(options: { plugins?: RegistryPlugin[]; installed?: Record<string, string>; doInstall?: (p: RegistryPlugin) => Promise<InstallOutcome> } = {}) {
  const doInstall = vi.fn(options.doInstall ?? (async () => 'done' as const))
  render(
    <ShareDialog
      open
      onClose={() => {}}
      plugins={options.plugins ?? [alpha, beta, hidden]}
      installed={options.installed ?? {}}
      repoIdentities={{}}
      repoHints={{}}
      busy={false}
      doInstall={doInstall}
      t={t}
    />,
  )
  return { doInstall }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ShareDialog', () => {
  it('offers only installed public plugins and sends their catalog URLs', async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, code: 'DSHM1:ABC' }))
    vi.stubGlobal('fetch', fetchMock)
    open({ installed: { alpha: '1.0.0', beta: '1.0.0', gamma: '1.0.0' } })

    expect(screen.getByRole('checkbox', { name: 'Alpha' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'Beta' })).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: 'Gamma' })).toBeNull()
    expect((screen.getByRole('checkbox', { name: 'Alpha' }) as HTMLInputElement).checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: en.shareGenerate }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toContain('/dsh-market/share')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ action: 'create', urls: [alpha.url, beta.url] })
    await waitFor(() => expect((screen.getByLabelText(en.shareCodeLabel) as HTMLTextAreaElement).value).toBe('DSHM1:ABC'))
  })

  it('caps the initial selection and select-all at 32 and shows the selected count', async () => {
    const many = Array.from({ length: 33 }, (_, index) => plugin(`Plugin ${String(index).padStart(2, '0')}`, `plugin-${index}`))
    const installed = Object.fromEntries(many.map(item => [item.name, '1.0.0']))
    const fetchMock = vi.fn(async () => Response.json({ ok: true, code: 'DSHM1:CAPPED' }))
    vi.stubGlobal('fetch', fetchMock)
    open({ plugins: many, installed })

    const [selectAll, ...items] = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(items).toHaveLength(33)
    expect(selectAll.checked).toBe(true)
    expect(items.filter(item => item.checked)).toHaveLength(32)
    expect(screen.getByText(en.shareSelected.replace('{0}', '32').replace('{1}', '32'))).toBeTruthy()

    fireEvent.click(selectAll)
    expect(items.filter(item => item.checked)).toHaveLength(0)
    expect(screen.getByText(en.shareSelected.replace('{0}', '0').replace('{1}', '32'))).toBeTruthy()

    fireEvent.click(selectAll)
    expect(items.filter(item => item.checked)).toHaveLength(32)
    expect(screen.getByText(en.shareErrTooMany)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.shareGenerate }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect((JSON.parse(String(init.body)) as { urls: string[] }).urls).toHaveLength(32)
  })

  it('resolves a pasted code, skips what is already here, and installs the rest', async () => {
    const fetchMock = vi.fn(async () => Response.json({
      ok: true, plugins: [alpha, beta], total: 3, missing: 1,
    }))
    vi.stubGlobal('fetch', fetchMock)
    const { doInstall } = open({ installed: { alpha: '1.0.0' } })

    fireEvent.click(screen.getByRole('tab', { name: en.shareReceiveTab }))
    fireEvent.change(screen.getByLabelText(en.shareCodeLabel), { target: { value: 'DSHM1:FROMFRIEND' } })
    fireEvent.click(screen.getByRole('button', { name: en.shareResolve }))

    await waitFor(() => expect(screen.getByText(en.shareMissing.replace('{0}', '1'))).toBeTruthy())
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ action: 'resolve', code: 'DSHM1:FROMFRIEND' })
    expect(screen.getAllByText(en.shareAlreadyInstalled)).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: en.shareInstallAll.replace('{0}', '1') }))
    await waitFor(() => expect(doInstall).toHaveBeenCalledWith(beta))
    await waitFor(() => expect(screen.getByText(en.shareInstallDone.replace('{0}', '1'))).toBeTruthy())
    expect(screen.getAllByText(en.shareAlreadyInstalled)).toHaveLength(2)
    expect(screen.queryByRole('button', { name: en.shareInstallAll.replace('{0}', '1') })).toBeNull()
  })

  it('stops a batch when the market queues a plugin instead of treating it as installed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ok: true, plugins: [alpha, beta], total: 2, missing: 0,
    })))
    const { doInstall } = open({ doInstall: async () => 'queued' })

    fireEvent.click(screen.getByRole('tab', { name: en.shareReceiveTab }))
    fireEvent.change(screen.getByLabelText(en.shareCodeLabel), { target: { value: 'DSHM1:QUEUED' } })
    fireEvent.click(screen.getByRole('button', { name: en.shareResolve }))
    await waitFor(() => expect(screen.getByRole('button', { name: en.shareInstallAll.replace('{0}', '2') })).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: en.shareInstallAll.replace('{0}', '2') }))
    const queued = en.shareInstallQueued.replace('{0}', 'Alpha').replace('{1}', '1')
    await waitFor(() => expect(screen.getByText(queued)).toBeTruthy())
    expect(doInstall).toHaveBeenCalledTimes(1)
    expect(screen.queryAllByText(en.shareAlreadyInstalled)).toHaveLength(0)
    // The stopped plugin is still uninstalled, so the remaining work stays available.
    expect(screen.getByRole('button', { name: en.shareInstallAll.replace('{0}', '2') })).toBeTruthy()
  })

  it('stops a two-plugin batch after the first plugin needs a refresh and counts it as installed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ok: true, plugins: [alpha, beta], total: 2, missing: 0,
    })))
    const { doInstall } = open({ doInstall: async () => 'refresh' })

    fireEvent.click(screen.getByRole('tab', { name: en.shareReceiveTab }))
    fireEvent.change(screen.getByLabelText(en.shareCodeLabel), { target: { value: 'DSHM1:NEEDSREFRESH' } })
    fireEvent.click(screen.getByRole('button', { name: en.shareResolve }))
    fireEvent.click(await screen.findByRole('button', { name: en.shareInstallAll.replace('{0}', '2') }))

    await waitFor(() => expect(screen.getByText(
      en.shareInstallRefresh.replace('{0}', 'Alpha').replace('{1}', '1'),
    )).toBeTruthy())
    expect(doInstall).toHaveBeenCalledTimes(1)
    expect(doInstall).toHaveBeenCalledWith(alpha)
    expect(screen.getAllByText(en.shareAlreadyInstalled)).toHaveLength(1)
    expect(screen.queryByText(en.shareInstallStopped.replace('{0}', 'Alpha').replace('{1}', '1'))).toBeNull()
  })

  it('explains a damaged code and keeps the paste box so it can be retried', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false, code: 'share-damaged' }, { status: 400 })))
    open()

    fireEvent.click(screen.getByRole('tab', { name: en.shareReceiveTab }))
    const input = screen.getByLabelText(en.shareCodeLabel) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'DSHM1:BROKEN' } })
    fireEvent.click(screen.getByRole('button', { name: en.shareResolve }))

    await waitFor(() => expect(screen.getByText(`${en.shareErrDamaged}${en.shareErrNext}`)).toBeTruthy())
    expect(input.disabled).toBe(false)
    expect(input.value).toBe('DSHM1:BROKEN')
  })
})
