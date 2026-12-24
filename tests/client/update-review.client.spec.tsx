// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { UpdateReview } from '../../src/client/UpdateReview.tsx'
import type { ResolvedNotes } from '../../src/client/MarketNotes.tsx'

const opener = vi.hoisted(() => ({ openModelSettings: vi.fn() }))
vi.mock('../../src/client/model-settings.ts', () => ({ openModelSettings: opener.openModelSettings }))

const t = (key: string) => key
const base = { name: 'example-plugin', current: '1.0.0', target: '2.0.0', lang: 'zh' as const, t }
const releaseNotes = (body: string): ResolvedNotes => ({
  kind: 'release',
  release: { tag: 'v2.0.0', name: 'Version 2', publishedAt: null, url: null, body },
})
const NOTES = releaseNotes('Config key renamed. New network access is listed.')
const review = (overrides: Record<string, unknown> = {}) => ({
  verdict: 'attention',
  summary: 'One change needs a look before updating.',
  points: [
    { category: 'breaking', importance: 'high', text: 'The config key was renamed.', quote: 'Config key renamed' },
    { category: 'security', importance: 'medium', text: 'New network access is listed.' },
  ],
  ...overrides,
})
const success = (overrides: Record<string, unknown> = {}, replyTarget = '2.0.0') => new Response(JSON.stringify({
  review: review(overrides), ...base, current: base.current, target: replyTarget, cached: false,
}), { status: 200, headers: { 'content-type': 'application/json' } })
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}
const renderReview = (extra: Partial<Parameters<typeof UpdateReview>[0]> = {}) => render(
  <UpdateReview notes={NOTES} {...base} {...extra} />)

beforeEach(() => {
  localStorage.clear()
  opener.openModelSettings.mockReset()
  opener.openModelSettings.mockResolvedValue(true)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks() })

it('shows an entry but never calls the model just from opening the notes', () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  renderReview()
  expect(screen.getByRole('button', { name: 'updateReviewAction' })).toBeTruthy()
  expect(screen.getByText('updateReviewIntro')).toBeTruthy()
  expect(fetch).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
})

it('offers no entry for metadata-only, empty, withheld, or incomplete-version notes', () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const empty: ResolvedNotes[] = [
    { kind: 'none' },
    { kind: 'npm', npmTimes: [{ version: '2.0.0', date: '2026-01-01' }] },
    { kind: 'source', sourceUrl: null, reason: 'missing' },
    releaseNotes(''),
    { kind: 'release', release: { tag: 'v3.0.0', name: null, publishedAt: null, url: null, body: 'Not in the offered range' }, beyondTarget: '3.0.0' },
  ]
  for (const notes of empty) {
    const view = render(<UpdateReview notes={notes} {...base} t={t} />)
    expect(view.container.textContent).toBe('')
    view.unmount()
  }
  const noCurrent = renderReview({ current: null })
  expect(noCurrent.container.textContent).toBe('')
  const noTarget = renderReview({ target: null })
  expect(noTarget.container.textContent).toBe('')
  expect(fetch).not.toHaveBeenCalled()
})

it('does not offer the model for notes over the server limit; explains instead of silently trimming', () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  renderReview({ notes: releaseNotes('x'.repeat(12_001)) })
  expect(screen.getByText('updateReviewErrNotesTooLong')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'updateReviewAction' })).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})

it('posts only name and language on click, shows loading, then renders the reply strictly as text', async () => {
  const pending = deferred<Response>()
  const fetch = vi.fn(() => pending.promise)
  vi.stubGlobal('fetch', fetch)
  const view = renderReview()
  const html = '<img src=x onerror="boom">'
  fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
  expect(screen.getByText('updateReviewLoading')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'updateReviewAction' })).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(1)
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
  expect(String(url)).toContain('/dsh-market/update-review')
  expect(init.method).toBe('POST')
  expect(init.headers).toMatchObject({ 'content-type': 'application/json' })
  expect(JSON.parse(String(init.body))).toEqual({ name: 'example-plugin', lang: 'zh' })
  await act(async () => { pending.resolve(success({ summary: html })) })
  expect(screen.getByText(html)).toBeTruthy()
  expect(view.container.querySelector('img')).toBeNull()
  expect(screen.getByText('updateReviewVerdictAttention')).toBeTruthy()
  expect(screen.getByText('updateReviewCategoryBreaking')).toBeTruthy()
  expect(screen.getByText('updateReviewImportanceHigh')).toBeTruthy()
  expect(screen.getByText('The config key was renamed.')).toBeTruthy()
  expect(screen.getByText('updateReviewQuoteLabel')).toBeTruthy()
  expect(screen.getByText('Config key renamed')).toBeTruthy()
  expect(screen.getByText('updateReviewDisclaimer')).toBeTruthy()
})

it('shows a localized failure with retry, and a successful retry replaces it', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(json(502, { code: 'model-failed', error: 'upstream' }))
    .mockResolvedValueOnce(success())
  vi.stubGlobal('fetch', fetch)
  renderReview()
  fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
  await waitFor(() => expect(screen.getByText('updateReviewErrModelFailed')).toBeTruthy())
  expect(screen.getByRole('button', { name: 'recRetry' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'recRetry' }))
  expect(screen.getByText('updateReviewLoading')).toBeTruthy()
  await waitFor(() => expect(screen.getByText('One change needs a look before updating.')).toBeTruthy())
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('updateReviewErrModelFailed')).toBeNull()
})

it.each([
  [504, { code: 'timeout', error: 'x' }, 'updateReviewErrTimeout'],
  [502, { code: 'invalid-output', error: 'x' }, 'updateReviewErrInvalidOutput'],
  [503, { code: 'no-model', error: 'x' }, 'updateReviewNoModel'],
  [500, { code: 'something-new', error: 'x' }, 'updateReviewErrUnknown'],
] as const)('maps HTTP %s / %o to the right message and a retry action', async (status, body, key) => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(json(status, body))))
  renderReview()
  fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
  await waitFor(() => expect(screen.getByText(key)).toBeTruthy())
  expect(screen.getByRole('button', { name: 'recRetry' })).toBeTruthy()
})

it('shows the Settings → Models route with no model; a failed open shows the manual route', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(json(503, { code: 'no-model', error: 'x' }))))
  opener.openModelSettings.mockResolvedValueOnce(false)
  renderReview()
  fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
  await waitFor(() => screen.getByRole('button', { name: 'recSetupModel' }))
  fireEvent.click(screen.getByRole('button', { name: 'recSetupModel' }))
  expect(opener.openModelSettings).toHaveBeenCalledTimes(1)
  await waitFor(() => screen.getByText('updateReviewSetupManual'))
  expect(screen.getByRole('button', { name: 'recRetry' })).toBeTruthy()
})

it('maps transport, bad replies and stale servers to actionable retry messages', async () => {
  const cases: Array<[string, () => Promise<Response>, string]> = [
    ['network', () => Promise.reject(new TypeError('fetch failed')), 'updateReviewErrNetwork'],
    ['bad-reply', () => Promise.resolve(new Response('<html>oops</html>', { status: 500 })), 'updateReviewErrBadReply'],
    ['stale', () => Promise.resolve(new Response('not found', { status: 404 })), 'updateReviewErrStaleServer'],
  ]
  for (const [, makeResponse, key] of cases) {
    vi.stubGlobal('fetch', vi.fn(makeResponse))
    const view = renderReview()
    fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
    await waitFor(() => expect(screen.getByText(key)).toBeTruthy())
    expect(screen.getByRole('button', { name: 'recRetry' })).toBeTruthy()
    view.unmount()
  }
})

it('does not offer retry for a definite server refusal', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(json(409, { code: 'up-to-date', error: 'x' }))))
  renderReview()
  fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
  await waitFor(() => expect(screen.getByText('updateReviewErrUpToDate')).toBeTruthy())
  expect(screen.queryByRole('button', { name: 'recRetry' })).toBeNull()
})

it('rejects a reply for a different target and asks the person to reopen the new notes', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(success({}, '2.1.0'))))
  renderReview()
  fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
  await waitFor(() => expect(screen.getByText('updateReviewErrChanged')).toBeTruthy())
  expect(screen.queryByRole('button', { name: 'recRetry' })).toBeNull()
  expect(screen.queryByText('One change needs a look before updating.')).toBeNull()
})

it('aborts an in-flight request when closed', () => {
  let signal: AbortSignal | undefined
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
    signal = init.signal ?? undefined
    return new Promise<Response>(() => {})
  }))
  const view = renderReview()
  fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
  expect(signal?.aborted).toBe(false)
  view.unmount()
  expect(signal?.aborted).toBe(true)
})

it('aborts and discards the old answer when the target changes; the new target gets its own answer', async () => {
  const first = deferred<Response>()
  const second = deferred<Response>()
  let signal: AbortSignal | undefined
  const fetch = vi.fn()
    .mockImplementationOnce((_url: string, init: RequestInit) => { signal = init.signal ?? undefined; return first.promise })
    .mockImplementationOnce(() => second.promise)
  vi.stubGlobal('fetch', fetch)
  const view = renderReview()
  fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
  const oldSignal = signal!
  view.rerender(<UpdateReview notes={releaseNotes('New target notes.')} {...base} target="3.0.0" t={t} />)
  expect(oldSignal.aborted).toBe(true)
  expect(screen.queryByText('updateReviewLoading')).toBeNull()
  expect(screen.queryByText('Old target review')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
  expect(fetch).toHaveBeenCalledTimes(2)
  await act(async () => { first.resolve(success({ summary: 'Old target review' }, '2.0.0')) })
  expect(screen.queryByText('Old target review')).toBeNull()
  expect(screen.getByText('updateReviewLoading')).toBeTruthy()
  await act(async () => { second.resolve(success({ summary: 'New target review' }, '3.0.0')) })
  expect(screen.getByText('New target review')).toBeTruthy()
  expect(screen.queryByText('Old target review')).toBeNull()
})

it('aborts and hides as stale when the plugin name changes', () => {
  let signal: AbortSignal | undefined
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => { signal = init.signal ?? undefined; return new Promise<Response>(() => {}) }))
  const view = renderReview()
  fireEvent.click(screen.getByRole('button', { name: 'updateReviewAction' }))
  const oldSignal = signal!
  view.rerender(<UpdateReview notes={NOTES} {...base} name="another-plugin" t={t} />)
  expect(oldSignal.aborted).toBe(true)
  expect(screen.getByRole('button', { name: 'updateReviewAction' })).toBeTruthy()
})