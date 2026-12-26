/**
 * "Open this plugin's install/detail dialog" from outside the market page:
 * the `/find-plugin` card in the chat, external market jump URIs
 * (`dsh://market/install/<pkg-or-url>`, `dshmarket://go-install/<pkg-or-url>`),
 * the generic `dsh:market:open` DOM event, and `ctx.market.openPlugin(...)`.
 *
 * The caller cannot reach the market's React state directly, and the market page
 * may not even be mounted yet when the jump fires (the host navigates there
 * first). So the request waits here until a mounted market claims it, once its
 * catalog has loaded and it can match the entry.
 */
export type OpenPluginAction = 'install' | 'detail'

export interface OpenPluginRequest {
  readonly target: string
  readonly action: OpenPluginAction
}

type Listener = () => void

let pending: { readonly request: OpenPluginRequest; readonly at: number } | null = null
const listeners = new Set<Listener>()

/** How long a request waits for a market to claim it. */
const TTL_MS = 30_000

export function requestOpenPlugin(input: string | { readonly target: string; readonly action?: OpenPluginAction }): void {
  const target = (typeof input === 'string' ? input : input.target).trim()
  if (target === '') return
  const action: OpenPluginAction = typeof input === 'string' ? 'install' : (input.action ?? 'install')
  pending = { request: { target, action }, at: Date.now() }
  for (const listener of [...listeners]) listener()
}

/** The pending open request a market should handle, or null. Expired requests are dropped. */
export function pendingOpenPlugin(): OpenPluginRequest | null {
  if (pending !== null && Date.now() - pending.at > TTL_MS) pending = null
  return pending?.request ?? null
}

/** Claim it: the first market to open the dialog clears the request. */
export function claimOpenPlugin(expected: OpenPluginRequest | string): boolean {
  const current = pendingOpenPlugin()
  if (current === null) return false
  if (typeof expected === 'string') {
    if (current.target !== expected) return false
  } else if (current !== expected) {
    return false
  }
  pending = null
  return true
}

export function subscribeOpenPlugin(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
