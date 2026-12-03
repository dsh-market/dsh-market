/**
 * The origin fence (#678, #729).
 *
 * Two jobs, and they pull against each other: refuse a page that is not ours
 * (DNS rebinding sends a matching Origin/Host pair, so the Host authority is
 * the only thing that decides), and accept the deployment's OWN names —
 * `dsh web --trusted-host`, a reverse proxy, a LAN name — which DSH publishes
 * to its plugins and which the market, registering `exact` routes on the bare
 * webServer, cannot inherit from DSH's `/api` fence.
 *
 * The pair of tests that matter are "undeclared name refused" and "declared
 * name accepted": dropping the first makes the fence useless, dropping the
 * second makes every write 403 on a proxied deployment, which is #729.
 */
import { PassThrough } from 'node:stream'
import * as http from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  readJsonBody,
  readRawBody,
  RequestBodyTimeoutError,
  RequestBodyTooLargeError,
  sameOrigin,
  sendBodyTimeout,
  setTrustedHostsSource,
} from '../src/http.ts'

const request = (headers: Record<string, string>) => ({ headers }) as never
const previousSources: Array<() => readonly string[]> = []
/** The setter returns the previous SOURCE (the dsh-cli.ts contract), not a restore closure. */
const declare = (...entries: string[]): void => { previousSources.push(setTrustedHostsSource(() => entries)) }
afterEach(() => {
  while (previousSources.length > 0) setTrustedHostsSource(previousSources.pop()!)
})

describe('sameOrigin', () => {
  it('accepts loopback with no declaration at all', () => {
    expect(sameOrigin(request({ host: '127.0.0.1:3081', origin: 'http://127.0.0.1:3081' }))).toBe(true)
    expect(sameOrigin(request({ host: 'localhost:3080' }))).toBe(true)
  })

  it('accepts a port-less loopback Origin the way Chrome 151+ sends it', () => {
    // #1031: the newest browsers serialize a loopback Origin without its
    // explicit port, so a same-origin install POST reads
    // `Origin: http://127.0.0.1` against `Host: 127.0.0.1:3080`.
    expect(sameOrigin(request({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1' }))).toBe(true)
    expect(sameOrigin(request({ host: 'localhost:3080', origin: 'http://localhost' }))).toBe(true)
    expect(sameOrigin(request({ host: '[::1]:3080', origin: 'http://[::1]' }))).toBe(true)
    // The relaxation is loopback-only and hostname-exact.
    expect(sameOrigin(request({ host: '127.0.0.1:3080', origin: 'http://127.0.0.2' }))).toBe(false)
    expect(sameOrigin(request({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3081' }))).toBe(false)
    expect(sameOrigin(request({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1', 'sec-fetch-site': 'cross-site' }))).toBe(false)
    declare('dsh.example.org:8443')
    expect(sameOrigin(request({ host: 'dsh.example.org:8443', origin: 'https://dsh.example.org' }))).toBe(false)
  })

  it('refuses a name nobody declared — the rebinding defence', () => {
    // The reported repro: a page on the deployment's own name is exactly what
    // an attacker's page looks like, so this stays refused until the operator
    // has said the name is theirs.
    expect(sameOrigin(request({ host: 'dsh.example.org', origin: 'https://dsh.example.org' }))).toBe(false)
  })

  it('accepts the deployment name the host declared', () => {
    declare('dsh.example.org')
    expect(sameOrigin(request({ host: 'dsh.example.org', origin: 'https://dsh.example.org' }))).toBe(true)
    // A port-less entry matches any port: that is the shape the CLI derives
    // for IP-literal LAN serving, where the bound port may be OS-assigned.
    expect(sameOrigin(request({ host: 'dsh.example.org:8443', origin: 'https://dsh.example.org:8443' }))).toBe(true)
  })

  it('keeps an explicit-port entry to that exact authority', () => {
    declare('dsh.example.org:8443')
    expect(sameOrigin(request({ host: 'dsh.example.org:8443', origin: 'https://dsh.example.org:8443' }))).toBe(true)
    expect(sameOrigin(request({ host: 'dsh.example.org:9999', origin: 'https://dsh.example.org:9999' }))).toBe(false)
  })

  it('still refuses a declared authority used from another origin', () => {
    declare('dsh.example.org')
    expect(sameOrigin(request({ host: 'dsh.example.org', origin: 'https://evil.example' }))).toBe(false)
  })

  it('refuses what the browser calls cross-site, declaration or not', () => {
    declare('dsh.example.org')
    expect(sameOrigin(request({ host: 'dsh.example.org', 'sec-fetch-site': 'cross-site' }))).toBe(false)
    expect(sameOrigin(request({ host: '127.0.0.1:3081', 'sec-fetch-site': 'cross-site' }))).toBe(false)
  })

  it('refuses a malformed declaration rather than matching loosely', () => {
    declare('dsh.example.org/path', 'not a host')
    expect(sameOrigin(request({ host: 'dsh.example.org' }))).toBe(false)
  })

  it('goes back to loopback-only when the source is put back', () => {
    const previous = setTrustedHostsSource(() => ['dsh.example.org'])
    expect(sameOrigin(request({ host: 'dsh.example.org' }))).toBe(true)
    setTrustedHostsSource(previous)
    expect(sameOrigin(request({ host: 'dsh.example.org' }))).toBe(false)
  })
})

describe('readRawBody / readJsonBody streaming guards', () => {
  it('rejects a stalled stream after the stall timeout without per-chunk failures', async () => {
    const stream = new PassThrough()
    stream.write('{"partial":')
    const reading = readJsonBody(stream as unknown as http.IncomingMessage, 4096, {
      stallTimeoutMs: 40,
      totalTimeoutMs: 500,
    })
    await expect(reading).rejects.toBeInstanceOf(RequestBodyTimeoutError)
    stream.destroy()
  })

  it('allows slow progressing multi-chunk reads whose total duration exceeds stallTimeoutMs', async () => {
    const stream = new PassThrough()
    const reading = readRawBody(stream as unknown as http.IncomingMessage, 4096, {
      stallTimeoutMs: 60,
      totalTimeoutMs: 1000,
    })
    for (const part of ['{"a":', '1,', '"b":', '2}']) {
      await new Promise(resolve => setTimeout(resolve, 25))
      stream.write(part)
    }
    stream.end()
    const buf = await reading
    expect(buf.toString('utf8')).toBe('{"a":1,"b":2}')
  })

  it('rejects trickling streams that cross totalTimeoutMs without stalling', async () => {
    const stream = new PassThrough()
    const reading = readRawBody(stream as unknown as http.IncomingMessage, 4096, {
      stallTimeoutMs: 120,
      totalTimeoutMs: 80,
    })
    const interval = setInterval(() => {
      if (!stream.destroyed && !stream.writableEnded) stream.write('a')
    }, 20)
    interval.unref?.()
    try {
      await expect(reading).rejects.toBeInstanceOf(RequestBodyTimeoutError)
    } finally {
      clearInterval(interval)
      stream.destroy()
    }
  })

  it('rejects oversized bodies with RequestBodyTooLargeError preserving message', async () => {
    const stream = new PassThrough()
    stream.end('x'.repeat(32))
    const err = await readRawBody(stream as unknown as http.IncomingMessage, 16).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RequestBodyTooLargeError)
    expect((err as Error).message).toBe('request body too large')
  })

  it('flushes an HTTP 408 JSON response over a real socket when a client stalls mid-body', async () => {
    const server = http.createServer(async (req, res) => {
      try {
        await readRawBody(req, 4096, { stallTimeoutMs: 50, totalTimeoutMs: 500 })
        res.writeHead(200)
        res.end('ok')
      } catch (error) {
        if (error instanceof RequestBodyTimeoutError) {
          sendBodyTimeout(req, res)
          return
        }
        res.writeHead(400)
        res.end()
      }
    })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    try {
      const address = server.address() as { port: number }
      const outcome = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const clientReq = http.request({
          hostname: '127.0.0.1',
          port: address.port,
          method: 'POST',
          path: '/upload',
          headers: { 'content-length': '100', 'content-type': 'application/octet-stream' },
        }, res => {
          const parts: Buffer[] = []
          res.on('data', chunk => parts.push(Buffer.from(chunk)))
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(parts).toString('utf8'),
            })
          })
        })
        clientReq.on('error', reject)
        clientReq.write('partial')
      })
      expect(outcome.status).toBe(408)
      expect(outcome.headers.connection).toBe('close')
      expect(JSON.parse(outcome.body)).toEqual({ ok: false, error: 'request body timed out' })
    } finally {
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    }
  })
})
