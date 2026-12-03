/**
 * Minimal HTTP helpers shared by every market route: JSON serialization,
 * same-origin enforcement for mutating endpoints, and a size-capped JSON
 * body reader.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** Write a JSON payload with no-store caching. */
export function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  })
  response.end(JSON.stringify(payload))
}

/**
 * Authorities this deployment serves besides loopback, as the HOST declared
 * them (`dsh web --trusted-host <name>`, plus the LAN literals it derives when
 * bound to 0.0.0.0). Installed once at mount from the host's `connection`
 * service — see src/index.ts — and empty when the host is older than that
 * service, which leaves every rule below exactly as it was.
 *
 * This is the half of #678 the market was missing (#729). DSH's own /api fence
 * accepts "loopback OR a declared authority"; the market's routes are `exact`
 * registrations on the bare webServer, and exact matches win over the fence's
 * prefix, so it never sees them and has to decide for itself. Deciding
 * loopback-only made every mutating route answer 403 on any deployment reached
 * by a name — a reverse proxy, a tunnel, a LAN hostname — while every read
 * kept working, so it read to the user as "the install button does nothing".
 *
 * The security argument is unchanged: the rebinding defence is that Host is
 * the one header an attacker's page cannot forge, and an authority reaches
 * this list only by being written into the deployment's configuration. An
 * undeclared name is still refused.
 */
let trustedHostsSource: () => readonly string[] = () => []

/**
 * The host's own request gate, when it publishes one (#603).
 *
 * DSH's Host Connection service exposes `requestRejection(request)`: its
 * Host/Origin fence, then its browser login — 403, 401, or `undefined` for a
 * request it would admit to its own API. The market's routes never passed
 * through it: they are exact registrations on the bare webServer (see the
 * trusted-hosts note below), so with the login on, a client holding no session
 * could still read the market's state and install or remove plugins — which on
 * a deployment behind a proxy or a tunnel is code execution on that machine for
 * anyone who can reach the port. The fix is not a second login: it is asking
 * the one the host already runs.
 *
 * `undefined` source (a host older than this service, 0.1.0-rc.8) leaves every
 * route exactly as it was.
 */
export type HostRequestGate = (request: IncomingMessage) => number | undefined
let requestGateSource: () => HostRequestGate | undefined = () => undefined

/** Point the market at the host's request gate. Returns the previous source. */
export function setRequestGateSource(source: () => HostRequestGate | undefined): () => HostRequestGate | undefined {
  const previous = requestGateSource
  requestGateSource = source
  return previous
}

/**
 * The request as `connection.admit` reads it: headers, the socket, and an
 * absolute `url` — what the host's own `webserver/authorize` hands the same
 * check (the incoming request's `url` is only a path).
 */
export function admissionFacts(request: IncomingMessage): { method: string; headers: IncomingMessage['headers']; socket: IncomingMessage['socket']; url: string } {
  const host = request.headers.host ?? 'localhost'
  const scheme = (request.socket as { encrypted?: boolean } | undefined)?.encrypted === true ? 'https' : 'http'
  let url: string
  try { url = new URL(request.url ?? '/', `${scheme}://${host}`).href } catch { url = `${scheme}://localhost/` }
  return { method: request.method ?? 'GET', headers: request.headers, socket: request.socket, url }
}

/**
 * Answer the request with the host's rejection, if it has one.
 * @returns true when the request was refused and answered here.
 */
export function refuseUnadmitted(request: IncomingMessage, response: ServerResponse): boolean {
  const gate = requestGateSource()
  if (gate === undefined) return false
  let status: number | undefined
  try {
    status = gate(request)
  } catch {
    // A gate that throws has not admitted anything. Failing open here would
    // turn a host bug into the exposure this exists to close.
    status = 403
  }
  if (status === undefined) return false
  sendJson(response, status, {
    error: status === 401
      ? '需要先登录 DSH：请重新打开 dsh web 启动时打印的那个网址。 / DSH login required: reopen the URL dsh web printed at startup.'
      : status === 503
        ? 'DSH 的登录检查尚未就绪或暂时出错，请稍后重试。 / DSH\'s login check is not ready or failed for now. Try again in a moment.'
        : '这个请求来自不受信任的地址，已拒绝。 / This request came from an untrusted origin and was refused.',
  })
  return true
}


/** Point the fence at the host's declared authorities. Returns the previous source. */
export function setTrustedHostsSource(source: () => readonly string[]): () => readonly string[] {
  const previous = trustedHostsSource
  trustedHostsSource = source
  return previous
}

/**
 * The authorities this deployment declared, as the fence reads them right now.
 *
 * `sameOrigin` consults them through the private source above. The privileged
 * routes (the backup export, the self-uninstall, the one-click restart) need
 * the same list, and a second private copy of it would be a second thing to
 * keep in step — the fence that guards the market's ordinary routes and the
 * fence that guards its privileged ones have to agree about what this
 * deployment serves.
 *
 * Read per request, exactly as the source itself is: a deployment that
 * declares an authority later is honoured from that request on.
 */
export function declaredTrustedHosts(): readonly string[] {
  return trustedHostsSource()
}

/**
 * Parse a bare `host[:port]` authority, or null when the value is not one.
 *
 * "Not one" is narrower than "`new URL` accepted it": an entry must survive
 * WHATWG parsing UNCHANGED. `dsh.example.org/path` parses to the hostname
 * `dsh.example.org`, and treating that as a declaration would authorize a name
 * the operator never wrote (the host's own fence refuses such entries when the
 * configuration loads, loudly, for the same reason).
 */
function parseAuthority(value: string): URL | null {
  try {
    const url = new URL(`http://${value}`)
    const canonical = url.port === '' ? url.hostname : `${url.hostname}:${url.port}`
    return canonical === value.toLowerCase() ? url : null
  } catch {
    return null
  }
}

/**
 * Whether a request authority is one of the declared ones.
 *
 * Mirrors @deepseek-ai/dsh-client-connection's rule, because the two fences
 * have to agree: an entry with an explicit port matches that exact authority,
 * a port-less entry matches the hostname on any port (the shape the CLI
 * derives for IP-literal LAN serving, where the bound port may be assigned by
 * the OS). Both sides compare through WHATWG normalization, so case and a
 * redundant `:80` never decide trust.
 */
export function trustedAuthority(host: string, trustedHosts: readonly string[]): boolean {
  const hostUrl = parseAuthority(host)
  if (hostUrl === null) return false
  return trustedHosts.some(entry => {
    const entryUrl = parseAuthority(entry)
    if (entryUrl === null) return false
    return entryUrl.port === '' ? entryUrl.hostname === hostUrl.hostname : entryUrl.host === hostUrl.host
  })
}

/**
 * True when the request's Origin, IF IT HAS ONE, matches its Host — required
 * on every POST route.
 *
 * An absent Origin is allowed (#648). The check exists to stop another web
 * page from driving this loopback API, and the Fetch spec has browsers send
 * `Origin` on every POST — including same-origin and cross-origin form
 * submissions. A request that arrives WITHOUT it therefore did not come from
 * a page at all, and a non-browser client can set any Origin it likes, so
 * refusing the header's absence bought nothing while breaking a whole
 * supported host: the Desktop app's own proxy strips `origin`, `host`,
 * `cookie` and `sec-fetch-site` before forwarding to the in-process host and
 * injects a cookie only that host can sign. Every mutating request from the
 * Desktop build was answered 403 `untrusted origin`.
 *
 * What still holds after the change, and is the part worth keeping:
 *
 * - a cross-site page is refused — its Origin is present and different;
 * - `Origin: null` (a sandboxed iframe, a `data:` document) is refused, because
 *   `null` is a present-but-unparseable origin, not an absent one;
 * - a same-host-but-different-port request is refused, except that a loopback
 *   Host accepts a port-less same-hostname Origin (#1031: Chrome 151+ omits
 *   the port on loopback Origins, and the dsh core fence follows the same
 *   rule);
 * - an EMPTY Origin is refused too: the header being present and unparseable
 *   is not the same statement as its being absent, and only absence is what
 *   a stripping proxy produces.
 *
 * The header's absence is a statement about the client, not about intent, and
 * the intent is the only thing this can judge.
 *
 * @param request - the incoming request.
 * @returns whether the request may mutate market state.
 */
/**
 * Whether a `Host` header names a loopback authority (#678).
 *
 * `Origin === Host` alone does not stop a DNS-rebinding page: the attacker
 * serves their page from `evil.com`, resolves that name to 127.0.0.1, and
 * the browser then connects to the loopback listener while sending
 * `Origin: http://evil.com` AND `Host: evil.com` — an equality that holds
 * for the attacker. `Host` is the one header the attack cannot forge, so it
 * is what has to name a loopback authority.
 *
 * `localhost` is included because browsers and RFC 6761 pin it to loopback;
 * a subdomain like `localhost.evil.com` does not match, and the port is
 * dropped before comparing.
 *
 * @param host - the request's `Host` header.
 * @returns whether it names a loopback authority.
 */
export function loopbackAuthority(host: string | undefined): boolean {
  if (host === undefined) return false
  const lower = host.toLowerCase()
  // IPv6 literals keep their brackets; `[::1]:3080` → `[::1]`.
  const name = lower.startsWith('[') ? lower.slice(0, lower.indexOf(']') + 1) : lower.split(':')[0]!
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]'
}

export function sameOrigin(request: IncomingMessage): boolean {
  // The rebinding defence (#678): a page on `evil.com` aimed at 127.0.0.1
  // sends a matching Origin/Host pair, so the equality below cannot see the
  // attack — Host is what it cannot forge.
  //
  // An ABSENT Host is a different statement. Every browser sends Host, so a
  // request without one did not come from a page at all — the same argument
  // the Origin rule above rests on — while a stripping proxy (the Desktop
  // build's, #648) may remove it and must not be refused for it. So the
  // authority is only checked when it is present, and a rebinding page can
  // never reach the branch that skips it.
  const host = request.headers.host
  if (host !== undefined && !loopbackAuthority(host) && !trustedAuthority(host, trustedHostsSource())) return false
  // A browser states when IT considers a request cross-site, and the host's
  // own fence refuses that outright. Cheap, and it covers what the Origin
  // equality cannot: a cross-site request whose Origin happens to match.
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  // Chrome 151+ serializes a loopback Origin WITHOUT its explicit port
  // (#1031): the page at `http://127.0.0.1:3080` now states `Origin:
  // http://127.0.0.1` on its same-origin POSTs, so the strict `host` equality
  // below refuses installs and updates from the newest browsers. Mirror the
  // dsh core rule (`isSameAuthorityOrigin`): the hostname must match, and the
  // omitted port is honoured only on the loopback fence — `loopbackAuthority`
  // above has already decided the Host names loopback, a cross-site page still
  // fails the hostname test, and a rebinding page still cannot get its own
  // name through both. Declared LAN names and proxies keep needing the exact
  // port, as before.
  const origin = request.headers.origin
  // A missing Origin is not a cross-site request: browsers send it on every
  // POST, same-origin included, so its absence means the caller is not a
  // page — and a non-browser client can set any Origin it likes, so
  // refusing the absence bought nothing while breaking the Desktop proxy,
  // which strips it (#648).
  if (origin === undefined) return true
  try {
    const originUrl = new URL(origin)
    if (originUrl.host === host) return true
    if (originUrl.port === '' && host !== undefined && loopbackAuthority(host)) {
      const hostUrl = parseAuthority(host)
      return hostUrl !== null && originUrl.hostname === hostUrl.hostname
    }
    return false
  } catch {
    return false
  }
}

export const DEFAULT_BODY_STALL_TIMEOUT_MS = 15_000
export const DEFAULT_BODY_TOTAL_TIMEOUT_MS = 60_000
export const LARGE_BODY_TOTAL_TIMEOUT_MS = 600_000

export class RequestBodyTimeoutError extends Error {
  constructor(message = 'request body timed out') {
    super(message)
    this.name = 'RequestBodyTimeoutError'
  }
}

export class RequestBodyTooLargeError extends Error {
  constructor(message = 'request body too large') {
    super(message)
    this.name = 'RequestBodyTooLargeError'
  }
}

export interface ReadBodyOptions {
  /** Max silence between chunks (ms). Defaults to `DEFAULT_BODY_STALL_TIMEOUT_MS` (15s). */
  stallTimeoutMs?: number
  /** Hard ceiling across the entire read (ms). Defaults to `DEFAULT_BODY_TOTAL_TIMEOUT_MS` (60s), or `LARGE_BODY_TOTAL_TIMEOUT_MS` (10m) when `maxBytes > 1 MiB`. */
  totalTimeoutMs?: number
}

/** Flush an HTTP 408 JSON response cleanly and close any incomplete request stream on finish. */
export function sendBodyTimeout(request: IncomingMessage, response: ServerResponse): void {
  if (typeof (response as { once?: unknown }).once === 'function') {
    response.once('finish', () => {
      if ((request as { complete?: boolean }).complete !== true && typeof (request as { destroy?: unknown }).destroy === 'function') {
        request.destroy()
      }
    })
  }
  sendJson(response, 408, { ok: false, error: 'request body timed out' }, { connection: 'close' })
}

/** Read a request body as bytes, enforcing `maxBytes`, a stall watchdog, and a total ceiling without per-chunk timer churn. */
export function readRawBody(
  request: IncomingMessage,
  maxBytes: number,
  options?: ReadBodyOptions,
): Promise<Buffer> {
  const stallMs = Math.max(1, options?.stallTimeoutMs ?? DEFAULT_BODY_STALL_TIMEOUT_MS)
  const defaultTotalMs = maxBytes > 1024 * 1024 ? LARGE_BODY_TOTAL_TIMEOUT_MS : DEFAULT_BODY_TOTAL_TIMEOUT_MS
  const totalMs = Math.max(stallMs, options?.totalTimeoutMs ?? defaultTotalMs)

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    let lastActivityAt = Date.now()
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    let ceilingTimer: ReturnType<typeof setTimeout> | undefined
    let cleanupStream: () => void = () => {}

    const cleanup = (): void => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer)
        stallTimer = undefined
      }
      if (ceilingTimer !== undefined) {
        clearTimeout(ceilingTimer)
        ceilingTimer = undefined
      }
      cleanupStream()
    }

    const finish = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(Buffer.concat(chunks))
    }

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      if (typeof (request as { pause?: unknown }).pause === 'function') {
        (request as { pause: () => void }).pause()
      }
      reject(error)
    }

    const scheduleStallCheck = (delayMs: number): void => {
      stallTimer = setTimeout(() => {
        if (settled) return
        const elapsed = Date.now() - lastActivityAt
        if (elapsed >= stallMs) {
          fail(new RequestBodyTimeoutError())
          return
        }
        scheduleStallCheck(Math.max(1, stallMs - elapsed))
      }, Math.max(1, delayMs))
      stallTimer.unref?.()
    }

    ceilingTimer = setTimeout(() => {
      fail(new RequestBodyTimeoutError())
    }, totalMs)
    ceilingTimer.unref?.()
    scheduleStallCheck(stallMs)

    const emitter = request as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => void) => void
      removeListener?: (event: string, listener: (...args: unknown[]) => void) => void
      readableEnded?: boolean
      complete?: boolean
    }
    if (typeof emitter.on === 'function' && typeof emitter.removeListener === 'function') {
      if (emitter.readableEnded === true) {
        finish()
        return
      }
      const onData = (chunk: unknown): void => {
        lastActivityAt = Date.now()
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        size += buffer.length
        if (size > maxBytes) {
          fail(new RequestBodyTooLargeError())
          return
        }
        chunks.push(buffer)
      }
      const onEnd = (): void => { finish() }
      const onError = (err: unknown): void => {
        fail(err instanceof Error ? err : new Error(String(err)))
      }
      const onAborted = (): void => {
        if (!settled && emitter.readableEnded !== true && emitter.complete !== true) {
          fail(new Error('request aborted'))
        }
      }
      cleanupStream = (): void => {
        emitter.removeListener!('data', onData)
        emitter.removeListener!('end', onEnd)
        emitter.removeListener!('error', onError)
        emitter.removeListener!('aborted', onAborted)
        emitter.removeListener!('close', onAborted)
      }
      emitter.on('data', onData)
      emitter.on('end', onEnd)
      emitter.on('error', onError)
      emitter.on('aborted', onAborted)
      emitter.on('close', onAborted)
      return
    }

    // Minimal `[Symbol.asyncIterator]` test doubles (without Node `EventEmitter` methods).
    const iterator = request[Symbol.asyncIterator]()
    cleanupStream = (): void => {
      void iterator.return?.().catch(() => {})
    }
    const step = (result: IteratorResult<Buffer>): void => {
      if (settled) return
      if (result.done) {
        finish()
        return
      }
      lastActivityAt = Date.now()
      const buffer = Buffer.isBuffer(result.value) ? result.value : Buffer.from(result.value)
      size += buffer.length
      if (size > maxBytes) {
        fail(new RequestBodyTooLargeError())
        return
      }
      chunks.push(buffer)
      iterator.next().then(step, err => fail(err instanceof Error ? err : new Error(String(err))))
    }
    iterator.next().then(step, err => fail(err instanceof Error ? err : new Error(String(err))))
  })
}

/** Read and parse a JSON request body, enforcing `maxBytes`, a stall watchdog, and a total ceiling. */
export async function readJsonBody(
  request: IncomingMessage,
  maxBytes = 4096,
  options?: ReadBodyOptions,
): Promise<unknown> {
  const raw = await readRawBody(request, maxBytes, options)
  return JSON.parse(raw.toString('utf8')) as unknown
}
