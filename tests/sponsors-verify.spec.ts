import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BUILTIN_SPONSORS, BUILTIN_SPONSORS_PINNED, BUILTIN_SPONSORS_REVISION } from '../src/sponsors-builtin.generated.ts'
import {
  isSponsorActive,
  MAX_APPLY_PERCENT,
  MAX_IMAGE_DATA_URL_LENGTH,
  MAX_MARK_WIDTH,
  MAX_PAYLOAD_BYTES,
  MAX_PINNED_ITEM_LENGTH,
  MAX_PINNED_PER_LIST,
  MAX_PLUGIN_ITEM_LENGTH,
  MAX_PLUGINS_PER_SPONSOR,
  MAX_REVOKED_KEYS,
  MAX_REVISION,
  MAX_SPONSORS_PER_LIST,
  MAX_URL_LENGTH,
  MIN_APPLY_PERCENT,
  MIN_MARK_WIDTH,
  MIN_PINNED_ITEM_LENGTH,
  MIN_PLUGIN_ITEM_LENGTH,
  MIN_REVISION,
  sanitizeSvgText,
  sponsorEndsAt,
  SPONSORS_SCHEMA_ID,
  SPONSORS_SIG_PREFIX,
  validateDataImage,
  validateSponsorsPayload,
  verifySignedSponsorsPayload,
  verifySponsorsSignature,
  type SponsorsSignature,
} from '../src/sponsors-verify.ts'
// @ts-expect-error -- plain .mjs build script, no types
import { buildAndValidatePayload, inlineImage, loadSponsorsConfig, sanitizeSvg } from '../scripts/sponsors.mjs'

const temps: string[] = []
afterEach(() => {
  while (temps.length > 0) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

const TINY_PNG = 'data:image/png;base64,' + Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString('base64')

const TINY_WEBP = 'data:image/webp;base64,' + Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'latin1').toString('base64')
const SAFE_SVG = 'data:image/svg+xml;base64,' + Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g"/></defs><rect fill="url(#g)" width="10" height="10"/></svg>',
).toString('base64')

function makeSponsor(over: Record<string, unknown> = {}) {
  return {
    id: 'acme',
    name: { zh: 'Acme 智算', en: 'Acme AI', ja: 'Acme AI' },
    scope: { zh: '企业级模型 API', en: 'Enterprise model API' },
    url: 'https://acme.example/market?utm_content=stable',
    pluginUrl: 'https://track.acme.example/click?source=carousel',
    plugins: ['@acme/dsh-plugin'],
    mark: TINY_PNG,
    markWidth: 64,
    until: '2027-03-31',
    ...over,
  }
}

function makePayload(over: Record<string, unknown> = {}) {
  return {
    schema: SPONSORS_SCHEMA_ID,
    revision: 44,
    issuedAt: '2026-12-25T08:00:00Z',
    control: { applyPercent: 100 },
    revokedKeys: [],
    stable: {
      sponsors: [makeSponsor()],
      pinned: ['dsh-tokenbank-provider'],
    },
    canary: null,
    ...over,
  }
}

function makeKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    pubPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  }
}

function signPayload(raw: Buffer, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'], keyId: string, withPrefix = true): SponsorsSignature {
  const msg = withPrefix ? Buffer.concat([SPONSORS_SIG_PREFIX, raw]) : raw
  return {
    alg: 'ed25519',
    keyId,
    sig: cryptoSign(null, msg, privateKey).toString('base64'),
  }
}

describe('sponsors JSON schema & strict validator (src/sponsors-verify.ts)', () => {
  it('ships a valid schemas/sponsors-v1.schema.json and validates the live built-in sponsors snapshot', () => {
    const schemaJson = JSON.parse(readFileSync(new URL('../schemas/sponsors-v1.schema.json', import.meta.url), 'utf8')) as { $id: string }
    expect(schemaJson.$id).toBe(SPONSORS_SCHEMA_ID)

    const payload = makePayload({
      revision: BUILTIN_SPONSORS_REVISION,
      stable: { sponsors: BUILTIN_SPONSORS, pinned: BUILTIN_SPONSORS_PINNED },
    })
    const res = validateSponsorsPayload(JSON.stringify(payload))
    expect(res.ok, res.ok ? '' : res.error).toBe(true)
    if (res.ok) {
      const ids = res.value.stable.sponsors.map(s => s.id)
      expect(ids).toEqual(BUILTIN_SPONSORS.map(s => s.id))
      expect(ids.length).toBeGreaterThan(0)
      expect(new Set(ids).size).toBe(ids.length)
      expect(res.value.stable.pinned).toEqual(BUILTIN_SPONSORS_PINNED)
    }
  })

  it('ignores unknown fields at every object level for forward compatibility', () => {
    const res = validateSponsorsPayload(makePayload({
      futureFlag: true,
      control: { applyPercent: 50, extraControl: 'ok' },
      stable: {
        extraListField: 123,
        sponsors: [makeSponsor({ extraSponsorField: { nested: true } })],
        pinned: ['dsh-tokenbank-provider'],
      },
      canary: {
        rolloutId: '2026-12-test',
        percent: 10,
        until: '2027-01-10T00:00:00Z',
        extraCanaryField: 'ignored',
        sponsors: [makeSponsor({ id: 'beta', mark: TINY_WEBP, markDark: SAFE_SVG })],
        pinned: [],
      },
    }))
    expect(res.ok, res.ok ? '' : res.error).toBe(true)
  })

  it('rejects canary.until longer than 30 days after issuedAt', () => {
    const tooLong = makePayload({
      issuedAt: '2026-12-25T00:00:00Z',
      canary: {
        rolloutId: '2026-12-too-long',
        percent: 10,
        until: '2027-01-25T00:00:01Z', // 31 days + 1s
        sponsors: [makeSponsor()],
        pinned: [],
      },
    })
    const res = validateSponsorsPayload(tooLong)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('30 days')

    const exactly30d = makePayload({
      issuedAt: '2026-12-25T00:00:00Z',
      canary: {
        rolloutId: '2026-12-exact-30d',
        percent: 10,
        until: '2027-01-24T00:00:00Z',
        sponsors: [makeSponsor()],
        pinned: [],
      },
    })
    expect(validateSponsorsPayload(exactly30d).ok).toBe(true)
  })

  it('enforces pluginUrl same-host/subdomain, URL safety, list limits, and strips control/bidi chars', () => {
    // Subdomain ok, unrelated host rejected.
    expect(validateSponsorsPayload(makePayload({
      stable: { sponsors: [makeSponsor({ url: 'https://acme.example/', pluginUrl: 'https://sub.acme.example/p' })] },
    })).ok).toBe(true)

    expect(validateSponsorsPayload(makePayload({
      stable: { sponsors: [makeSponsor({ url: 'https://acme.example/', pluginUrl: 'https://evil-acme.example/p' })] },
    })).ok).toBe(false)

    // Disallowed URLs: credentials, IP literal, localhost, .local, http.
    for (const bad of [
      'http://acme.example/',
      'https://user:pass@acme.example/',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://localhost/test',
      'https://printer.local/test',
    ]) {
      expect(validateSponsorsPayload(makePayload({
        stable: { sponsors: [makeSponsor({ url: bad, pluginUrl: bad })] },
      })).ok, `expected ${bad} to be rejected`).toBe(false)
    }

    // List caps: >12 sponsors, >8 pinned, >5 plugins, markWidth out of range.
    const thirteen = Array.from({ length: 13 }, (_, i) => makeSponsor({ id: `s-${String(i)}` }))
    expect(validateSponsorsPayload(makePayload({ stable: { sponsors: thirteen } })).ok).toBe(false)
    expect(validateSponsorsPayload(makePayload({ stable: { sponsors: [makeSponsor()], pinned: Array(9).fill('x') } })).ok).toBe(false)
    expect(validateSponsorsPayload(makePayload({ stable: { sponsors: [makeSponsor({ plugins: Array(6).fill('p') })] } })).ok).toBe(false)
    expect(validateSponsorsPayload(makePayload({ stable: { sponsors: [makeSponsor({ markWidth: 15 })] } })).ok).toBe(false)
    expect(validateSponsorsPayload(makePayload({ stable: { sponsors: [makeSponsor({ markWidth: 161 })] } })).ok).toBe(false)

    // Control & bidi chars stripped cleanly.
    const cleaned = validateSponsorsPayload(makePayload({
      stable: { sponsors: [makeSponsor({ name: { zh: 'Ac\u202Eme\u0007', en: 'Ac\u2066me' } })] },
    }))
    expect(cleaned.ok).toBe(true)
    if (cleaned.ok) {
      expect(cleaned.value.stable.sponsors[0]!.name).toEqual({ zh: 'Acme', en: 'Acme' })
    }

    // Oversized payload > 256 KB rejected before JSON parse.
    expect(validateSponsorsPayload(Buffer.alloc(MAX_PAYLOAD_BYTES + 1, 0x20)).ok).toBe(false)
  })

  it('rejects bad image magic bytes and unsafe SVG constructs', () => {
    // Non-PNG bytes labelled as image/png.
    const fakePng = 'data:image/png;base64,' + Buffer.from('not a png at all').toString('base64')
    expect(validateSponsorsPayload(makePayload({ stable: { sponsors: [makeSponsor({ mark: fakePng })] } })).ok).toBe(false)

    // Unsafe SVGs (including CDATA comment-smuggling & comment-splitting attacks).
    const unsafeSvgs = [
      '<svg><script>alert(1)</script></svg>',
      '<svg onload="alert(1)"><rect/></svg>',
      '<svg><foreignObject><div>hi</div></foreignObject></svg>',
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>',
      '<svg><image href="https://evil.example/a.png"/></svg>',
      '<svg><rect style="fill:url(https://evil.example/a.svg#x)"/></svg>',
      '<svg><![CDATA[<!--]]><script>alert(1)</script><![CDATA[-->]]></svg>',
      '<svg><![CDATA[<!--]]><image href="https://evil.example/a.png"/><![CDATA[-->]]></svg>',
      '<svg><![CDATA[plain]]></svg>',
      '<svg><scr<!--x-->ipt>alert(1)</script></svg>',
      '<svg xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg>',
      '<svg xmlns:ns="http://www.w3.org/2000/svg"><ns:foreignObject><div>hi</div></ns:foreignObject></svg>',
    ]
    for (const badSvg of unsafeSvgs) {
      expect(sanitizeSvgText(badSvg).ok, `expected unsafe SVG to fail: ${badSvg}`).toBe(false)
      expect(() => sanitizeSvg(badSvg)).toThrow()
      const dataUrl = 'data:image/svg+xml;base64,' + Buffer.from(badSvg).toString('base64')
      expect(validateSponsorsPayload(makePayload({ stable: { sponsors: [makeSponsor({ mark: dataUrl })] } })).ok).toBe(false)
    }

    // Valid SVG with XML comments is returned as a freshly re-encoded sanitized data URL.
    const commentedSvg = '<svg xmlns="http://www.w3.org/2000/svg"><!-- strip me --><rect width="10" height="10"/></svg>'
    const rawDataUrl = 'data:image/svg+xml;base64,' + Buffer.from(commentedSvg).toString('base64')
    const checkedImg = validateDataImage(rawDataUrl, 'mark')
    expect(checkedImg.ok).toBe(true)
    if (checkedImg.ok) {
      expect(checkedImg.value).not.toBe(rawDataUrl)
      const decoded = Buffer.from(checkedImg.value.split(',')[1]!, 'base64').toString('utf8')
      expect(decoded).not.toContain('strip me')
      expect(decoded).toBe('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>')
    }
    const checkedPayload = validateSponsorsPayload(makePayload({
      stable: { sponsors: [makeSponsor({ mark: rawDataUrl })] },
    }))
    expect(checkedPayload.ok).toBe(true)
    if (checkedPayload.ok) {
      expect(checkedPayload.value.stable.sponsors[0]!.mark).not.toBe(rawDataUrl)
      const decoded = Buffer.from(checkedPayload.value.stable.sponsors[0]!.mark.split(',')[1]!, 'base64').toString('utf8')
      expect(decoded).not.toContain('strip me')
    }
  })

  it('enforces zh/zh-*/ja scope <= 40 graphemes and en/latin scope <= 64 graphemes', () => {
    expect(validateSponsorsPayload(makePayload({
      stable: { sponsors: [makeSponsor({ scope: { zh: '测'.repeat(40), 'zh-TW': '測'.repeat(40), ja: 'あ'.repeat(40), en: 'a'.repeat(64) } })] },
    })).ok).toBe(true)

    expect(validateSponsorsPayload(makePayload({
      stable: { sponsors: [makeSponsor({ scope: { zh: '测'.repeat(41), en: 'ok' } })] },
    })).ok).toBe(false)

    expect(validateSponsorsPayload(makePayload({
      stable: { sponsors: [makeSponsor({ scope: { zh: 'ok', 'zh-TW': '測'.repeat(41), en: 'ok' } })] },
    })).ok).toBe(false)

    expect(validateSponsorsPayload(makePayload({
      stable: { sponsors: [makeSponsor({ scope: { zh: 'ok', ja: 'あ'.repeat(41), en: 'ok' } })] },
    })).ok).toBe(false)

    expect(validateSponsorsPayload(makePayload({
      stable: { sponsors: [makeSponsor({ scope: { zh: 'ok', en: 'a'.repeat(65) } })] },
    })).ok).toBe(false)
  })

  it('keeps schemas/sponsors-v1.schema.json limits aligned with src/sponsors-verify.ts constants', () => {
    const schema = JSON.parse(readFileSync(new URL('../schemas/sponsors-v1.schema.json', import.meta.url), 'utf8')) as {
      $id: string
      properties: {
        revision: { minimum: number; maximum: number }
        control: { properties: { applyPercent: { minimum: number; maximum: number } } }
        revokedKeys: { maxItems: number }
        canary: { oneOf: [unknown, { allOf: [unknown, { properties: { percent: { minimum: number; maximum: number } } }] }] }
      }
      $defs: {
        list: {
          properties: {
            sponsors: { maxItems: number }
            pinned: { maxItems: number; items: { minLength: number; maxLength: number } }
          }
        }
        label: { $comment?: string }
        https: { maxLength: number }
        image: { maxLength: number }
        sponsor: {
          properties: {
            plugins: { maxItems: number; items: { minLength: number; maxLength: number } }
            markWidth: { minimum: number; maximum: number }
          }
        }
      }
    }

    expect(schema.$id).toBe(SPONSORS_SCHEMA_ID)
    expect(schema.properties.revision.minimum).toBe(MIN_REVISION)
    expect(schema.properties.revision.maximum).toBe(MAX_REVISION)
    expect(schema.properties.control.properties.applyPercent.minimum).toBe(MIN_APPLY_PERCENT)
    expect(schema.properties.control.properties.applyPercent.maximum).toBe(MAX_APPLY_PERCENT)
    expect(schema.properties.revokedKeys.maxItems).toBe(MAX_REVOKED_KEYS)
    expect(schema.properties.canary.oneOf[1].allOf[1].properties.percent.minimum).toBe(MIN_APPLY_PERCENT)
    expect(schema.properties.canary.oneOf[1].allOf[1].properties.percent.maximum).toBe(MAX_APPLY_PERCENT)
    expect(schema.$defs.list.properties.sponsors.maxItems).toBe(MAX_SPONSORS_PER_LIST)
    expect(schema.$defs.list.properties.pinned.maxItems).toBe(MAX_PINNED_PER_LIST)
    expect(schema.$defs.list.properties.pinned.items.minLength).toBe(MIN_PINNED_ITEM_LENGTH)
    expect(schema.$defs.list.properties.pinned.items.maxLength).toBe(MAX_PINNED_ITEM_LENGTH)
    expect(schema.$defs.https.maxLength).toBe(MAX_URL_LENGTH)
    expect(schema.$defs.image.maxLength).toBe(MAX_IMAGE_DATA_URL_LENGTH)
    expect(schema.$defs.sponsor.properties.plugins.maxItems).toBe(MAX_PLUGINS_PER_SPONSOR)
    expect(schema.$defs.sponsor.properties.plugins.items.minLength).toBe(MIN_PLUGIN_ITEM_LENGTH)
    expect(schema.$defs.sponsor.properties.plugins.items.maxLength).toBe(MAX_PLUGIN_ITEM_LENGTH)
    expect(schema.$defs.sponsor.properties.markWidth.minimum).toBe(MIN_MARK_WIDTH)
    expect(schema.$defs.sponsor.properties.markWidth.maximum).toBe(MAX_MARK_WIDTH)
    expect(schema.$defs.label.$comment).toContain('24')
    expect(schema.$defs.label.$comment).toContain('40')
    expect(schema.$defs.label.$comment).toContain('64')
  })
})

describe('Ed25519 signature, anti-rollback, and key revocation (src/sponsors-verify.ts)', () => {
  const k1 = makeKeypair()
  const k2 = makeKeypair()
  const keyring = { k1: k1.pubPem, k2: k2.pubPem }

  it('verifies valid k1/k2 signatures and rejects tampered, unsigned, wrong-prefix, or revoked signatures', () => {
    const raw = Buffer.from(JSON.stringify(makePayload({ revision: 10 })), 'utf8')
    const sig1 = signPayload(raw, k1.privateKey, 'k1')
    const sig2 = signPayload(raw, k2.privateKey, 'k2')

    expect(verifySponsorsSignature(raw, sig1, keyring)).toEqual({ ok: true, value: { keyId: 'k1' } })
    expect(verifySponsorsSignature(raw, sig2, keyring)).toEqual({ ok: true, value: { keyId: 'k2' } })

    // 1-byte tamper rejected.
    const tampered = Buffer.from(raw)
    tampered[0] = tampered[0]! ^ 0x01
    expect(verifySponsorsSignature(tampered, sig1, keyring).ok).toBe(false)

    // Missing signature rejected.
    expect(verifySponsorsSignature(raw, null, keyring).ok).toBe(false)
    expect(verifySponsorsSignature(raw, undefined, keyring).ok).toBe(false)

    // Missing domain-separation prefix rejected.
    const noPrefix = signPayload(raw, k1.privateKey, 'k1', false)
    expect(verifySponsorsSignature(raw, noPrefix, keyring).ok).toBe(false)

    // Wrong keyId signed by unknown key rejected.
    const unknownKey = makeKeypair()
    const badSig = signPayload(raw, unknownKey.privateKey, 'k9')
    expect(verifySponsorsSignature(raw, badSig, keyring).ok).toBe(false)

    // Revoked key rejected.
    expect(verifySponsorsSignature(raw, sig1, keyring, ['k1']).ok).toBe(false)
  })

  it('rejects revision rollback and same-revision different-bytes, while allowing k2 revocation to bypass revision', () => {
    const raw100 = Buffer.from(JSON.stringify(makePayload({ revision: 100 })), 'utf8')
    const sig100 = signPayload(raw100, k1.privateKey, 'k1')
    const accepted100 = verifySignedSponsorsPayload(raw100, sig100, keyring)
    expect(accepted100.ok).toBe(true)

    const state = {
      currentRevision: 100,
      currentRawBytes: raw100,
      currentKeyId: 'k1',
      revokedKeys: [] as string[],
    }

    // Same revision with different bytes -> rejected (R3).
    const raw100Alt = Buffer.from(JSON.stringify(makePayload({ revision: 100, issuedAt: '2026-12-25T09:00:00Z' })), 'utf8')
    const sig100Alt = signPayload(raw100Alt, k1.privateKey, 'k1')
    const conflict = verifySignedSponsorsPayload(raw100Alt, sig100Alt, keyring, state)
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error).toContain('different bytes')

    // Older revision signed by k1 -> rejected.
    const raw50 = Buffer.from(JSON.stringify(makePayload({ revision: 50 })), 'utf8')
    const sig50 = signPayload(raw50, k1.privateKey, 'k1')
    expect(verifySignedSponsorsPayload(raw50, sig50, keyring, state).ok).toBe(false)

    // Emergency revocation: k2 revokes k1 with a LOWER revision (50 < 100) -> ACCEPTED and persists k1 in revokedKeys!
    const revokeRaw = Buffer.from(JSON.stringify(makePayload({ revision: 50, revokedKeys: ['k1'] })), 'utf8')
    const revokeSig = signPayload(revokeRaw, k2.privateKey, 'k2')
    const revoked = verifySignedSponsorsPayload(revokeRaw, revokeSig, keyring, state)
    expect(revoked.ok, revoked.ok ? '' : revoked.error).toBe(true)
    if (revoked.ok) {
      expect(revoked.value.keyId).toBe('k2')
      expect(revoked.value.bypassedRevision).toBe(true)
      expect(revoked.value.revokedKeys).toContain('k1')

      // Subsequent k1 payloads (even with revision 999) are permanently rejected once revokedKeys is persisted.
      const futureRaw = Buffer.from(JSON.stringify(makePayload({ revision: 999 })), 'utf8')
      const futureSig = signPayload(futureRaw, k1.privateKey, 'k1')
      expect(verifySignedSponsorsPayload(futureRaw, futureSig, keyring, {
        currentRevision: revoked.value.payload.revision,
        currentRawBytes: revokeRaw,
        currentKeyId: revoked.value.keyId,
        revokedKeys: revoked.value.revokedKeys,
      }).ok).toBe(false)
    }
  })
})

describe('Beijing timezone sponsor expiry (Asia/Shanghai 23:59:59)', () => {
  it('stays active at UTC 15:59:59 and expires at UTC 16:00:00 of the until date', () => {
    const until = '2026-12-31'
    expect(sponsorEndsAt(until)).toBe(Date.parse('2026-12-31T16:00:00.000Z'))
    expect(isSponsorActive(until, Date.parse('2026-12-31T15:59:59.000Z'))).toBe(true)
    expect(isSponsorActive(until, Date.parse('2026-12-31T15:59:59.999Z'))).toBe(true)
    expect(isSponsorActive(until, Date.parse('2026-12-31T16:00:00.000Z'))).toBe(false)
    expect(isSponsorActive(null, Date.parse('2099-01-01T00:00:00.000Z'))).toBe(true)
  })

  it('requires valid revision, pinned, until, and supported image formats in scripts/sponsors.mjs', () => {
    const cfg = loadSponsorsConfig() as { revision: number; pinned: string[]; sponsors: unknown[] }
    expect(cfg.revision).toBeGreaterThanOrEqual(1)
    expect(cfg.pinned.length).toBeGreaterThan(0)
    expect(cfg.sponsors.length).toBe(6)
    expect(() => buildAndValidatePayload(cfg)).not.toThrow()

    const dir = mkdtempSync(join(tmpdir(), 'dshm-smjs-'))
    temps.push(dir)

    const validEntry = {
      id: 'acme',
      name: { zh: 'Acme', en: 'Acme' },
      scope: { zh: '测试', en: 'Test' },
      url: 'https://acme.example/',
      logo: 'assets/partners/hualong-mark.png',
      until: null,
    }

    // Missing or invalid revision in object format must throw (never silently default to 1).
    for (const badRev of [undefined, 0, -1, 1.5, '1']) {
      const f = join(dir, `rev-${String(badRev)}.json`)
      const doc: Record<string, unknown> = { sponsors: [validEntry] }
      if (badRev !== undefined) doc.revision = badRev
      writeFileSync(f, JSON.stringify(doc))
      expect(() => loadSponsorsConfig(f)).toThrow(/revision/i)
    }

    // Empty/invalid pinned entries must throw (never silently dropped).
    for (const badPinned of [[''], ['   '], [123], 'not-an-array']) {
      const f = join(dir, `pinned-${String(Math.random())}.json`)
      writeFileSync(f, JSON.stringify({ revision: 1, pinned: badPinned, sponsors: [validEntry] }))
      expect(() => loadSponsorsConfig(f)).toThrow(/pinned/i)
    }

    // Missing until must throw.
    const noUntil = join(dir, 'no-until.json')
    const { until: _omit, ...entryWithoutUntil } = validEntry
    writeFileSync(noUntil, JSON.stringify({ revision: 1, sponsors: [entryWithoutUntil] }))
    expect(() => loadSponsorsConfig(noUntil)).toThrow(/until/i)

    // Unsupported image/jpeg must throw in inlineImage.
    const jpgFile = join(dir, 'logo.jpg')
    writeFileSync(jpgFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0]))
    expect(() => inlineImage(jpgFile)).toThrow(/unsupported sponsor image format/i)
  })
})
