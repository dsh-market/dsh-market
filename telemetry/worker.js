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
    // Delete one expired UTC day at a time so even a catch-up stays bounded.
    for (let i = 0; i < 7; i++) {
      const row = await env.DB.prepare(
        `SELECT MIN(day) AS d FROM pings WHERE day < date('now', '-${PING_RETENTION_DAYS} days')`,
      ).first()
      if (!row?.d) break
      await env.DB.prepare('DELETE FROM pings WHERE day = ?').bind(row.d).run()
    }
  },
}
