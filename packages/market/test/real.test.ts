import { describe, expect, it } from 'vitest'
import { REAL_ASSETS, realAsset } from '../src/real.js'

describe('REAL_ASSETS', () => {
  it('each asset once, with an https source for its id and its facts, and a day it was read', () => {
    expect(new Set(REAL_ASSETS.map((a) => a.id)).size).toBe(REAL_ASSETS.length)
    for (const a of REAL_ASSETS) {
      for (const u of [a.idSource.url, a.factsUrl]) expect(new URL(u).protocol).toBe('https:')
      expect(a.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })
  it('an asset the issuer is leaving, or left, always says so in words', () => {
    for (const a of REAL_ASSETS) if (a.status !== 'active') expect(a.note, a.issuer).toBeTruthy()
    expect(realAsset('312769')?.status).toBe('ended')
    expect(realAsset(31_566_704n)?.issuer).toBe('Circle')
    expect(realAsset('1')).toBeUndefined()
  })
})
