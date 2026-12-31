// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  createHostPluginChanges,
  useHostBusyBundles,
  type HostPluginChanges,
  type HostPluginChangesStore,
} from '../../src/client/host-plugin-changes.ts'
import {
  createHostDirectoryPicker,
  useDirectoryPickerAvailable,
  type HostDirectoryPicker,
} from '../../src/client/host-directory-picker.ts'
import { MarketActionCardBody, MARKET_INSTALL_ACTION } from '../../src/client/ActionCardBody.tsx'

const t = (key: string): string => key

afterEach(() => {
  cleanup()
})

describe('host pluginChanges sync (dsh 0.2.3)', () => {
  function BusyProbe({
    store,
    names,
    onSettled,
  }: {
    store: HostPluginChangesStore | undefined
    names: readonly string[]
    onSettled: (pkg: string) => void
  }) {
    const busy = useHostBusyBundles(store, names, onSettled)
    return h('div', { 'data-testid': 'busy' }, [...busy].sort().join(','))
  }

  it('tracks busy bundles and fires onSettled when transitioning true -> false', () => {
    const store = createHostPluginChanges()
    const listeners = new Map<string, Set<() => void>>()
    const state = new Map<string, boolean>([['pkg-a', false], ['pkg-b', true]])
    const service: HostPluginChanges = {
      bundle: (name) => ({
        getSnapshot: () => state.get(name) === true,
        subscribe: (fn) => {
          let set = listeners.get(name)
          if (set === undefined) {
            set = new Set()
            listeners.set(name, set)
          }
          set.add(fn)
          return () => { set!.delete(fn) }
        },
      }),
    }
    const setBusy = (name: string, next: boolean) => {
      state.set(name, next)
      for (const fn of [...(listeners.get(name) ?? [])]) fn()
    }

    const settled = vi.fn()
    render(h(BusyProbe, { store, names: ['pkg-a', 'pkg-b'], onSettled: settled }))
    // Before host attaches pluginChanges (older hosts), nothing is busy.
    expect(screen.getByTestId('busy').textContent).toBe('')

    act(() => { store.attach(service) })
    expect(screen.getByTestId('busy').textContent).toBe('pkg-b')

    act(() => { setBusy('pkg-a', true) })
    expect(screen.getByTestId('busy').textContent).toBe('pkg-a,pkg-b')

    act(() => { setBusy('pkg-b', false) })
    expect(screen.getByTestId('busy').textContent).toBe('pkg-a')
    expect(settled).toHaveBeenCalledWith('pkg-b')
  })
})

describe('host directory.browser slot factory adapter (dsh 0.2.3)', () => {
  function PickerProbe({ picker }: { picker: HostDirectoryPicker | undefined }) {
    const available = useDirectoryPickerAvailable(picker)
    return h('div', { 'data-testid': 'avail' }, available ? 'yes' : 'no')
  }

  it('returns undefined when renderFactorySlot is absent (older hosts)', () => {
    expect(createHostDirectoryPicker(undefined, undefined)).toBeUndefined()
  })

  it('tracks directory.browser factory availability reactively and delegates render', () => {
    let registered = false
    const listeners = new Set<() => void>()
    const slots = {
      factoryOf: (name: string) => (name === 'directory.browser' && registered ? () => null : undefined),
      subscribeFactory: (_name: string, fn: () => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
    }
    const renderFactorySlot = vi.fn(() => h('div', { 'data-testid': 'picker-ui' }, 'picker'))
    const picker = createHostDirectoryPicker(slots, renderFactorySlot)
    expect(picker).toBeDefined()

    render(h(PickerProbe, { picker }))
    expect(screen.getByTestId('avail').textContent).toBe('no')

    act(() => {
      registered = true
      for (const fn of [...listeners]) fn()
    })
    expect(screen.getByTestId('avail').textContent).toBe('yes')

    picker!.render({ open: true, busy: false, onPicked: () => {}, onCancel: () => {}, onError: () => {} })
    expect(renderFactorySlot).toHaveBeenCalledWith(
      'directory.browser',
      expect.objectContaining({ open: true, busy: false }),
      { fallback: null },
    )
  })
})

describe('MarketActionCardBody (dsh-client-ui-action-cards)', () => {
  const baseProposal = {
    cardId: 'card-1',
    turn: 1,
    action: MARKET_INSTALL_ACTION,
    title: 'Awesome Tool',
    brief: 'Speeds up your workflow',
    details: { name: '@acme/awesome-tool', reason: 'Matches your ask' },
  }

  it('renders package details and triggers install / dismiss verbs', async () => {
    const actFn = vi.fn(async () => ({ status: 'accepted' as const }))
    render(h(MarketActionCardBody, {
      proposal: baseProposal,
      decision: undefined,
      sessionId: 'sess-1',
      summary: h('div', null, 'Host summary'),
      fallback: h('div', null, 'Fallback'),
      act: actFn,
      t,
    }))

    expect(screen.getByText('Host summary')).toBeTruthy()
    expect(screen.getByText('@acme/awesome-tool')).toBeTruthy()
    expect(screen.getByText('Matches your ask')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'actionCardInstall' }))
    })
    expect(actFn).toHaveBeenCalledWith('install')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'actionCardDismiss' }))
    })
    expect(actFn).toHaveBeenCalledWith('dismiss')
  })

  it('keeps the card content inset from the host frame like the frame fallback body', () => {
    const source = readFileSync(resolve(__dirname, '../../src/client/Market.module.css'), 'utf8')
    const bodyRule = source.match(/\.actionCardBody\s*\{([^}]*)\}/)?.[1] ?? ''

    expect(bodyRule).toMatch(/(?:^|;)\s*padding\s*:\s*12px 20px 20px\s*(?:;|$)/)
  })

  it('shows restart-required status when decision is installed with restartRequired', () => {
    render(h(MarketActionCardBody, {
      proposal: baseProposal,
      decision: {
        cardId: 'card-1',
        action: MARKET_INSTALL_ACTION,
        phase: 'installed',
        data: { name: '@acme/awesome-tool', restartRequired: true },
      },
      sessionId: 'sess-1',
      summary: h('div', null, 'Host summary'),
      fallback: h('div', null, 'Fallback'),
      act: vi.fn(async () => ({ status: 'accepted' as const })),
      t,
    }))
    expect(screen.getByText('actionCardRestartRequired')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'actionCardInstall' })).toBeNull()
  })

  it('renders fallback when proposal details are missing a valid name', () => {
    render(h(MarketActionCardBody, {
      proposal: { ...baseProposal, details: {} },
      decision: undefined,
      sessionId: 'sess-1',
      summary: h('div', null, 'Host summary'),
      fallback: h('div', null, 'Fallback card'),
      act: vi.fn(async () => ({ status: 'accepted' as const })),
      t,
    }))
    expect(screen.getByText('Fallback card')).toBeTruthy()
  })
})
