/** #1507 — restore real profile bundle membership after a package toggle. */
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dshAvailable, launchMarketScaffold, type WebScaffold } from './scaffold.ts'

const NAME = 'dshm-e2e-fixture-a'
const HAS_DSH = dshAvailable()

describe.skipIf(!HAS_DSH).sequential('web e2e: preset membership switches', () => {
  let scaffold: WebScaffold
  beforeAll(async () => {
    scaffold = await launchMarketScaffold({ fixtures: ['fixture-a'] })
  }, 600_000)
  afterAll(async () => { await scaffold?.close() })

  async function post(path: string, body: unknown): Promise<void> {
    const response = await scaffold.api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: scaffold.baseUrl },
      body: JSON.stringify(body),
    })
    expect(`${response.status} ${await response.text()}`).toMatch(/^200 /)
  }

  async function current() {
    const report = await (await scaffold.api('/dsh-market/check')).json() as { bundles: { kind: string; name: string }[] }
    const installed = await (await scaffold.api('/dsh-market/installed')).json() as { disabled: string[]; installed: Record<string, string>; bundles: string[] }
    return { order: report.bundles.filter(bundle => bundle.kind === 'community').map(bundle => bundle.name), ...installed }
  }

  const marker = () => join(scaffold.home, `e2e-${NAME}.alive`)
  const live = () => existsSync(marker())
  async function save(name: string) {
    const { order, disabled } = await current()
    await post('/dsh-market/presets', { action: 'save', name, bundleOrder: order, disabled })
  }

  it('saves both switch states and restores them on actual host restarts', async () => {
    await post('/dsh-market/install', { url: `https://github.com/dshm-e2e/${NAME}` })
    expect(live()).toBe(true)
    await save('on')
    await post('/dsh-market/toggle', { name: NAME, enabled: false })
    const off = await current()
    expect(off.installed).toHaveProperty(NAME)
    expect(off.bundles).not.toContain(NAME)
    expect(off.disabled).toContain(NAME)
    await save('off')

    await post('/dsh-market/presets', { action: 'preview', name: 'on' })
    await post('/dsh-market/presets', { action: 'apply', name: 'on' })
    await scaffold.restart()
    expect(live()).toBe(true)
    expect((await current()).bundles).toContain(NAME)
    expect((await current()).disabled).not.toContain(NAME)

    await post('/dsh-market/presets', { action: 'preview', name: 'off' })
    await post('/dsh-market/presets', { action: 'apply', name: 'off' })
    // On Windows, `scaffold.restart()` stops the old host with `taskkill /T /F`,
    // which skips Cordis `dispose` hooks and can leave the previous process's
    // liveness marker on disk (see tests/web/self-reload.e2e.ts). Clear the old
    // marker before restarting so `live()` observes only the restarted host.
    rmSync(marker(), { force: true })
    await scaffold.restart()
    expect(live()).toBe(false)
    const restoredOff = await current()
    expect(restoredOff.installed).toHaveProperty(NAME)
    expect(restoredOff.bundles).not.toContain(NAME)
    expect(restoredOff.disabled).toContain(NAME)
  }, 600_000)
})
