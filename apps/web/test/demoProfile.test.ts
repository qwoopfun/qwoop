import { describe, expect, it } from 'vitest'
import { demoTokens } from '../lib/demo'
import { demoProfile } from '../lib/demoProfile'
import { demoSocial } from '../lib/demoSocial'

describe('demo profiles', () => {
  const social = demoSocial()

  it('give each period the demo leaderboard’s own profit', () => {
    for (const period of ['24h', '1w', '1m', 'all'] as const) {
      for (const row of social.leaders.traders[period].slice(0, 5)) {
        expect(demoProfile(row.address).summary.pnl[period]).toEqual({ profit: row.profit, trades: row.trades })
      }
    }
  })

  it('list a writer’s calls and a creator’s launches', () => {
    const author = social.calls[0]!.author
    const p = demoProfile(author)
    expect(p.calls.length).toBeGreaterThan(0)
    expect(p.calls.every((c) => c.author === author)).toBe(true)
    expect(p.summary.calls).toBe(p.calls.length)
    expect(p.summary.trades).toBeGreaterThan(0)
    expect(p.summary.firstSeen).not.toBeNull()

    const creator = demoTokens()[1]!.creator
    const c = demoProfile(creator)
    expect(c.coins.map((r) => r.t.asset)).toContain(demoTokens()[1]!.asset.toString())
    expect(c.summary.launches).toBe(c.coins.length)
  })

  it('answer a wallet the demo never saw with zeros', () => {
    const p = demoProfile('A'.repeat(58))
    expect(p.summary).toMatchObject({ trades: 0, launches: 0, calls: 0, firstSeen: null })
    expect(p.positions.positions).toEqual([])
    expect(Object.values(p.summary.pnl).every((x) => x === null)).toBe(true)
  })
})
