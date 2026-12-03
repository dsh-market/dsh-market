/**
 * Enterprise customization rules: `deny` blocklists (by name, npm scope, or
 * owner/repo) and `selfUpdate: false` suppression on update checks.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { entryAllowed, mergeSources } from '../src/catalogs.ts'
import { resetPolicyCache } from '../src/policy.ts'
import type { Registry, RegistryPlugin } from '../src/registry.ts'
import { checkUpdates, invalidateUpdates } from '../src/updates.ts'

const makePlugin = (name: string, over: Partial<RegistryPlugin> = {}): RegistryPlugin => ({
  name,
  owner: 'someone',
  url: `https://github.com/someone/${name}`,
  category: 'tools',
  description: { zh: name, en: name },
  install: name,
  added: '2026-11-01',
  ...over,
})

const makeRegistry = (plugins: RegistryPlugin[]): Registry => ({
  updated: '2026-12-01',
  count: plugins.length,
  categories: { tools: { zh: '工具', en: 'Tools' } },
  plugins,
})

describe('deny list matching and catalog filtering', () => {
  const safe = makePlugin('good-tool', { npm: '@acme/good-tool', owner: 'acme', url: 'https://github.com/acme/good-tool' })
  const badByName = makePlugin('bad-plugin', { npm: 'dsh-bad-plugin', owner: 'misc', url: 'https://github.com/misc/bad-plugin' })
  const badByScope = makePlugin('scoped-bad', { npm: '@blocked/tool', owner: 'blocked-co', url: 'https://github.com/blocked-co/scoped-bad' })
  const badByOwner = makePlugin('stealth', { npm: 'innocent-name', owner: 'evil-org', url: 'https://github.com/evil-org/stealth' })

  it('matches deny globs by entry name, npm scope, and GitHub owner/repo without widening plain patterns', () => {
    expect(entryAllowed(badByName, null, ['dsh-bad-*'])).toBe(false)
    expect(entryAllowed(badByScope, null, ['@blocked/*'])).toBe(false)
    expect(entryAllowed(badByOwner, null, ['evil-org/*'])).toBe(false)
    expect(entryAllowed(safe, null, ['dsh-bad-*', '@blocked/*', 'evil-org/*'])).toBe(true)
    // A plain glob without `/` must not match repository owner names.
    expect(entryAllowed(badByOwner, null, ['evil*'])).toBe(true)
    expect(entryAllowed(badByOwner, ['evil*'], [])).toBe(false)
  })

  it('gives deny precedence over allow in mergeSources', () => {
    const merged = mergeSources({
      publicRegistry: makeRegistry([safe, badByName, badByScope, badByOwner]),
      publicInfo: { id: 'public', kind: 'public', label: { zh: '公开', en: 'Public' }, where: '', status: 'ok', count: 4, skipped: 0, locked: false },
      extras: [],
      allow: ['*'],
      deny: ['dsh-bad-*', '@blocked/*', 'evil-org/*'],
    })
    expect(merged.plugins.map(p => p.name)).toEqual(['good-tool'])
  })
})

describe('selfUpdate: false policy in checkUpdates', () => {
  let tmp: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'dshm-selfupdate-'))
    vi.stubEnv('DSH_HOME', join(tmp, 'home'))
    vi.stubEnv('DSH_MARKET_POLICY', '')
    resetPolicyCache()
    invalidateUpdates()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    resetPolicyCache()
    invalidateUpdates()
    rmSync(tmp, { recursive: true, force: true })
  })

  it('suppresses market self-update checks without affecting other plugins', async () => {
    const dir = join(tmp, 'profiles', 'web')
    mkdirSync(join(dir, 'node_modules', 'dshmarket'), { recursive: true })
    mkdirSync(join(dir, 'node_modules', 'widget'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { dshmarket: '^1.0.0', widget: '^1.0.0' } }))
    writeFileSync(join(dir, 'node_modules', 'dshmarket', 'package.json'), JSON.stringify({ name: 'dshmarket', version: '1.0.0', dsh: {} }))
    writeFileSync(join(dir, 'node_modules', 'widget', 'package.json'), JSON.stringify({ name: 'widget', version: '1.0.0', dsh: {} }))
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')

    const policyFile = join(tmp, 'policy.json')
    writeFileSync(policyFile, JSON.stringify({ selfUpdate: false }))
    vi.stubEnv('DSH_MARKET_POLICY', policyFile)
    resetPolicyCache()

    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes('dshmarket')) throw new Error('must not query registry for dshmarket when selfUpdate is false')
      return new Response(JSON.stringify({ version: '2.0.0' }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const status = await checkUpdates('web', true, dir)
    expect(status.dshmarket).toMatchObject({ kind: 'npm', version: '1.0.0', latest: null, updateAvailable: false })
    expect(status.widget).toMatchObject({ kind: 'npm', version: '1.0.0', latest: '2.0.0', updateAvailable: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
