import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DiscoveryManifestIndex, deriveHostCompatibility, type NpmManifestFacts } from '../src/discovery-compatibility.ts'
import { pluginUpdatePreview, previewInstalledAgainstHost } from '../src/installed-host-preview.ts'
import { setNpmrcHome, setNpmrcProfileDir } from '../src/npmrc.ts'
import { activeRegion, routesFor } from '../src/regions.ts'

const hostPackages = new Set(['@deepseek-ai/dsh', '@deepseek-ai/dsh-tools'])

function facts(enginesDsh: string | null): NpmManifestFacts {
  return {
    version: '1.0.0',
    enginesDsh,
    peerDependencies: {},
    dependencies: {},
  }
}

describe('installed host preview arithmetic (#1451)', () => {
  it('marks a plugin incompatible against a higher host than its range allows', () => {
    const againstCurrent = deriveHostCompatibility(facts('>=0.2.0 <0.3.0-0'), '0.2.2-rc.5', hostPackages)
    const againstNext = deriveHostCompatibility(facts('>=0.2.0 <0.3.0-0'), '0.3.0-rc.4', hostPackages)
    expect(againstCurrent.status).toBe('compatible')
    expect(againstNext.status).toBe('incompatible')
  })

  it('keeps undeclared plugins unknown instead of treating them as supported', () => {
    const verdict = deriveHostCompatibility(facts(null), '0.3.0-rc.4', hostPackages)
    expect(verdict).toMatchObject({ status: 'unknown', basis: 'undeclared' })
  })

  it('keeps a missing manifest unavailable', () => {
    const verdict = deriveHostCompatibility(null, '0.3.0-rc.4', hostPackages)
    expect(verdict).toMatchObject({ status: 'unknown', basis: 'unavailable' })
  })

  it('reports whether a newer plugin release would support the target host', () => {
    const latest: NpmManifestFacts = {
      version: '1.2.0',
      enginesDsh: '>=0.3.0-rc.1',
      peerDependencies: {},
      dependencies: {},
    }
    expect(pluginUpdatePreview('1.1.0', latest, '0.3.0-rc.4', hostPackages)).toMatchObject({
      updateChecked: true,
      updateVersion: '1.2.0',
      afterUpdate: { status: 'compatible' },
    })
    expect(pluginUpdatePreview('1.2.0', latest, '0.3.0-rc.4', hostPackages)).toEqual({
      updateChecked: true,
      updateVersion: null,
      afterUpdate: null,
    })
    expect(pluginUpdatePreview('1.1.0', null, '0.3.0-rc.4', hostPackages)).toEqual({
      updateChecked: false,
      updateVersion: null,
      afterUpdate: null,
    })
  })
})

describe('installed host preview sources (#1451)', () => {
  const dirs: string[] = []
  afterEach(() => {
    delete process.env.DSH_HOME
    setNpmrcHome(null)
    setNpmrcProfileDir(null)
    vi.unstubAllEnvs()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function profileWith(dependencies: Record<string, string>, manifests: Record<string, unknown>) {
    const home = mkdtempSync(join(tmpdir(), 'dshm-preview-'))
    dirs.push(home)
    process.env.DSH_HOME = home
    const dir = join(home, 'profiles', 'web')
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'web', private: true, dependencies }))
    for (const [name, manifest] of Object.entries(manifests)) {
      mkdirSync(join(dir, 'node_modules', name), { recursive: true })
      writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify(manifest))
    }
    return dir
  }

  it('leaves the market itself out of the plugin list', async () => {
    const dir = profileWith(
      { dshmarket: '1.0.0', 'dsh-loop': '1.0.0' },
      {
        dshmarket: { name: 'dshmarket', version: '1.0.0', engines: { dsh: '>=0.2.0' } },
        'dsh-loop': { name: 'dsh-loop', version: '1.0.0', engines: { dsh: '>=0.2.0' } },
      },
    )
    const preview = await previewInstalledAgainstHost('web', dir, '0.3.0-rc.4')
    expect(Object.keys(preview.plugins)).toEqual(['dsh-loop'])
  })

  it('does not ask npm about a GitHub or link install', async () => {
    const dir = profileWith(
      {
        'dsh-git': 'github:alice/dsh-git',
        'dsh-link': 'link:/tmp/dsh-link',
        'dsh-npm': '1.0.0',
      },
      {
        'dsh-git': { name: 'dsh-git', version: '1.0.0', engines: { dsh: '<0.3.0' } },
        'dsh-link': { name: 'dsh-link', version: '1.0.0', engines: { dsh: '<0.3.0' } },
        'dsh-npm': { name: 'dsh-npm', version: '1.0.0', engines: { dsh: '<0.3.0' } },
      },
    )
    const asked: string[] = []
    const index = new DiscoveryManifestIndex(join(dir, 'discovery.json'), {
      fetcher: async (url: string) => {
        asked.push(url)
        return Response.json({
          name: 'dsh-npm',
          version: '2.0.0',
          engines: { dsh: '>=0.3.0' },
        })
      },
    })
    const preview = await previewInstalledAgainstHost('web', dir, '0.3.0-rc.4', index)
    expect(asked.some(url => url.includes('dsh-git') || url.includes('dsh-link'))).toBe(false)
    expect(preview.plugins['dsh-git']).toMatchObject({ updateChecked: false, updateVersion: null })
    expect(preview.plugins['dsh-link']).toMatchObject({ updateChecked: false, updateVersion: null })
    expect(preview.plugins['dsh-npm']).toMatchObject({ updateChecked: true, updateVersion: '2.0.0' })
    await index.dispose()
  })

  it('does not treat a @deepseek-ai scope registry as the fallback for community plugins', async () => {
    const dir = profileWith(
      { 'dsh-npm': '1.0.0' },
      { 'dsh-npm': { name: 'dsh-npm', version: '1.0.0', engines: { dsh: '<0.3.0' } } },
    )
    const home = join(dir, '..', '..')
    mkdirSync(join(home, 'npm-home'), { recursive: true })
    writeFileSync(join(dir, '.npmrc'), '@deepseek-ai:registry=https://dsh.example\n')
    vi.stubEnv('npm_config_userconfig', '')
    vi.stubEnv('NPM_CONFIG_USERCONFIG', '')
    setNpmrcHome(join(home, 'npm-home'))
    setNpmrcProfileDir(dir)
    const asked: string[] = []
    const index = new DiscoveryManifestIndex(join(dir, 'discovery.json'), {
      fetcher: async (url: string) => {
        asked.push(url)
        return Response.json({
          name: 'dsh-npm',
          version: '2.0.0',
          engines: { dsh: '>=0.3.0' },
        })
      },
    })
    try {
      await previewInstalledAgainstHost('web', dir, '0.3.0-rc.4', index)
      const regionRegistry = routesFor(activeRegion()).npmRegistry
      expect(asked.length).toBeGreaterThan(0)
      expect(asked.every(url => url.startsWith(`${regionRegistry}/`))).toBe(true)
      expect(asked.some(url => url.includes('dsh.example'))).toBe(false)
    } finally {
      await index.dispose()
    }
  })

  it('still asks a scoped community plugin at its own registry', async () => {
    const dir = profileWith(
      { '@acme/plugin': '1.0.0', 'dsh-npm': '1.0.0' },
      {
        '@acme/plugin': { name: '@acme/plugin', version: '1.0.0', engines: { dsh: '<0.3.0' } },
        'dsh-npm': { name: 'dsh-npm', version: '1.0.0', engines: { dsh: '<0.3.0' } },
      },
    )
    const home = join(dir, '..', '..')
    mkdirSync(join(home, 'npm-home'), { recursive: true })
    writeFileSync(join(dir, '.npmrc'), [
      '@deepseek-ai:registry=https://dsh.example',
      '@acme:registry=https://acme.example',
    ].join('\n'))
    vi.stubEnv('npm_config_userconfig', '')
    vi.stubEnv('NPM_CONFIG_USERCONFIG', '')
    setNpmrcHome(join(home, 'npm-home'))
    setNpmrcProfileDir(dir)
    const asked: string[] = []
    const index = new DiscoveryManifestIndex(join(dir, 'discovery.json'), {
      fetcher: async (url: string) => {
        asked.push(url)
        const name = url.includes(encodeURIComponent('@acme/plugin')) ? '@acme/plugin' : 'dsh-npm'
        return Response.json({
          name,
          version: '2.0.0',
          engines: { dsh: '>=0.3.0' },
        })
      },
    })
    try {
      await previewInstalledAgainstHost('web', dir, '0.3.0-rc.4', index)
      const regionRegistry = routesFor(activeRegion()).npmRegistry
      expect(asked.some(url => url.startsWith('https://acme.example/') && url.includes(encodeURIComponent('@acme/plugin')))).toBe(true)
      expect(asked.some(url => url.startsWith(`${regionRegistry}/`) && url.includes('dsh-npm'))).toBe(true)
      expect(asked.some(url => url.includes('dsh.example'))).toBe(false)
    } finally {
      await index.dispose()
    }
  })
})
