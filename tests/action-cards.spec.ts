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

  /**
   * The host passes the candidate straight through: `actionCards.skillProvider`
   * names the provider after `candidate.provider` and lists the candidate verbatim,
   * then `@deepseek-ai/dsh-skill` validates it as a candidate (name, description,
   * invocation, source, provider, rank, locator) and, on load, as a definition
   * (same identity plus `content`). A missing field throws inside the skill
   * collection that every turn runs, so the whole turn fails (#1375).
   */
  it('registers a skill candidate the host can both list and load (#1375)', async () => {
    const disposeCard = vi.fn()
    const disposeSkill = vi.fn()
    let provider: { name: string; list(): Promise<unknown[]>; get(c: unknown, o: unknown): Promise<Record<string, unknown>> } | undefined
    const service: ActionCardsServiceLike = {
      register: vi.fn(() => disposeCard),
      record: vi.fn(),
      skillProvider: vi.fn((candidate, get) => (control: { signal: AbortSignal }) => {
        expect(control.signal).toBeInstanceOf(AbortSignal)
        provider = { name: candidate.provider, list: () => Promise.resolve([candidate]), get }
        return provider
      }),
    }
    const skills = {
      registerProvider: vi.fn((create: (control: { signal: AbortSignal; invalidate(): void }) => unknown) => {
        create({ signal: new AbortController().signal, invalidate: () => {} })
        return disposeSkill
      }),
    }

    const dispose = registerMarketActionCards(service, {
      loadRegistry: async () => catalogWith([]),
      skills,
    })

    expect(provider).toBeDefined()
    expect(provider!.name).toBe('dsh-market')

    const [candidate] = await provider!.list() as [Record<string, unknown>]
    expect(typeof candidate.name).toBe('string')
    expect(typeof candidate.description).toBe('string')
    expect(candidate.invocation).toEqual({ modelInvocable: true, userInvocable: false })
    expect(typeof candidate.source).toBe('string')
    expect(candidate.provider).toBe(provider!.name)
    expect(typeof candidate.rank).toBe('number')

    const definition = await provider!.get(candidate, {})
    expect(definition.name).toBe(candidate.name)
    expect(definition.description).toBe(candidate.description)
    expect(definition.provider).toBe(provider!.name)
    expect(typeof definition.source).toBe('string')
    expect(typeof definition.invocation).toBe('object')
    expect(typeof definition.content).toBe('string')
    expect(definition.content).toContain(MARKET_INSTALL_ACTION)
    expect(definition.content).not.toBe('')

    dispose()
    expect(disposeCard).toHaveBeenCalledTimes(1)
    expect(disposeSkill).toHaveBeenCalledTimes(1)
  })
})
