// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UpdateNotificationsPanel } from '../../src/client/UpdateNotificationsPanel.tsx'
import { en, zh, ja } from '../../src/client/locales.ts'
import type { UpdateNotificationSnapshot } from '../../src/client/update-notifications.ts'

const t = (key: string): string => (en as Record<string, string>)[key] ?? key
const snapshot = (overrides: Partial<UpdateNotificationSnapshot> = {}): UpdateNotificationSnapshot => ({
  enabled: true, intervalHours: 6, checking: false, checkedAt: 1000, lastSuccessAt: 1000,
  nextCheckAt: 1_801_000, stale: false, error: null, boot: 'boot',
  updates: {}, updateExempt: [], disabled: [], blocked: [], ...overrides,
})
afterEach(() => { cleanup(); sessionStorage.clear() })

describe('shared update review', () => {
  it('names the compatible exact target and reports host-blocked releases without an update action', () => {
    const onUpdate = vi.fn()
    render(<UpdateNotificationsPanel t={t} busy={false} onUpdate={onUpdate}
      onCheck={vi.fn()} onEnabled={vi.fn()} onIntervalHours={vi.fn()}
      snapshot={snapshot({ updates: {
        'dsh-compatible': { kind: 'npm', version: '1.0.0', current: '1.0.0', latest: '1.3.0', updateAvailable: true, compatibleVersion: '1.1.0' },
        'dsh-blocked': { kind: 'npm', version: '1.0.0', current: '1.0.0', latest: '1.3.0', updateAvailable: false,
          hostUpdateBlocked: { version: '1.3.0', requirement: '>=0.2.3-alpha.2', hostVersion: '0.2.2-rc.5' } },
      } })} />)
    fireEvent.click(screen.getByText(en.updateChecksTitle))
    expect(screen.getByText(en.updateChecksFound.replace('{0}', '1'))).toBeTruthy()
    expect(screen.getByText('1.0.0 → 1.1.0')).toBeTruthy()
    expect(screen.getByText('Version 1.3.0 requires DSH >=0.2.3-alpha.2. No compatible update is currently available.')).toBeTruthy()
    const blockedRow = screen.getByText('dsh-blocked').closest('li')!
    expect(within(blockedRow).queryByRole('button', { name: en.update })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.update }))
    expect(onUpdate).toHaveBeenCalledWith('dsh-compatible', '1.1.0')
  })

  it('shows a GitHub update as its repository version, never the commit SHA (#1512)', () => {
    render(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()}
      onCheck={vi.fn()} onEnabled={vi.fn()} onIntervalHours={vi.fn()}
      snapshot={snapshot({ updates: {
        'dsh-ck-mode': { kind: 'github', version: '1.3.0', current: 'a5694c56f081123c9dea04a71265378920654e95', latest: '1.4.0', updateAvailable: true },
      } })} />)
    fireEvent.click(screen.getByText(en.updateChecksTitle))
    expect(screen.getByText('1.3.0 → 1.4.0')).toBeTruthy()
    expect(screen.queryByText(/a5694c56/)).toBeNull()
  })

  it.each([en, zh, ja])('offers all four intervals while automatic checks are off', async locale => {
    const onEnabled = vi.fn()
    const onIntervalHours = vi.fn().mockResolvedValue(undefined)
    render(<UpdateNotificationsPanel t={key => (locale as Record<string, string>)[key] ?? key}
      busy={false} onUpdate={vi.fn()} onCheck={vi.fn()} onEnabled={onEnabled}
      onIntervalHours={onIntervalHours} snapshot={snapshot({ enabled: false })} />)
    fireEvent.click(screen.getByText(locale.updateChecksTitle))
    const select = screen.getByRole('combobox', { name: locale.updateChecksInterval }) as HTMLSelectElement
    expect(select.disabled).toBe(false)
    expect(select.value).toBe('6')
    expect(Array.from(select.options).map(option => [option.value, option.textContent])).toEqual([
      ['6', locale.updateChecksEveryHours.replace('{0}', '6')],
      ['12', locale.updateChecksEveryHours.replace('{0}', '12')],
      ['72', locale.updateChecksEveryDays.replace('{0}', '3')],
      ['168', locale.updateChecksEveryDays.replace('{0}', '7')],
    ])
    expect((screen.getByRole('checkbox', { name: locale.updateChecksAutomatic }) as HTMLInputElement).checked).toBe(false)
    for (const hours of [6, 12, 72, 168]) {
      fireEvent.change(select, { target: { value: String(hours) } })
      await waitFor(() => expect(select.disabled).toBe(false))
      expect(onIntervalHours).toHaveBeenLastCalledWith(hours)
    }
    expect(onEnabled).not.toHaveBeenCalled()
  })

  it('opts into automatic installation separately and explains progress, failure and restart states', async () => {
    const onAutoUpdate = vi.fn().mockResolvedValue(undefined)
    const auto = () => ({ enabled: false, running: false, pendingRestart: false, lastOutcome: null as null | { at: number; name: string; from: string | null; to: string; status: 'installed' | 'restart-required' | 'failed' | 'deferred' | 'stale' }, retryAt: null as null | number })
    const base = ["onCheck", "onEnabled", "onIntervalHours"].map(name => [name, vi.fn()] as const)
    const first = snapshot({ autoUpdate: auto() })
    const { rerender } = render(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()} {...Object.fromEntries(base)} onAutoUpdate={onAutoUpdate} snapshot={first} />)
    fireEvent.click(screen.getByText(en.updateChecksTitle))
    const box = screen.getByRole('checkbox', { name: en.autoUpdateLabel }) as HTMLInputElement
    expect(box.checked).toBe(false)
    fireEvent.click(box)
    await waitFor(() => expect(onAutoUpdate).toHaveBeenCalledWith(true))

    const failed = { ...auto(), enabled: true, lastOutcome: { at: 1, name: 'widget', from: '1.0.0', to: '2.0.0', status: 'failed' as const }, retryAt: 1234567890 }
    rerender(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()} {...Object.fromEntries(base)} onAutoUpdate={onAutoUpdate} snapshot={snapshot({ autoUpdate: failed })} />)
    expect(screen.getByText(en.autoUpdateFailed.replace('{0}', 'widget'))).toBeTruthy()
    expect(screen.getByText(new RegExp(en.autoUpdateRetryAt.split('{0}')[0]!))).toBeTruthy()

    rerender(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()} {...Object.fromEntries(base)} onAutoUpdate={onAutoUpdate} snapshot={snapshot({ autoUpdate: { ...failed, running: true } })} />)
    expect(screen.getByText(en.autoUpdateRunning)).toBeTruthy()

    const restart = { ...auto(), enabled: true, pendingRestart: true, lastOutcome: { at: 1, name: 'widget', from: '1.0.0', to: '2.0.0', status: 'restart-required' as const } }
    rerender(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()} {...Object.fromEntries(base)} onAutoUpdate={onAutoUpdate} snapshot={snapshot({ autoUpdate: restart })} />)
    expect(screen.getByText(en.autoUpdateRestart.replace('{0}', 'widget').replace('{1}', '2.0.0'))).toBeTruthy()
  })

  it('keeps legacy controls and results without showing unsupported interval options', () => {
    render(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()} onCheck={vi.fn()}
      onEnabled={vi.fn()} onIntervalHours={vi.fn()} snapshot={snapshot({ enabled: true, intervalHours: null })} />)
    fireEvent.click(screen.getByText(en.updateChecksTitle))
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByText(en.updateChecksHint)).toBeNull()
    expect(screen.getByText(en.updateChecksLegacyHint)).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: en.updateChecksAutomatic }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText(en.updateChecksNone)).toBeTruthy()
  })

  it('disables controls during a save and retains the saved interval after failure', async () => {
    let rejectSave!: (reason: Error) => void
    const onIntervalHours = vi.fn(() => new Promise((_, reject) => { rejectSave = reject }))
    render(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()} onCheck={vi.fn()}
      onEnabled={vi.fn()} onIntervalHours={onIntervalHours} snapshot={snapshot({ enabled: false, intervalHours: 12 })} />)
    fireEvent.click(screen.getByText(en.updateChecksTitle))
    const select = screen.getByRole('combobox', { name: en.updateChecksInterval }) as HTMLSelectElement
    fireEvent.change(select, { target: { value: '168' } })
    expect(select.disabled).toBe(true)
    expect(select.value).toBe('12')
    expect((screen.getByRole('checkbox', { name: en.updateChecksAutomatic }) as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: en.updateChecksNow }) as HTMLButtonElement).disabled).toBe(true)
    rejectSave(new Error('offline'))
    await screen.findByText(en.updateChecksFailed)
    expect(screen.getByText(en.updateChecksFailedHint)).toBeTruthy()
    expect(select.disabled).toBe(false)
    expect(select.value).toBe('12')
  })

  it('uses the sidebar reminder policy for the summary, including boot-scoped dismissals', () => {
    sessionStorage.setItem('dshm-updates-ignored', JSON.stringify({ boot: 'boot', names: ['dshmarket'] }))
    render(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()}
      onCheck={vi.fn()} onEnabled={vi.fn()} onIntervalHours={vi.fn()} snapshot={snapshot({ updates: {
        dshmarket: { kind: 'npm', current: '1.0.0', version: '1.0.0', latest: '2.0.0', updateAvailable: true },
      } })} />)
    expect(screen.getByText(en.updateChecksNone)).toBeTruthy()
    expect(screen.queryByText('dshmarket')).toBeNull()
  })

  it('includes the market and sends generation updates to the host only', () => {
    const onUpdate = vi.fn()
    const onOpenHost = vi.fn()
    render(<UpdateNotificationsPanel t={t} busy={false} onUpdate={onUpdate} onOpenHost={onOpenHost}
      onCheck={vi.fn()} onEnabled={vi.fn()} onIntervalHours={vi.fn()} snapshot={snapshot({ updates: {
        dshmarket: { kind: 'npm', current: '1.0.0', version: '1.0.0', latest: '1.2.0', eligibleVersion: '1.1.0', updateAvailable: true },
        desktopPlugin: { kind: 'generation', current: '1.0.0', version: '1.0.0', latest: '2.0.0', updateAvailable: false },
      } })} />)
    fireEvent.click(screen.getByText(en.updateChecksTitle))
    expect(onUpdate).not.toHaveBeenCalled()
    expect(screen.getByText('1.0.0 → 1.1.0')).toBeTruthy()
    const desktopRow = screen.getByText('desktopPlugin').closest('li')!
    expect(within(desktopRow).queryByRole('button', { name: en.update })).toBeNull()
    fireEvent.click(within(desktopRow).getByRole('button', { name: en.updateChecksOpenHost }))
    expect(onOpenHost).toHaveBeenCalledWith('desktopPlugin')
    fireEvent.click(screen.getByRole('button', { name: en.update }))
    expect(onUpdate).toHaveBeenCalledWith('dshmarket', null)
  })

  it('keeps known updates during a failed check and never claims everything is current', () => {
    const { rerender } = render(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()}
      onCheck={vi.fn()} onEnabled={vi.fn()} onIntervalHours={vi.fn()} snapshot={snapshot({ stale: true, error: 'offline', updates: {
        plugin: { kind: 'npm', current: '1.0.0', version: '1.0.0', latest: '2.0.0', updateAvailable: true },
      } })} />)
    fireEvent.click(screen.getByText(en.updateChecksTitle))
    expect(screen.getAllByText(en.updateChecksFailed)).toHaveLength(1)
    expect(screen.getByText('plugin')).toBeTruthy()
    expect(screen.queryByText(en.updateChecksNone)).toBeNull()
    rerender(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()}
      onCheck={vi.fn()} onEnabled={vi.fn()} onIntervalHours={vi.fn()} snapshot={snapshot({ checkedAt: null, lastSuccessAt: null })} />)
    expect(screen.getByText(en.updateChecksPending)).toBeTruthy()
    expect(screen.queryByText(en.updateChecksNone)).toBeNull()
  })

  it('reports a changed plugin list instead of a failed check when nothing failed', () => {
    render(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()}
      onCheck={vi.fn()} onEnabled={vi.fn()} onIntervalHours={vi.fn()} snapshot={snapshot({ stale: true, error: null })} />)
    // The monitor raises `stale` without an error when another client changed
    // the inventory; claiming "some information is unavailable" made a healthy
    // install look like a failed check.
    expect(screen.getByText(en.updateChecksChanged)).toBeTruthy()
    expect(screen.getByText(en.updateChecksChangedHint)).toBeTruthy()
    expect(screen.queryByText(en.updateChecksFailed)).toBeNull()
    expect(screen.queryByText(en.updateChecksFailedHint)).toBeNull()
  })

  it('requires an explicit check and reports a failed preference save', async () => {
    const onCheck = vi.fn().mockResolvedValue(undefined)
    const onEnabled = vi.fn().mockRejectedValue(new Error('offline'))
    render(<UpdateNotificationsPanel t={t} busy={false} onUpdate={vi.fn()}
      onCheck={onCheck} onEnabled={onEnabled} onIntervalHours={vi.fn()} snapshot={snapshot()} />)
    fireEvent.click(screen.getByText(en.updateChecksTitle))
    expect(onCheck).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: en.updateChecksNow }))
    await waitFor(() => expect(screen.getByRole('button', { name: en.updateChecksNow }).hasAttribute('disabled')).toBe(false))
    expect(onCheck).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('checkbox', { name: en.updateChecksAutomatic }))
    await screen.findByText(en.updateChecksFailed)
    expect(onEnabled).toHaveBeenCalledWith(false)
    expect((screen.getByRole('checkbox', { name: en.updateChecksAutomatic }) as HTMLInputElement).checked).toBe(true)
  })
})
