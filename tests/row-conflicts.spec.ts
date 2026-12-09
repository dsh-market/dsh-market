/**
 * Install-time row-id conflict precheck (#1260).
 *
 * The check has two halves, tested separately because they fail differently:
 *
 * - the pure half maps the composed profile onto "ids the host owns" and
 *   compares a candidate's `insert:` ids against them;
 * - the artifact half reads the published tarball, and its rule is that an
 *   unreadable artifact is "cannot tell", never "no conflict" and never a
 *   refusal (a registry hiccup must not block installs).
 *
 * Tarballs are built here byte by byte, like tests/catalog-npm.spec.ts, so the
 * multi-entry reader is exercised against the format rather than a fixture.
 */

import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  candidateInsertedIds,
  declaredPatchPaths,
  findRowIdConflicts,
  protectedRowIds,
} from '../src/row-conflicts.ts'
import type { CheckReport } from '../src/check.ts'

/** One tar entry: a 512-byte header followed by NUL-padded content. */
function tarEntry(name: string, body: Buffer, type = '0'): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('000644 \0', 100, 8, 'ascii')
  header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write(type, 156, 1, 'ascii')
  header.write('        ', 148, 8, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512)
  body.copy(padded)
  return Buffer.concat([header, padded])
}

function tarball(entries: Array<[string, string]>): Buffer {
  const blocks = entries.map(([name, body]) => tarEntry(name, Buffer.from(body, 'utf8')))
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

function report(rows: CheckReport['rows'], bundles: Array<{ name: string; kind: 'official' | 'community' }>): Pick<CheckReport, 'bundles' | 'rows'> {
  // The pure functions read only these two fields; the rest of a real report
  // is irrelevant to the question being asked here.
  return { rows, bundles } as unknown as Pick<CheckReport, 'bundles' | 'rows'>
}

const OFFICIAL = '@deepseek-ai/dsh-bundle-web'

describe('protectedRowIds', () => {
  it('protects rows introduced by an in-box (official) bundle', () => {
    const ids = protectedRowIds(report(
      [
        { id: 'plugin-manager', layer: OFFICIAL, kind: 'insert', name: '@deepseek-ai/dsh-plugin-manager' },
        { id: 'community-thing', layer: 'dsh-plugin-x', kind: 'insert', name: 'dsh-plugin-x' },
      ],
      [{ name: OFFICIAL, kind: 'official' }, { name: 'dsh-plugin-x', kind: 'community' }],
    ))
    expect(ids.get('plugin-manager')).toBe(OFFICIAL)
    expect(ids.has('community-thing')).toBe(false)
  })

  it('protects host infrastructure rows even outside an official layer', () => {
    const ids = protectedRowIds(report(
      [{ id: 'webserver', layer: 'dsh-plugin-x', kind: 'insert', name: '@deepseek-ai/dsh-web' }],
      [{ name: 'dsh-plugin-x', kind: 'community' }],
    ))
    expect(ids.has('webserver')).toBe(true)
  })

  it('never protects rows the user patch layers own', () => {
    const ids = protectedRowIds(report(
      [
        { id: 'user-row', layer: 'user-patch', kind: 'insert', name: '@deepseek-ai/dsh-web' },
        { id: 'home-row', layer: 'home-patch', kind: 'insert', name: '@deepseek-ai/dsh-web' },
      ],
      [{ name: OFFICIAL, kind: 'official' }],
    ))
    expect(ids.size).toBe(0)
  })
})

describe('findRowIdConflicts', () => {
  const protectedIds = new Map([
    ['plugin-manager', OFFICIAL],
    ['webserver', '@deepseek-ai/dsh-web'],
  ])

  it('reports every colliding id with its owner', () => {
    expect(findRowIdConflicts(['plugin-manager', 'mine'], protectedIds))
      .toEqual([{ rowId: 'plugin-manager', owner: OFFICIAL }])
  })

  it('counts a repeated insertion once', () => {
    expect(findRowIdConflicts(['plugin-manager', 'plugin-manager'], protectedIds))
      .toEqual([{ rowId: 'plugin-manager', owner: OFFICIAL }])
  })

  it('answers an empty list when nothing collides', () => {
    expect(findRowIdConflicts(['mine', 'also-mine'], protectedIds)).toEqual([])
  })
})

describe('declaredPatchPaths', () => {
  it('accepts the one-or-a-list shape, in declaration order', () => {
    expect(declaredPatchPaths({ dsh: { bundle: { patch: 'cordis.patch.yml' } } })).toEqual(['cordis.patch.yml'])
    expect(declaredPatchPaths({ dsh: { bundle: { patch: ['a.yml', 'b.yml'] } } })).toEqual(['a.yml', 'b.yml'])
  })

  it('normalises Windows separators and a leading ./', () => {
    expect(declaredPatchPaths({ dsh: { bundle: { patch: './patch\\rows.yml' } } })).toEqual(['patch/rows.yml'])
  })

  it('drops paths that would leave the package', () => {
    expect(declaredPatchPaths({ dsh: { bundle: { patch: ['../evil.yml', '/etc/passwd', 'ok.yml'] } } }))
      .toEqual(['ok.yml'])
  })

  it('answers an empty list for manifests that declare nothing', () => {
    expect(declaredPatchPaths({})).toEqual([])
    expect(declaredPatchPaths(null)).toEqual([])
    expect(declaredPatchPaths({ dsh: { bundle: { patch: 42 } } })).toEqual([])
  })
})

describe('candidateInsertedIds', () => {
  const REGISTRY = 'https://mirror.test/npm'
  const PKG = 'dsh-plugin-candidate'

  function stub(options: {
    metaStatus?: number
    tarStatus?: number
    entries?: Array<[string, string]>
    seen?: string[]
  } = {}): void {
    const seen = options.seen ?? []
    const tarballUrl = `${REGISTRY}/${PKG}/-/${PKG}-1.0.0.tgz`
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      seen.push(url)
      if (url.endsWith('/latest') || url.endsWith('/1.0.0')) {
        if (options.metaStatus !== undefined) return new Response('no', { status: options.metaStatus })
        return new Response(JSON.stringify({ version: '1.0.0', dist: { tarball: tarballUrl } }), { status: 200 })
      }
      if (options.tarStatus !== undefined) return new Response('no', { status: options.tarStatus })
      return new Response(tarball(options.entries ?? []), { status: 200 })
    }))
  }

  afterEach(() => { vi.unstubAllGlobals() })

  it('collects the ids a declared patch file inserts', async () => {
    stub({
      entries: [
        ['package/package.json', JSON.stringify({ name: PKG, dsh: { bundle: { patch: 'patch/rows.yml' } } })],
        ['package/patch/rows.yml', '- insert:\n    - id: mine\n      name: dsh-plugin-candidate\n    - id: other\n      name: x\n'],
      ],
    })
    await expect(candidateInsertedIds(REGISTRY, PKG, null)).resolves.toEqual(['mine', 'other'])
  })

  it('also reads the conventional cordis.patch.yml and de-duplicates', async () => {
    stub({
      entries: [
        ['package/package.json', JSON.stringify({ name: PKG })],
        ['package/cordis.patch.yml', '- insert:\n    - id: mine\n      name: x\n'],
      ],
    })
    await expect(candidateInsertedIds(REGISTRY, PKG, null)).resolves.toEqual(['mine'])
  })

  it('asks for the exact release that is about to be installed', async () => {
    const seen: string[] = []
    stub({ seen, entries: [['package/package.json', '{}']] })
    await candidateInsertedIds(REGISTRY, PKG, '1.0.0')
    expect(seen[0]).toBe(`${REGISTRY}/${PKG}/1.0.0`)
  })

  it('answers [] when the package ships no patch at all', async () => {
    stub({ entries: [['package/package.json', '{}'], ['package/README.md', '# hi']] })
    await expect(candidateInsertedIds(REGISTRY, PKG, null)).resolves.toEqual([])
  })

  it('answers null when the registry metadata cannot be read', async () => {
    stub({ metaStatus: 404 })
    await expect(candidateInsertedIds(REGISTRY, PKG, null)).resolves.toBeNull()
  })

  it('answers null when the tarball cannot be read', async () => {
    stub({ tarStatus: 500 })
    await expect(candidateInsertedIds(REGISTRY, PKG, null)).resolves.toBeNull()
  })

  it('answers null when the manifest is not JSON', async () => {
    stub({ entries: [['package/package.json', '{not json']] })
    await expect(candidateInsertedIds(REGISTRY, PKG, null)).resolves.toBeNull()
  })

  it('answers null when the network throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNRESET') }))
    await expect(candidateInsertedIds(REGISTRY, PKG, null)).resolves.toBeNull()
  })

  it('fails open when the tarball exceeds the precheck size cap', async () => {
    const tarballUrl = `${REGISTRY}/${PKG}/-/${PKG}-1.0.0.tgz`
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      if (String(input).endsWith('/latest')) {
        return new Response(JSON.stringify({ version: '1.0.0', dist: { tarball: tarballUrl } }), { status: 200 })
      }
      return new Response(new Uint8Array(0), {
        status: 200,
        headers: { 'content-length': String(25 * 1024 * 1024) },
      })
    }))
    await expect(candidateInsertedIds(REGISTRY, PKG, null)).resolves.toBeNull()
  })
})
