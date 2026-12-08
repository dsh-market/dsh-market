import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MARKET_INSTALL_ACTION,
  marketInstallDetailsSchema,
  registerMarketActionCards,
  resolveCatalogPlugin,
  setActionCardBridge,
  type ActionCardBridge,
  type ActionCardKindLike,
  type ActionCardProposalLike,
  type ActionCardsServiceLike,
  type MarketInstallCardDetails,
} from '../src/action-cards.ts'
import type { Registry } from '../src/registry.ts'

function catalogWith(names: string[]): Registry {
  return {
    updated: '2026-12-08',
    count: names.length,
    categories: { tools: { zh: '工具', en: 'Tools' } },
    plugins: names.map(name => ({
      name,
      owner: 'acme',
      url: `https://github.com/acme/${name.replace(/^@[^/]+\//, '')}`,
      category: 'tools',
      description: { zh: `${name} 描述`, en: `${name} desc` },
      npm: name,
      install: name,
      added: '2026-12-08',
    })),
  }
}

function makeProposal(details: MarketInstallCardDetails): ActionCardProposalLike<MarketInstallCardDetails> {
  return {
    cardId: 'card-1',
    turn: 1,
    action: MARKET_INSTALL_ACTION,
    title: 'Install plugin',
    brief: 'A helpful plugin',
    details,
  }
}

afterEach(() => {
  setActionCardBridge(null)
})

describe('native Action Cards (dsh_market_install_plugin)', () => {
  it('validates proposal details structurally without zod', () => {
    expect(marketInstallDetailsSchema.safeParse({ name: '@acme/cool-plugin', reason: 'Helps you' }))
      .toEqual({ success: true, data: { name: '@acme/cool-plugin', reason: 'Helps you' } })
    expect(marketInstallDetailsSchema.safeParse({ name: '  plain-pkg  ' }))
      .toEqual({ success: true, data: { name: 'plain-pkg' } })

    expect(marketInstallDetailsSchema.safeParse(null).success).toBe(false)
    expect(marketInstallDetailsSchema.safeParse([]).success).toBe(false)
    expect(marketInstallDetailsSchema.safeParse({ name: '' }).success).toBe(false)
    expect(marketInstallDetailsSchema.safeParse({ name: 'bad\nline' }).success).toBe(false)
    expect(marketInstallDetailsSchema.safeParse({ name: 'a'.repeat(215) }).success).toBe(false)
  })

  it('resolves catalog plugins by exact npm name or case-insensitive catalog name', () => {
    const registry = catalogWith(['@acme/helper', 'MyPlugin'])
    expect(resolveCatalogPlugin(registry, '@acme/helper')?.name).toBe('@acme/helper')
    expect(resolveCatalogPlugin(registry, 'myplugin')?.name).toBe('MyPlugin')
    expect(resolveCatalogPlugin(registry, 'missing')).toBeUndefined()
  })

  it('reconciles already-installed plugins as already-installed', async () => {
    let registered: ActionCardKindLike<MarketInstallCardDetails> | null = null
    const record = vi.fn()
    const service: ActionCardsServiceLike = {
      register: vi.fn((kind) => {
        registered = kind as unknown as ActionCardKindLike<MarketInstallCardDetails>
        return () => {}
      }),
      record,
    }
    const bridge: ActionCardBridge = {
      readInstalled: () => ({ 'dsh-hello': '^1.0.0' }),
      installByUrl: vi.fn(async () => ({ ok: true })),
    }
    setActionCardBridge(bridge)

    const dispose = registerMarketActionCards(service, {
      loadRegistry: async () => catalogWith(['dsh-hello']),
    })
    expect(registered).not.toBeNull()

    const agent = { id: 'agent-1' }
    await registered!.reconcile!(agent, makeProposal({ name: 'dsh-hello' }))
    expect(record).toHaveBeenCalledWith(agent, {
      cardId: 'card-1',
      action: MARKET_INSTALL_ACTION,
      phase: 'already-installed',
      data: { name: 'dsh-hello' },
    })
    // Prototype keys on plain objects must never match as installed.
    record.mockClear()
    await registered!.reconcile!(agent, makeProposal({ name: 'toString' }))
    expect(record).not.toHaveBeenCalled()
    dispose()
  })

  it('refuses installing packages not in the loaded catalog (security boundary)', async () => {
    let registered: ActionCardKindLike<MarketInstallCardDetails> | null = null
    const record = vi.fn()
    const service: ActionCardsServiceLike = {
      register: vi.fn((kind) => {
        registered = kind as unknown as ActionCardKindLike<MarketInstallCardDetails>
        return () => {}
      }),
      record,
    }
    const bridge: ActionCardBridge = {
      readInstalled: () => ({}),
      installByUrl: vi.fn(async () => ({ ok: true })),
    }
    setActionCardBridge(bridge)

    const dispose = registerMarketActionCards(service, {
      loadRegistry: async () => catalogWith(['dsh-allowed']),
    })
    const outcome = await registered!.act({ id: 'agent-1' }, makeProposal({ name: 'evil-unlisted-pkg' }), 'install')
    expect(outcome).toEqual({ status: 'refused', reason: 'not-in-catalog' })
    expect(bridge.installByUrl).not.toHaveBeenCalled()
    expect(record).not.toHaveBeenCalled()
    dispose()
  })

  it('installs catalog plugins via the bridge, recording installing and final restartRequired state', async () => {
    let registered: ActionCardKindLike<MarketInstallCardDetails> | null = null
    const record = vi.fn()
    const service: ActionCardsServiceLike = {
      register: vi.fn((kind) => {
        registered = kind as unknown as ActionCardKindLike<MarketInstallCardDetails>
        return () => {}
      }),
      record,
    }
    const bridge: ActionCardBridge = {
      readInstalled: () => ({}),
      installByUrl: vi.fn(async () => ({ ok: true, restartRequired: true })),
    }
    setActionCardBridge(bridge)

    const dispose = registerMarketActionCards(service, {
      loadRegistry: async () => catalogWith(['@acme/useful']),
    })
    const agent = { id: 'agent-1' }
    const outcome = await registered!.act(agent, makeProposal({ name: '@acme/useful' }), 'install')

    expect(record).toHaveBeenNthCalledWith(1, agent, {
      cardId: 'card-1',
      action: MARKET_INSTALL_ACTION,
      phase: 'installing',
      data: { name: '@acme/useful' },
    })
    expect(bridge.installByUrl).toHaveBeenCalledWith('https://github.com/acme/useful')
    expect(outcome).toEqual({
      status: 'settled',
      decision: {
        cardId: 'card-1',
        action: MARKET_INSTALL_ACTION,
        phase: 'installed',
        data: { name: '@acme/useful', restartRequired: true },
      },
    })
    expect(record).toHaveBeenNthCalledWith(2, agent, (outcome as { decision: unknown }).decision)
    dispose()
  })

  it('records failed decision when install fails', async () => {
    let registered: ActionCardKindLike<MarketInstallCardDetails> | null = null
    const record = vi.fn()
    const service: ActionCardsServiceLike = {
      register: vi.fn((kind) => {
        registered = kind as unknown as ActionCardKindLike<MarketInstallCardDetails>
        return () => {}
      }),
      record,
    }
    const bridge: ActionCardBridge = {
      readInstalled: () => ({}),
      installByUrl: vi.fn(async () => ({ ok: false, error: 'network timeout' })),
    }
    setActionCardBridge(bridge)

    const dispose = registerMarketActionCards(service, {
      loadRegistry: async () => catalogWith(['dsh-broken']),
    })
    const outcome = await registered!.act({ id: 'agent-1' }, makeProposal({ name: 'dsh-broken' }), 'install')
    expect(outcome).toEqual({
      status: 'settled',
      decision: {
        cardId: 'card-1',
        action: MARKET_INSTALL_ACTION,
        phase: 'failed',
        data: { name: 'dsh-broken', error: 'network timeout' },
      },
    })
    dispose()
  })

  it('registers optional skillProvider with full dsh-skill candidate & content definition (#1375) and disposes cleanly', async () => {
    const disposeCard = vi.fn()
    const disposeSkill = vi.fn()
    const skillProviderObj = { id: 'market-skill-provider' }
    let capturedCandidate: unknown
    let capturedGet: ((listed?: unknown) => Promise<unknown>) | undefined
    const service: ActionCardsServiceLike = {
      register: vi.fn(() => disposeCard),
      record: vi.fn(),
      skillProvider: vi.fn((candidate, get) => {
        capturedCandidate = candidate
        capturedGet = get as (listed?: unknown) => Promise<unknown>
        return skillProviderObj
      }),
    }
    const skills = { registerProvider: vi.fn(() => disposeSkill) }

    const dispose = registerMarketActionCards(service, {
      loadRegistry: async () => catalogWith([]),
      skills,
    })
    expect(service.skillProvider).toHaveBeenCalledTimes(1)
    expect(skills.registerProvider).toHaveBeenCalledWith(skillProviderObj)

    // Mirror `@deepseek-ai/dsh-skill`'s exact `validateCandidate` contract (#1375, #1377):
    // kebab-case name, non-empty description, boolean invocation policy, string
    // source & provider (non-reserved, matching provider.name), finite rank, and
    // optional string `whenToUse` / `path`.
    const candidate = capturedCandidate as Record<string, unknown>
    expect(candidate).toEqual({
      name: 'dsh-market-install-card',
      description: expect.any(String),
      invocation: { modelInvocable: true, userInvocable: false },
      provider: 'dsh-market',
      source: 'bundled',
      rank: 600,
      locator: null,
    })
    expect(candidate.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    expect((candidate.description as string).length).toBeGreaterThan(0)
    expect(typeof candidate.source).toBe('string')
    expect(typeof candidate.provider).toBe('string')
    expect(candidate.provider).not.toBe('runtime')
    expect(typeof candidate.rank === 'number' && Number.isFinite(candidate.rank)).toBe(true)
    expect(candidate.whenToUse === undefined || typeof candidate.whenToUse === 'string').toBe(true)
    expect(candidate.path === undefined || typeof candidate.path === 'string').toBe(true)

    // Mirror `@deepseek-ai/dsh-skill`'s exact `validateDefinition` contract:
    // carries `content` (string, not `body`), matches candidate name, and omits
    // discovery-only `rank` / `locator`.
    const definition = await capturedGet!(capturedCandidate) as Record<string, unknown>
    expect(definition).toMatchObject({
      name: candidate.name,
      description: candidate.description,
      invocation: { modelInvocable: true, userInvocable: false },
      provider: candidate.provider,
      source: candidate.source,
      content: expect.stringContaining(MARKET_INSTALL_ACTION),
    })
    expect(typeof definition.content).toBe('string')
    expect((definition.content as string).length).toBeGreaterThan(0)
    expect(definition.whenToUse === undefined || typeof definition.whenToUse === 'string').toBe(true)
    expect(definition.path === undefined || typeof definition.path === 'string').toBe(true)
    expect(definition).not.toHaveProperty('body')
    expect(definition).not.toHaveProperty('rank')
    expect(definition).not.toHaveProperty('locator')

    // Calling `get()` without `listed` (defensive fallback) must still produce a valid definition.
    const fallbackDefinition = await capturedGet!() as Record<string, unknown>
    expect(fallbackDefinition).toEqual(definition)

    dispose()
    expect(disposeCard).toHaveBeenCalledTimes(1)
    expect(disposeSkill).toHaveBeenCalledTimes(1)
  })
})
