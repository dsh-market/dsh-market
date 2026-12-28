import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mountMarketRoutes, type MarketHost } from '../src/routes.ts'
import { setRequestGateSource } from '../src/http.ts'
import { modelAccess, setModelAccess, type LlmLike, type ModelAccess, type ModelSelectionLike } from '../src/find-plugin.ts'
import * as registry from '../src/registry.ts'
import * as updates from '../src/updates.ts'
import * as changelog from '../src/changelog.ts'
import { resetUpdateReviewState } from '../src/update-review.ts'
import type { UpdateNotes } from '../src/changelog.ts'
import type { UpdateStatus } from '../src/updates.ts'

const PATH = '/dsh-market/update-review'
type Handler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
type Hit = { status: number; headers: Record<string, string>; json: Record<string, unknown> | null }

let dir: string
let dispose: () => void
let handlers: Map<string, Handler>
let host: MarketHost
let checkSpy: ReturnType<typeof vi.spyOn<typeof updates, 'checkUpdates'>>
let notesSpy: ReturnType<typeof vi.spyOn<typeof changelog, 'updateNotesFor'>>
let originalAccess: ModelAccess
let streamCalls: number
let replyText: string
let streamFails: boolean
let llm: LlmLike
let selection: ModelSelectionLike

const versioned = (version: string, body: string) => ({
  version, tag: `v${version}`, name: `Release ${version}`, publishedAt: null, url: null, body,
})
const notesWith = (body = 'Adds export support. Changes the default theme.'): UpdateNotes => {
  const item = versioned('2.0.0', body)
  return { kind: 'release', release: item, history: { items: [item], partial: false } }
}
const goodReview = {
  verdict: 'attention',
  summary: 'The update changes the default theme.',
  points: [{ category: 'behavior', importance: 'medium', text: 'The default theme changes.' }],
}
const ready = (over: Partial<UpdateStatus> = {}): UpdateStatus => ({
  kind: 'npm', version: '1.0.0', current: '1.0.0', latest: '2.0.0', updateAvailable: true, ...over,
})

function makeProfile(): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { widget: '^1.0.0' }, dsh: { profile: { bundles: ['widget'] } } }))
  mkdirSync(join(dir, 'node_modules/widget'), { recursive: true })
  writeFileSync(join(dir, 'node_modules/widget/package.json'), JSON.stringify({ name: 'widget', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(dir, 'node_modules/widget/cordis.patch.yml'), '- insert:\n    - id: widget\n      name: widget\n')
}
function snapshot(): string {
  const walk = (root: string, prefix: string): [string, string][] => readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const rel = prefix === '' ? entry.name : prefix + '/' + entry.name
    const full = join(root, entry.name)
    return entry.isDirectory() ? walk(full, rel) : [[rel, readFileSync(full, 'utf8')] as [string, string]]
  })
  return JSON.stringify(walk(dir, '').sort(([a], [b]) => a.localeCompare(b)))
}

async function hit(method: string, body: unknown, options: { origin?: string; raw?: boolean } = {}): Promise<Hit> {
  const bytes = body === undefined ? [] : [Buffer.from(options.raw === true ? String(body) : JSON.stringify(body))]
  const request = Readable.from(bytes) as IncomingMessage
  request.method = method
  request.url = PATH
  request.headers = { host: 'localhost:3080', origin: options.origin ?? 'http://localhost:3080', 'content-type': 'application/json' }
  let status = 0
  let data = ''
  let headers: Record<string, string> = {}
  const response = {
    writeHead: (code: number, hdrs?: Record<string, string>) => { status = code; if (hdrs !== undefined) headers = hdrs },
    end: (chunk?: string | Buffer) => { data = chunk === undefined ? '' : String(chunk) },
  } as unknown as ServerResponse
  await handlers.get(PATH)!(request, response)
  return { status, headers, json: data === '' ? null : JSON.parse(data) as Record<string, unknown> }
}

beforeEach(() => {
  resetUpdateReviewState()
  originalAccess = modelAccess()
  dir = mkdtempSync(join(tmpdir(), 'dshm-update-review-routes-'))
  makeProfile()
  streamCalls = 0
  replyText = JSON.stringify(goodReview)
  streamFails = false
  selection = { provider: 'test-provider', model: 'test-model' }
  llm = { stream(options) {
    streamCalls += 1
    if (options.sessionId !== 'dshmarket') throw new Error('unexpected session')
    return (async function* () {
      if (streamFails) throw new Error('provider is down')
      yield { type: 'text-delta', text: replyText }
    })()
  } }
  setModelAccess({ llm: () => llm, defaultSelection: () => selection })
  vi.spyOn(registry, 'loadRegistry').mockResolvedValue({ updated: '', count: 0, categories: {}, plugins: [] })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: '2.0.0' }), { status: 200 })))
  updates.invalidateUpdates()
  checkSpy = vi.spyOn(updates, 'checkUpdates').mockResolvedValue({ widget: ready() })
  notesSpy = vi.spyOn(changelog, 'updateNotesFor').mockResolvedValue(notesWith())
  handlers = new Map()
  host = {
    webServer: { register: route => { handlers.set(route.path, route.handler); return () => { handlers.delete(route.path) } } },
    loader: { entries: () => [] },
    plugin: () => ({ await: async () => {}, dispose: async () => {} }),
  }
  dispose = mountMarketRoutes(host, { profile: 'web', profileDirectory: dir, region: 'global' })
})

afterEach(() => {
  dispose()
  setModelAccess(originalAccess)
  resetUpdateReviewState()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

describe('POST /dsh-market/update-review', () => {
  it('is POST-only', async () => {
    const result = await hit('GET', undefined)
    expect(result.status).toBe(405)
    expect(result.headers.allow).toBe('POST')
    expect(checkSpy).not.toHaveBeenCalled()
    expect(streamCalls).toBe(0)
  })

  it('refuses a request from another origin before doing any work', async () => {
    const result = await hit('POST', { name: 'widget', lang: 'en' }, { origin: 'http://evil.example' })
    expect(result.status).toBe(403)
    expect(checkSpy).not.toHaveBeenCalled()
    expect(notesSpy).not.toHaveBeenCalled()
    expect(streamCalls).toBe(0)
  })

  it('uses the host admission gate', async () => {
    const previous = setRequestGateSource(() => () => 401)
    try {
      const result = await hit('POST', { name: 'widget', lang: 'en' })
      expect(result.status).toBe(401)
      expect(checkSpy).not.toHaveBeenCalled()
      expect(streamCalls).toBe(0)
    } finally { setRequestGateSource(previous) }
  })

  it.each([
    ['malformed JSON', 'not json', true],
    ['a missing name', { lang: 'en' }, false],
    ['an unknown language', { name: 'widget', lang: 'de' }, false],
    ['a client-supplied target', { name: 'widget', lang: 'en', target: '9.9.9' }, false],
    ['client-supplied notes', { name: 'widget', lang: 'en', notes: 'pretend' }, false],
    ['a client-supplied verdict', { name: 'widget', lang: 'en', verdict: 'no-concerns' }, false],
  ])('rejects %s with 400 and makes no calls', async (_label, body, raw) => {
    const result = await hit('POST', body, { raw })
    expect(result.status).toBe(400)
    expect(checkSpy).not.toHaveBeenCalled()
    expect(streamCalls).toBe(0)
  })

  it('rejects an oversized request body before reading the profile or calling a model', async () => {
    const result = await hit('POST', { name: 'x'.repeat(2000), lang: 'en' })
    expect(result.status).toBe(413)
    expect(checkSpy).not.toHaveBeenCalled()
    expect(streamCalls).toBe(0)
  })

  it('returns the parsed review using the authoritative current and target, and leaves profile files untouched', async () => {
    const before = snapshot()
    const result = await hit('POST', { name: 'widget', lang: 'en' })
    expect(result.status).toBe(200)
    expect(result.json).toMatchObject({ name: 'widget', current: '1.0.0', target: '2.0.0', cached: false, review: goodReview })
    expect(checkSpy).toHaveBeenCalledTimes(1)
    expect(notesSpy).toHaveBeenCalledWith('web', dir, 'widget', '2.0.0')
    expect(streamCalls).toBe(1)
    expect(snapshot()).toBe(before)
    const second = await hit('POST', { name: 'widget', lang: 'en' })
    expect(second.status).toBe(200)
    expect(second.json).toMatchObject({ cached: true, review: goodReview })
    expect(streamCalls).toBe(1)
  })

  it('returns not-eligible for a held update without fetching notes or calling a model', async () => {
    checkSpy.mockResolvedValue({ widget: ready({ updateAvailable: false, heldUpdate: { latest: '2.0.0', until: '2099-01-01T00:00:00Z' } }) })
    const result = await hit('POST', { name: 'widget', lang: 'en' })
    expect(result.status).toBe(409)
    expect(result.json).toMatchObject({ code: 'not-eligible' })
    expect(notesSpy).not.toHaveBeenCalled()
    expect(streamCalls).toBe(0)
  })

  it('returns up-to-date for an inert row without calling a model', async () => {
    checkSpy.mockResolvedValue({ widget: ready({ updateAvailable: false }) })
    const result = await hit('POST', { name: 'widget', lang: 'en' })
    expect(result.status).toBe(409)
    expect(result.json).toMatchObject({ code: 'up-to-date' })
    expect(notesSpy).not.toHaveBeenCalled()
    expect(streamCalls).toBe(0)
  })

  it('returns notes-unavailable for npm timestamps only and never calls a model or writes files', async () => {
    notesSpy.mockResolvedValue({ kind: 'npm', npmTimes: [{ version: '2.0.0', date: '2026-01-01T00:00:00Z' }] })
    const before = snapshot()
    const result = await hit('POST', { name: 'widget', lang: 'en' })
    expect(result.status).toBe(409)
    expect(result.json).toMatchObject({ code: 'notes-unavailable' })
    expect(streamCalls).toBe(0)
    expect(snapshot()).toBe(before)
  })

  it('returns notes-too-long without sending a truncated prompt', async () => {
    notesSpy.mockResolvedValue(notesWith('x'.repeat(20_000)))
    const result = await hit('POST', { name: 'widget', lang: 'en' })
    expect(result.status).toBe(413)
    expect(result.json).toMatchObject({ code: 'notes-too-long' })
    expect(streamCalls).toBe(0)
  })

  it('maps missing model configuration and an unknown plugin to distinct errors', async () => {
    setModelAccess({ llm: () => llm, defaultSelection: () => undefined })
    const noModel = await hit('POST', { name: 'widget', lang: 'en' })
    expect(noModel.status).toBe(503)
    expect(noModel.json).toMatchObject({ code: 'no-model' })
    expect(streamCalls).toBe(0)
    setModelAccess({ llm: () => llm, defaultSelection: () => selection })
    checkSpy.mockResolvedValue({})
    const missing = await hit('POST', { name: 'missing', lang: 'en' })
    expect(missing.status).toBe(409)
    expect(missing.json).toMatchObject({ code: 'not-eligible' })
    expect(streamCalls).toBe(0)
  })

  it('maps a model failure and invalid output as retryable upstream failures', async () => {
    streamFails = true
    const failed = await hit('POST', { name: 'widget', lang: 'en' })
    expect(failed.status).toBe(502)
    expect(failed.json).toMatchObject({ code: 'model-failed' })
    expect(streamCalls).toBe(1)
    streamFails = false
    replyText = 'I think it is probably fine.'
    const invalid = await hit('POST', { name: 'widget', lang: 'en' })
    expect(invalid.status).toBe(502)
    expect(invalid.json).toMatchObject({ code: 'invalid-output' })
    expect(streamCalls).toBe(2)
  })
})
