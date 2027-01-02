import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { landBuild } from './web/market-build.ts'
import type { WebScaffold } from './web/scaffold.ts'

const gaps = vi.hoisted(() => new Set<string>())
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, rmSync(path: string, options?: import('node:fs').RmOptions) {
    fs.rmSync(path, options)
    if (path.endsWith('shared.js') && !fs.existsSync(path)) gaps.add(path)
  } }
})

it('keeps unchanged modules readable throughout identity restoration', async () => {
  const home = mkdtempSync(join(tmpdir(), 'market-identity-'))
  try {
    const lib = join(home, 'profiles', 'web', 'node_modules', 'dshmarket', 'lib')
    mkdirSync(lib, { recursive: true })
    const live = join(lib, 'shared.js')
    writeFileSync(live, 'export {}')
    const original = statSync(live, { bigint: true }).ino
    mkdirSync(join(home, 'package', 'lib'), { recursive: true })
    writeFileSync(join(home, 'package', 'package.json'), '{"version": "1.0.0"}')
    writeFileSync(join(home, 'package', 'lib', 'index.js'), 'export {}')
    execFileSync('tar', ['czf', 'dshmarket-1.0.0.tgz', 'package'], { cwd: home })
    // Simulate an installer copying an unchanged module to a fresh inode.
    const cli = join(home, 'install.cjs')
    writeFileSync(cli, `const fs = require('node:fs')
const path = ${JSON.stringify(live)}
fs.copyFileSync(path, path + '.new')
fs.renameSync(path + '.new', path)`)
    vi.stubEnv('DSHM_E2E_DSH', `node "${cli}"`)
    await landBuild({ home } as WebScaffold, 1, { keepIdentity: true })
    expect(statSync(live, { bigint: true }).ino).toBe(original)
    expect(gaps.has(live)).toBe(false)
  } finally {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
})
