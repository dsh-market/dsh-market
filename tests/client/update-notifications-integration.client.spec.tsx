// @vitest-environment jsdom
/** Real page consumers must retire offers when the host invalidates its source context. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MarketSection, resetHostCompatibilityCache, resetThemePreviewCache } from '../../src/client/MarketSection.tsx'
import { SettingsCard } from '../../src/client/SettingsCard.tsx'
import { en, ja, zh } from '../../src/client/locales.ts'
import { resetGithubRouting, resetScreenshotsCache } from '../../src/client/market-data.ts'
import { updateNotifications } from '../../src/client/update-notifications.ts'
import type { UpdateNotificationSnapshot } from '../../src/update-notifications.ts'

const t = (key: string): string => (en as Record<string, string>)[key] ?? key
const localeSnapshot = { active: 'en' }
const props = {
  t,
  locale: { subscribe: () => () => {}, getSnapshot: () => localeSnapshot },
  theme: { setTheme: () => {} },
  themeStore: { subscribe: () => () => {}, getSnapshot: () => null },
}
let current: UpdateNotificationSnapshot
let stop: (() => void) | undefined

function fakeStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() { return values.size },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => [...values.keys()][index] ?? null,
    removeItem: key => { values.delete(key) },
    setItem: (key, value) => { values.set(key, String(value)) },
  }
}

beforeEach(async () => {
  vi.stubGlobal('localStorage', fakeStorage())
  sessionStorage.clear()
  resetGithubRouting()
  resetScreenshotsCache()
  resetThemePreviewCache()
  resetHostCompatibilityCache()
  current = {
    enabled: true, intervalHours: 6, checking: false, checkedAt: 100, lastSuccessAt: 100,
    nextCheckAt: 200, stale: false, error: null, boot: 'boot-1',
    updateExempt: [], disabled: [], blocked: [],
    updates: {
      dshmarket: { kind: 'npm', current: '1.0.0', latest: '1.1.0', eligibleVersion: '1.1.0', updateAvailable: true },
      'dsh-loop': { kind: 'npm', current: '1.0.0', latest: '1.2.0', eligibleVersion: '1.2.0', updateAvailable: true },
    },
  }
  vi.stubGlobal('fetch', vi.fn((input: unknown) => {
    const path = String(input).split('?')[0]
    const body = path === '/dsh-market/update-notifications' ? current
      : path === '/dsh-market/updates' ? { updates: current.updates }
      : path === '/dsh-market/status' ? {
        version: '1.0.0', boot: 'boot-1', active: false, pnpm: true, restart: true,
        selfManaged: true, channel: 'stable', channels: ['stable', 'beta'],
        region: 'global', regions: ['global', 'china'], installed: {},
      }
      : path === '/dsh-market/installed' ? {
        profile: 'web', installed: { 'dsh-loop': '^1.0.0' }, live: [], disabled: [],
        groups: {}, groupOrder: [], favorites: [], blocked: [], updateExempt: [],
      }
      : path === '/dsh-market/registry' ? {
        source: 'live', hostVersion: '0.2.1-rc.3',
        registry: { updated: '', count: 1, categories: { tools: { en: 'Tools' } }, plugins: [{
          name: 'dsh-loop', owner: 'alice', url: 'https://github.com/alice/dsh-loop',
          category: 'tools', npm: 'dsh-loop', stars: 1, added: '2026-08-01',
          description: { en: 'Loop task runner' }, install: '',
        }] },
      }
      : path === '/dsh-market/discovery-compatibility' ? { hostVersion: '0.2.1-rc.3', plugins: {} }
      : { ok: true }
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
  }))
  stop = updateNotifications.start()
  await updateNotifications.refresh()
})

afterEach(() => {
  cleanup()
  stop?.()
  stop = undefined
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

async function invalidateCheckedSource(): Promise<void> {
  current = { ...current, checkedAt: null, lastSuccessAt: null, stale: true, updates: {} }
  await act(async () => { await updateNotifications.refreshAfterChange() })
  expect(updateNotifications.getSnapshot()).toMatchObject({ loaded: true, checkedAt: null, updates: {} })
}

describe('update notification page integration', () => {
  it('clears the mounted settings offer when the checked source is invalidated', async () => {
    render(<SettingsCard t={t} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    await screen.findByRole('button', { name: en.setSelfUpdate })
    await act(async () => { await updateNotifications.refreshAfterChange() })
    expect(screen.getByText(/1\.1\.0/)).toBeTruthy()

    await invalidateCheckedSource()
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: en.setSelfUpdate })).toBeNull()
      expect(screen.queryByText(/1\.1\.0/)).toBeNull()
    })
    expect(screen.getByText(en.updateChecksChanged)).toBeTruthy()
    expect(screen.queryByText(en.setSelfUpToDate)).toBeNull()
  })

  it.each([en, zh, ja])('directs a changed inventory to $updateChecksNow and distinguishes a failed check (#1240)', async (copy) => {
    const own = { kind: 'npm', current: '1.0.0', latest: null, updateAvailable: false } as const
    current = { ...current, enabled: false, nextCheckAt: null, updates: { ...current.updates, dshmarket: own } }
    await updateNotifications.refreshAfterChange()
    render(<SettingsCard t={key => (copy as Record<string, string>)[key] ?? key} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    await screen.findByText(copy.setSelfUpToDate)

    // Another client installed a plugin. The market's cached row survives,
    // but the shared check no longer covers the current plugin list.
    current = { ...current, stale: true }
    await act(async () => { await updateNotifications.refreshAfterChange() })
    expect(screen.getByText(copy.updateChecksChanged)).toBeTruthy()
    const labels = [copy.nav, copy.tabInstalled, copy.updateChecksTitle, copy.updateChecksNow]
    expect(screen.getByText(text => labels.every(label => text.includes(label)))).toBeTruthy()
    expect(screen.queryByText(copy.updateChecksFailed)).toBeNull()
    expect(screen.queryByText(copy.setSelfUpToDate)).toBeNull()

    current = { ...current, error: 'Check incomplete' }
    await act(async () => { await updateNotifications.refreshAfterChange() })
    expect(screen.getByText(copy.updateChecksFailed)).toBeTruthy()
    expect(screen.getByText(copy.updateChecksFailedHint)).toBeTruthy()
    expect(screen.queryByText(copy.updateChecksChanged)).toBeNull()
    expect(screen.queryByText(copy.setSelfUpToDate)).toBeNull()

    current = { ...current, stale: false, error: null, checkedAt: 102, lastSuccessAt: 102 }
    await act(async () => { await updateNotifications.refreshAfterChange() })
    expect(screen.getByText(copy.setSelfUpToDate)).toBeTruthy()
    expect(vi.mocked(fetch).mock.calls.some(([url, init]) =>
      String(url) === '/dsh-market/update-notifications' && init?.method === 'POST')).toBe(false)
  })

  it('clears the mounted market offer when the checked source is invalidated', async () => {
    render(<MarketSection {...props} />)
    fireEvent.click(await screen.findByRole('button', { name: /Installed/ }))
    await screen.findByRole('button', { name: 'Update v1.2.0' })
    await act(async () => { await updateNotifications.refreshAfterChange() })

    await invalidateCheckedSource()
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Update v1.2.0' })).toBeNull()
      expect(screen.queryByRole('button', { name: en.updateAll })).toBeNull()
    })
    expect(screen.getAllByText('dsh-loop').length).toBeGreaterThan(0)
  })

  it('keeps successful background results when another package check failed', async () => {
    render(<MarketSection {...props} />)
    fireEvent.click(await screen.findByRole('button', { name: /Installed/ }))
    await screen.findByRole('button', { name: 'Update v1.2.0' })
    await act(async () => { await updateNotifications.refreshAfterChange() })
    const checkCount = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).split('?')[0] === '/dsh-market/updates').length

    current = { ...current, checkedAt: 101, stale: true, error: 'One package is unavailable', updates: {
      dshmarket: { ...current.updates.dshmarket!, checkFailed: true, checkError: 'unavailable' },
      'dsh-loop': { ...current.updates['dsh-loop']!, latest: '1.3.0', eligibleVersion: '1.3.0' },
    } }
    await act(async () => { await updateNotifications.refreshAfterChange() })
    await screen.findByRole('button', { name: 'Update v1.3.0' })
    // One row that cannot be checked is not a failed check (#1227): no header banner.
    expect(screen.queryByText(en.updateCheckFailed)).toBeNull()
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).split('?')[0] === '/dsh-market/updates')).toHaveLength(checkCount)
  })

  it('does not start an update check when opening the Installed tab with automatic checks off (#1441)', async () => {
    current = { ...current, enabled: false, nextCheckAt: null }
    await updateNotifications.refreshAfterChange()
    const updateReads = () => vi.mocked(fetch).mock.calls
      .map(([url]) => String(url))
      .filter(url => url.split('?')[0] === '/dsh-market/updates')
    const installedReads = () => vi.mocked(fetch).mock.calls
      .filter(([url]) => String(url) === '/dsh-market/installed')
      .length
    render(<MarketSection {...props} />)
    await waitFor(() => { expect(updateReads().length).toBeGreaterThan(0) })
    const before = updateReads()
    const installedBefore = installedReads()
    fireEvent.click(await screen.findByRole('button', { name: /Installed/ }))
    await waitFor(() => { expect(installedReads()).toBeGreaterThan(installedBefore) })
    await screen.findByRole('button', { name: 'Update v1.2.0' })
    expect(updateReads()).toEqual(before)
    expect(before.some(url => url.includes('force=1'))).toBe(false)
  })

  it('rereads the local Installed list while an update check is still running (#1441)', async () => {
    current = { ...current, enabled: false, nextCheckAt: null }
    await updateNotifications.refreshAfterChange()
    const original = vi.mocked(fetch).getMockImplementation()!
    let finishUpdates!: (response: Response) => void
    const updates = new Promise<Response>(resolve => { finishUpdates = resolve })
    let finishLocal!: (response: Response) => void
    const local = new Promise<Response>(resolve => { finishLocal = resolve })
    let updateReads = 0
    let installedReads = 0
    let holdLocal = false
    const olderInstalled: Array<{ promise: Promise<Response>; resolve: (response: Response) => void }> = []
    const holdInstalled = () => {
      let resolve!: (response: Response) => void
      const promise = new Promise<Response>(done => { resolve = done })
      return { promise, resolve }
    }
    vi.mocked(fetch).mockImplementation((input, options) => {
      const path = String(input)
      if (path === '/dsh-market/updates') { updateReads += 1; return updates }
      if (path === '/dsh-market/installed') {
        installedReads += 1
        if (holdLocal) return local
        const pending = holdInstalled()
        olderInstalled.push(pending)
        return pending.promise
      }
      return original(input, options)
    })
    render(<MarketSection {...props} />)
    await waitFor(() => { expect(updateReads).toBe(1) })
    await waitFor(() => { expect(installedReads).toBeGreaterThan(0) })
    holdLocal = true
    const before = installedReads
    fireEvent.click(await screen.findByRole('button', { name: /Installed/ }))
    await waitFor(() => { expect(installedReads).toBeGreaterThan(before) })
    await act(async () => {
      finishLocal(new Response(JSON.stringify({ installed: { 'dsh-loop': '^1.0.0', 'dsh-local-only': '^2.0.0' } })))
    })
    await screen.findByText('dsh-local-only')
    expect(updateReads).toBe(1)
    // The check's older inventory read settles last. It still supplies the
    // paired update result, but must not replace the newer local list.
    await act(async () => {
      for (const pending of olderInstalled) {
        pending.resolve(new Response(JSON.stringify({ installed: { 'dsh-loop': '^1.0.0' } })))
      }
    })
    expect(screen.getByText('dsh-local-only')).toBeTruthy()
    await act(async () => {
      finishUpdates(new Response(JSON.stringify({ updates: current.updates })))
      await Promise.resolve()
    })
    await screen.findByRole('button', { name: 'Update v1.2.0' })
  })

  it.each([{ readFails: false, surfaces: 1 }, { readFails: true, surfaces: 1 }, { readFails: false, surfaces: 2 }, { readFails: true, surfaces: 2 }])('does not replay a notification sampled during a newer manual check ($surfaces surfaces, trailing read fails: $readFails)', async ({ readFails, surfaces }) => {
    const original = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation((input, options) => {
      const path = String(input)
      return path === '/dsh-market/updates' || path === '/dsh-market/update-notifications'
        ? Promise.resolve(new Response('', { status: 503 }))
        : original(input, options)
    })
    render(<><MarketSection {...props} />{surfaces === 2 && <MarketSection {...props} />}</>)
    fireEvent.click((await screen.findAllByRole('button', { name: /Installed/ }))[0]!)
    const retry = (await screen.findAllByRole('button', { name: en.updateCheckRetry }))[0]!
    await act(async () => { await updateNotifications.refreshAfterChange() })
    const old = current
    const fresh = { ...current, checkedAt: 102, updates: {
      ...current.updates,
      'dsh-loop': { ...current.updates['dsh-loop']!, latest: '1.4.0', eligibleVersion: '1.4.0' },
    } }
    const deferred = () => {
      let resolve!: (response: Response) => void
      const promise = new Promise<Response>(done => { resolve = done })
      return { promise, resolve }
    }
    const manual = deferred()
    const oldRead = deferred()
    const freshRead = deferred()
    let notificationReads = 0
    let manualStarted = false
    vi.mocked(fetch).mockImplementation((input, options) => {
      const path = String(input)
      if (path === '/dsh-market/updates?force=1') { manualStarted = true; return manual.promise }
      if (path === '/dsh-market/update-notifications') {
        notificationReads += 1
        if (notificationReads === 1) return oldRead.promise
        if (notificationReads === 2) return freshRead.promise
        return Promise.resolve(new Response(JSON.stringify({ ...fresh, checkedAt: 103, updates: {
          ...fresh.updates, 'dsh-loop': { ...fresh.updates['dsh-loop'], latest: '1.5.0', eligibleVersion: '1.5.0' },
        } })))
      }
      return original(input, options)
    })
    fireEvent.click(retry)
    await waitFor(() => { expect(manualStarted).toBe(true) })
    const polling = updateNotifications.refresh()
    await act(async () => { manual.resolve(new Response(JSON.stringify({ updates: fresh.updates }))); await Promise.resolve() })
    await screen.findByRole('button', { name: 'Update v1.4.0' })
    await act(async () => { oldRead.resolve(new Response(JSON.stringify(old))); await polling })
    await waitFor(() => { expect(notificationReads).toBeGreaterThan(1) })
    expect(screen.queryByRole('button', { name: 'Update v1.2.0' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Update v1.4.0' })).toBeTruthy()
    await act(async () => {
      freshRead.resolve(readFails ? new Response('', { status: 503 }) : new Response(JSON.stringify(fresh)))
      await Promise.resolve()
    })
    await waitFor(() => {
      if (readFails) expect(updateNotifications.getSnapshot().error).toContain('503')
      else expect(updateNotifications.getSnapshot().checkedAt).toBe(102)
    })
    expect(screen.queryByRole('button', { name: 'Update v1.2.0' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Update v1.4.0' })).toBeTruthy()
    await act(async () => { await updateNotifications.refreshAfterChange() })
    await screen.findByRole('button', { name: 'Update v1.5.0' })
  })

})
