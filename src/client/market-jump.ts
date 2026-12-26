/**
 * Cross-plugin market jump protocol (Option A):
 *
 * 1. Primary generic URI: `dsh://market/install/<pkg-or-url>` (and `dsh://market/detail/<pkg-or-url>`)
 * 2. Compatibility alias: `dshmarket://go-install/<pkg-or-url>` (also `install` / `detail`)
 * 3. Any-market cancelable DOM event: `dsh:market:open` with `detail: { action: 'install' | 'detail', target: string }`
 * 4. Unified navigation pipeline shared with `/find-plugin` and `ctx.market.openPlugin(...)`
 */
import type { RegistryPlugin } from './market-data.ts'
import type { HostNavigationStore } from './host-navigation.ts'
import { requestOpenPlugin, type OpenPluginAction } from './open-request.ts'
import { findMarketTab } from './SettingsNotice.tsx'
import { SIDEBAR_PANEL_ID } from './sidebar-entry.ts'

/** Generic cancelable DOM event name any DSH market plugin can listen for and claim. */
export const MARKET_OPEN_EVENT = 'dsh:market:open'

export type MarketJumpAction = OpenPluginAction

export interface MarketOpenDetail {
  readonly action: MarketJumpAction
  readonly target: string
}

export interface MarketJumpHost {
  readonly navigation?: HostNavigationStore
  readonly getLayout?: () => { selectPanel(panelId: string | null): void } | undefined
  readonly hasSidebarPanel?: () => boolean
  readonly doc?: Document
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function cleanTarget(raw: string): string {
  const decoded = safeDecode(raw).trim()
  if (decoded === '') return ''
  // Keep full URLs intact (strip only trailing slashes on pathless/repo URLs if needed during match)
  return decoded.replace(/\/+$/, '')
}

/**
 * Parse a supported market jump URI into `{ action, target }`, or `null` for any other URL.
 *
 * Supported formats:
 * - `dsh://market/install/<pkg-or-url>` (or `?target=...`)
 * - `dsh://market/detail/<pkg-or-url>` (or `?target=...`)
 * - `dshmarket://go-install/<pkg-or-url>` (alias; also `install` and `detail`)
 */
export function parseMarketJumpUri(raw: string): MarketOpenDetail | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  const protocol = url.protocol.toLowerCase()
  const host = url.hostname.toLowerCase()

  if (protocol === 'dsh:') {
    if (host !== 'market') return null
    const path = url.pathname.replace(/^\/+/, '')
    const slash = path.indexOf('/')
    const actionSeg = (slash === -1 ? path : path.slice(0, slash)).toLowerCase()
    const rest = slash === -1 ? '' : path.slice(slash + 1)
    if (actionSeg !== 'install' && actionSeg !== 'detail') return null
    const rawTarget = rest !== '' ? rest : (url.searchParams.get('target') ?? '')
    const target = cleanTarget(rawTarget)
    return target === '' ? null : { action: actionSeg, target }
  }

  if (protocol === 'dshmarket:') {
    let action: MarketJumpAction | null = null
    if (host === 'go-install' || host === 'install') action = 'install'
    else if (host === 'detail') action = 'detail'
    if (action === null) return null
    const path = url.pathname.replace(/^\/+/, '')
    const rawTarget = path !== '' ? path : (url.searchParams.get('target') ?? '')
    const target = cleanTarget(rawTarget)
    return target === '' ? null : { action, target }
  }

  return null
}

function normalizeRepoUrl(raw: string): string {
  return raw.trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '')
}

function githubOwnerRepo(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.hostname.toLowerCase() !== 'github.com') return null
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/')
    if (parts.length < 2 || !parts[0] || !parts[1]) return null
    return `${parts[0]}/${parts[1]}`.toLowerCase()
  } catch {
    return null
  }
}

/**
 * Resolve a jump target (npm package name, plugin name, repository URL, or `owner/repo`)
 * against the loaded catalog entries.
 */
export function matchPluginTarget(plugins: readonly RegistryPlugin[], target: string): RegistryPlugin | undefined {
  const raw = target.trim()
  if (raw === '') return undefined
  const lower = raw.toLowerCase()
  const normUrl = normalizeRepoUrl(raw)

  // 1. Exact repository URL match (preserves /find-plugin behavior)
  const byUrl = plugins.find(p => normalizeRepoUrl(p.url) === normUrl)
  if (byUrl !== undefined) return byUrl

  // 2. Exact npm package name match (case-insensitive)
  const byNpm = plugins.find(p => typeof p.npm === 'string' && p.npm.trim().toLowerCase() === lower)
  if (byNpm !== undefined) return byNpm

  // 3. Exact catalog plugin name match (case-insensitive)
  const byName = plugins.find(p => p.name.trim().toLowerCase() === lower)
  if (byName !== undefined) return byName

  // 4. GitHub owner/repo shorthand (when not a URL and not a scoped npm package)
  if (!raw.includes('://') && !raw.startsWith('@') && raw.includes('/')) {
    const normSlug = lower.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
    const bySlug = plugins.find(p => {
      if (`${p.owner}/${p.name}`.toLowerCase() === normSlug) return true
      return githubOwnerRepo(p.url) === normSlug
    })
    if (bySlug !== undefined) return bySlug
  }

  return undefined
}

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Normalize string or object input into a validated `MarketOpenDetail`. */
export function normalizeMarketOpenInput(input: string | { readonly target: string; readonly action?: MarketJumpAction }): MarketOpenDetail | null {
  if (typeof input === 'string') {
    const parsed = parseMarketJumpUri(input)
    if (parsed !== null) return parsed
    const trimmed = input.trim()
    return trimmed === '' ? null : { action: 'install', target: trimmed }
  }
  const target = typeof input?.target === 'string' ? input.target.trim() : ''
  if (target === '') return null
  const action: MarketJumpAction = input.action === 'detail' ? 'detail' : 'install'
  return { action, target }
}

/**
 * Unified jump pipeline: queue the target and bring the market panel into view.
 * Shared by `/find-plugin`, URI link clicks, `dsh:market:open`, and `ctx.market.openPlugin()`.
 */
export async function openMarketTarget(
  input: string | { readonly target: string; readonly action?: MarketJumpAction },
  host: MarketJumpHost,
): Promise<boolean> {
  const detail = normalizeMarketOpenInput(input)
  if (detail === null) return false

  requestOpenPlugin(detail)

  const doc = host.doc ?? (typeof document !== 'undefined' ? document : undefined)
  // Already mounted in the active view: the pending request notifies MarketSection immediately.
  if (doc !== undefined && doc.querySelector('[data-dsh-market-root]') !== null) return true

  const nav = host.navigation?.get()
  if (nav?.openList !== undefined && doc !== undefined) {
    nav.openList()
    for (let i = 0; i < 75; i += 1) {
      if (doc.querySelector('[data-dsh-market-root]') !== null) return true
      const tab = findMarketTab(doc)
      if (tab !== null) {
        tab.click()
        return true
      }
      await wait(40)
    }
    return true
  }

  if (host.hasSidebarPanel?.() === true) {
    const layout = host.getLayout?.()
    if (layout !== undefined) {
      try {
        layout.selectPanel(SIDEBAR_PANEL_ID)
        return true
      } catch {
        return false
      }
    }
  }

  return false
}

function parseEventDetail(raw: unknown): MarketOpenDetail | null {
  if (typeof raw === 'string') return normalizeMarketOpenInput(raw)
  if (raw === null || typeof raw !== 'object') return null
  const record = raw as { action?: unknown; target?: unknown }
  if (typeof record.target !== 'string') return null
  const target = record.target.trim()
  if (target === '') return null
  const action: MarketJumpAction = record.action === 'detail' ? 'detail' : 'install'
  return { action, target }
}

/**
 * Install both the generic `dsh:market:open` event listener and the capture-phase
 * document click interceptor for `dsh://market/...` and `dshmarket://go-install/...`.
 * Returns a disposer that removes both listeners.
 */
export function installMarketJumpListeners(host: MarketJumpHost, win?: Window): () => void {
  const targetWin = win ?? (typeof window !== 'undefined' ? window : undefined)
  const targetDoc = host.doc ?? targetWin?.document ?? (typeof document !== 'undefined' ? document : undefined)
  if (targetWin === undefined || targetDoc === undefined) return () => {}

  const onMarketOpen = (event: Event): void => {
    if (event.defaultPrevented) return
    const detail = parseEventDetail((event as CustomEvent<unknown>).detail)
    if (detail === null) return
    event.preventDefault()
    void openMarketTarget(detail, { ...host, doc: targetDoc })
  }

  const onDocumentClick = (event: Event): void => {
    if (event.defaultPrevented) return
    const mouse = event as MouseEvent
    if (mouse.button !== 0 || mouse.metaKey || mouse.ctrlKey || mouse.shiftKey || mouse.altKey) return
    const rawTarget = event.target
    const el = rawTarget !== null && typeof rawTarget === 'object' && 'closest' in rawTarget
      ? (rawTarget as Element)
      : (rawTarget !== null && typeof rawTarget === 'object' && 'parentElement' in rawTarget
          ? (rawTarget as Node).parentElement
          : null)
    const anchor = el?.closest?.('a[href]')
    if (anchor === null || anchor === undefined) return
    const href = anchor.getAttribute('href')
    if (href === null) return
    const parsed = parseMarketJumpUri(href)
    if (parsed === null) return

    const openEvent = new CustomEvent<MarketOpenDetail>(MARKET_OPEN_EVENT, {
      cancelable: true,
      detail: parsed,
    })
    targetWin.dispatchEvent(openEvent)
    if (openEvent.defaultPrevented) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  targetWin.addEventListener(MARKET_OPEN_EVENT, onMarketOpen)
  targetDoc.addEventListener('click', onDocumentClick, true)

  return () => {
    targetWin.removeEventListener(MARKET_OPEN_EVENT, onMarketOpen)
    targetDoc.removeEventListener('click', onDocumentClick, true)
  }
}
