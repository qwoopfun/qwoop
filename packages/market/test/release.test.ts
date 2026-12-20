import { describe, expect, it } from 'vitest'
import { isCommitSha, publicCommit, publicCommitUrl, railwayCommit, vercelCommit } from '../src/release.js'

const SHA = '0123456789abcdef0123456789abcdef01234567'

describe('publicCommit', () => {
  it('takes a full commit of qwoopfun/qwoop, trimmed and lowercased', () => {
    expect(publicCommit(SHA, 'qwoopfun', 'qwoop')).toBe(SHA)
    expect(publicCommit(` ${SHA.toUpperCase()}\n`, 'QwoopFun', 'Qwoop')).toBe(SHA)
  })
  it('refuses anything but a full hex id', () => {
    for (const bad of [undefined, '', SHA.slice(0, 7), SHA.slice(0, 39), `${SHA}0`, `${SHA.slice(0, 39)}g`, `../${SHA.slice(3)}`, `${SHA.slice(0, 20)}?${SHA.slice(21)}`]) {
      expect(publicCommit(bad, 'qwoopfun', 'qwoop')).toBeUndefined()
    }
  })
  it('refuses a build from another repository, or one that does not say', () => {
    expect(publicCommit(SHA, 'qwoopfun', 'qwoop-private')).toBeUndefined()
    expect(publicCommit(SHA, 'someone', 'qwoop')).toBeUndefined()
    expect(publicCommit(SHA, undefined, 'qwoop')).toBeUndefined()
    expect(publicCommit(SHA, 'qwoopfun', undefined)).toBeUndefined()
  })
  it('reads each host its own way', () => {
    expect(railwayCommit({ RAILWAY_GIT_COMMIT_SHA: SHA, RAILWAY_GIT_REPO_OWNER: 'qwoopfun', RAILWAY_GIT_REPO_NAME: 'qwoop' })).toBe(SHA)
    expect(railwayCommit({ RAILWAY_GIT_COMMIT_SHA: SHA })).toBeUndefined()
    expect(vercelCommit({ VERCEL_GIT_COMMIT_SHA: SHA, VERCEL_GIT_REPO_OWNER: 'qwoopfun', VERCEL_GIT_REPO_SLUG: 'qwoop' })).toBe(SHA)
    expect(vercelCommit({ VERCEL_GIT_COMMIT_SHA: SHA, VERCEL_GIT_REPO_OWNER: 'qwoopfun', VERCEL_GIT_REPO_SLUG: 'other' })).toBeUndefined()
  })
  it('links a commit and knows a full id', () => {
    expect(publicCommitUrl(SHA)).toBe(`https://github.com/qwoopfun/qwoop/commit/${SHA}`)
    expect(isCommitSha(SHA)).toBe(true)
    expect(isCommitSha(SHA.toUpperCase())).toBe(false)
    expect(isCommitSha(1)).toBe(false)
  })
})
