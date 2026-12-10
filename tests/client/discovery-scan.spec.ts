import { afterEach, describe, expect, it, vi } from 'vitest'
import { DiscoveryScan } from '../../src/client/discovery-scan.ts'
import { orgPolicy, setOrgPolicy } from '../../src/client/org-policy.ts'
import { noteSources, sourceStatus } from '../../src/client/source-status.ts'
import type { Registry, RegistryPlugin } from '../../src/client/market-data.ts'

function catalog(size: number): Registry {
  const plugins = Array.from({ length: size }, (_, i) => ({
    name: { zh: `p${i}`, en: `p${i}` }, npm: `dsh-plugin-${i}`, version: '1.0.0', url: `https://github.com/x/p${i}`,
  })) as unknown as RegistryPlugin[]
  return { updated: 'u1', count: size, categories: {}, plugins }
}

async function settle() { for (let i = 0; i < 20; i++) await Promise.resolve() }

describe('DiscoveryScan on-demand lookups (#1162)', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('shows a preview before the full catalog and retries only the interrupted page', async () => {
    const registry = catalog(4)
    const calls: number[] = []
    let release = () => {}
    const wait = new Promise<void>(resolve => { release = resolve })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const page = Number(new URL(url, 'http://localhost').searchParams.get('page') ?? 0)
      const alreadyRequested = calls.includes(page)
      calls.push(page)
      if (page === 1) {
        await wait
        if (!alreadyRequested) return new Response('{"registry":', { status: 200 })
      }
      return Response.json({
        registry: { ...registry, plugins: registry.plugins.slice(page, page + 1) },
        hostVersion: '0.2.2', snapshot: 'test-snapshot', page, pages: 4,
      })
    }))
    const scan = new DiscoveryScan(() => {})
    const loading = scan.resume()
    try {
      await vi.waitFor(() => expect(scan.getSnapshot()).toMatchObject({
        catalog: null, catalogPreview: { plugins: registry.plugins.slice(0, 1) },
      }))
    } finally {
      release()
      await loading
    }
    expect(calls.sort()).toEqual([0, 1, 1, 2, 3])
    expect(scan.getSnapshot()).toMatchObject({ catalog: registry, catalogPreview: null })
  })

  it('keeps the preview and successful pages when a single page exhausts retries', async () => {
    const registry = catalog(3)
    const calls: number[] = []
    let interrupted = true
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const page = Number(new URL(url, 'http://localhost').searchParams.get('page') ?? 0)
      calls.push(page)
      if (page === 1 && interrupted) return Response.json({ error: 'proxy unavailable' }, { status: 502 })
      return Response.json({
        registry: { ...registry, plugins: registry.plugins.slice(page, page + 1) },
        snapshot: 'test-snapshot', page, pages: 3,
      })
    }))
    const scan = new DiscoveryScan(() => {})
    await expect(scan.resume()).rejects.toThrow('proxy unavailable')
    expect(scan.getSnapshot()).toMatchObject({
      catalog: null, catalogPreview: { plugins: registry.plugins.slice(0, 1) },
    })
    interrupted = false
    calls.length = 0
    await expect(scan.resume()).resolves.toBe('loaded')
    expect(calls).toEqual([1])
    expect(scan.getSnapshot()).toMatchObject({ catalog: registry, catalogPreview: null })
  })

  describe('completed catalog revalidation', () => {
    afterEach(() => { setOrgPolicy(undefined); noteSources(undefined) })

    function pagedFixture(size = 513, pageSize = 256) {
      let registry: Registry = {
        updated: 'unchanged-date', count: size, categories: { tools: { en: 'Tools', zh: '工具' } },
        plugins: Array.from({ length: size }, (_, i) => ({
          name: `dsh-example-${i}`, npm: `dsh-example-${i}`, owner: 'example', version: '1.0.0',
          category: 'tools', url: `https://github.com/example/dsh-example-${i}`,
          description: { en: 'Fixture example for ordinary plugin workflows', zh: '用于日常个性化插件工作流的示例' },
        })),
      }
      let snapshot = 'test-snapshot'
      let hostVersion: string | undefined = '0.2.2'
      let policy: { externalImages?: false } | undefined
      let legacy = false
      let status = 200
      const calls: number[] = []
      let bytes = 0
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
        const page = Number(new URL(url, 'http://localhost').searchParams.get('page') ?? 0)
        expect(init?.cache).toBe('no-store')
        calls.push(page)
        if (status !== 200) return Response.json({ error: 'catalog unavailable' }, { status })
        const body = JSON.stringify({
          registry: legacy ? registry : { ...registry, plugins: registry.plugins.slice(page * pageSize, (page + 1) * pageSize) },
          hostVersion, policy,
          ...(!legacy ? { snapshot, page, pages: Math.ceil(registry.plugins.length / pageSize) } : {}),
        })
        bytes += new TextEncoder().encode(body).length
        return new Response(body, { status: 200 })
      })
      vi.stubGlobal('fetch', fetcher)
      return {
        calls,
        bytes: () => bytes,
        clear: () => { calls.length = 0; bytes = 0 },
        registry: () => registry,
        setRegistry: (next: Registry) => { registry = next },
        setSnapshot: (next: string) => { snapshot = next },
        setHost: (next: string | undefined) => { hostVersion = next },
        setPolicy: (next: typeof policy) => { policy = next },
        setLegacy: () => { legacy = true },
        setStatus: (next: number) => { status = next },
      }
    }

    it('revalidates page zero and retains a complete unchanged 14k catalog without transferring 54 more pages', async () => {
      const fixture = pagedFixture(14_000)
      const scan = new DiscoveryScan(() => {})
      await scan.resume()
      const complete = scan.getSnapshot().catalog
      const coldBytes = fixture.bytes()
      const coldRequests = fixture.calls.length
      fixture.clear()
      await scan.resume()
      console.log(`catalog transfer — first: ${coldRequests} requests, ${coldBytes} bytes; reopened: ${fixture.calls.length} requests, ${fixture.bytes()} bytes`)
      expect(coldRequests).toBe(55)
      expect(fixture.calls).toEqual([0])
      expect(fixture.bytes()).toBeLessThan(coldBytes / 40)
      expect(scan.getSnapshot().catalog).toBe(complete)
      expect(complete?.plugins.length).toBe(14_000)
      expect(complete?.plugins.at(-1)?.name).toBe('dsh-example-13999')
      scan.reset()
    })

    it('downloads every page for a changed snapshot even when the updated string is unchanged', async () => {
      const fixture = pagedFixture()
      const scan = new DiscoveryScan(() => {})
      await scan.resume()
      const previous = scan.getSnapshot().catalog
      const registry = fixture.registry()
      fixture.setRegistry({ ...registry, plugins: [...registry.plugins].reverse() })
      fixture.setSnapshot('new-snapshot')
      fixture.clear()
      await scan.resume()
      expect(fixture.calls).toEqual([0, 1, 2])
      expect(scan.getSnapshot().catalog).not.toBe(previous)
      expect(scan.getSnapshot().catalog?.plugins[0]?.name).toBe('dsh-example-512')
      scan.reset()
    })

    it('does not trust an unchanged snapshot when the host, policy, sources or first page changed', async () => {
      const fixture = pagedFixture()
      const scan = new DiscoveryScan(() => {})
      await scan.resume()
      const full = async () => {
        fixture.clear()
        await scan.resume()
        expect(fixture.calls).toEqual([0, 1, 2])
      }
      fixture.setHost('0.2.3')
      await full()
      expect(scan.getSnapshot().hostVersion).toBe('0.2.3')
      fixture.setPolicy({ externalImages: false })
      await full()
      expect(orgPolicy().externalImages).toBe(false)
      fixture.setPolicy(undefined)
      await full()
      expect(orgPolicy().externalImages).toBe(true)
      const failedSource = { id: 'private', kind: 'user' as const, label: { en: 'Extra' }, where: '', status: 'failed' as const, count: 0, skipped: 0, locked: false }
      fixture.setRegistry({ ...fixture.registry(), sources: [failedSource] })
      await full()
      expect(sourceStatus.getSnapshot()).toEqual([failedSource])
      expect(scan.getSnapshot().catalog?.sources).toEqual([failedSource])
      const registry = fixture.registry()
      fixture.setRegistry({ ...registry, plugins: [{ ...registry.plugins[0]!, name: 'changed-first-plugin' }, ...registry.plugins.slice(1)] })
      await full()
      expect(scan.getSnapshot().catalog?.plugins[0]?.name).toBe('changed-first-plugin')
      fixture.clear()
      await scan.resume()
      expect(fixture.calls).toEqual([0])
      scan.reset()
    })

    it('does not reuse on boot changes, unavailable recovery, errors or reset', async () => {
      const fixture = pagedFixture()
      const scan = new DiscoveryScan(() => {})
      scan.setBoot('boot-a')
      await scan.resume()
      const full = async () => {
        fixture.clear()
        await scan.resume()
        expect(fixture.calls).toEqual([0, 1, 2])
      }
      scan.setBoot('boot-b')
      await full()
      scan.setUnavailable()
      await full()
      fixture.setStatus(502)
      await expect(scan.resume()).rejects.toThrow('catalog unavailable')
      fixture.setStatus(200)
      await full()
      scan.reset()
      await full()
      scan.reset()
    })

    it('invalidates a previously completed snapshot when the boot changes during revalidation', async () => {
      const fixture = pagedFixture()
      const scan = new DiscoveryScan(() => {})
      scan.setBoot('boot-a')
      await scan.resume()
      const previous = scan.getSnapshot().catalog
      fixture.clear()
      const original = fetch
      let release = () => {}
      const wait = new Promise<void>(resolve => { release = resolve })
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (new URL(url, 'http://localhost').searchParams.get('page') === null) await wait
        return original(url, init)
      }))
      const loading = scan.resume()
      scan.setBoot('boot-b')
      release()
      await loading
      expect(fixture.calls).toEqual([0, 1, 2])
      expect(scan.getSnapshot().catalog).not.toBe(previous)
      scan.reset()
    })

    it('still performs a full automatic refresh when a compatibility check reports a catalog change', async () => {
      const fixture = pagedFixture()
      const scan = new DiscoveryScan(() => {})
      scan.setEnabled(true)
      await scan.resume()
      const previous = scan.getSnapshot().catalog!
      fixture.clear()
      const original = fetch
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/discovery-compatibility')) return Response.json({
          hostVersion: '0.2.2',
          plugins: { 'dsh-example-0': { status: 'unknown', basis: 'unavailable', requirement: null, declarations: [], catalogChanged: true } },
        })
        return original(url, init)
      }))
      scan.setDemand({}, previous, ['dsh-example-0'])
      try {
        await vi.waitFor(() => expect(scan.getSnapshot().catalog).not.toBe(previous))
        expect(fixture.calls).toEqual([0, 1, 2])
      } finally { scan.reset() }
    })

    it('does not reuse a catalog when its host metadata is unavailable or it came from an unpaged legacy host', async () => {
      const fixture = pagedFixture()
      fixture.setHost(undefined)
      const scan = new DiscoveryScan(() => {})
      await scan.resume()
      fixture.clear()
      await scan.resume()
      expect(fixture.calls).toEqual([0, 1, 2])
      fixture.setLegacy()
      fixture.clear()
      await scan.resume()
      const current = scan.getSnapshot().catalog
      fixture.clear()
      await scan.resume()
      expect(fixture.calls).toEqual([0])
      expect(scan.getSnapshot().catalog).not.toBe(current)
      scan.reset()
    })

    it('does not reuse a completed snapshot while retrying an interrupted download', async () => {
      const fixture = pagedFixture()
      const scan = new DiscoveryScan(() => {})
      await scan.resume()
      fixture.setSnapshot('new-snapshot')
      const original = fetch
      let failed = false
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (!failed && new URL(url, 'http://localhost').searchParams.get('page') === '1') {
          return Response.json({ error: 'interrupted' }, { status: 400 })
        }
        return original(url, init)
      }))
      await expect(scan.resume()).rejects.toThrow('interrupted')
      failed = true
      fixture.clear()
      await scan.resume()
      expect(fixture.calls).toEqual([1])
      fixture.clear()
      await scan.resume()
      expect(fixture.calls).toEqual([0])
      scan.reset()
    })
  })

  it('sends one POST for the first page of a 10k catalog and only the new rows for the next', async () => {
    const posts: string[][] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
      if (String(url).endsWith('/registry')) {
        return new Response(JSON.stringify({ registry: catalog(10_000), hostVersion: '0.2.2' }), { status: 200 })
      }
      const body = JSON.parse(init?.body ?? '{}') as { packages: string[] }
      posts.push(body.packages)
      const plugins = Object.fromEntries(body.packages.map(name => [name, {
        status: 'compatible', basis: 'manifest', requirement: '>=0.2.0', declarations: [],
      }]))
      return new Response(JSON.stringify({ hostVersion: '0.2.2', plugins }), { status: 200 })
    }))
    const scan = new DiscoveryScan(() => {})
    scan.reset()
    scan.setEnabled(true)
    await scan.resume()
    const data = scan.getSnapshot().catalog!
    const owner = {}
    scan.setDemand(owner, data, data.plugins.slice(0, 32).map(plugin => plugin.npm as string))
    await settle()
    expect(posts).toHaveLength(1)
    expect(posts[0]).toHaveLength(32)
    expect(Object.keys(scan.getSnapshot().verdicts)).toHaveLength(32)
    scan.setDemand(owner, data, data.plugins.slice(32, 56).map(plugin => plugin.npm as string))
    await settle()
    expect(posts.map(batch => batch.length)).toEqual([32, 24])
  })
})
