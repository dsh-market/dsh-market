/**
 * Native DSH Action Cards integration (`@deepseek-ai/dsh-action-cards`, 0.2.2+ / 0.2.3-alpha).
 *
 * Registers the `dsh_market_install_plugin` card kind when the host provides
 * `ctx.actionCards`, so the assistant can propose clickable community-plugin
 * install cards right below chat answers with persistent decision state and
 * automatic reconciliation against the profile's installed packages.
 *
 * Security invariants (SECURITY.md):
 * - Zero runtime `zod` dependency: uses a strict structural `safeParse` matching
 *   `dsh-action-cards`'s runtime contract.
 * - Never installs an arbitrary model-supplied specifier: `details.name` is
 *   matched strictly against the server's loaded catalog (`loadRegistry()`), and
 *   installation runs through the market's own `/dsh-market/install` pipeline
 *   (which enforces policy `allow`/`deny`, mutation locking, and compatibility gates).
 * - Requires `{ global: true, writes: true }` on the `install` verb so read-only
 *   sessions or non-owner peers cannot trigger installs.
 */

import { logEvent } from './log.ts'
import type { Registry, RegistryPlugin } from './registry.ts'

export const MARKET_INSTALL_ACTION = 'dsh_market_install_plugin'

export interface MarketInstallCardDetails {
  readonly name: string
  readonly reason?: string
}

export interface ActionCardProposalLike<Details = Record<string, unknown>> {
  readonly cardId: string
  readonly turn: number
  readonly action: string
  readonly title: string
  readonly brief: string
  readonly details: Details
}

export interface ActionCardDecisionLike {
  readonly cardId: string
  readonly action: string
  readonly phase: string
  readonly data?: Readonly<Record<string, unknown>>
}

export type ActionCardResultLike =
  | { readonly status: 'accepted' }
  | { readonly status: 'settled'; readonly decision: ActionCardDecisionLike }
  | { readonly status: 'refused'; readonly reason: string }
  | { readonly status: 'unconfirmed'; readonly reason: string }

export interface ActionCardKindLike<Details> {
  readonly action: string
  readonly details: {
    safeParse(input: unknown): { success: true; data: Details } | { success: false }
  }
  readonly verbs: Readonly<Record<string, { readonly global?: true; readonly writes?: true }>>
  readonly openPhases?: readonly string[]
  readonly statusGuidance?: string
  readonly statusFields?: readonly string[]
  reconcile?(agent: unknown, proposal: ActionCardProposalLike<Details>): Promise<void>
  act(
    agent: unknown,
    proposal: ActionCardProposalLike<Details>,
    verb: string,
    payload?: Readonly<Record<string, unknown>>,
  ): Promise<ActionCardResultLike>
}

/**
 * Catalog entry the host validates through `@deepseek-ai/dsh-skill` (`SkillCandidate`).
 * `provider` doubles as the provider name the host registers, so it must be present
 * and must equal the entry it lists.
 */
export interface SkillCandidateLike {
  readonly name: string
  readonly description: string
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean }
  readonly source: string
  readonly provider: string
  readonly rank: number
  readonly locator: unknown
}

/**
 * Loaded definition the host validates separately (`SkillDefinition`): the same
 * identity fields plus the body, which the loader reads from `content`.
 */
export interface SkillDefinitionLike extends SkillCandidateLike {
  readonly content: string
}

export interface ActionCardsServiceLike {
  register<Details>(kind: ActionCardKindLike<Details>): () => void
  record(agent: unknown, decision: ActionCardDecisionLike): void
  skillProvider?(candidate: SkillCandidateLike, get: () => Promise<SkillDefinitionLike>): unknown
}

export interface SkillsServiceLike {
  registerProvider?(factory: unknown): () => void
}

export interface ActionCardInstallOutcome {
  ok: boolean
  hot?: boolean
  restartRequired?: boolean
  error?: string
}

export interface ActionCardBridge {
  readInstalled(): Record<string, string>
  installByUrl(url: string): Promise<ActionCardInstallOutcome>
}

let activeBridge: ActionCardBridge | null = null

export function setActionCardBridge(bridge: ActionCardBridge | null): void {
  activeBridge = bridge
}

export function currentActionCardBridge(): ActionCardBridge | null {
  return activeBridge
}

/** Structural validator for `dsh_market_install_plugin` card details (no zod runtime dependency). */
export const marketInstallDetailsSchema = {
  safeParse(input: unknown): { success: true; data: MarketInstallCardDetails } | { success: false } {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return { success: false }
    const record = input as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (name === '' || name.length > 214 || /[\r\n\0]/.test(name)) return { success: false }
    const reason = typeof record.reason === 'string' && record.reason.trim() !== ''
      ? record.reason.trim().slice(0, 240)
      : undefined
    return {
      success: true,
      data: { name, ...(reason === undefined ? {} : { reason }) },
    }
  },
}

/** Find a catalog entry by exact npm package name or catalog plugin name. */
export function resolveCatalogPlugin(registry: Registry, requestedName: string): RegistryPlugin | undefined {
  const trimmed = requestedName.trim()
  if (trimmed === '') return undefined
  const byNpm = registry.plugins.find(plugin => plugin.npm === trimmed)
  if (byNpm !== undefined) return byNpm
  const lower = trimmed.toLowerCase()
  return registry.plugins.find(plugin => plugin.name.toLowerCase() === lower)
}

function installedKeyOf(installed: Record<string, string>, requestedName: string, entry?: RegistryPlugin): string | undefined {
  if (entry?.npm != null && Object.hasOwn(installed, entry.npm)) return entry.npm
  if (Object.hasOwn(installed, requestedName)) return requestedName
  if (entry !== undefined && Object.hasOwn(installed, entry.name)) return entry.name
  return undefined
}

/** Cap error text while keeping both halves of `"中文 / English"` bilingual messages intact. */
function truncateBilingualError(message: string, maxPerSide = 220): string {
  const trimmed = message.trim()
  const sep = ' / '
  const idx = trimmed.indexOf(sep)
  if (idx < 0) return trimmed.slice(0, maxPerSide)
  const zh = trimmed.slice(0, idx).trim().slice(0, maxPerSide)
  const en = trimmed.slice(idx + sep.length).trim().slice(0, maxPerSide)
  return `${zh}${sep}${en}`
}

/**
 * Catalog entry handed to the host's `actionCards.skillProvider(candidate, get)`.
 *
 * The host passes the candidate through to `ctx.skills` verbatim: `skillProvider`
 * derives the provider name from `candidate.provider`, lists the candidate as-is,
 * and `@deepseek-ai/dsh-skill` then validates it as a full candidate (name,
 * description, invocation, source, provider, rank). A partial object throws inside
 * the skill collection that runs on every turn, which fails the whole turn instead
 * of just this skill — so every field the contract requires is spelled out here.
 */
const SKILL_CANDIDATE = {
  name: 'dsh-market-install-card',
  description: 'Offer a clickable community plugin install card below an answer when recommending a plugin from dsh-market.',
  invocation: { modelInvocable: true, userInvocable: false },
  provider: 'dsh-market',
  source: 'bundled',
  // Same precedence as the host's packaged skill providers (`BUNDLED_SKILL_RANK`);
  // the name is market-only, so the rank only decides ties with a same-named user skill.
  rank: 600,
  locator: null,
}

const SKILL_BODY = [
  'When the user asks for or could clearly benefit from a community DSH plugin that is listed in dsh-market, you may append an `action-card` fenced JSON block below your answer so they can install it in one click.',
  '',
  'Format:',
  '```action-card',
  '{',
  `  "action": "${MARKET_INSTALL_ACTION}",`,
  '  "title": "<short plugin title>",',
  '  "brief": "<one short sentence explaining what it does for the user>",',
  '  "details": {',
  '    "name": "<exact npm package name or catalog name>",',
  '    "reason": "<optional short note on why it fits>"',
  '  }',
  '}',
  '```',
  '',
  'Rules:',
  '- Only suggest plugins you are confident exist in the user\'s configured dsh-market catalog; the host refuses any name not present in the loaded catalog.',
  '- Never fabricate a package name or URL. Prefer the exact npm package name.',
  '- Offer at most one card per answer unless the user explicitly asks to compare multiple options.',
].join('\n')

/**
 * Register the `dsh_market_install_plugin` Action Card kind (and optional skill
 * provider) against the host's `actionCards` service. Returns a disposer.
 */
export function registerMarketActionCards(
  actionCards: ActionCardsServiceLike,
  deps: {
    loadRegistry: () => Promise<Registry>
    bridge?: () => ActionCardBridge | null
    skills?: SkillsServiceLike
  },
): () => void {
  const getBridge = deps.bridge ?? currentActionCardBridge

  const disposeKind = actionCards.register<MarketInstallCardDetails>({
    action: MARKET_INSTALL_ACTION,
    details: marketInstallDetailsSchema,
    verbs: {
      install: { global: true, writes: true },
    },
    openPhases: ['failed', 'unconfirmed'],
    statusGuidance: 'Community plugin card decisions reflect the profile installation state.',
    statusFields: ['name', 'restartRequired'],

    async reconcile(agent, proposal) {
      const bridge = getBridge()
      if (bridge === null) return
      const installed = bridge.readInstalled()
      let entry: RegistryPlugin | undefined
      try {
        entry = resolveCatalogPlugin(await deps.loadRegistry(), proposal.details.name)
      } catch {
        entry = undefined
      }
      const key = installedKeyOf(installed, proposal.details.name, entry)
      if (key !== undefined) {
        actionCards.record(agent, {
          cardId: proposal.cardId,
          action: MARKET_INSTALL_ACTION,
          phase: 'already-installed',
          data: { name: key },
        })
      }
    },

    async act(agent, proposal, verb) {
      if (verb !== 'install') return { status: 'refused', reason: 'unavailable' }
      const bridge = getBridge()
      if (bridge === null) return { status: 'refused', reason: 'unavailable' }

      let registry: Registry
      try {
        registry = await deps.loadRegistry()
      } catch (error) {
        logEvent('warn', 'action-card', `catalog load failed for ${proposal.details.name}: ${error instanceof Error ? error.message : String(error)}`)
        return { status: 'refused', reason: 'unavailable' }
      }
      const entry = resolveCatalogPlugin(registry, proposal.details.name)
      if (entry === undefined) {
        logEvent('warn', 'action-card', `rejected card install not in loaded catalog: ${proposal.details.name}`)
        return { status: 'refused', reason: 'not-in-catalog' }
      }

      const existing = installedKeyOf(bridge.readInstalled(), proposal.details.name, entry)
      if (existing !== undefined) {
        const decision: ActionCardDecisionLike = {
          cardId: proposal.cardId,
          action: MARKET_INSTALL_ACTION,
          phase: 'already-installed',
          data: { name: existing },
        }
        actionCards.record(agent, decision)
        return { status: 'settled', decision }
      }

      actionCards.record(agent, {
        cardId: proposal.cardId,
        action: MARKET_INSTALL_ACTION,
        phase: 'installing',
        data: { name: entry.npm ?? entry.name },
      })

      try {
        const outcome = await bridge.installByUrl(entry.url)
        if (outcome.ok) {
          const decision: ActionCardDecisionLike = {
            cardId: proposal.cardId,
            action: MARKET_INSTALL_ACTION,
            phase: 'installed',
            data: {
              name: entry.npm ?? entry.name,
              ...(outcome.restartRequired === true ? { restartRequired: true } : {}),
            },
          }
          actionCards.record(agent, decision)
          return { status: 'settled', decision }
        }
        const decision: ActionCardDecisionLike = {
          cardId: proposal.cardId,
          action: MARKET_INSTALL_ACTION,
          phase: 'failed',
          data: {
            name: entry.npm ?? entry.name,
            ...(outcome.error !== undefined && outcome.error !== '' ? { error: truncateBilingualError(outcome.error) } : {}),
          },
        }
        actionCards.record(agent, decision)
        return { status: 'settled', decision }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logEvent('error', 'action-card', `install failed for ${entry.name}: ${message}`)
        const decision: ActionCardDecisionLike = {
          cardId: proposal.cardId,
          action: MARKET_INSTALL_ACTION,
          phase: 'failed',
          data: { name: entry.npm ?? entry.name, error: truncateBilingualError(message) },
        }
        actionCards.record(agent, decision)
        return { status: 'settled', decision }
      }
    },
  })

  const disposeSkill = deps.skills !== undefined
    ? registerMarketActionCardSkill(actionCards, deps.skills)
    : undefined

  return () => {
    try { disposeSkill?.() } catch { /* ignore */ }
    try { disposeKind() } catch { /* ignore */ }
  }
}

/**
 * Register the optional Action Card skill provider once `skills` is available
 * (supports hosts where `skills` mounts after `actionCards` or reloads).
 */
export function registerMarketActionCardSkill(
  actionCards: ActionCardsServiceLike,
  skills: SkillsServiceLike,
): () => void {
  if (typeof actionCards.skillProvider !== 'function' || typeof skills.registerProvider !== 'function') {
    return () => {}
  }
  try {
    const providerFactory = actionCards.skillProvider(SKILL_CANDIDATE, async () => ({
      ...SKILL_CANDIDATE,
      // The loader validates the definition separately from the catalog entry and
      // reads the body from `content`; `body` is not part of that contract.
      content: SKILL_BODY,
    }))
    const dispose = skills.registerProvider(providerFactory)
    return typeof dispose === 'function' ? dispose : () => {}
  } catch (error) {
    logEvent('warn', 'action-card', `skill provider registration skipped: ${error instanceof Error ? error.message : String(error)}`)
    return () => {}
  }
}
