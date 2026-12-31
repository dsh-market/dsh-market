import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createOfficialDesktopRuntime, forgetRestartPending, type OfficialPluginManagerLike } from '../src/official-desktop.ts'
import type { HostPackageManager } from '../src/dsh-cli.ts'
import { PendingUpdateJournal, pendingUpdatesFile } from '../src/pending-updates.ts'
import { withHoistRecovery } from '../src/install.ts'
import { classifyPnpmFailure } from '../src/pnpm-compat.ts'
import { routesFor, setActiveRegion } from '../src/regions.ts'
import { progress } from '../src/dsh-cli.ts'
import { localizeBilingual } from '../src/client/market-data.ts'

const roots: string[] = []

beforeEach(() => {
  vi.stubEnv('DSHM_NPM_MIRROR', '')
  setActiveRegion('global')
  forgetRestartPending()
})

function profile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dshm-official-'))
  roots.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { example: '1.0.0', gitplug: 'github:o/r' } }))
  return dir
}

afterEach(() => {
  setActiveRegion('global')
  vi.unstubAllEnvs()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})


/** Put a package in the profile's node_modules, the way pnpm would have. */
function installed(dir: string, name: string, version: string): void {
  const packageDir = join(dir, 'node_modules', name)
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name, version }))
}

/** A host pnpm stand-in: `node -e <script> add <spec>` writes the named version. */
function hostPnpmThatAdds(dir: string, script?: string): HostPackageManager {
  const body = script ?? `
const { mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
if (process.argv.includes('--config.minimum-release-age=0')) process.exit(2)
const spec = process.argv[process.argv.indexOf('add') + 1]
const at = spec.indexOf('@', 1)
const name = at === -1 ? spec : spec.slice(0, at)
const version = at === -1 ? '0.0.0' : spec.slice(at + 1)
const pkg = join(${JSON.stringify(dir)}, 'node_modules', name)
mkdirSync(pkg, { recursive: true })
writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version, dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
`
  return { command: process.execPath, args: ['-e', body], env: {} }
}

function manager(): OfficialPluginManagerLike & {
  installBundle: ReturnType<typeof vi.fn>
  removeBundle: ReturnType<typeof vi.fn>
  cancelInstall: ReturnType<typeof vi.fn>
} {
  return {
    installBundle: vi.fn(async () => ({ application: 'restart-required', packageResult: { exitCode: 0, output: 'installed' } })),
    removeBundle: vi.fn(async () => ({ application: 'applied', packageResult: { exitCode: 0, output: 'removed' } })),
    cancelInstall: vi.fn(async () => ({ status: 'cancelled' })),
  }
}

describe('official Electron profile runtime', () => {
  it('merges exclusions appended by a successful manager install before returning (#883, #878)', async () => {
    const dir = profile()
    const workspace = join(dir, 'pnpm-workspace.yaml')
    const initial = 'minimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - example@1.0.0\n'
    writeFileSync(workspace, initial)
    const service = manager()
    service.installBundle.mockImplementationOnce(async () => {
      writeFileSync(workspace, `${initial}  - example@2.0.0\n`)
      return { application: 'restart-required', packageResult: { exitCode: 0, output: 'installed' } }
    })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', dir)
    try {
      const result = await withHoistRecovery(runtime.runPlugin, 'desktop', ['add', 'example@2.0.0'], dir, { marketFlags: false })
      expect(result).toMatchObject({ exitCode: 0, stdout: 'installed', cancelled: false, timedOut: false })
      expect(readFileSync(workspace, 'utf8')).toBe(initial.replace('example@1.0.0', 'example@1.0.0 || 2.0.0'))
      expect(service.installBundle).toHaveBeenCalledTimes(1)
      expect(service.installBundle).toHaveBeenCalledWith('example@2.0.0', { requestId: expect.any(String) })
    } finally {
      await runtime.dispose()
    }
  })

  it('installs through the in-process manager and never the CLI', async () => {
    const service = manager()
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    await expect(runtime.runPlugin('desktop', ['add', 'example@2.0.0'])).resolves.toMatchObject({ exitCode: 0, stdout: 'installed' })
    expect(service.installBundle).toHaveBeenCalledWith('example@2.0.0', { requestId: expect.any(String) })
    await runtime.dispose()
  })

  it('says what it is doing in both languages while the manager works (#1011)', async () => {
    // The manager reports no phases, so this line is all the page shows for as
    // long as the install runs. It used to be English only, one fixed sentence.
    const service = manager()
    let settle: (value: { application: string; packageResult: { exitCode: number; output: string } }) => void = () => {}
    service.installBundle.mockImplementationOnce(() => new Promise(resolve => { settle = resolve as typeof settle }))
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    const running = runtime.runPlugin('desktop', ['add', 'example@2.0.0'])
    try {
      expect(localizeBilingual(progress.lastLine, 'zh')).toBe('桌面端的插件管理器正在处理')
      expect(localizeBilingual(progress.lastLine, 'en')).toBe('The desktop app\'s plugin manager is working on it')
    } finally {
      settle({ application: 'restart-required', packageResult: { exitCode: 0, output: 'installed' } })
      await running
      await runtime.dispose()
    }
  })

  it('lets a manager operation outlive its disposed instance, and the next instance waits for it (#1151)', async () => {
    // The host reloads the market in the middle of the operation the market
    // started, and its reconciliation waits for this instance's disposer.
    // Waiting here for the operation — which waits for the reconciliation —
    // was a cycle: routes already unmounted, the request never answered, the
    // profile's write lock held until the host was restarted. Cancelling
    // would also have aborted the user's update halfway.
    const service = manager()
    let settle: (value: { application: string; packageResult: { exitCode: number; output: string } }) => void = () => {}
    service.installBundle.mockImplementationOnce(() => new Promise(resolve => { settle = resolve as typeof settle }))
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    const running = runtime.runPlugin('desktop', ['add', 'example@2.0.0'])

    const outcome = await Promise.race([
      runtime.dispose().then(() => 'disposed'),
      new Promise<string>(resolve => setTimeout(() => resolve('still waiting'), 300)),
    ])
    expect(outcome).toBe('disposed')
    expect(service.cancelInstall).not.toHaveBeenCalled()

    // The market the host mounts next must not take the manager for idle.
    const next = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    expect(next.busy()).toBe(true)
    await expect(next.runPlugin('desktop', ['add', 'other@1.0.0'])).resolves.toMatchObject({ busy: true })
    expect(service.installBundle).toHaveBeenCalledTimes(1)
    // Nor repair a journal record the running operation is still working on.
    let repaired = false
    const repair = next.repairPendingUpdates().then(report => { repaired = true; return report })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(repaired).toBe(false)

    settle({ application: 'restart-required', packageResult: { exitCode: 0, output: 'installed' } })
    await expect(running).resolves.toMatchObject({ exitCode: 0 })
    await repair
    expect(repaired).toBe(true)
    expect(next.busy()).toBe(false)
    await next.dispose()
  })

  it('reports its own running operation so /status can wait on it (#1140)', async () => {
    // The manager holds `active`/`repairing` for the whole of its own install.
    // `/dsh-market/status` used to say `busy: false` the entire time, so the
    // client's queue retried every 2s into a refusal and re-showed the
    // "another operation is running" banner on each one.
    const service = manager()
    let settle: (value: { application: string; packageResult: { exitCode: number; output: string } }) => void = () => {}
    service.installBundle.mockImplementationOnce(() => new Promise(resolve => { settle = resolve as typeof settle }))
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    expect(runtime.busy()).toBe(false)
    const running = runtime.runPlugin('desktop', ['add', 'example@2.0.0'])
    expect(runtime.busy()).toBe(true)
    settle({ application: 'restart-required', packageResult: { exitCode: 0, output: 'installed' } })
    await running
    expect(runtime.busy()).toBe(false)
    await runtime.dispose()
  })

  it('uses the current market mirror for installs, update targets and exact rollback targets (#862)', async () => {
    setActiveRegion('china')
    const service = manager()
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    for (const target of ['example', 'example@2.0.0', 'example@1.0.0', `github:o/r#${'a'.repeat(40)}&path:/packages/example`]) {
      await expect(runtime.runPlugin('desktop', ['add', target])).resolves.toMatchObject({ exitCode: 0 })
      expect(service.installBundle).toHaveBeenLastCalledWith(target, {
        requestId: expect.any(String), registry: routesFor('china', {}).npmRegistry,
      })
    }
    await runtime.dispose()
  })

  it.each([
    ['#path:/plugins/editor', false], ['#path:/plugins/editor', true],
    ['#release/stable&path:/plugins/editor', false], ['#release/stable&path:/plugins/editor', true],
  ] as const)('reinstalls %s only when unambiguous (duplicate = %s)', async (fragment, duplicate) => {
    const dir = profile()
    const target = `github:o/mono${fragment}`
    const pin = `github:o/mono#${'a'.repeat(40)}&path:/plugins/editor`
    const dependencies = {
      '@example/editor': fragment.startsWith('#path:') ? pin : target,
      '@example/other': 'github:o/mono#path:/plugins/other',
      ...(duplicate ? { alias: pin } : {}),
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies }))
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', dir)
    const result = await runtime.runPlugin('desktop', ['add', target])
    if (duplicate) {
      expect(result.exitCode).not.toBe(0)
      expect(service.removeBundle).not.toHaveBeenCalled()
    } else {
      expect(result.exitCode).toBe(0)
      expect(service.removeBundle.mock.calls.map(([name]) => name)).toEqual(['@example/editor'])
      expect(service.installBundle.mock.calls.map(([spec]) => spec)).toEqual([target, target])
    }
    await runtime.dispose()
  })

  it('keeps named subdirectory refs out of exact rollback and rejects ambiguous paths', async () => {
    const service = manager()
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    expect(runtime.supportsExactRollbackTarget('github:o/r#stable&path:/plugins/editor')).toBe(false)
    for (const fragment of ['stable&path:/a&path:/b', 'stable&path:/a/../b', 'stable&path:/', 'stable&other&path:/a']) {
      const result = await runtime.runPlugin('desktop', ['add', `github:o/r#${fragment}`])
      expect(result).toMatchObject({ exitCode: 127, wroteNothing: true })
    }
    expect(service.installBundle).not.toHaveBeenCalled()
    await runtime.dispose()
  })

  it('applies region switches to the next install without recreating the runtime (#862)', async () => {
    const service = manager()
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    for (const region of ['global', 'china', 'global', 'china'] as const) {
      setActiveRegion(region)
      await runtime.runPlugin('desktop', ['add', 'example@2.0.0'])
      expect(service.installBundle).toHaveBeenLastCalledWith('example@2.0.0', {
        requestId: expect.any(String),
        ...(region === 'global' ? {} : { registry: routesFor(region, {}).npmRegistry }),
      })
    }
    await runtime.dispose()
  })

  it('uses the same npm mirror override as market requests (#862)', async () => {
    setActiveRegion('china')
    vi.stubEnv('DSHM_NPM_MIRROR', 'https://npm.example.test/custom/')
    const service = manager()
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    await runtime.runPlugin('desktop', ['add', '@scope/example@2.0.0'])
    expect(service.installBundle).toHaveBeenCalledWith('@scope/example@2.0.0', {
      requestId: expect.any(String), registry: 'https://npm.example.test/custom',
    })
    await runtime.dispose()
  })

  it('keeps removal and cancellation on their existing manager APIs with a mirror selected', async () => {
    setActiveRegion('china')
    const service = manager()
    let finish!: (result: { application: string }) => void
    service.installBundle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    const installing = runtime.runPlugin('desktop', ['add', 'example@2.0.0'])
    const options = service.installBundle.mock.calls[0]![1] as { requestId: string }
    expect(options.requestId).toEqual(expect.any(String))
    expect(runtime.cancelActive()).toBe(true)
    expect(service.cancelInstall).toHaveBeenCalledWith(options.requestId)
    finish({ application: 'cancelled' })
    await expect(installing).resolves.toMatchObject({ exitCode: 1, cancelled: true })
    await expect(runtime.runPlugin('desktop', ['remove', 'example'])).resolves.toMatchObject({ exitCode: 0 })
    expect(service.removeBundle).toHaveBeenCalledWith('example')
    expect(service.removeBundle.mock.calls[0]).toEqual(['example'])
    expect(runtime.cancelActive()).toBe(false)
    await runtime.dispose()
  })

  it('stops waiting when an ordinary uninstall never answers (#1066)', async () => {
    // The update path has had these deadlines for a while; ordinary
    // remove/add awaited the host forever. Reported: the panel stayed on
    // "working", the profile's package.json.lock stayed held, and the disk
    // had in fact been changed seconds earlier.
    vi.useFakeTimers()
    try {
      const service = manager()
      service.removeBundle.mockImplementationOnce(() => new Promise(() => {}))
      const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())

      const removing = runtime.runPlugin('desktop', ['remove', 'example'])
      // Past the host's own ten-minute silence watchdog plus the margin the
      // market leaves it to answer (#1250): a shorter bound decides the
      // answer before the host can state its own failure.
      await vi.advanceTimersByTimeAsync(660_001)
      const result = await removing

      expect(result.exitCode).toBe(1)
      // Neither "nothing happened" nor "undo it": the manager may have
      // written the change already.
      expect(result.repairOnRestart).toBe(true)
      // Names what happened, what the market did NOT do, and the next step —
      // and does not borrow the update path's "its replacement never
      // installed" sentence, which is nonsense on a plain uninstall.
      expect(result.stderr).toContain('没有在限定时间内答复这次操作')
      expect(result.stderr).toContain('did not answer this operation in time')
      expect(result.stderr).not.toContain('新版本却还没装上')
      await runtime.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets the host\'s own stall diagnosis decide instead of the market bound (#1250)', async () => {
    // Reported: a GitHub install on a slow network. pnpm printed nothing for
    // ten minutes, so the host's own watchdog killed it and answered
    // `dsh: pnpm printed nothing for 600000ms and was terminated` — the
    // sentence `classifyPnpmFailure` turns into "the network stalled, nothing
    // was installed". The market's bound was the same 600 s, so it fired
    // first and replaced that sentence with `operation-incomplete`, which
    // tells the user the profile may already have been changed. Nothing had
    // touched it.
    vi.useFakeTimers()
    try {
      const service = manager()
      const stalled = 'dsh: pnpm printed nothing for 600000ms and was terminated'
      service.installBundle.mockImplementationOnce(() => new Promise(resolve => {
        setTimeout(() => resolve({ application: 'failed', error: { code: 'operation-error', diagnostic: stalled } }), 600_500)
      }))
      const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())

      const installing = runtime.runPlugin('desktop', ['add', 'github:o/r'])
      await vi.advanceTimersByTimeAsync(600_500)
      const result = await installing

      expect(result.exitCode).toBe(1)
      // The host's answer survives all the way to what the route shows.
      expect(result.stderr).toContain(stalled)
      expect(classifyPnpmFailure(result.stderr, result.exitCode)?.code).toBe('pnpm-stalled')
      expect(result.stderr).not.toContain('没有在限定时间内答复这次操作')
      // The host answered, so there is nothing for the next start to repair.
      expect(result.repairOnRestart).toBeUndefined()
      await runtime.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('still ends an install the manager never answers, past that longer bound (#1250)', async () => {
    // Raising the bound to let the host's watchdog fire first must not turn
    // into waiting forever again (#1066): a plain install is bounded like any
    // other single manager call, not by the longer whole-operation backstop.
    vi.useFakeTimers()
    try {
      const service = manager()
      service.installBundle.mockImplementationOnce(() => new Promise(() => {}))
      const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())

      const installing = runtime.runPlugin('desktop', ['add', 'example@2.0.0'])
      await vi.advanceTimersByTimeAsync(660_001)
      const result = await installing

      expect(result).toMatchObject({ exitCode: 1, repairOnRestart: true, refusalCode: 'operation-incomplete' })
      await runtime.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps waiting while pnpm is retrying the registry rather than failing the removal at 90 s (#1057)', async () => {
    // Reported: an update's removal was still in pnpm's own retry budget
    // (`UND_ERR_CONNECT_TIMEOUT … Will retry in 10 seconds. 2 retries left`)
    // when the old 90 s bound expired, so a transient became a permanent
    // failure and the host's manager then rewrote the manifest from its stale
    // snapshot. A removal that answers inside the retry budget must succeed.
    vi.useFakeTimers()
    try {
      const service = manager()
      let settle: ((result: { application: string }) => void) | undefined
      service.removeBundle.mockImplementationOnce(() => new Promise(resolve => {
        settle = resolve
      }))
      const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())

      const removing = runtime.runPlugin('desktop', ['remove', 'example'])
      await vi.advanceTimersByTimeAsync(150_000)
      settle?.({ application: 'applied' })

      await expect(removing).resolves.toMatchObject({ exitCode: 0 })
      await runtime.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses another profile, absent service, and unsupported pnpm flags', async () => {
    const service = manager()
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    // The capability the route layer reads to stop decorating commands with
    // options this host refuses (#732).
    expect(runtime.acceptsMarketPnpmFlags).toBe(false)
    await expect(runtime.runPlugin('web', ['add', 'example'])).resolves.toMatchObject({ exitCode: 127 })
    await expect(runtime.runPlugin('desktop', ['add', '--force', 'example'])).resolves.toMatchObject({ exitCode: 127 })
    // The OPERATION is supported; only the option is not — and the message
    // has to say which, or the user goes looking for a broken profile (#732).
    await expect(runtime.runPlugin('desktop', ['add', '--force', 'example']))
      .resolves.toMatchObject({ exitCode: 127, stderr: expect.stringContaining('--force') })
    await expect(runtime.runPlugin('desktop', ['add', '--force', 'example']))
      .resolves.not.toMatchObject({ stderr: expect.stringContaining('this desktop operation is not supported') })
    await expect(runtime.runPlugin('desktop', ['install'])).resolves.toMatchObject({ exitCode: 127 })
    expect(service.installBundle).not.toHaveBeenCalled()
    const missing = createOfficialDesktopRuntime(() => undefined, 'desktop', profile())
    // Absent service: a message the user can act on, pointing at the app's
    // own Plugins page — never the CLI, which refuses this profile by name.
    await expect(missing.runPlugin('desktop', ['add', 'example'])).resolves.toMatchObject({ exitCode: 127, stderr: expect.stringContaining('Settings → Plugins') })
  })

  it('refuses `update` rather than rewriting it to name@latest, and removes through the manager', async () => {
    // `update` reaches a runtime only for #564's in-place re-resolve of a
    // floating git spec. `name@latest` would cross the installed range and
    // ignore the release channel — a different operation — so it is refused
    // with the pointer to the official page instead.
    const service = manager()
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    await expect(runtime.runPlugin('desktop', ['update', 'example'])).resolves.toMatchObject({ exitCode: 127, stderr: expect.stringContaining('Settings → Plugins') })
    expect(service.installBundle).not.toHaveBeenCalled()
    await expect(runtime.runPlugin('desktop', ['remove', 'example'])).resolves.toMatchObject({ exitCode: 0 })
    expect(service.removeBundle).toHaveBeenCalledWith('example')
  })

  it('never reports exit 0 for a failed application, even after a successful pnpm step', async () => {
    // The official ChangeResult: "successful installation can proceed to
    // enablement" — so stage `enable` + application `failed` follows a pnpm
    // run that EXITED 0. Taking packageResult.exitCode there reported the
    // failed enablement as a successful install; every route reads exit 0
    // as success.
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', stage: 'enable', changed: true, error: 'entry failed to start', packageResult: { exitCode: 0, output: 'Done' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    const result = await runtime.runPlugin('desktop', ['add', 'example'])
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toBe('entry failed to start')
  })

  it('treats `overridden` as a kept change, not a failure', async () => {
    // `changed: true`: the manager persisted it, and a user patch decides
    // whether it runs. Calling that a failure sent the update route into a
    // rollback of a change the manager had kept.
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'overridden', stage: 'enable', changed: true, packageResult: { exitCode: 0, output: 'Done' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    const result = await runtime.runPlugin('desktop', ['add', 'example'])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('another layer overrides')
  })

  it('updates an installed plugin by removing it first when the manager says already-installed (#896)', async () => {
    // dsh 0.2.1's manager refuses `add` for any package already in the
    // profile. The app's own Plugins page updates a bundle as
    // remove-then-install for the same reason; without that, the market could
    // not update a single plugin on that host, itself included.
    const service = manager()
    service.installBundle
      .mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' }, packageResult: { exitCode: 1, output: '' } })
      .mockResolvedValueOnce({ application: 'applied', packageResult: { exitCode: 0, output: 'installed 1.66.33' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      await expect(runtime.runPlugin('desktop', ['add', 'example@2.0.0'])).resolves
        .toMatchObject({ exitCode: 0, stdout: 'installed 1.66.33' })
      expect(service.removeBundle).toHaveBeenCalledWith('example')
      expect(service.installBundle).toHaveBeenCalledTimes(2)
      expect(service.installBundle).toHaveBeenLastCalledWith('example@2.0.0', { requestId: expect.any(String) })
    } finally {
      await runtime.dispose()
    }
  })

  it.each([false, true])('overlays the market with the host pnpm and never removes it (updateBundle available: %s)', async canUpdate => {
    const dir = profile()
    installed(dir, 'dshmarket', '1.66.36')
    const updateBundle = vi.fn()
    const service = {
      ...manager(),
      ...(canUpdate ? { updateBundle, listBundles: async () => [{ name: 'dshmarket', version: '1.66.36', update: 'registry' as const }] } : {}),
    }
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', dir, hostPnpmThatAdds(dir))
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'dshmarket@1.66.48'])
      expect(result.exitCode).toBe(0)
      expect(service.removeBundle).not.toHaveBeenCalled()
      expect(updateBundle).not.toHaveBeenCalled()
      expect(service.installBundle).toHaveBeenCalledTimes(canUpdate ? 0 : 1)
      expect(JSON.parse(readFileSync(join(dir, 'node_modules', 'dshmarket', 'package.json'), 'utf8')).version).toBe('1.66.48')
    } finally {
      await runtime.dispose()
    }
  })

  it('passes -w to the host pnpm overlay when the profile is a workspace root (#1422)', async () => {
    const dir = profile()
    installed(dir, 'dshmarket', '1.66.36')
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages: [.]\nminimumReleaseAgeExclude:\n  - example@1.0.0\n')
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const script = `
const { mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(1)
if (!args.includes('-w')) {
  process.stderr.write('ERR_PNPM_ADDING_TO_ROOT  Running this command will add the dependency to the workspace root')
  process.exit(1)
}
const spec = args[args.length - 1]
const at = spec.indexOf('@', 1)
const name = at === -1 ? spec : spec.slice(0, at)
const version = at === -1 ? '0.0.0' : spec.slice(at + 1)
const pkg = join(${JSON.stringify(dir)}, 'node_modules', name)
mkdirSync(pkg, { recursive: true })
writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version, dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
`
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', dir, hostPnpmThatAdds(dir, script))
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'dshmarket@1.66.48'])
      expect(result.exitCode).toBe(0)
      expect(result.stderr).not.toContain('ERR_PNPM_ADDING_TO_ROOT')
      expect(JSON.parse(readFileSync(join(dir, 'node_modules', 'dshmarket', 'package.json'), 'utf8')).version).toBe('1.66.48')
    } finally {
      await runtime.dispose()
    }
  })

  it('does not pass the one-shot release-age override on that overlay (#944, #982)', async () => {
    const dir = profile()
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', dir, hostPnpmThatAdds(dir))
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'dshmarket@1.66.48'])
      expect(result.exitCode).toBe(0)
      expect(result.stderr).not.toContain('minimum-release-age=0')
    } finally {
      await runtime.dispose()
    }
  })

  it('does not treat exit 0 as success when the disk version did not change (#982)', async () => {
    const dir = profile()
    installed(dir, 'dshmarket', '1.66.36')
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(
      () => service, 'desktop', dir,
      hostPnpmThatAdds(dir, 'process.exit(0)'),
    )
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'dshmarket@1.66.48'])
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toMatch(/没有换成|did not become/)
      expect(JSON.parse(readFileSync(join(dir, 'node_modules', 'dshmarket', 'package.json'), 'utf8')).version).toBe('1.66.36')
    } finally {
      await runtime.dispose()
    }
  })

  it('does not treat a host add that exits 1 as success (#982)', async () => {
    const dir = profile()
    installed(dir, 'dshmarket', '1.66.36')
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(
      () => service, 'desktop', dir,
      hostPnpmThatAdds(dir, 'process.stderr.write("ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION"); process.exit(1)'),
    )
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'dshmarket@1.66.48'])
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('发布时间信息可能缺失')
      expect(result.stderr).toContain('waiting alone may not help')
      expect(JSON.parse(readFileSync(join(dir, 'node_modules', 'dshmarket', 'package.json'), 'utf8')).version).toBe('1.66.36')
    } finally {
      await runtime.dispose()
    }
  })

  it('reports a genuine fresh-release wait on the market overlay (#1363)', async () => {
    const dir = profile()
    installed(dir, 'dshmarket', '1.66.36')
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const output = '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n  dshmarket@1.66.48 was published at ' + new Date().toISOString() + ', within the minimumReleaseAge cutoff'
    const runtime = createOfficialDesktopRuntime(
      () => service, 'desktop', dir,
      hostPnpmThatAdds(dir, `process.stderr.write(${JSON.stringify(output)}); process.exit(1)`),
    )
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'dshmarket@1.66.48'])
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('还在新版本等待期内')
      expect(result.stderr).not.toContain('发布时间信息可能缺失')
      expect(JSON.parse(readFileSync(join(dir, 'node_modules', 'dshmarket', 'package.json'), 'utf8')).version).toBe('1.66.36')
    } finally {
      await runtime.dispose()
    }
  })

  it('tells a locked overlay to quit and run pnpm, not to click update again (#982)', async () => {
    // Starting the market loads its files again, so "quit, reopen, click
    // Update" cannot replace them. Settings → Plugins has no update entry
    // (#909). The overlay already ran without the age bypass; this is not
    // an age failure, so that flag must not appear (#944).
    const dir = profile()
    installed(dir, 'dshmarket', '1.66.36')
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(
      () => service, 'desktop', dir,
      hostPnpmThatAdds(dir, 'process.stderr.write("ERR_PNPM_EPERM operation not permitted, rename"); process.exit(1)'),
    )
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'dshmarket@1.66.48'])
      expect(result.exitCode).not.toBe(0)
      expect(result.refusalCode).toBeUndefined()
      expect(result.stderr).toMatch(/完全退出|quit DSH Desktop/)
      expect(result.stderr).toContain('pnpm add dshmarket@1.66.48')
      expect(result.stderr).not.toMatch(/再点一次|update once more/)
      expect(result.stderr).not.toContain('设置 → 插件')
      expect(result.stderr).not.toContain('minimum-release-age=0')
    } finally {
      await runtime.dispose()
    }
  })

  it('does not call a failed overlay "the market cannot update itself" (#982)', async () => {
    // pnpm ran. A leftover market-self-update code tells a client the button
    // cannot work, and the old hint reintroduces the #944 age bypass.
    const dir = profile()
    installed(dir, 'dshmarket', '1.66.36')
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(
      () => service, 'desktop', dir,
      hostPnpmThatAdds(dir, 'process.stderr.write("opaque pnpm failure"); process.exit(1)'),
    )
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'dshmarket@1.66.48'])
      expect(result.exitCode).not.toBe(0)
      expect(result.refusalCode).not.toBe('market-self-update')
      expect(result.stderr).not.toContain('minimum-release-age=0')
      expect(result.stderr).not.toMatch(/不能在自己的请求里更新自己|cannot update itself/)
      expect(result.stderr).toMatch(/没有换上|did not apply/)
    } finally {
      await runtime.dispose()
    }
  })

  it('names the pnpm that built node_modules when the overlay hits a store mismatch (#1100)', async () => {
    const dir = profile()
    installed(dir, 'dshmarket', '1.66.36')
    writeFileSync(join(dir, 'node_modules', '.modules.yaml'), JSON.stringify({ packageManager: 'pnpm@10.34.9', storeDir: '/s/v10' }))
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const output = 'ERR_PNPM_UNEXPECTED_STORE\npnpm now wants to use the store at "/s/v11" to link dependencies.'
    const runtime = createOfficialDesktopRuntime(
      () => service, 'desktop', dir,
      hostPnpmThatAdds(dir, `process.stderr.write(${JSON.stringify(output)}); process.exit(1)`),
    )
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'dshmarket@1.66.48'])
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('pnpm 10.34.9')
      expect(result.stderr).toContain('写 storeDir 修不好')
    } finally {
      await runtime.dispose()
    }
  })

  it.each(['dshmarket@1.66.36', 'dsh-market@1.66.36'])('never removes the market itself to update it (%s, #900)', async spec => {
    // The manager's removal unloads the bundle from the running composition
    // BEFORE pnpm runs. For the market that is the code performing the update,
    // so the reinstall never happens and the profile is left half-removed.
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const result = await runtime.runPlugin('desktop', ['add', spec])
      expect(result.exitCode).not.toBe(0)
      expect(result.wroteNothing).toBe(true)
      expect(service.removeBundle).not.toHaveBeenCalled()
      expect(service.installBundle).toHaveBeenCalledTimes(1)
      // Machine-readable (#909), so a client can tell this apart from an
      // ordinary failure instead of parsing the sentence.
      expect(result.refusalCode).toBe('market-self-update')
      // The two paths named before 1.66.40 do not exist on dsh 0.2.1: the
      // CLI refuses `--profile desktop`, and Settings → Plugins has no update
      // entry. Point at the one route a reporter verified (#909).
      expect(result.stderr).toContain(`pnpm add ${spec} --config.minimum-release-age=0`)
      expect(result.stderr).toContain('#909')
      expect(result.stderr).not.toContain('dsh plugin --profile desktop')
    } finally {
      await runtime.dispose()
    }
  })

  it('says what the recommended bypass costs, and how to undo it (#944, #942)', async () => {
    // The hint tells the user to run `pnpm add dshmarket@<v> --config.minimum-release-age=0`.
    // It works — and it leaves the version in the lockfile while it is still
    // inside the wait, so pnpm then refuses EVERY later plugin install/update
    // (#944). The hint named no cost and no remedy, so the user who followed it
    // was left with a profile where nothing could be installed (#942 is the
    // same sentence, reported from the other end).
    const spec = 'dshmarket@1.66.44'
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const result = await runtime.runPlugin('desktop', ['add', spec])

      // The command itself is kept: a reporter verified it is the only route
      // that works on dsh 0.2.1 (#909). Removing it would trade a documented
      // cost for an undocumented dead end.
      expect(result.stderr).toContain(`pnpm add ${spec} --config.minimum-release-age=0`)
      // ...but the cost is now stated next to it.
      expect(result.stderr).toMatch(/\*\*所有插件\*\*的安装\/更新都会被拦下|so \*\*every\*\* plugin install\/update is refused/)
      expect(result.stderr).toContain('#944')
      // ...together with the one-line remedy, which must land on the SAME-name
      // row: a second row is shadowed by pnpm 11.7.0 (#883), so "add a line"
      // would be advice that does not work.
      expect(result.stderr).toContain('minimumReleaseAgeExclude')
      expect(result.stderr).toMatch(/这个名字的那一行|the row for/)
      expect(result.stderr).toMatch(/\|\| 1\.66\.44/)
      // Scoped rows are written quoted, so "append at end of line" would
      // produce `- '@scope/pkg@1.0.0' || 1.0.1`, which is not YAML. The copy
      // says where the version goes.
      expect(result.stderr).toMatch(/引号里面|inside the quotes/)
      expect(result.stderr).toMatch(/只读第一条|reads only the first/)
    } finally {
      await runtime.dispose()
    }
  })

  it('omits the append remedy when the spec names a dist-tag, not a version', async () => {
    // `routes.ts` falls back to `${name}@${tag}` when registry metadata is
    // unavailable; ` || beta` is not a valid exclusion and pnpm rejects the
    // whole workspace file over it. The cost sentence still applies.
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'dshmarket@beta'])
      expect(result.stderr).toMatch(/\*\*所有插件\*\*|\*\*every\*\*/)
      expect(result.stderr).not.toMatch(/\|\| beta/)
      expect(result.stderr).not.toMatch(/引号里面|inside the quotes/)
    } finally {
      await runtime.dispose()
    }
  })

  it('keeps a scoped package name whole when reinstalling', async () => {
    const service = manager()
    service.installBundle
      .mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' }, packageResult: { exitCode: 1, output: '' } })
      .mockResolvedValueOnce({ application: 'applied', packageResult: { exitCode: 0, output: 'ok' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      await runtime.runPlugin('desktop', ['add', '@deepseek-ai/dsh-plugin-x@0.2.1'])
      expect(service.removeBundle).toHaveBeenCalledWith('@deepseek-ai/dsh-plugin-x')
    } finally {
      await runtime.dispose()
    }
  })

  it('reports the removal when the reinstall cannot start', async () => {
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' }, packageResult: { exitCode: 1, output: '' } })
    // Refused before pnpm: the manager returns a failure with no package result.
    service.removeBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'bundle-in-use' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      await expect(runtime.runPlugin('desktop', ['add', 'example@2.0.0'])).resolves
        .toMatchObject({ exitCode: 1, stderr: expect.stringContaining('(bundle-in-use)'), wroteNothing: true })
      expect(service.installBundle).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
    }
  })

  it('answers "restart first" when bundle-in-use follows an update that landed behind a restart (#1253)', async () => {
    const service = manager()
    service.installBundle
      .mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' }, packageResult: { exitCode: 1, output: '' } })
      .mockResolvedValueOnce({ application: 'restart-required', packageResult: { exitCode: 0, output: 'installed' } })
      .mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' }, packageResult: { exitCode: 1, output: '' } })
    service.removeBundle
      .mockResolvedValueOnce({ application: 'applied', packageResult: { exitCode: 0, output: 'removed' } })
      .mockResolvedValueOnce({ application: 'failed', error: { code: 'bundle-in-use' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      await expect(runtime.runPlugin('desktop', ['add', 'first@2.0.0'])).resolves.toMatchObject({ exitCode: 0 })
      const second = await runtime.runPlugin('desktop', ['add', 'second@2.0.0'])
      expect(second).toMatchObject({ exitCode: 1, wroteNothing: true, needsRestart: true, refusalCode: 'bundle-in-use' })
      expect(second.stderr).toContain('重启后再点「全部更新」继续')
      expect(second.stderr).toContain('Restart')
      expect(second.stderr).not.toContain('bundle-in-use')
    } finally {
      await runtime.dispose()
    }
  })

  it('keeps bundle-in-use a plain refusal when no update has settled behind a restart (#1253)', async () => {
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' }, packageResult: { exitCode: 1, output: '' } })
    service.removeBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'bundle-in-use' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'example@2.0.0'])
      expect(result.needsRestart).toBeUndefined()
      expect(result.stderr).toContain('(bundle-in-use)')
    } finally {
      await runtime.dispose()
    }
  })

  it('says so when a refusal happened before pnpm ran, and not when it did (#897)', async () => {
    const service = manager()
    // Before pnpm: no packageResult — the profile is untouched.
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    service.removeBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      await expect(runtime.runPlugin('desktop', ['add', 'example@2.0.0'])).resolves
        .toMatchObject({ exitCode: 1, wroteNothing: true, stderr: expect.stringContaining('profile 没有任何改动') })
    } finally {
      await runtime.dispose()
    }
  })

  it('does not claim an untouched profile when pnpm did run', async () => {
    const service = manager()
    service.installBundle.mockResolvedValueOnce({
      application: 'failed', error: { code: 'operation-error' }, packageResult: { exitCode: 1, output: 'boom' },
    })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'example@2.0.0'])
      expect(result.exitCode).toBe(1)
      expect(result.wroteNothing).toBe(false)
    } finally {
      await runtime.dispose()
    }
  })

  it('treats a pre-install host check as an untouched profile, and names the knob (#912)', async () => {
    // The host checks github.com reachability before it runs pnpm and gives
    // up after five seconds. That is not a write — but the manager attaches a
    // package result, so wroteNothing used to be false and the update route
    // "restored" a profile nothing had touched (#912).
    const service = manager()
    service.installBundle.mockResolvedValueOnce({
      application: 'failed',
      error: { code: 'operation-error', diagnostic: 'dsh: connection to github.com timed out after 5000ms' },
      packageResult: { exitCode: 1, output: '' },
    })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'example@2.0.0'])
      expect(result.exitCode).toBe(1)
      expect(result.wroteNothing).toBe(true)
      // The five seconds are the host's own check, not the install failing.
      expect(result.stderr).toContain('githubConnectionTimeoutMs')
      expect(result.stderr).toContain('profile 没有任何改动')
    } finally {
      await runtime.dispose()
    }
  })

  it('maps manager failure without reporting success', async () => {
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'network' }, packageResult: { exitCode: 1, output: '' } })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    // Unrecognized codes stay as the manager wrote them.
    await expect(runtime.runPlugin('desktop', ['add', 'example'])).resolves.toMatchObject({ exitCode: 1, stderr: '{"code":"network"}' })
  })

  it('journals an update before removing and clears the record once the reinstall settles (#928)', async () => {
    // The two-step update writes the profile at the removal, so the record has
    // to exist BEFORE `removeBundle` is called — a record written after it
    // would never describe the interruption that loses the plugin.
    const dir = profile()
    installed(dir, 'example', '1.0.0')
    const journalFile = pendingUpdatesFile(dir)
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' }, packageResult: { exitCode: 1, output: '' } })
      .mockResolvedValueOnce({ application: 'applied', packageResult: { exitCode: 0, output: 'installed 2.0.0' } })
    let duringRemoval: unknown
    service.removeBundle.mockImplementationOnce(async () => {
      duringRemoval = JSON.parse(readFileSync(journalFile, 'utf8'))
      return { application: 'applied', packageResult: { exitCode: 0, output: 'removed' } }
    })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', dir)
    try {
      await expect(runtime.runPlugin('desktop', ['add', 'example@2.0.0'])).resolves.toMatchObject({ exitCode: 0 })
      expect(duringRemoval).toMatchObject({ operations: [expect.objectContaining({ name: 'example', from: '1.0.0', to: '2.0.0', step: 'removing' })] })
      // The install settled, so the next start has nothing to repair.
      expect(JSON.parse(readFileSync(journalFile, 'utf8')).operations).toEqual([])
    } finally {
      await runtime.dispose()
    }
  })

  it('stops waiting when the manager never settles and asks the next start to repair (#928)', async () => {
    // The reported shape: the removal wrote the profile, the host's reload
    // never answered, and the market kept the operation "updating" forever
    // while holding the profile lock. The deadline ends the wait; the record
    // stays for the next start.
    vi.useFakeTimers()
    const dir = profile()
    installed(dir, 'example', '1.0.0')
    const service = manager()
    service.installBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'already-installed' }, packageResult: { exitCode: 1, output: '' } })
    service.removeBundle.mockImplementationOnce(() => new Promise(() => {}))
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', dir)
    try {
      const running = runtime.runPlugin('desktop', ['add', 'example@2.0.0'])
      await vi.advanceTimersByTimeAsync(660_000)
      const result = await running
      expect(result).toMatchObject({
        exitCode: 1,
        repairOnRestart: true,
        refusalCode: 'update-incomplete',
        // Not "nothing was written": the removal may already be on disk.
        wroteNothing: false,
      })
      expect(result.stderr).toContain('重新打开 DSH')
      expect(result.stderr).toContain('(update-incomplete)')
      const journal = JSON.parse(readFileSync(pendingUpdatesFile(dir), 'utf8'))
      expect(journal.operations).toMatchObject([{ name: 'example', step: 'removing' }])
    } finally {
      vi.useRealTimers()
      await runtime.dispose()
    }
  })

  it('drops a pending repair when the user uninstalls the package explicitly (#928)', async () => {
    const dir = profile()
    const journal = new PendingUpdateJournal(pendingUpdatesFile(dir))
    journal.begin({ profile: 'desktop', name: 'example', from: '1.0.0', to: '2.0.0', spec: 'example@2.0.0' })
    const service = manager()
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', dir)
    try {
      await expect(runtime.runPlugin('desktop', ['remove', 'example'])).resolves.toMatchObject({ exitCode: 0 })
      expect(service.removeBundle).toHaveBeenCalledWith('example')
      expect(new PendingUpdateJournal(pendingUpdatesFile(dir)).list()).toEqual([])
    } finally {
      await runtime.dispose()
    }
  })

  it('repairs an interrupted update on demand through the runtime (#928)', async () => {
    const dir = profile()
    const journal = new PendingUpdateJournal(pendingUpdatesFile(dir))
    const record = journal.begin({ profile: 'desktop', name: 'example', from: '1.0.0', to: '2.0.0', spec: 'example@2.0.0' })
    journal.mark(record.id, 'installing')
    const service = manager()
    service.installBundle.mockImplementationOnce(async () => {
      installed(dir, 'example', '2.0.0')
      return { application: 'applied', packageResult: { exitCode: 0, output: 'installed 2.0.0' } }
    })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', dir)
    try {
      await expect(runtime.repairPendingUpdates()).resolves.toMatchObject({ reinstalled: ['example'], failed: [] })
      expect(service.installBundle).toHaveBeenCalledWith('example@2.0.0', { requestId: expect.any(String) })
      expect(existsSync(pendingUpdatesFile(dir))).toBe(true)
      expect(JSON.parse(readFileSync(pendingUpdatesFile(dir), 'utf8')).operations).toEqual([])
    } finally {
      await runtime.dispose()
    }
  })

  it('explains unsupported-platform with friendly OS names and leaves profile untouched (0.2.3)', async () => {
    const service = manager()
    service.installBundle.mockResolvedValueOnce({
      application: 'failed',
      error: { code: 'unsupported-platform', platforms: ['darwin', 'linux'] },
    })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'mac-only@1.0.0'])
      expect(result).toMatchObject({ exitCode: 1, wroteNothing: true, refusalCode: 'unsupported-platform' })
      expect(result.stderr).toContain('macOS、Linux')
      expect(result.stderr).toContain('macOS, Linux')
      expect(result.stderr).toContain('没有改动任何东西')
    } finally {
      await runtime.dispose()
    }
  })

  it('explains unsupported-platform cleanly when platforms list is omitted (0.2.3)', async () => {
    const service = manager()
    service.installBundle.mockResolvedValueOnce({
      application: 'failed',
      error: { code: 'unsupported-platform' },
    })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'os-specific@1.0.0'])
      expect(result).toMatchObject({ exitCode: 1, wroteNothing: true, refusalCode: 'unsupported-platform' })
      expect(result.stderr).toContain('不支持当前操作系统')
      expect(result.stderr).toContain('not supported on this operating system')
    } finally {
      await runtime.dispose()
    }
  })

  it('explains stale-approval and leaves profile untouched (0.2.3)', async () => {
    const service = manager()
    service.installBundle.mockResolvedValueOnce({
      application: 'failed',
      error: { code: 'stale-approval' },
    })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const result = await runtime.runPlugin('desktop', ['add', 'native-pkg@1.0.0'])
      expect(result).toMatchObject({ exitCode: 1, wroteNothing: true, refusalCode: 'stale-approval' })
      expect(result.stderr).toContain('待放行的构建脚本名单已变化')
      expect(result.stderr).toContain('pending build-script approval is no longer current')
    } finally {
      await runtime.dispose()
    }
  })

  it('surfaces pendingBuilds and forwards only the exact intersection once via approvedBuilds (0.2.3)', async () => {
    const service = manager()
    service.installBundle
      .mockResolvedValueOnce({
        application: 'applied',
        pendingBuilds: ['esbuild', 'better-sqlite3'],
        packageResult: { exitCode: 0, output: 'installed' },
      })
      .mockResolvedValueOnce({
        application: 'applied',
        packageResult: { exitCode: 0, output: 'rebuilt' },
      })
      .mockResolvedValueOnce({
        application: 'applied',
        packageResult: { exitCode: 0, output: 'fresh' },
      })
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const first = await runtime.runPlugin('desktop', ['add', 'example@1.0.0'])
      expect(first.exitCode).toBe(0)
      expect(first.stdout).toContain('Ignored build scripts: esbuild, better-sqlite3')
      expect(first.ignoredBuilds).toEqual(['esbuild', 'better-sqlite3'])
      expect(runtime.hasPendingBuild?.('esbuild')).toBe(true)
      expect(runtime.hasPendingBuild?.('unrelated')).toBe(false)

      // Approving a mix of pending + non-pending names must forward ONLY the
      // host-reported pending intersection, scoped to `example` (neither wiped
      // by an unrelated remove nor leaked onto a different package).
      runtime.approveBuilds?.(['esbuild', 'not-pending'])
      await runtime.runPlugin('desktop', ['remove', 'unrelated'])
      await runtime.runPlugin('desktop', ['add', 'other@1.0.0'])
      const otherOpts = service.installBundle.mock.calls[1]?.[1] as Record<string, unknown> | undefined
      expect(otherOpts?.approvedBuilds).toBeUndefined()

      await runtime.runPlugin('desktop', ['add', 'example@1.0.0'])
      expect(service.installBundle).toHaveBeenNthCalledWith(
        3,
        'example@1.0.0',
        expect.objectContaining({ approvedBuilds: ['esbuild'] }),
      )

      // Single-use: a follow-up add for `example` must NOT re-send approvedBuilds.
      service.installBundle.mockResolvedValueOnce({ application: 'applied', packageResult: { exitCode: 0, output: 'again' } })
      await runtime.runPlugin('desktop', ['add', 'example@1.0.0'])
      const fourthOpts = service.installBundle.mock.calls[3]?.[1] as Record<string, unknown> | undefined
      expect(fourthOpts?.approvedBuilds).toBeUndefined()
    } finally {
      await runtime.dispose()
    }
  })

  it('forwards approvedBuilds on updateBundle too when pendingBuilds were reported (0.2.3)', async () => {
    const dir = profile()
    installed(dir, 'example', '1.0.0')
    const service = manager()
    ;(service as Record<string, unknown>).listBundles = vi.fn(async () => [
      { name: 'example', installed: true, version: '1.0.0', source: 'example@1.0.0', update: 'registry' },
    ])
    const updateBundle = vi.fn()
      .mockResolvedValueOnce({
        from: '1.0.0',
        to: '2.0.0',
        step: 'install',
        result: {
          application: 'applied',
          changed: true,
          stage: 'enable',
          target: 'example',
          pendingBuilds: ['sharp'],
          packageResult: { exitCode: 0, output: 'updated' },
        },
      })
      .mockResolvedValueOnce({
        from: '1.0.0',
        to: '2.1.0',
        step: 'install',
        result: {
          application: 'applied',
          changed: true,
          stage: 'enable',
          target: 'example',
          packageResult: { exitCode: 0, output: 'updated with build' },
        },
      })
    ;(service as Record<string, unknown>).updateBundle = updateBundle
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', dir)
    try {
      const first = await runtime.runPlugin('desktop', ['add', 'example@2.0.0'])
      expect(first.stdout).toContain('Ignored build scripts: sharp')
      expect(runtime.hasPendingBuild?.('sharp')).toBe(true)

      runtime.approveBuilds?.(['sharp'])
      await runtime.runPlugin('desktop', ['add', 'example@2.1.0'])
      expect(updateBundle).toHaveBeenNthCalledWith(
        2,
        'example',
        '2.1.0',
        expect.objectContaining({ approvedBuilds: ['sharp'] }),
      )
    } finally {
      await runtime.dispose()
    }
  })

  it('names the previously cancelled operation when Desktop is still cleaning up (#1475)', async () => {
    const service = manager()
    let finish!: (result: { application: string }) => void
    service.installBundle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      const first = runtime.runPlugin('desktop', ['add', '@mars-sea/dsh-commandcode-provider@0.21.5'])
      expect(runtime.cancelActive()).toBe(true)
      expect(service.cancelInstall).toHaveBeenCalledTimes(1)

      const second = await runtime.runPlugin('desktop', ['add', 'dshmarket@1.88.10'])
      expect(second.busy).toBe(true)
      expect(second.exitCode).toBe(127)
      expect(second.stderr).toContain('@mars-sea/dsh-commandcode-provider@0.21.5')
      expect(second.stderr).toContain('还在收尾')

      finish({ application: 'cancelled' })
      await expect(first).resolves.toMatchObject({ exitCode: 1, cancelled: true })
    } finally {
      await runtime.dispose()
    }
  })

  it('exposes host pluginManager.listBundles() via listHostBundles and handles failures safely (#1539)', async () => {
    const service = manager()
    const rows = [
      {
        name: '@deepseek-ai/dsh-experimental-plugin-market-bundle',
        availability: 'installation' as const,
        version: '0.4.0-rc.2',
        installed: true,
        removable: false,
      },
      {
        name: '@deepseek-ai/dsh-tencent-meeting',
        availability: 'profile' as const,
        version: '0.4.0-rc.1',
        installed: true,
        removable: true,
        update: 'registry' as const,
      },
    ]
    const listBundles = vi.fn().mockResolvedValueOnce(rows).mockRejectedValueOnce(new Error('ipc down'))
    ;(service as Record<string, unknown>).listBundles = listBundles
    const runtime = createOfficialDesktopRuntime(() => service, 'desktop', profile())
    try {
      await expect(runtime.listHostBundles?.()).resolves.toEqual(rows)
      await expect(runtime.listHostBundles?.()).resolves.toEqual([])
    } finally {
      await runtime.dispose()
    }
    await expect(runtime.listHostBundles?.()).resolves.toEqual([])
  })
})
