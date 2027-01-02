import { afterEach, expect, it, vi } from 'vitest'
import { headCommit } from '../src/accelerate.ts'
import { resolveGitRemoteHead } from '../src/updates.ts'
import { githubCommitOfTarget, githubTargetAtCommit, githubRefOfTarget, repoOfTarget } from '../src/sources.ts'
import { lockCommitsFromText } from '../src/profile.ts'
import { classifyPnpmFailure } from '../src/pnpm-compat.ts'

const id = '869988ff32044a8fe3df70c9ae899fc543dd5795a57d3d2f7f734d81d0b7e52e'
const archive = 'https://codeload.github.com/o/r/tar.gz/'
afterEach(() => vi.unstubAllGlobals())

it.each([40, 64])('reads full %i-digit Git IDs from framed refs (#1556)', async length => {
  const sha = id.slice(0, length)
  const adv = '001e# service=git-upload-pack\n00000173' + sha + ' HEAD\0multi_ack\n'
    + '0051' + sha + ' refs/heads/main\n0051' + 'b'.repeat(length) + ' refs/tags/v1\n'
    + '0054' + sha + ' refs/tags/v1^{}\n0000'
  vi.stubGlobal('fetch', vi.fn(async () => new Response(adv)))
  for (const ref of [undefined, 'main', 'v1']) {
    expect(await headCommit('o/r', null, undefined, ref)).toBe(sha)
    expect(await resolveGitRemoteHead('git+https://git.example.com/o/r.git', ref)).toBe(sha)
  }
})

it('preserves a 64-digit pin, subpath and lockfile identity (#1556)', () => {
  const target = 'github:o/r#' + id + '&path:/packages/a'
  expect(githubTargetAtCommit('github:o/r#path:/packages/a', id)).toBe(target)
  expect(githubCommitOfTarget(target)).toBe(id)
  expect(githubRefOfTarget(target)).toBeNull()
  expect(githubCommitOfTarget(archive + id)).toBe(id)
  expect(repoOfTarget(archive + id)).toBe('o/r')
})
it('never shortens lockfile commits or accepts partial IDs (#1556)', () => {
  expect(lockCommitsFromText(archive + id).get('github.com/o/r')).toBe(id)
  for (const bad of [id.slice(1), id + 'a']) {
    expect(lockCommitsFromText(archive + bad).size).toBe(0)
    expect(githubTargetAtCommit('github:o/r', bad)).toBeNull()
  }
})
it('explains an unavailable GitHub archive without suggesting manifest edits (#1556)', () => {
  const failure = classifyPnpmFailure('ERR_PNPM_FETCH_404 GET ' + archive + id + ': Not Found')
  expect(failure?.message).toContain('GitHub')
  expect(failure?.message).not.toContain('package.json')
})
