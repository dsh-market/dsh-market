/**
 * Outbound HTTP for the market's own server-side calls.
 *
 * Node's global `fetch` ignores `HTTP_PROXY` / `HTTPS_PROXY` entirely
 * (measured on Node 25: a request with an unreachable proxy configured still
 * succeeds directly, and setting `NODE_USE_ENV_PROXY` at runtime changes
 * nothing — it is read at startup). On a machine whose route out is a local
 * proxy, that is not a slowdown but a different network: the catalog fetch
 * took 9.9s direct on a reporter's machine, seconds from the 15s timeout,
 * while their proxy sat unused a millisecond away.
 *
 * Every market request therefore calls undici's own fetch and carries a
 * dispatcher this module created. Two measurements say why, and they are
 * not the same fact:
 *
 * - On Node 25, `setGlobalDispatcher` from the undici package does not
 *   steer global fetch. With a dispatcher installed that way, a global
 *   fetch produced no CONNECT at a local proxy, while undici's own fetch
 *   produced `CONNECT awesome-dsh-plugin.com:443`.
 * - On Node 22 the two stacks share one symbol (#742). Global fetch reads
 *   `Symbol.for('undici.globalDispatcher.1')`. The host's first import of
 *   undici 8 (`web_fetch`) finds `.2` empty, installs its dispatcher, and
 *   writes a `Dispatcher1Wrapper` onto `.1`. After that, global fetch
 *   returns gzip bodies with null headers, and `JSON.parse` fails on the
 *   catalog. undici 7's fetch reads `.1` too, so calling it with no
 *   dispatcher fails the same way.
 *
 * The dispatcher is `EnvHttpProxyAgent` when a proxy is configured, and a
 * plain `Agent` otherwise. Only requests made here take it. The host's own
 * networking stays as the host configured it.
 */

import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici'
import { authorizationFor } from './npmrc.ts'

/**
 * Hand the host's own undici the dispatcher our import took (#861).
 *
 * undici's `lib/global.js` runs at import time, and when its symbol is unset
 * it installs an Agent on BOTH global dispatcher symbols: `.1`, which Node's
 * built-in fetch reads, and `.2`, which undici 8's `getGlobalDispatcher()`
 * reads. `setGlobalDispatcher` defines them non-configurable, so the value
 * cannot be taken back — but it is writable, and undici 8 only ever READS
 * `.2`, so hiding ours there is enough for it to install its own dispatcher
 * and wrap it onto `.1` for the legacy consumers.
 *
 * Measured on Node 24.20 and 25.6 (undici 7.29 as the market's copy, 8.12 as
 * the host's): with this, a host importing undici 8 after the market gets
 * `getGlobalDispatcher() instanceof its own Agent` — without it, it is handed
 * the market's undici 7 Agent (`instanceof` its own Agent: false) and never
 * installs one, which is the state #861 reports as the host's own LLM and
 * model-list requests failing once the market is loaded.
 *
 * `.1` is deliberately left alone: Node's built-in fetch reads it and asserts
 * it is set, so clearing it breaks global fetch outright (measured: the same
 * probe that makes `.2` undefined fails `assert(dispatcher)` when `.1` is
 * cleared too). Our own requests are unaffected either way — every one of
 * them carries a dispatcher this module created.
 */
export function releaseHostUndiciDispatcher(
  global: Record<symbol, unknown> = globalThis as unknown as Record<symbol, unknown>,
  ownAgent: abstract new (...args: never[]) => unknown = Agent,
): void {
  const symbol = Symbol.for('undici.globalDispatcher.2')
  if (global[symbol] instanceof ownAgent) global[symbol] = undefined
}

releaseHostUndiciDispatcher()

/**
 * The proxy this process would use for the catalog, if any.
 *
 * The standard variables mirror `EnvHttpProxyAgent`'s own resolution
 * deliberately, rather than picking the order that reads best, because the
 * same answer does two jobs: it decides whether the request goes through
 * the proxy agent or the direct one, and it is what the failure message
 * CLAIMS was tried. A helper that
 * named a proxy undici would not have used would put a false statement in
 * every bug report. `npm_config_*` is an additional source on top of that:
 * npm holds its proxy in its own config namespace (a machine set up with
 * `npm config set proxy` has the proxy in `npm_config_proxy` and nowhere
 * else), and undici does not read it — so it is resolved here and handed to
 * the agent explicitly in `marketFetch`.
 *
 * Three details are undici's, not ours (env-http-proxy-agent.js):
 *   - lowercase wins over uppercase (`https_proxy ?? HTTPS_PROXY`)
 *   - an https request falls back to the http proxy when no https one is set
 *   - the value is tested for truthiness, so `HTTPS_PROXY=` — which is how
 *     people turn a proxy off — falls through instead of masking HTTP_PROXY
 *
 * Blank-is-unset is ours, and only widens that last one: undici would hand a
 * whitespace-only value to `new URL()` and throw out of the constructor.
 * Scheme-less host:port values are also common in Windows proxy fields and
 * npm config; proxy agents require URLs, so those default to `http://`.
 */
export function configuredProxy(): string | null {
  const { http, https } = proxyFromEnv()
  return https ?? http
}

/**
 * Proxy URLs resolved from the process environment, standard variables
 * first and npm's own config (`npm_config_https_proxy` / `npm_config_proxy`)
 * as the fallback. npm's config is the second source, not a preference: a
 * standard variable always wins over npm's, and npm's https proxy falls
 * back to npm's http proxy the same way undici's does.
 */
function proxyFromEnv(): { http: string | null; https: string | null } {
  const pick = (raw: string | undefined): string | null => {
    const value = raw?.trim()
    if (value === undefined || value === '') return null
    return /^[a-z][a-z\d+.-]*:\/\//iu.test(value) ? value : `http://${value}`
  }
  const https =
    pick(process.env.https_proxy ?? process.env.HTTPS_PROXY) ??
    pick(process.env.npm_config_https_proxy)
  const http =
    pick(process.env.http_proxy ?? process.env.HTTP_PROXY) ??
    pick(process.env.npm_config_proxy)
  return { http, https }
}

/**
 * Built once and reused: an agent per request would drop connection reuse.
 * The proxy agent also reads NO_PROXY, so a host that excludes its own
 * registry mirror keeps being excluded.
 */
let proxyAgent: EnvHttpProxyAgent | null = null
let directAgent: Agent | null = null

/**
 * Fetch through the proxy this machine is configured to use, or directly
 * through this module's own agent when it has none. Both paths pass the
 * dispatcher described on this module.
 */
export async function marketFetch(
  url: string,
  given?: {
    signal?: AbortSignal
    headers?: Record<string, string>
    method?: 'GET' | 'HEAD' | 'POST'
    body?: string
    redirect?: 'follow' | 'manual'
    /** Do not attach `.npmrc` Authorization credentials (e.g. anonymous sponsor list fetches). */
    omitAuth?: boolean
  },
): Promise<Response> {
  const { omitAuth, ...fetchInit } = given ?? {}
  // A private npm registry's credential (an `.npmrc` scope routes there) rides
  // along unless `omitAuth` is set; a caller that set its own Authorization
  // keeps it. A cross-origin redirect drops the header again, per the fetch spec.
  const hasExplicitAuth = fetchInit.headers !== undefined
    && Object.keys(fetchInit.headers).some(name => name.toLowerCase() === 'authorization')
  const credential = omitAuth === true || hasExplicitAuth ? null : authorizationFor(url)
  const init = given === undefined && credential === null
    ? undefined
    : credential === null
      ? fetchInit
      : { ...fetchInit, headers: { ...fetchInit.headers, authorization: credential } }
  const { http, https } = proxyFromEnv()
  if (http === null && https === null) {
    directAgent ??= new Agent()
    return await undiciFetch(url, { ...init, dispatcher: directAgent }) as unknown as Response
  }
  // Pass the resolved proxies explicitly. EnvHttpProxyAgent itself reads
  // only http(s)_proxy out of the environment, so a proxy that lives in
  // npm_config_* must be handed over directly — otherwise the agent would
  // silently go direct while configuredProxy() claims a proxy was used.
  proxyAgent ??= new EnvHttpProxyAgent({
    httpProxy: http ?? undefined,
    httpsProxy: https ?? undefined,
  })
  const proxy = https ?? http
  try {
    return await undiciFetch(url, { ...init, dispatcher: proxyAgent }) as unknown as Response
  } catch (error) {
    // A LOOPBACK proxy that refused this host is usually not this user's
    // (#1042): the Desktop host runs one on 127.0.0.1 for its own child
    // processes, changes its port every session, and answers 403 to any
    // CONNECT for a host outside its allowlist — so every catalog fetch died
    // there while `curl` straight to the origin worked. Nothing is leaked by
    // trying the same request directly: a proxy on loopback is on this
    // machine. A proxy anywhere else is left to fail as it would have: it was
    // configured on purpose, and going around it could put the request
    // outside the network that person is supposed to be on.
    if (!isLoopbackProxy(proxy) || init?.signal?.aborted === true) throw error
    directAgent ??= new Agent()
    return await undiciFetch(url, { ...init, dispatcher: directAgent }) as unknown as Response
  }
}

/**
 * Whether a proxy URL points at this machine.
 *
 * @param proxy - the resolved proxy URL, or null when there is none.
 */
function isLoopbackProxy(proxy: string | null): boolean {
  if (proxy === null) return false
  try {
    const host = new URL(proxy).hostname.replace(/^\[|\]$/gu, '')
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

export class ResponseBodyTooLargeError extends Error {
  readonly maxBytes: number
  constructor(label: string, maxBytes: number) {
    super(`${label} exceeds ${String(maxBytes)} bytes`)
    this.name = 'ResponseBodyTooLargeError'
    this.maxBytes = maxBytes
  }
}

/**
 * Read a fetch `Response` body incrementally while enforcing a hard byte cap.
 * Rejects immediately on an oversized `Content-Length` header or as soon as
 * streamed chunks cross `maxBytes` — cancelling the underlying stream rather
 * than buffering an unbounded body in memory first.
 */
export async function readResponseBytesLimited(
  response: Response,
  maxBytes: number,
  label = 'response body',
): Promise<Buffer> {
  const contentLengthRaw = response.headers?.get?.('content-length')
  if (contentLengthRaw !== null && contentLengthRaw !== undefined && /^\d+$/u.test(contentLengthRaw.trim())) {
    const declared = Number(contentLengthRaw.trim())
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new ResponseBodyTooLargeError(label, maxBytes)
    }
  }

  if (response.body === null || response.body === undefined || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new ResponseBodyTooLargeError(label, maxBytes)
    }
    return buf
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new ResponseBodyTooLargeError(label, maxBytes)
      }
      chunks.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
  return Buffer.concat(chunks, total)
}

/**
 * A failed request as text, including the transport code Node hides in
 * `error.cause`.
 *
 * Node's `fetch` rejects with a bare `fetch failed` for every transport
 * failure and puts the real reason on the cause — `EAI_AGAIN` when this
 * machine's DNS cannot resolve, `ECONNRESET` / `UND_ERR_SOCKET` when the
 * connection broke. Reporting only `error.message` made a local DNS outage
 * look identical to every mirror being down: the user saw six sources "fetch
 * failed" and could not tell which side to check (#1489). Causes nest
 * (undici wraps per-address attempts in an AggregateError), so walk the
 * chain for a code and, failing that, for a message that adds something.
 *
 * @param error - whatever the request rejected with.
 * @returns the outer message plus `[code=…]`, or `(cause message)` when the
 *   cause carried no code. Unchanged when the error has no cause.
 */
export function describeFetchError(error: unknown): string {
  return fetchErrorDetails(error).reason
}

/** Keep the transport code and failed lookup separate from the text shown to users. */
export function fetchErrorDetails(error: unknown): { reason: string; code: string | null; hostname?: string } {
  if (!(error instanceof Error)) return { reason: String(error), code: null }
  const message = error.message
  let code: string | null = null
  let hostname: string | undefined
  let detail = ''
  let current: unknown = error
  for (let depth = 0; depth < 5; depth++) {
    if (current === null || typeof current !== 'object') break
    const record = current as { code?: unknown; hostname?: unknown; message?: unknown; cause?: unknown; errors?: unknown }
    if (code === null && typeof record.code === 'string' && record.code !== '') {
      code = record.code
      if (typeof record.hostname === 'string' && record.hostname !== '') hostname = record.hostname
    }
    if (depth > 0 && detail === '' && typeof record.message === 'string' && record.message !== ''
      && record.message !== message && !/^fetch failed$/iu.test(record.message)) {
      detail = record.message
    }
    let next: unknown = record.cause
    if (next === undefined && Array.isArray(record.errors)) {
      next = record.errors.find(item => item !== null && typeof item === 'object'
        && typeof (item as { code?: unknown }).code === 'string')
        ?? record.errors[0]
    }
    current = next
  }
  const base = message.trim() === '' ? 'fetch failed' : message
  if (code !== null) return { reason: base.includes(code) ? base : `${base} [code=${code}]`, code, hostname }
  return { reason: detail && !base.includes(detail) ? `${base} (${detail})` : base, code }
}
