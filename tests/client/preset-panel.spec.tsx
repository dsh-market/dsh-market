// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PresetPanel } from '../../src/client/preset-panel.tsx'
import { en } from '../../src/client/locales.ts'

const t = (key: string) => (en as Record<string, string>)[key] ?? key

function json(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('PresetPanel save controls', () => {
  it('renders a name field and saves the current composition', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchMock = vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      if (url === '/dsh-market/presets' && init?.method === 'POST') return Promise.resolve(json({ ok: true }))
      if (url === '/dsh-market/installed') return Promise.resolve(json({ disabled: ['beta'] }))
      return Promise.resolve(json({ presets: [] }))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<PresetPanel t={t} open bundleOrder={['alpha', 'beta']} onRefresh={vi.fn()} />)
    await waitFor(() => expect(screen.getByText(t('presetEmpty'))).toBeTruthy())

    const name = screen.getByPlaceholderText(t('presetName'))
    expect(screen.getByRole('button', { name: t('presetSave') })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: t('presetSave') }))
    expect(await screen.findByText(t('presetNameEmpty'))).toBeTruthy()

    fireEvent.change(name, { target: { value: '科研环境' } })
    fireEvent.click(screen.getByRole('button', { name: t('presetSave') }))

    await waitFor(() => expect(calls.some(call => call.url === '/dsh-market/presets' && call.init?.method === 'POST')).toBe(true))
    const saveCall = calls.find(call => call.url === '/dsh-market/presets' && call.init?.method === 'POST')
    expect(JSON.parse(String(saveCall?.init?.body))).toEqual({
      action: 'save',
      name: '科研环境',
      bundleOrder: ['alpha', 'beta'],
      disabled: ['beta'],
    })
    await waitFor(() => expect(screen.getByText(t('presetSaved'))).toBeTruthy())
  })
})
