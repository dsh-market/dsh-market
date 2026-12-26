/**
 * Anonymous daily count for dsh-market (see SECURITY.md, "Anonymous usage
 * count"). Each install posts at most once per UTC day; the row holds only a
 * random install id, the market and DSH versions, desktop or web, the region,
 * and whether the market page was opened that day (a second post, same row).
 * No IP address or header is stored. Raw ping rows older than 60 days are
 * deleted by the daily cron.
 */
const ID = /^[0-9a-f]{32}$/
const VERSION = /^[0-9A-Za-z.+_-]{1,40}$/
const KINDS = new Set(['desktop', 'web'])
const REGION = /^[a-z]{2,10}$/
const PING_RETENTION_DAYS = 60
const BUCKET_SPACE = 0x10000 // 65,536 contiguous 4-hex-char partitions over id

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const isRetryable = error => /overloaded|too many resources|timed? ?out|memory/i.test(String(error?.message))
const boundHex = n => n.toString(16).padStart(4, '0')

function makeBuckets(count, start = 0, end = BUCKET_SPACE) {
  const step = Math.floor((end - start) / count)
  const out = []
  for (let i = 0; i < count; i++) {
    const lo = start + i * step
    const hi = i === count - 1 ? end : lo + step
    out.push({ start: lo, end: hi })
  }
  return out
}

async function deleteDay(env, day) {
  // Delete in exhaustive hex buckets over PK (day, id) so a single day's
  // cleanup (~500k+ rows) never trips D1's 10-second resource ceiling (7429).
  const queue = makeBuckets(16)
  let ranAny = false
  while (queue.length > 0) {
    const bucket = queue.shift()
    if (ranAny) await sleep(2_000)
    ranAny = true

    const clauses = ['day = ?']
    const params = [day]
    if (bucket.start > 0) { clauses.push('id >= ?'); params.push(boundHex(bucket.start)) }
    if (bucket.end < BUCKET_SPACE) { clauses.push('id < ?'); params.push(boundHex(bucket.end)) }
    const sql = `DELETE FROM pings WHERE ${clauses.join(' AND ')}`

    let ok = false
    for (let attempt = 0; attempt <= 2; attempt++) {
      if (attempt > 0) await sleep(12_000)
      try {
        await env.DB.prepare(sql).bind(...params).run()
        ok = true
        break
      } catch (error) {
        if (!isRetryable(error)) throw error
        if (attempt === 2) {
          const span = bucket.end - bucket.start
          if (span < 64) throw error
          queue.unshift(...makeBuckets(4, bucket.start, bucket.end))
          await sleep(12_000)
        }
      }
    }
    if (!ok) continue
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname !== '/v1/ping') return new Response('not found', { status: 404 })
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    const text = await request.text()
    if (text.length > 1024) return new Response(null, { status: 413 })
    let body
    try { body = JSON.parse(text) } catch { return new Response(null, { status: 400 }) }
    const { id, v, hv, kind, region, opened } = body ?? {}
    if (!ID.test(id ?? '') || !VERSION.test(v ?? '') || !(hv === null || VERSION.test(hv ?? ''))
      || !KINDS.has(kind) || !REGION.test(region ?? '') || !(opened === undefined || opened === true)) {
      return new Response(null, { status: 400 })
    }
    const day = new Date().toISOString().slice(0, 10)
    // First post of the day makes the row; a later one with opened:true only
    // flips that flag, and duplicate pings skip the write altogether.
    await env.DB.prepare(`INSERT INTO pings (day, id, v, hv, kind, region, opened) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (day, id) DO UPDATE SET opened = 1
      WHERE pings.opened = 0 AND excluded.opened = 1`)
      .bind(day, id, v, hv, kind, region, opened === true ? 1 : 0).run()
    return new Response(null, { status: 204 })
  },

  async scheduled(_event, env) {
    // Delete one expired UTC day at a time in hex buckets so even a catch-up stays bounded.
    for (let i = 0; i < 7; i++) {
      const row = await env.DB.prepare(
        `SELECT MIN(day) AS d FROM pings WHERE day < date('now', '-${PING_RETENTION_DAYS} days')`,
      ).first()
      if (!row?.d) break
      await deleteDay(env, row.d)
    }
  },
}
