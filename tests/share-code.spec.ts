import { describe, expect, it } from 'vitest'
import { deflateSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import {
  decodeShareCode, encodeShareCode, MAX_SHARE_CODE_LENGTH, MAX_SHARE_PLUGINS, MAX_SHARE_URL_LENGTH, SHARE_CODE_PREFIX, ShareCodeError,
} from '../src/share-code.ts'

function codeError(code: string): string {
  try {
    decodeShareCode(code)
  } catch (error) {
    expect(error).toBeInstanceOf(ShareCodeError)
    return (error as ShareCodeError).code
  }
  throw new Error('expected decodeShareCode to throw')
}

function rawCode(payload: unknown): string {
  return SHARE_CODE_PREFIX + deflateSync(Buffer.from(JSON.stringify(payload), 'utf8')).toString('base64url')
}

describe('plugin share codes', () => {
  it('round-trips catalog URLs in order and folds duplicates', () => {
    const urls = ['https://github.com/acme/one', 'https://github.com/acme/two', 'https://github.com/acme/one']
    const code = encodeShareCode(urls)
    expect(code.startsWith(SHARE_CODE_PREFIX)).toBe(true)
    expect(decodeShareCode(code)).toEqual(urls.slice(0, 2))
  })

  it('accepts the largest allowed selection when it still fits in one code', () => {
    const urls = Array.from({ length: MAX_SHARE_PLUGINS }, (_, i) => `https://example.test/${i}/${'a'.repeat(1900)}`)
    const code = encodeShareCode(urls)
    expect(decodeShareCode(code)).toEqual(urls)
  })

  it('limits each catalog URL to 2048 UTF-8 bytes, not string characters', () => {
    const prefix = 'https://example.test/'
    const room = MAX_SHARE_URL_LENGTH - Buffer.byteLength(prefix, 'utf8')
    const exact = prefix + '界'.repeat(Math.floor(room / 3)) + 'a'.repeat(room % 3)
    expect(Buffer.byteLength(exact, 'utf8')).toBe(MAX_SHARE_URL_LENGTH)
    expect(decodeShareCode(encodeShareCode([exact]))).toEqual([exact])

    const multibyteOverLimit = prefix + '界'.repeat(999) + 'aa'
    expect(multibyteOverLimit.length).toBeLessThan(MAX_SHARE_URL_LENGTH)
    expect(Buffer.byteLength(multibyteOverLimit, 'utf8')).toBe(3020)
    let thrown: unknown
    try { encodeShareCode([multibyteOverLimit]) } catch (error) { thrown = error }
    expect(thrown).toBeInstanceOf(ShareCodeError)
    expect((thrown as ShareCodeError).code).toBe('share-invalid-list')
    expect(codeError(rawCode({ v: 1, p: [multibyteOverLimit] }))).toBe('share-invalid-list')
  })

  it('reads the first code from a wrapped chat message', () => {
    const code = encodeShareCode(['https://github.com/acme/one', 'https://github.com/acme/two'])
    const wrapped = `看看这两个插件：\n${code.slice(0, 24)}\n${code.slice(24)}\n装不上的话告诉我。`
    expect(decodeShareCode(wrapped)).toEqual(['https://github.com/acme/one', 'https://github.com/acme/two'])
  })

  it('refuses text without a code, damaged codes, and truncated codes', () => {
    expect(codeError('我安装的插件：https://github.com/acme/one')).toBe('share-missing')
    expect(codeError(SHARE_CODE_PREFIX + 'AAAA')).toBe('share-damaged')
    const code = encodeShareCode(['https://github.com/acme/one'])
    expect(codeError(code.slice(0, -3))).toBe('share-damaged')
  })

  it('refuses empty lists, non-text entries, and more than the selection limit', () => {
    expect(codeError(rawCode({ v: 1, p: [] }))).toBe('share-empty')
    expect(codeError(rawCode({ v: 1, p: [42] }))).toBe('share-invalid-list')
    expect(codeError(rawCode({ v: 1, p: 'https://github.com/acme/one' }))).toBe('share-invalid-list')
    expect(() => encodeShareCode(Array.from({ length: MAX_SHARE_PLUGINS + 1 }, (_, i) => `https://example.test/${i}`)))
      .toThrowError(ShareCodeError)
    expect(codeError(rawCode({ v: 1, p: Array.from({ length: MAX_SHARE_PLUGINS + 1 }, (_, i) => `https://example.test/${i}`) })))
      .toBe('share-too-many')
  })

  it('rejects a newer code version instead of guessing its meaning', () => {
    expect(codeError(rawCode({ v: 2, p: ['https://github.com/acme/one'] }))).toBe('share-unsupported')
  })

  it('bounds both the code length and its expanded JSON', () => {
    expect(codeError(SHARE_CODE_PREFIX + 'A'.repeat(MAX_SHARE_CODE_LENGTH + 1))).toBe('share-too-long')
    expect(codeError(rawCode({ v: 1, p: ['x'.repeat(80_000)] }))).toBe('share-too-long')
    const large = Array.from({ length: MAX_SHARE_PLUGINS }, () => `https://example.test/${randomBytes(1_500).toString('base64url')}`)
    let thrown: unknown
    try { encodeShareCode(large) } catch (error) { thrown = error }
    expect(thrown).toBeInstanceOf(ShareCodeError)
    expect((thrown as ShareCodeError).code).toBe('share-too-long')
  })
})
