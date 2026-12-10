import { describe, expect, it } from 'vitest'
import { type RewardsView, mergeRewardViews } from '../src/rewards.js'

const ADDR = 'A'.repeat(58)
const rules = { sponsoredFrom: 250_000n, boxDeposit: 18_900n, capBps: 5_000n }
const view = (o: Partial<RewardsView> & { live?: Partial<RewardsView['live']> }): RewardsView => ({
  address: ADDR,
  pending: null,
  history: [],
  rules,
  ...o,
  live: { week: null, total: 0n, claimed: 0n, payout: 0n, firstClaim: true, proof: null, sponsorEligible: false, ...o.live },
})

describe('mergeRewardViews', () => {
  it('passes one app through as it is, with its part', () => {
    const v = view({ live: { week: '2026-12-07T00:00:00.000Z', total: 5n, payout: 5n, proof: 'ab', sponsorEligible: true } })
    const m = mergeRewardViews(ADDR, [{ appId: 1n, view: v }], 250_000n)
    expect(m.live).toEqual(v.live)
    expect(m.apps).toEqual([{ appId: 1n, week: '2026-12-07T00:00:00.000Z', total: 5n, payout: 5n }])
  })

  it('adds the amounts of both apps and sponsors on the sum', () => {
    const a = view({ live: { week: '2026-11-30T00:00:00.000Z', total: 200_000n, claimed: 50_000n, payout: 150_000n, firstClaim: false, proof: 'aa' } })
    const b = view({ live: { week: '2026-12-07T00:00:00.000Z', total: 140_000n, payout: 121_100n, firstClaim: true, proof: 'bb' } })
    const m = mergeRewardViews(ADDR, [{ appId: 1n, view: a }, { appId: 2n, view: b }], 250_000n)
    expect(m.live).toEqual({ week: '2026-12-07T00:00:00.000Z', total: 340_000n, claimed: 50_000n, payout: 271_100n, firstClaim: true, proof: null, sponsorEligible: true })
    expect(m.apps.map((p) => p.payout)).toEqual([150_000n, 121_100n])
  })

  it('keeps the proof of the only app that pays', () => {
    const a = view({ live: { total: 10n, claimed: 10n, firstClaim: false } })
    const b = view({ live: { total: 300_000n, payout: 281_100n, proof: 'bb' } })
    expect(mergeRewardViews(ADDR, [{ appId: 1n, view: a }, { appId: 2n, view: b }], null).live.proof).toBe('bb')
  })

  it('never sponsors a claim of nothing, nor without a sponsor', () => {
    const a = view({})
    expect(mergeRewardViews(ADDR, [{ appId: 1n, view: a }, { appId: 2n, view: a }], 0n).live.sponsorEligible).toBe(false)
    const b = view({ live: { total: 1_000_000n, payout: 1_000_000n } })
    expect(mergeRewardViews(ADDR, [{ appId: 1n, view: b }, { appId: 2n, view: b }], null).live.sponsorEligible).toBe(false)
  })

  it('makes one pending of both, ready when the later one is', () => {
    const a = view({ pending: { week: '2026-12-07T00:00:00.000Z', total: 100n, share: 40n, liveAt: '2026-12-16T10:00:00.000Z' } })
    const b = view({ pending: { week: '2026-12-07T00:00:00.000Z', total: 60n, share: 60n, liveAt: '2026-12-16T10:05:00.000Z' } })
    expect(mergeRewardViews(ADDR, [{ appId: 1n, view: a }, { appId: 2n, view: b }], null).pending).toEqual({ week: '2026-12-07T00:00:00.000Z', total: 160n, share: 100n, liveAt: '2026-12-16T10:05:00.000Z' })
    expect(mergeRewardViews(ADDR, [{ appId: 1n, view: a }, { appId: 2n, view: view({}) }], null).pending).toEqual(a.pending)
  })

  it('makes one row per week, newest first, where a cancelled part adds nothing next to a live one', () => {
    const w1 = '2026-11-30T00:00:00.000Z'
    const w2 = '2026-12-07T00:00:00.000Z'
    const end = (w: string) => new Date(Date.parse(w) + 7 * 86_400_000).toISOString()
    const a = view({
      history: [
        { week: w2, weekEnd: end(w2), state: 'cancelled', feePaid: 10n, share: 5n, total: 5n },
        { week: w1, weekEnd: end(w1), state: 'live', feePaid: 20n, share: 10n, total: 10n },
      ],
    })
    const b = view({ history: [{ week: w2, weekEnd: end(w2), state: 'live', feePaid: 30n, share: 15n, total: 15n }] })
    const m = mergeRewardViews(ADDR, [{ appId: 1n, view: a }, { appId: 2n, view: b }], null)
    expect(m.history).toEqual([
      { week: w2, weekEnd: end(w2), state: 'live', feePaid: 40n, share: 15n, total: 20n },
      { week: w1, weekEnd: end(w1), state: 'live', feePaid: 20n, share: 10n, total: 10n },
    ])
    // cancelled in both: it stays cancelled
    const c = view({ history: [{ week: w2, weekEnd: end(w2), state: 'cancelled', feePaid: 1n, share: 2n, total: 2n }] })
    expect(mergeRewardViews(ADDR, [{ appId: 1n, view: a }, { appId: 2n, view: c }], null).history[0]).toMatchObject({ state: 'cancelled', share: 7n })
  })
})
