import { describe, expect, it } from 'vitest'
import { MIN_HOLDERS, checksBadge, checksOf, checksShort, checksText, flagsOfScore } from '../lib/checks'
import type { TokenView } from '../lib/view'

type Level = TokenView['safety']['level']
const read = (...levels: Level[]): TokenView['safety'] => {
  const codes = ['top10', 'creator', 'serialLauncher', 'bundle'] as const
  return {
    signals: levels.map((level, i) => ({ code: codes[i]!, value: 0, level })),
    level: levels.includes('warning') ? 'warning' : levels.includes('caution') ? 'caution' : 'ok',
    score: 100 - levels.reduce((n, l) => n + (l === 'warning' ? 25 : l === 'caution' ? 10 : 0), 0),
    bundleWallets: 0,
  }
}
/** A feed row: the score and the level, no readings. */
const row = (s: TokenView['safety']): TokenView['safety'] => ({ ...s, signals: [] })

describe('the safety checks in words', () => {
  it('never vouches for a token nobody holds, the case that read SAFE 100/100', () => {
    const c = checksOf(read('ok', 'ok', 'ok'), 0)
    expect(c).toMatchObject({ state: 'few', tone: 'none' })
    expect(checksBadge(c)).toBe('TOO FEW HOLDERS')
    expect(checksOf(read('ok', 'ok', 'ok'), MIN_HOLDERS - 1).state).toBe('few')
    expect(checksOf(read('ok', 'ok', 'ok'), MIN_HOLDERS).state).toBe('clear')
  })

  it('keeps a flag in sight when the token has few holders', () => {
    const c = checksOf(read('ok', 'ok', 'warning'), 2)
    expect(c).toMatchObject({ state: 'flagged', flagged: 1, tone: 'warning' })
    expect(checksBadge(c)).toBe('1 OF 3 FLAGGED')
  })

  it('counts the flags and takes the colour of the worst', () => {
    expect(checksOf(read('caution', 'ok', 'caution'), 50)).toMatchObject({ flagged: 2, of: 3, tone: 'caution' })
    expect(checksOf(read('caution', 'warning', 'ok', 'ok'), 50)).toMatchObject({ flagged: 2, of: 4, tone: 'warning' })
    expect(checksBadge(checksOf(read('ok', 'ok', 'ok'), 50))).toBe('0 OF 3 FLAGGED')
  })

  it('says the same from a list row, which carries the score alone', () => {
    const levels: Level[] = ['ok', 'caution', 'warning']
    for (const a of levels) for (const b of levels) for (const c of levels) for (const d of levels) {
      const s = read(a, b, c, d)
      // four warnings score 0, the stand-in for no reading: a row then claims nothing
      if (s.score === 0) expect(checksOf(row(s), 50).state).toBe('unread')
      else expect(checksOf(row(s), 50)).toMatchObject({ flagged: checksOf(s, 50).flagged, tone: checksOf(s, 50).tone })
    }
    expect(checksShort(checksOf(row(read('ok', 'caution', 'ok')), 50))).toBe('1 flag')
    expect(checksShort(checksOf(row(read('ok', 'ok', 'ok')), 3))).toBe('few holders')
  })

  it('claims nothing without a reading, or from a score that cannot be one', () => {
    const none = checksOf({ score: 0, level: 'caution', signals: [] }, 500)
    expect(none).toMatchObject({ state: 'unread', flagged: 0, tone: 'none' })
    expect(checksBadge(none)).toBe('NOT CHECKED')
    for (const bad of [97, 101, -5, Number.NaN]) {
      expect(flagsOfScore(bad)).toBeNull()
      expect(checksOf({ score: bad, level: 'ok', signals: [] }, 500).state).toBe('unread')
    }
  })

  it('never says safe, and says what the checks do not see', () => {
    for (const h of [0, 5, 500]) for (const s of [read('ok', 'ok', 'ok'), read('caution', 'ok', 'ok'), read('ok', 'warning', 'ok')]) {
      const c = checksOf(s, h)
      expect(`${checksBadge(c)} ${checksShort(c)} ${checksText(c)}`).not.toMatch(/\bsafe\b|\/100/i)
      expect(checksText(c)).toContain('do not see wallets that belong to one person')
    }
  })
})
