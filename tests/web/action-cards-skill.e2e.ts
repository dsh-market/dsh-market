/**
 * Real-host smoke test for the market's native Action Card skill provider
 * (#1375, #1377).
 *
 * Why this exists: unit tests mock `actionCards.skillProvider` and `skills`, so
 * a shape mismatch with the host's real `@deepseek-ai/dsh-skill` validator
 * (`validateCandidate` / `validateDefinition`) can slip past mocks and break
 * every chat turn's skill-catalog build on hosts that wire `skills` +
 * `actionCards` (such as DSH 0.2.3-alpha.4+).
 *
 * Here we mount a tiny probe plugin inside the REAL booted host that invokes
 * `ctx.skills.list()` and `ctx.skills.get('dsh-market-install-card')` — the
 * exact host validation path executed during `turn/start`.
 */

import { execSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { dshAvailable, dshCommand, launchMarketScaffold } from './scaffold.ts'
import type { WebScaffold } from './scaffold.ts'

const HAS_DSH = dshAvailable()

/** Hosts from 0.2.3-alpha onward wire both `skills` and `actionCards` in the web profile. */
function hostRequiresActionCardSkills(): boolean {
  const command = dshCommand()
  if (command === null) return false
  try {
    const out = execSync(`${command} --version`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim()
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(out)
    if (match === null) return false
    const major = Number(match[1])
    const minor = Number(match[2])
    const patch = Number(match[3])
    return major > 0 || minor > 2 || (minor === 2 && patch >= 3)
  } catch {
    return false
  }
}

interface SkillProbeReport {
  booted: boolean
  hasSkills: boolean
  hasActionCards: boolean
  skillCount?: number
  marketSkill?: {
    name?: string
    description?: string
    provider?: string
    source?: string
    invocation?: { modelInvocable?: boolean; userInvocable?: boolean }
  } | null
  marketDefinition?: {
    name?: string
    provider?: string
    source?: string
    content?: string
  } | null
  error?: { name?: string; code?: string; message?: string } | string | null
}

describe.skipIf(!HAS_DSH).sequential('web e2e: real-host skill catalog accepts dsh-market Action Card provider (#1375, #1377)', () => {
  let scaffold: WebScaffold

  beforeAll(async () => {
    scaffold = await launchMarketScaffold()
  }, 600_000)

  afterAll(async () => {
    await scaffold?.close()
  })

  it('resolves ctx.skills.list() and ctx.skills.get("dsh-market-install-card") without SKILL_INVALID_DEFINITION', async () => {
    const profileDir = join(scaffold.home, 'profiles', 'web')
    const reportPath = join(scaffold.home, 'action-cards-skill-probe.json')

    writeFileSync(join(profileDir, 'action-cards-skill-probe.mjs'), `
import { renameSync, writeFileSync } from 'node:fs'
const reportPath = ${JSON.stringify(reportPath)}
function writeReport(payload) {
  const tmp = reportPath + '.tmp'
  writeFileSync(tmp, JSON.stringify(payload, null, 2))
  renameSync(tmp, reportPath)
}
export function apply(ctx) {
  let hasActionCards = false
  let skillsInjected = false
  ctx.on('ready', () => {
    if (!skillsInjected) {
      writeReport({ booted: true, hasSkills: false, hasActionCards, error: null })
    }
  })
  ctx.inject(['actionCards'], () => {
    hasActionCards = true
  })
  ctx.inject(['skills'], (skillsCtx) => {
    skillsInjected = true
    let running = false
    let queued = false
    const probe = async () => {
      if (running) { queued = true; return }
      running = true
      try {
        do {
          queued = false
          const actionCardsPresent = hasActionCards || Boolean(skillsCtx.get?.('actionCards'))
          const list = await skillsCtx.skills.list()
          const match = list.find(entry => entry.name === 'dsh-market-install-card') ?? null
          const definition = match !== null ? await skillsCtx.skills.get('dsh-market-install-card') : null
          writeReport({
            booted: true,
            hasSkills: true,
            hasActionCards: actionCardsPresent,
            skillCount: list.length,
            marketSkill: match,
            marketDefinition: definition ?? null,
            error: null,
          })
        } while (queued)
      } catch (error) {
        writeReport({
          booted: true,
          hasSkills: true,
          hasActionCards: hasActionCards || Boolean(skillsCtx.get?.('actionCards')),
          error: error instanceof Error
            ? { name: error.name, code: error.code, message: error.message }
            : String(error),
        })
      } finally {
        running = false
      }
    }
    skillsCtx.on('skills/change', () => { void probe() })
    skillsCtx.inject(['actionCards'], () => {
      hasActionCards = true
      void probe()
    })
    void probe()
  })
}
`)

    writeFileSync(join(profileDir, 'cordis.patch.yml'), JSON.stringify([
      { insert: [{ id: 'action-cards-skill-probe', name: './action-cards-skill-probe.mjs' }] },
    ]))

    await scaffold.restart()

    const readReport = (): SkillProbeReport | null => {
      if (!existsSync(reportPath)) return null
      try {
        return JSON.parse(readFileSync(reportPath, 'utf8')) as SkillProbeReport
      } catch {
        return null
      }
    }

    const expectActionCards = hostRequiresActionCardSkills()

    await vi.waitFor(() => {
      const report = readReport()
      expect(report?.booted).toBe(true)
      expect(report!.error, `host skill catalog threw: ${JSON.stringify(report!.error)}`).toBeNull()
      if (expectActionCards || (report!.hasSkills && report!.hasActionCards)) {
        expect(report!.hasSkills).toBe(true)
        expect(report!.hasActionCards).toBe(true)
        expect(report!.marketSkill).not.toBeNull()
        expect(report!.marketDefinition).not.toBeNull()
      }
    }, { timeout: 30_000, interval: 250 })

    const finalReport = readReport()!
    expect(finalReport.error).toBeNull()

    if (expectActionCards || (finalReport.hasSkills && finalReport.hasActionCards)) {
      expect(finalReport.marketSkill).toMatchObject({
        name: 'dsh-market-install-card',
        provider: 'dsh-market',
        source: 'bundled',
        invocation: { modelInvocable: true, userInvocable: false },
      })
      expect(finalReport.marketDefinition).toMatchObject({
        name: 'dsh-market-install-card',
        provider: 'dsh-market',
        source: 'bundled',
      })
      expect(finalReport.marketDefinition?.content).toContain('dsh_market_install_plugin')
    }
  }, 300_000)
})
