import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const CLIENT = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

describe('client CSS injection', () => {
  it('rewrites an already injected stylesheet instead of leaving the first copy', () => {
    expect(CLIENT).toContain('tag.textContent = css')
    expect(CLIENT).not.toMatch(/querySelector\("style\[data-plugin-css=" \+ JSON\.stringify\(tagId\) \+ "\]"\) === null/)
  })
})
