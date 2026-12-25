import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import yaml from 'js-yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadSponsorsConfig, readmeBlock, sponsorStripHtml } from '../scripts/sponsors.mjs'
import { checkSponsorsDiff, fetchSignedSponsorsFromNpm, runRolloutCommand } from '../scripts/sponsors-rollout.mjs'

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const temps: string[] = []

function makeFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'dshm-rollout-cli-'))
  temps.push(root)
  mkdirSync(join(root, 'assets', 'partners'), { recursive: true })
  writeFileSync(join(root, 'assets', 'partners', 'alpha.png'), TINY_PNG_BYTES)
  writeFileSync(join(root, 'assets', 'partners', 'beta.png'), TINY_PNG_BYTES)

  const stable = {
    revision: 10,
    pinned: ['dsh-tokenbank-provider'],
    sponsors: [{
      id: 'alpha',
      tier: 'title',
      name: { zh: '阿尔法', en: 'Alpha' },
      scope: { zh: '正式赞助商', en: 'Stable sponsor' },
      logo: 'assets/partners/alpha.png',
      mark: 'assets/partners/alpha.png',
      url: 'https://alpha.example.com/?utm_content=market',
      plugins: ['@alpha/plugin'],
      until: null,
    }],
  }
  const canary = {
    pinned: ['dsh-tokenbank-provider', 'beta-pin'],
    sponsors: [{
      id: 'beta',
      tier: 'title',
      name: { zh: '贝塔', en: 'Beta' },
      scope: { zh: '试运行赞助商', en: 'Canary sponsor' },
      logo: 'assets/partners/beta.png',
      mark: 'assets/partners/beta.png',
      url: 'https://beta.example.com/?utm_content=market',
      plugins: ['@beta/plugin'],
      until: null,
    }],
  }
  writeFileSync(join(root, 'sponsors.json'), `${JSON.stringify(stable, null, 2)}\n`)
  writeFileSync(join(root, 'sponsors.canary.json'), `${JSON.stringify(canary, null, 2)}\n`)
  return root
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true })
  }
})

describe('scripts/sponsors-rollout.mjs operations CLI (Spec §5.5)', () => {
  it('enforces start/set/--allow-shrink/kill/build/sign/verify/check-expiry/abort/promote and keeps README & site stable-only', () => {
    const root = makeFixtureRepo()
    const nowMs = Date.parse('2026-12-25T08:00:00Z')

    // Rejects --days > 30.
    expect(() => runRolloutCommand(['start', 'r-2026-12', '10', '--days', '31'], { rootDir: root, nowMs })).toThrow(/30/)

    // `start` bumps revision 10 -> 11 and writes rollout.
    const started = runRolloutCommand(['start', 'r-2026-12', '10', '--days', '14'], { rootDir: root, nowMs })
    expect(started.revision).toBe(11)

    // README and site helpers MUST continue reading strictly from stable even while a rollout is active!
    const stableCfg = loadSponsorsConfig(join(root, 'sponsors.json'), nowMs)
    expect(stableCfg.sponsors.map((s: { id: string }) => s.id)).toEqual(['alpha'])
    expect(readmeBlock(stableCfg.sponsors, 'en')).toContain('Alpha')
    expect(readmeBlock(stableCfg.sponsors, 'en')).not.toContain('Beta')
    expect(sponsorStripHtml(stableCfg.sponsors, 'en')).toContain('Alpha')
    expect(sponsorStripHtml(stableCfg.sponsors, 'en')).not.toContain('Beta')

    // `set` shrinking on same rolloutId fails without --allow-shrink, succeeds with it.
    expect(() => runRolloutCommand(['set', '5'], { rootDir: root, nowMs })).toThrow(/--allow-shrink/)
    const shrunk = runRolloutCommand(['set', '5', '--allow-shrink'], { rootDir: root, nowMs })
    expect(shrunk.revision).toBe(12)

    // `set` increasing succeeds and bumps revision 12 -> 13.
    const raised = runRolloutCommand(['set', '50'], { rootDir: root, nowMs })
    expect(raised.revision).toBe(13)

    // `kill` sets control.applyPercent and bumps revision 13 -> 14.
    const killed = runRolloutCommand(['kill', '25'], { rootDir: root, nowMs })
    expect(killed.revision).toBe(14)

    // `build --out --pkg-dir` writes validated payload and pure-data npm package.
    const built = runRolloutCommand(
      ['build', '--out', 'dist/sponsors-market.json', '--pkg-dir', 'dist/pkg'],
      { rootDir: root, nowMs },
    )
    expect(built.revision).toBe(14)
    expect(built.pkgVersion).toBe('1.0.14')
    const builtPayload = JSON.parse(readFileSync(join(root, 'dist/sponsors-market.json'), 'utf8')) as {
      revision: number; control: { applyPercent: number }; stable: { sponsors: Array<{ id: string }> }; canary: { rolloutId: string; percent: number; sponsors: Array<{ id: string }> }
    }
    expect(builtPayload.revision).toBe(14)
    expect(builtPayload.control.applyPercent).toBe(25)
    expect(builtPayload.stable.sponsors.map(s => s.id)).toEqual(['alpha'])
    expect(builtPayload.canary.rolloutId).toBe('r-2026-12')
    expect(builtPayload.canary.percent).toBe(50)
    expect(builtPayload.canary.sponsors.map(s => s.id)).toEqual(['beta'])

    const pkgJson = JSON.parse(readFileSync(join(root, 'dist/pkg/package.json'), 'utf8')) as {
      name: string; version: string; files: string[]; repository?: { type: string; url: string }
    }
    expect(pkgJson.name).toBe('dsh-market-sponsors')
    expect(pkgJson.version).toBe('1.0.14')
    expect(pkgJson.files).toEqual(['sponsors-market.json', 'sponsors-market.json.sig'])
    expect(pkgJson.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/dsh-market/dsh-market.git',
    })

    // `sign` + `verify` round-trip with an ephemeral Ed25519 keypair.
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    runRolloutCommand(
      ['sign', '--in', 'dist/sponsors-market.json', '--out', 'dist/sponsors-market.json.sig', '--key-env', 'TEST_KEY', '--key-id', 'k1'],
      { rootDir: root, env: { TEST_KEY: privPem } },
    )
    const verified = runRolloutCommand(
      ['verify', '--in', 'dist/sponsors-market.json', '--sig', 'dist/sponsors-market.json.sig'],
      { rootDir: root, keyring: { k1: pubPem } },
    )
    expect(verified).toMatchObject({ command: 'verify', revision: 14, keyId: 'k1' })

    // `check-expiry` stays quiet 14 days before until, warns within 3 days.
    expect(runRolloutCommand(['check-expiry', '--warn-days', '3'], { rootDir: root, nowMs })).toMatchObject({
      active: true, warn: false,
    })
    expect(runRolloutCommand(['check-expiry', '--warn-days', '3'], { rootDir: root, nowMs: nowMs + 12 * 86_400_000 })).toMatchObject({
      active: true, warn: true,
    })

    // `abort` bumps revision 14 -> 15, removes rollout & canary file, leaves stable intact.
    const aborted = runRolloutCommand(['abort'], { rootDir: root, nowMs })
    expect(aborted.revision).toBe(15)
    expect(existsSync(join(root, 'sponsors.canary.json'))).toBe(false)
    const afterAbort = JSON.parse(readFileSync(join(root, 'sponsors.json'), 'utf8')) as {
      revision: number; rollout?: unknown; sponsors: Array<{ id: string }>
    }
    expect(afterAbort.revision).toBe(15)
    expect(afterAbort.rollout).toBeUndefined()
    expect(afterAbort.sponsors.map(s => s.id)).toEqual(['alpha'])

    // Recreate canary, start again, then `promote` bumps revision and replaces stable.
    writeFileSync(join(root, 'sponsors.canary.json'), JSON.stringify({
      pinned: ['promoted-pin'],
      sponsors: [{
        id: 'beta',
        tier: 'title',
        name: { zh: '贝塔', en: 'Beta' },
        scope: { zh: '新正式', en: 'New stable' },
        logo: 'assets/partners/beta.png',
        mark: 'assets/partners/beta.png',
        url: 'https://beta.example.com/?utm_content=market',
        plugins: ['@beta/plugin'],
        until: null,
      }],
    }))
    runRolloutCommand(['start', 'r-2026-12-b', '10'], { rootDir: root, nowMs })
    const promoted = runRolloutCommand(['promote'], { rootDir: root, nowMs })
    expect(promoted.revision).toBe(17)
    expect(existsSync(join(root, 'sponsors.canary.json'))).toBe(false)
    const afterPromote = JSON.parse(readFileSync(join(root, 'sponsors.json'), 'utf8')) as {
      revision: number; rollout?: unknown; pinned: string[]; sponsors: Array<{ id: string }>
    }
    expect(afterPromote.revision).toBe(17)
    expect(afterPromote.rollout).toBeUndefined()
    expect(afterPromote.pinned).toEqual(['promoted-pin'])
    expect(afterPromote.sponsors.map(s => s.id)).toEqual(['beta'])
  })

  it('prevents start from overwriting an active rollout, rejects missing until on canary, and validates ci-check diff rules', () => {
    const root = makeFixtureRepo()
    const nowMs = Date.parse('2026-12-25T08:00:00Z')

    // Invalid short rolloutId rejected with accurate 3..64 message.
    expect(() => runRolloutCommand(['start', 'ab', '10'], { rootDir: root, nowMs })).toThrow(/3\.\.64/)

    // Canary missing explicit `until` is rejected (never defaulted to permanent null).
    const canaryPath = join(root, 'sponsors.canary.json')
    const origCanary = readFileSync(canaryPath, 'utf8')
    const parsedCanary = JSON.parse(origCanary) as { sponsors: Array<Record<string, unknown>> }
    delete parsedCanary.sponsors[0]!.until
    writeFileSync(canaryPath, JSON.stringify(parsedCanary))
    expect(() => runRolloutCommand(['start', 'r-2026-12', '50'], { rootDir: root, nowMs })).toThrow(/until/)
    writeFileSync(canaryPath, origCanary)

    // Start succeeds, then a second `start` on the active rollout MUST be refused (no shrink bypass!).
    runRolloutCommand(['start', 'r-2026-12', '50'], { rootDir: root, nowMs })
    expect(() => runRolloutCommand(['start', 'r-2026-12', '10'], { rootDir: root, nowMs })).toThrow(/already exists/)

    // Pure diff check: revision must strictly increase; same rolloutId cannot shrink without allowShrink.
    expect(() => checkSponsorsDiff(
      { revision: 10, rollout: { id: 'r1', percent: 50 } },
      { revision: 10, rollout: { id: 'r1', percent: 50 } },
      { changed: true },
    )).toThrow(/strictly increase/)

    expect(() => checkSponsorsDiff(
      { revision: 10, rollout: { id: 'r1', percent: 50 } },
      { revision: 11, rollout: { id: 'r1', percent: 10 } },
      { changed: true, allowShrink: false },
    )).toThrow(/shrank/)

    expect(checkSponsorsDiff(
      { revision: 10, rollout: { id: 'r1', percent: 50 } },
      { revision: 11, rollout: { id: 'r1', percent: 10 } },
      { changed: true, allowShrink: true },
    )).toMatchObject({ ok: true, headRevision: 11 })

    // End-to-end `ci-check --base` in a temp git repository.
    execFileSync('git', ['init'], { cwd: root })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root })
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync('git', ['commit', '-m', 'base'], { cwd: root })
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()

    // No sponsor file changes -> passes cleanly.
    expect(runRolloutCommand(['ci-check', '--base', baseSha], { rootDir: root, nowMs })).toEqual({
      command: 'ci-check', ok: true, changed: false,
    })

    // Editing sponsors.json without bumping revision -> fails ci-check!
    const doc = JSON.parse(readFileSync(join(root, 'sponsors.json'), 'utf8')) as {
      revision: number; rollout: { id: string; percent: number; until: string }; pinned: string[]
    }
    doc.pinned = ['changed-without-bump']
    writeFileSync(join(root, 'sponsors.json'), `${JSON.stringify(doc, null, 2)}\n`)
    expect(() => runRolloutCommand(['ci-check', '--base', baseSha], { rootDir: root, nowMs })).toThrow(/strictly increase/)

    // Bumping revision while shrinking same rolloutId -> fails without --allow-shrink, passes with it!
    doc.revision += 1
    doc.rollout.percent = 10
    writeFileSync(join(root, 'sponsors.json'), `${JSON.stringify(doc, null, 2)}\n`)
    expect(() => runRolloutCommand(['ci-check', '--base', baseSha], { rootDir: root, nowMs })).toThrow(/shrank/)
    expect(runRolloutCommand(['ci-check', '--base', baseSha, '--allow-shrink'], { rootDir: root, nowMs })).toMatchObject({
      command: 'ci-check', ok: true, changed: true,
    })
  })

  it('fetchSignedSponsorsFromNpm copies signed raw bytes verbatim without re-serialization, and workflow guards are wired', async () => {
    const root = makeFixtureRepo()
    const nowMs = Date.parse('2026-12-25T08:00:00Z')
    runRolloutCommand(['build', '--out', 'dist/sponsors-market.json', '--pkg-dir', 'dist/pkg'], { rootDir: root, nowMs })
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    runRolloutCommand(
      ['sign', '--in', 'dist/sponsors-market.json', '--out', 'dist/sponsors-market.json.sig', '--key-env', 'K', '--key-id', 'k1'],
      { rootDir: root, env: { K: privPem } },
    )
    const rawBytes = readFileSync(join(root, 'dist/sponsors-market.json'))
    const sigBytes = readFileSync(join(root, 'dist/sponsors-market.json.sig'))

    // Pack a tiny ustar tgz with the exact signed bytes.
    const makeTgz = (files: Record<string, Buffer>) => {
      const chunks: Buffer[] = []
      for (const [name, content] of Object.entries(files)) {
        const header = Buffer.alloc(512, 0)
        header.write(name, 0, Math.min(name.length, 100), 'utf8')
        header.write('0000644\0', 100, 'ascii')
        header.write('0000000\0', 108, 'ascii')
        header.write('0000000\0', 116, 'ascii')
        header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
        header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii')
        header.fill(0x20, 148, 156)
        header[156] = 0x30
        header.write('ustar\0', 257, 'ascii')
        header.write('00', 263, 'ascii')
        let sum = 0
        for (let i = 0; i < 512; i += 1) sum += header[i]!
        header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
        chunks.push(header, content)
        const pad = (512 - (content.length % 512)) % 512
        if (pad > 0) chunks.push(Buffer.alloc(pad, 0))
      }
      chunks.push(Buffer.alloc(1024, 0))
      return gzipSync(Buffer.concat(chunks))
    }
    const tgz = makeTgz({
      'package/sponsors-market.json': rawBytes,
      'package/sponsors-market.json.sig': sigBytes,
    })

    const outDir = join(root, 'fetched')
    const fetched = await fetchSignedSponsorsFromNpm({
      outDir,
      version: '1.0.10',
      registry: 'https://registry.mock.test',
      retries: 1,
      retryDelayMs: 0,
      keyring: { k1: pubPem },
      fetch: vi.fn(async (url: string) => {
        if (url.endsWith('/dsh-market-sponsors/1.0.10')) {
          return new Response(JSON.stringify({
            version: '1.0.10',
            dist: { tarball: 'https://registry.mock.test/dsh-market-sponsors-1.0.10.tgz' },
          }), { status: 200 })
        }
        return new Response(new Uint8Array(tgz), { status: 200 })
      }),
    })
    expect(fetched.verifiedSignature).toBe(true)
    expect(readFileSync(join(outDir, 'sponsors-market.json')).equals(rawBytes)).toBe(true)
    expect(readFileSync(join(outDir, 'sponsors-market.json.sig')).equals(sigBytes)).toBe(true)

    // Verify CI workflow wiring for blockers #1, #3, #4, #5 and R3 concurrency/labeled triggers.
    const releaseYml = readFileSync(new URL('../.github/workflows/sponsors-release.yml', import.meta.url), 'utf8')
    expect(releaseYml).toContain("if: ${{ !cancelled() && needs.sign.result == 'success' }}")
    expect(releaseYml).toContain('npm run build:client')
    expect(releaseYml).toContain('git rm --ignore-unmatch sponsors.canary.json')
    expect(releaseYml).toContain('gh workflow run build-site.yml')
    expect(releaseYml).toContain('sponsors-expiry-watch')
    expect(releaseYml).toContain('sponsors-release-abort')

    // Structural YAML assertions locking down abort main-only checkout/push, key isolation, and client version sync.
    const wf = yaml.load(releaseYml) as {
      jobs: Record<string, {
        if?: string
        permissions?: Record<string, string>
        steps: Array<{ uses?: string; with?: { ref?: string }; run?: string }>
      }>
    }
    const { abort, sign, publish } = wf.jobs
    const checkoutRef = (job: typeof abort) => job.steps.find(step => step.uses?.startsWith('actions/checkout'))?.with?.ref
    const jobRun = (job: typeof abort) => job.steps.map(step => step.run ?? '').join('\n')

    expect(abort.if).toContain("github.ref == 'refs/heads/main'")
    expect(abort.if).toContain("inputs.action == 'abort'")
    expect(checkoutRef(abort)).toBe('main')
    expect(jobRun(abort)).toMatch(/git push origin main\s*$/m)
    expect(jobRun(abort)).not.toMatch(/--force|HEAD:/)
    expect(jobRun(abort)).toMatch(/sponsors-rollout\.mjs abort[\s\S]*sponsors\.mjs[\s\S]*build:client/)
    for (const f of ['sponsors.json', 'src/sponsors-builtin.generated.ts', 'src/client/sponsors.generated.ts', 'client/client.js']) {
      expect(jobRun(abort)).toContain(f)
    }

    expect(checkoutRef(sign)).toBe('${{ needs.abort.outputs.sha || github.sha }}')
    expect(sign.if).toContain("needs.abort.result == 'success'")
    expect(sign.permissions).toEqual({ contents: 'read' })
    expect(checkoutRef(publish)).toBe('${{ github.sha }}')
    expect(JSON.stringify(publish)).not.toContain('SPONSORS_SIGNING_PRIVATE_KEY')

    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    const clientJs = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
    expect(clientJs).toContain("const CLIENT_VERSION = \"" + pkg.version + "\"")

    const ciYml = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
    expect(ciYml).toContain('sponsors-guard:')
    expect(ciYml).toContain('scripts/sponsors-rollout.mjs ci-check')
    expect(ciYml).toContain('labeled')
    expect(ciYml).toContain('unlabeled')
  })

  it('runs check-expiry and build via real node subprocess in an isolated temp dir with zero node_modules', () => {
    const repoRoot = fileURLToPath(new URL('..', import.meta.url))
    const isolated = makeFixtureRepo()
    mkdirSync(join(isolated, 'scripts'), { recursive: true })
    mkdirSync(join(isolated, 'src'), { recursive: true })
    for (const rel of [
      'scripts/sponsors-rollout.mjs',
      'scripts/sponsors.mjs',
      'src/tarball.ts',
      'src/sponsors-keys.ts',
      'src/sponsors-verify.ts',
    ]) {
      copyFileSync(join(repoRoot, rel), join(isolated, rel))
    }
    expect(existsSync(join(isolated, 'node_modules'))).toBe(false)

    const expiryOut = execFileSync(
      process.execPath,
      ['scripts/sponsors-rollout.mjs', 'check-expiry'],
      { cwd: isolated, encoding: 'utf8' },
    )
    expect(JSON.parse(expiryOut.trim())).toEqual({
      command: 'check-expiry',
      active: false,
      warn: false,
    })

    const buildOut = execFileSync(
      process.execPath,
      ['scripts/sponsors-rollout.mjs', 'build', '--out', 'dist/sponsors-market.json', '--pkg-dir', 'dist/pkg'],
      { cwd: isolated, encoding: 'utf8' },
    )
    const built = JSON.parse(buildOut.trim()) as { command: string; revision: number; pkgVersion: string }
    expect(built).toMatchObject({ command: 'build', revision: 10, pkgVersion: '1.0.10' })
    expect(existsSync(join(isolated, 'dist/sponsors-market.json'))).toBe(true)
    expect(existsSync(join(isolated, 'dist/pkg/package.json'))).toBe(true)
  })
})
