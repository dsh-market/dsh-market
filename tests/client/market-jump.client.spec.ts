// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RegistryPlugin } from '../../src/client/market-data.ts'
import { createHostNavigation } from '../../src/client/host-navigation.ts'
import { claimOpenPlugin, pendingOpenPlugin } from '../../src/client/open-request.ts'
import {
  installMarketJumpListeners,
  MARKET_OPEN_EVENT,
  matchPluginTarget,
  openMarketTarget,
  parseMarketJumpUri,
} from '../../src/client/market-jump.ts'
import { goToMarket } from '../../src/client/FindPluginCard.tsx'

function drainPending(): void {
  const cur = pendingOpenPlugin()
  if (cur !== null) claimOpenPlugin(cur)
}

const SAMPLE_PLUGINS: RegistryPlugin[] = [
  {
    name: 'dsh-context',
    owner: 'bowenliang123',
    url: 'https://github.com/bowenliang123/dsh-context',
    npm: 'dsh-context',
    category: 'tools',
  },
  {
    name: 'scoped-helper',
    owner: 'acme',
    url: 'https://github.com/acme/dsh-scoped-helper',
    npm: '@acme/dsh-scoped-helper',
    category: 'tools',
  },
  {
    name: 'git-only-plugin',
    owner: 'someone',
    url: 'https://github.com/someone/git-only-plugin',
    npm: null,
    category: 'tools',
  },
]

afterEach(() => {
  drainPending()
  document.body.innerHTML = ''
})

describe('parseMarketJumpUri', () => {
  it('parses primary generic dsh://market/install and detail URIs', () => {
    expect(parseMarketJumpUri('dsh://market/install/dsh-context')).toEqual({
      action: 'install',
      target: 'dsh-context',
    })
    expect(parseMarketJumpUri('dsh://market/detail/dsh-context')).toEqual({
      action: 'detail',
      target: 'dsh-context',
    })
    expect(parseMarketJumpUri('DSH://Market/Install/dsh-context')).toEqual({
      action: 'install',
      target: 'dsh-context',
    })
  })

  it('handles scoped npm packages, encoded targets, and query fallback', () => {
    expect(parseMarketJumpUri('dsh://market/install/@acme/dsh-scoped-helper')).toEqual({
      action: 'install',
      target: '@acme/dsh-scoped-helper',
    })
    expect(parseMarketJumpUri('dsh://market/install/%40acme%2Fdsh-scoped-helper')).toEqual({
      action: 'install',
      target: '@acme/dsh-scoped-helper',
    })
    expect(parseMarketJumpUri('dsh://market/install/https%3A%2F%2Fgithub.com%2Fbowenliang123%2Fdsh-context')).toEqual({
      action: 'install',
      target: 'https://github.com/bowenliang123/dsh-context',
    })
    expect(parseMarketJumpUri('dsh://market/install?target=dsh-context')).toEqual({
      action: 'install',
      target: 'dsh-context',
    })
  })

  it('parses compatibility alias dshmarket://go-install/<target>', () => {
    expect(parseMarketJumpUri('dshmarket://go-install/dsh-context')).toEqual({
      action: 'install',
      target: 'dsh-context',
    })
    expect(parseMarketJumpUri('dshmarket://go-install/@acme/dsh-scoped-helper')).toEqual({
      action: 'install',
      target: '@acme/dsh-scoped-helper',
    })
    expect(parseMarketJumpUri('dshmarket://go-install/%40acme%2Fdsh-scoped-helper')).toEqual({
      action: 'install',
      target: '@acme/dsh-scoped-helper',
    })
    expect(parseMarketJumpUri('dshmarket://detail/dsh-context')).toEqual({
      action: 'detail',
      target: 'dsh-context',
    })
  })

  it('rejects non-market URIs and malformed inputs', () => {
    expect(parseMarketJumpUri('')).toBeNull()
    expect(parseMarketJumpUri('dsh://open')).toBeNull()
    expect(parseMarketJumpUri('dsh://open/')).toBeNull()
    expect(parseMarketJumpUri('dsh://other/install/dsh-context')).toBeNull()
    expect(parseMarketJumpUri('dsh://market/unknown/dsh-context')).toBeNull()
    expect(parseMarketJumpUri('dsh://market/install/')).toBeNull()
    expect(parseMarketJumpUri('dshmarket://go-install/')).toBeNull()
    expect(parseMarketJumpUri('https://github.com/fkysly/dsh-market')).toBeNull()
    expect(parseMarketJumpUri('mailto:test@example.com')).toBeNull()
    expect(parseMarketJumpUri('javascript:alert(1)')).toBeNull()
  })
})

describe('matchPluginTarget', () => {
  it('matches by repository URL, npm package name, plugin name, and owner/repo', () => {
    expect(matchPluginTarget(SAMPLE_PLUGINS, 'https://github.com/bowenliang123/dsh-context')?.name).toBe('dsh-context')
    expect(matchPluginTarget(SAMPLE_PLUGINS, 'https://github.com/bowenliang123/dsh-context.git/')?.name).toBe('dsh-context')
    expect(matchPluginTarget(SAMPLE_PLUGINS, '@acme/dsh-scoped-helper')?.name).toBe('scoped-helper')
    expect(matchPluginTarget(SAMPLE_PLUGINS, 'DSH-CONTEXT')?.name).toBe('dsh-context')
    expect(matchPluginTarget(SAMPLE_PLUGINS, 'scoped-helper')?.name).toBe('scoped-helper')
    expect(matchPluginTarget(SAMPLE_PLUGINS, 'someone/git-only-plugin')?.name).toBe('git-only-plugin')
    expect(matchPluginTarget(SAMPLE_PLUGINS, 'acme/dsh-scoped-helper')?.name).toBe('scoped-helper')
    expect(matchPluginTarget(SAMPLE_PLUGINS, 'nonexistent-plugin')).toBeUndefined()
  })
})

describe('openMarketTarget & unified goToMarket', () => {
  it('queues immediately without navigating when market panel is already mounted', async () => {
    const root = document.createElement('div')
    root.setAttribute('data-dsh-market-root', 'true')
    document.body.appendChild(root)

    const openList = vi.fn()
    const nav = createHostNavigation()
    nav.attach({ openBundle: vi.fn(), openList })

    const ok = await openMarketTarget({ action: 'install', target: 'dsh-context' }, { navigation: nav, doc: document })
    expect(ok).toBe(true)
    expect(openList).not.toHaveBeenCalled()
    expect(pendingOpenPlugin()).toEqual({ action: 'install', target: 'dsh-context' })
  })

  it('opens Plugins page and clicks the dsh-market tab when unmounted', async () => {
    const tabClick = vi.fn()
    const openList = vi.fn(() => {
      const tab = document.createElement('button')
      tab.setAttribute('role', 'tab')
      tab.id = 'plugins-tab-dsh-market'
      tab.addEventListener('click', tabClick)
      document.body.appendChild(tab)
    })
    const nav = createHostNavigation()
    nav.attach({ openBundle: vi.fn(), openList })

    const ok = await goToMarket('https://github.com/bowenliang123/dsh-context', nav, document)
    expect(ok).toBe(true)
    expect(openList).toHaveBeenCalledTimes(1)
    expect(tabClick).toHaveBeenCalledTimes(1)
    expect(pendingOpenPlugin()).toEqual({ action: 'install', target: 'https://github.com/bowenliang123/dsh-context' })
  })

  it('falls back to layout.selectPanel when sidebar panel is registered and openList is absent', async () => {
    const selectPanel = vi.fn()
    const ok = await openMarketTarget('dsh://market/install/dsh-context', {
      getLayout: () => ({ selectPanel }),
      hasSidebarPanel: () => true,
      doc: document,
    })
    expect(ok).toBe(true)
    expect(selectPanel).toHaveBeenCalledWith('dsh-market')
    expect(pendingOpenPlugin()).toEqual({ action: 'install', target: 'dsh-context' })
  })
})

describe('installMarketJumpListeners', () => {
  it('intercepts dsh://market/install and dshmarket://go-install anchor clicks via dsh:market:open', () => {
    const root = document.createElement('div')
    root.setAttribute('data-dsh-market-root', 'true')
    document.body.appendChild(root)

    const dispose = installMarketJumpListeners({ doc: document }, window)
    try {
      const a1 = document.createElement('a')
      a1.setAttribute('href', 'dsh://market/install/dsh-context')
      const span = document.createElement('span')
      span.textContent = 'Install'
      a1.appendChild(span)
      document.body.appendChild(a1)

      const ev1 = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      span.dispatchEvent(ev1)
      expect(ev1.defaultPrevented).toBe(true)
      expect(pendingOpenPlugin()).toEqual({ action: 'install', target: 'dsh-context' })
      drainPending()

      const a2 = document.createElement('a')
      a2.setAttribute('href', 'dshmarket://go-install/@acme/dsh-scoped-helper')
      document.body.appendChild(a2)

      const ev2 = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      a2.dispatchEvent(ev2)
      expect(ev2.defaultPrevented).toBe(true)
      expect(pendingOpenPlugin()).toEqual({ action: 'install', target: '@acme/dsh-scoped-helper' })
    } finally {
      dispose()
    }
  })

  it('ignores non-market links, modifier clicks, and events already claimed by another market', () => {
    const root = document.createElement('div')
    root.setAttribute('data-dsh-market-root', 'true')
    document.body.appendChild(root)

    const dispose = installMarketJumpListeners({ doc: document }, window)
    try {
      // Unrelated link
      const ext = document.createElement('a')
      ext.setAttribute('href', 'https://example.com')
      document.body.appendChild(ext)
      const extEv = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      ext.dispatchEvent(extEv)
      expect(extEv.defaultPrevented).toBe(false)
      expect(pendingOpenPlugin()).toBeNull()

      // Modifier click on market link
      const marketLink = document.createElement('a')
      marketLink.setAttribute('href', 'dsh://market/install/dsh-context')
      document.body.appendChild(marketLink)
      const modEv = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true })
      marketLink.dispatchEvent(modEv)
      expect(modEv.defaultPrevented).toBe(false)
      expect(pendingOpenPlugin()).toBeNull()

      // Already claimed by another market
      const claimedEvent = new CustomEvent(MARKET_OPEN_EVENT, {
        cancelable: true,
        detail: { action: 'install', target: 'dsh-context' },
      })
      claimedEvent.preventDefault()
      window.dispatchEvent(claimedEvent)
      expect(pendingOpenPlugin()).toBeNull()
    } finally {
      dispose()
    }

    // After dispose, clicks and events are no longer intercepted
    const afterLink = document.createElement('a')
    afterLink.setAttribute('href', 'dsh://market/install/dsh-context')
    document.body.appendChild(afterLink)
    const afterEv = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    afterLink.dispatchEvent(afterEv)
    expect(afterEv.defaultPrevented).toBe(false)
    expect(pendingOpenPlugin()).toBeNull()
  })

  it('claims direct dsh:market:open CustomEvent dispatches', () => {
    const root = document.createElement('div')
    root.setAttribute('data-dsh-market-root', 'true')
    document.body.appendChild(root)

    const dispose = installMarketJumpListeners({ doc: document }, window)
    try {
      const ev = new CustomEvent(MARKET_OPEN_EVENT, {
        cancelable: true,
        detail: { action: 'detail', target: 'dsh-context' },
      })
      window.dispatchEvent(ev)
      expect(ev.defaultPrevented).toBe(true)
      expect(pendingOpenPlugin()).toEqual({ action: 'detail', target: 'dsh-context' })
    } finally {
      dispose()
    }
  })
})
