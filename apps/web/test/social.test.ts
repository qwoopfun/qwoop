import { describe, expect, it } from 'vitest'
import { DEMO_NOW } from '../lib/demo'
import { demoCallsFor, demoSocial } from '../lib/demoSocial'
import { CALL_MAX } from '../lib/social'

describe('demo calls and leaderboard', () => {
  const s = demoSocial()

  it('lists calls newest first, each within 280 characters and in the past', () => {
    expect(s.calls.length).toBeGreaterThan(5)
    for (let i = 1; i < s.calls.length; i++) expect(s.calls[i - 1]!.time).toBeGreaterThanOrEqual(s.calls[i]!.time)
    for (const c of s.calls) {
      expect([...c.body].length).toBeLessThanOrEqual(CALL_MAX)
      expect(c.time).toBeLessThanOrEqual(DEMO_NOW)
    }
  })

  it('shows positions that add up: profit = value + received - spent', () => {
    for (const c of s.calls) {
      const p = c.position!
      if (p.profit === null) {
        expect(p.reason).toBe('window_open')
        continue
      }
      expect(BigInt(p.profit)).toBe(BigInt(p.value) + BigInt(p.received) - BigInt(p.spent))
      expect(p.estimate).toBe(true)
    }
  })

  it('never promises a price', () => {
    for (const c of s.calls) expect(c.body).not.toMatch(/\d+x\b|moon|guarante|will (go|pump|hit)|to the|price target/i)
  })

  it('ranks the leaderboard by profit, ranks in order', () => {
    for (const kind of ['traders', 'creators'] as const)
      for (const period of ['24h', '1w', '1m', 'all'] as const) {
        const rows = s.leaders[kind][period]
        rows.forEach((r, i) => expect(r.rank).toBe(i + 1))
        for (let i = 1; i < rows.length; i++) expect(BigInt(rows[i - 1]!.profit)).toBeGreaterThanOrEqual(BigInt(rows[i]!.profit))
      }
    expect(s.leaders.traders.all.length).toBeGreaterThanOrEqual(s.leaders.traders['24h'].length)
  })

  it('gives each token page its own calls', () => {
    const asset = s.calls[0]!.launch.assetId
    expect(demoCallsFor(asset).every((c) => c.launch.assetId === asset)).toBe(true)
  })
})
