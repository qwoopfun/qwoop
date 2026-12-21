import { createHash } from 'node:crypto'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  CRITICAL_COOLING_OFF_SECONDS,
  CRITICAL_EXTRA_LOCK_SECONDS,
  CRITICAL_PASS_BPS,
  CRITICAL_QUORUM_BPS,
  DAY_SECONDS,
  POLL_QUORUM_BPS,
  PROPOSAL_MIN_LOCKED_BPS,
  PROPOSAL_KINDS,
  PROPOSAL_RULES,
  type PowerLock,
  type ProposalContent,
  type ProposalKind,
  STANDARD_PASS_BPS,
  STANDARD_QUORUM_BPS,
  lockPower,
  minUnlockAt,
  optionsProblem,
  proposalHash,
  proposalMinLocked,
  proposalOutcome,
  snapshotHash,
  takeSnapshot,
  tally,
  transparency,
  voteNote,
} from '../src/governance.js'

const D = DAY_SECONDS
const T0 = 1_800_000_000
const ENDS = T0 + 7 * D
/** A lock 30 days old with 400 days left: full power at T0. */
const lock = (o: Partial<PowerLock> = {}): PowerLock => ({ lockId: 1n, owner: 'A', amount: 1_000_000n, lockedAt: T0 - 30 * D, unlockAt: T0 + 400 * D, withdrawnAt: null, ...o })
const pw = (o: Partial<PowerLock>, minUnlock = ENDS) => lockPower(lock(o), T0, minUnlock).power

describe('the constants', () => {
  it('match the decision of 16 Dec', () => {
    expect(PROPOSAL_RULES.poll).toMatchObject({ quorumBps: 500, passBps: null })
    expect(PROPOSAL_RULES.standard).toMatchObject({ quorumBps: 1_000, passBps: 5_000, passStrict: true })
    expect(PROPOSAL_RULES.critical).toMatchObject({ quorumBps: 2_000, passBps: 6_670, passStrict: false, extraLockSeconds: 30 * D, coolingOffSeconds: 7 * D })
    expect(minUnlockAt('poll', ENDS)).toBe(ENDS)
    expect(minUnlockAt('standard', ENDS)).toBe(ENDS)
    expect(minUnlockAt('critical', ENDS)).toBe(ENDS + 30 * D)
  })
})

describe('who may submit a proposal (17 Dec): 1% of the supply locked', () => {
  it('is 1% of the total, rounded up so it is never less than 1%', () => {
    expect(PROPOSAL_MIN_LOCKED_BPS).toBe(100)
    // $QWOOP: 1,000,000,000 tokens of 6 decimals -> 10,000,000 tokens
    expect(proposalMinLocked(10n ** 15n)).toBe(10n ** 13n)
    expect(proposalMinLocked(101n)).toBe(2n)
    expect(proposalMinLocked(100n)).toBe(1n)
    expect(proposalMinLocked(0n)).toBe(0n)
    expect(proposalMinLocked(10_000n, 250)).toBe(250n)
  })
  it('is at least the share for every supply', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }), fc.integer({ min: 1, max: 10_000 }), (supply, bps) => {
        const m = proposalMinLocked(supply, bps)
        // m / supply >= bps / 10000, and m - 1 falls short
        expect(m * 10_000n >= supply * BigInt(bps)).toBe(true)
        if (m > 0n) expect((m - 1n) * 10_000n < supply * BigInt(bps)).toBe(true)
      }),
    )
  })
  it('refuses a share outside 1 to 10000 bps', () => {
    expect(() => proposalMinLocked(100n, 0)).toThrow()
    expect(() => proposalMinLocked(100n, 10_001)).toThrow()
    expect(() => proposalMinLocked(-1n)).toThrow()
  })
})

describe('lockPower: amount × time left × warm-up, one exact floor', () => {
  it('is linear in the time left: 0 at 30 days, 100% at 360 days and above, no steps', () => {
    expect(pw({ unlockAt: T0 + 29 * D })).toBe(0n)
    expect(pw({ unlockAt: T0 + 30 * D })).toBe(0n)
    expect(pw({ unlockAt: T0 + 30 * D + 1, amount: 330n * 86_400n })).toBe(1n) // one second past 30 days: 1 / (330 days)
    expect(pw({ unlockAt: T0 + 195 * D })).toBe(500_000n) // half way: (195 - 30) / 330
    expect(pw({ unlockAt: T0 + 360 * D })).toBe(1_000_000n)
    expect(pw({ unlockAt: T0 + 3_650 * D })).toBe(1_000_000n)
    // one day more is 1/330 more, not a jump at a tier
    expect(pw({ unlockAt: T0 + 91 * D }) - pw({ unlockAt: T0 + 90 * D })).toBe(3_030n)
    expect(pw({ unlockAt: T0 + 90 * D + 1 }) - pw({ unlockAt: T0 + 90 * D })).toBeLessThanOrEqual(1n)
  })
  it('a 12-month lock with 2 months left weighs what 2 months left weigh', () => {
    expect(pw({ lockedAt: T0 - 300 * D, unlockAt: T0 + 60 * D })).toBe(pw({ lockedAt: T0 - 30 * D, unlockAt: T0 + 60 * D }))
    expect(pw({ unlockAt: T0 + 60 * D })).toBe((1_000_000n * 30n) / 330n)
  })
  it('warms up: 0 for a lock 10 minutes or 23 hours old, 1/14 at one day, 50% at 7 days, full from 14 days', () => {
    const full = { unlockAt: T0 + 400 * D }
    expect(pw({ ...full, lockedAt: T0 - 600 })).toBe(0n)
    expect(pw({ ...full, lockedAt: T0 - D + 1 })).toBe(0n)
    expect(pw({ ...full, lockedAt: T0 - D })).toBe(1_000_000n / 14n)
    expect(pw({ ...full, lockedAt: T0 - 7 * D })).toBe(500_000n)
    expect(pw({ ...full, lockedAt: T0 - 14 * D })).toBe(1_000_000n)
    expect(pw({ ...full, lockedAt: T0 - 200 * D })).toBe(1_000_000n)
    expect(lockPower(lock({ ...full, lockedAt: T0 - 7 * D }), T0, ENDS)).toEqual({ power: 500_000n, durationPpm: 1_000_000, warmupPpm: 500_000 })
  })
  it('multiplies both factors before the one floor', () => {
    // 7 days old (1/2) with 195 days left (1/2): a quarter, exactly
    expect(pw({ lockedAt: T0 - 7 * D, unlockAt: T0 + 195 * D })).toBe(250_000n)
    // 3 base units at 1/4 = 0.75 floors to 0, 4 base units to 1
    expect(pw({ amount: 3n, lockedAt: T0 - 7 * D, unlockAt: T0 + 195 * D })).toBe(0n)
    expect(pw({ amount: 4n, lockedAt: T0 - 7 * D, unlockAt: T0 + 195 * D })).toBe(1n)
  })
  it('ignores locks made after the snapshot, ending before the vote does, or withdrawn by then', () => {
    expect(pw({ lockedAt: T0 + 1 })).toBe(0n)
    expect(pw({ unlockAt: ENDS - 1 }, ENDS)).toBe(0n)
    expect(pw({ unlockAt: T0 + 20 * D }, T0 + 3 * D)).toBe(0n) // outlives the vote, but under 30 days left
    expect(pw({ withdrawnAt: T0 - 1 })).toBe(0n)
    expect(pw({ withdrawnAt: T0 })).toBe(0n)
    // withdrawn after the snapshot (a recount later): it counted when the proposal opened
    expect(pw({ withdrawnAt: T0 + 500 * D })).toBe(1_000_000n)
  })
  it('a critical proposal counts only locks that run 30 days past its end', () => {
    const crit = minUnlockAt('critical', ENDS)
    expect(pw({ unlockAt: ENDS + 30 * D - 1 }, crit)).toBe(0n)
    expect(pw({ unlockAt: ENDS + 30 * D }, crit)).toBeGreaterThan(0n)
    expect(pw({ unlockAt: ENDS + 30 * D - 1 }, ENDS)).toBeGreaterThan(0n)
  })
  it('refuses times that are not whole seconds', () => {
    expect(() => lockPower(lock({ unlockAt: T0 + 0.5 }), T0, ENDS)).toThrow(/whole/)
    expect(() => lockPower(lock(), Number.NaN, ENDS)).toThrow(/whole/)
  })
  it('property: splitting a lock never adds power', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 16n }),
        fc.bigInt({ min: 1n, max: 10n ** 16n }),
        fc.integer({ min: 0, max: 800 * D }),
        fc.integer({ min: 0, max: 40 * D }),
        (a, b, left, age) => {
          const o = { unlockAt: T0 + left, lockedAt: T0 - age }
          return pw({ ...o, amount: a }) + pw({ ...o, amount: b }) <= pw({ ...o, amount: a + b })
        },
      ),
    )
  })
  it('property: never above the amount; more time left or an older lock never weighs less', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 10n ** 16n }), fc.integer({ min: 0, max: 800 * D }), fc.integer({ min: 0, max: 400 * D }), fc.integer({ min: 0, max: 40 * D }), fc.integer({ min: 0, max: 20 * D }), (amount, left, more, age, older) => {
        const base = pw({ amount, unlockAt: T0 + left, lockedAt: T0 - age })
        return base <= amount && base <= pw({ amount, unlockAt: T0 + left + more, lockedAt: T0 - age }) && base <= pw({ amount, unlockAt: T0 + left, lockedAt: T0 - age - older })
      }),
    )
  })
})

describe('takeSnapshot', () => {
  const locks = [
    lock({ lockId: 1n, owner: 'WHALE', amount: 9_000n }),
    lock({ lockId: 2n, owner: 'A', amount: 500n }),
    lock({ lockId: 3n, owner: 'A', amount: 660n, unlockAt: T0 + 195 * D }), // half: 330
    lock({ lockId: 4n, owner: 'B', amount: 450n }),
    lock({ lockId: 5n, owner: 'LATE', amount: 9_999n, lockedAt: T0 + 5 }),
    lock({ lockId: 6n, owner: 'FRESH', amount: 9_999n, lockedAt: T0 - 600 }), // 10 minutes old
  ]
  it('adds a wallet\'s locks; no cap: every wallet counts in full', () => {
    const s = takeSnapshot(locks, T0, ENDS, 'standard')
    expect(s).toMatchObject({ kind: 'standard', snapshotAt: T0, endsAt: ENDS, minUnlockAt: ENDS, totalPower: 10_280n })
    expect(s.wallets.map((w) => [w.owner, w.power])).toEqual([
      ['WHALE', 9_000n],
      ['A', 830n],
      ['B', 450n],
    ])
    expect(s.wallets[1]!.locks.map((l) => [l.lockId, l.durationPpm, l.power])).toEqual([[2n, 1_000_000, 500n], [3n, 500_000, 330n]])
  })
  it('a critical snapshot leaves out locks that end within 30 days of the end', () => {
    const short = lock({ lockId: 7n, owner: 'SHORT', amount: 10n ** 9n, unlockAt: ENDS + 29 * D })
    const s = takeSnapshot([...locks, short], T0, ENDS, 'critical')
    expect(s.minUnlockAt).toBe(ENDS + CRITICAL_EXTRA_LOCK_SECONDS)
    expect(s.wallets.map((w) => w.owner)).toEqual(['WHALE', 'A', 'B'])
    expect(takeSnapshot([short], T0, ENDS, 'poll').wallets).toHaveLength(1)
  })
  it('refuses a lock listed twice, an unknown kind, and a vote that ends before it starts', () => {
    expect(() => takeSnapshot([lock(), lock()], T0, ENDS, 'poll')).toThrow(/twice/)
    expect(() => takeSnapshot([], T0, T0, 'poll')).toThrow()
    expect(() => takeSnapshot([], T0, ENDS, 'binding' as ProposalKind)).toThrow(/kind/)
  })
  it('properties: totals add up, order does not matter, spreading locks over wallets changes no power', () => {
    const arb = fc.array(
      fc.record({
        owner: fc.constantFrom(...Array.from({ length: 12 }, (_, i) => `W${i}`)),
        amount: fc.bigInt({ min: 1n, max: 10n ** 15n }),
        lockedAt: fc.integer({ min: T0 - 40 * D, max: T0 + 2 * D }),
        unlockAt: fc.integer({ min: T0 - D, max: T0 + 800 * D }),
      }),
      { maxLength: 60 },
    )
    fc.assert(
      fc.property(arb, fc.constantFrom(...PROPOSAL_KINDS), (rows, kind) => {
        const ls = rows.map((r, i) => ({ ...r, lockId: BigInt(i), withdrawnAt: null }))
        const s = takeSnapshot(ls, T0, ENDS, kind)
        let sum = 0n
        for (const w of s.wallets) sum += w.power
        const r = takeSnapshot([...ls].reverse(), T0, ENDS, kind)
        // every lock moved to its own wallet: no cap, so the total is the same
        const spread = takeSnapshot(ls.map((l) => ({ ...l, owner: `X${l.lockId}` })), T0, ENDS, kind)
        const big = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
        return sum === s.totalPower && big(r.wallets) === big(s.wallets) && spread.totalPower === s.totalPower
      }),
    )
  })
})

describe('proposalOutcome', () => {
  const rules = (kind: ProposalKind, totalPower = 1_000n) => ({ kind, quorumBps: PROPOSAL_RULES[kind].quorumBps, passBps: PROPOSAL_RULES[kind].passBps, endsAt: ENDS, totalPower })

  it('quorum counts every option, Abstain included, and is inclusive', () => {
    expect(proposalOutcome(rules('standard'), [0n, 0n, 99n])).toMatchObject({ status: 'no-quorum', quorumReached: false, turnoutBps: 990 })
    // 10% reached by abstentions alone: quorum yes, but no For/Against power, so it fails
    expect(proposalOutcome(rules('standard'), [0n, 0n, 100n])).toMatchObject({ status: 'failed', quorumReached: true, forBps: null })
    expect(proposalOutcome(rules('poll'), [49n, 0n])).toMatchObject({ status: 'no-quorum' })
    expect(proposalOutcome(rules('poll'), [50n, 0n])).toMatchObject({ status: 'winner', winner: 0 })
    expect(proposalOutcome(rules('critical'), [199n, 0n, 0n])).toMatchObject({ status: 'no-quorum' })
    expect(proposalOutcome(rules('critical'), [200n, 0n, 0n])).toMatchObject({ status: 'passed' })
    expect([POLL_QUORUM_BPS, STANDARD_QUORUM_BPS, CRITICAL_QUORUM_BPS]).toEqual([500, 1_000, 2_000])
  })
  it('standard: For must be more than 50% of For + Against; Abstain does not dilute it', () => {
    expect(proposalOutcome(rules('standard'), [100n, 100n, 0n])).toMatchObject({ status: 'failed', forBps: 5_000 })
    expect(proposalOutcome(rules('standard'), [101n, 100n, 0n])).toMatchObject({ status: 'passed', forBps: 5_024 })
    expect(proposalOutcome(rules('standard'), [60n, 40n, 900n])).toMatchObject({ status: 'passed', forBps: 6_000 })
    expect(STANDARD_PASS_BPS).toBe(5_000)
  })
  it('critical: For at least 66.7% of For + Against, then 7 days before it may be implemented', () => {
    // 667 / 1000 = 66.70% exactly: passes; 666 / 1000 does not
    expect(proposalOutcome(rules('critical', 2_000n), [667n, 333n, 0n])).toMatchObject({ status: 'passed', forBps: 6_670, implementNotBefore: ENDS + CRITICAL_COOLING_OFF_SECONDS })
    expect(proposalOutcome(rules('critical', 2_000n), [666n, 334n, 0n])).toMatchObject({ status: 'failed' })
    expect(proposalOutcome(rules('critical', 3n), [2n, 1n, 0n])).toMatchObject({ status: 'failed' }) // 66.66…%
    expect(CRITICAL_PASS_BPS).toBe(6_670)
    expect(proposalOutcome(rules('standard'), [600n, 0n, 0n]).implementNotBefore).toBeNull()
  })
  it('poll: plurality wins; a tie for the most is no winner', () => {
    expect(proposalOutcome(rules('poll'), [10n, 40n, 30n])).toMatchObject({ status: 'winner', winner: 1 })
    expect(proposalOutcome(rules('poll'), [40n, 40n, 30n])).toMatchObject({ status: 'tie', winner: null })
    expect(proposalOutcome(rules('poll'), [10n, 40n, 40n])).toMatchObject({ status: 'tie', winner: null })
    expect(proposalOutcome(rules('poll'), [50n, 40n, 40n])).toMatchObject({ status: 'winner', winner: 0 })
  })
  it('uses the thresholds the proposal opened with, and checks them', () => {
    expect(proposalOutcome({ ...rules('standard'), quorumBps: 9_000 }, [600n, 0n, 0n]).status).toBe('no-quorum')
    expect(() => proposalOutcome({ ...rules('poll'), passBps: 5_000 }, [1n, 1n])).toThrow(/no pass/)
    expect(() => proposalOutcome(rules('standard'), [1n, 1n])).toThrow(/3 options/)
    expect(() => proposalOutcome({ ...rules('standard'), quorumBps: 0 }, [1n, 1n, 1n])).toThrow(/quorumBps/)
  })
  it('property: once quorum is met, a standard proposal passes exactly when For > Against', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 15n }), fc.bigInt({ min: 0n, max: 10n ** 15n }), fc.bigInt({ min: 0n, max: 10n ** 15n }), (f, a, x) => {
        const o = proposalOutcome({ ...rules('standard'), totalPower: f + a + x + 1n }, [f, a, x])
        if (!o.quorumReached) return o.status === 'no-quorum'
        return (o.status === 'passed') === (f > a)
      }),
    )
  })
})

describe('transparency', () => {
  const at = T0
  const v = (option: number, power: bigint, daysLeft: number) => ({ option, power, locks: [{ power, unlockAt: at + daysLeft * D }] })
  it('per option power, wallets and power-weighted lock days; top shares and the Nakamoto coefficient', () => {
    const t = transparency(3, at, 10, [v(0, 600n, 360), v(0, 200n, 60), v(1, 100n, 100), v(2, 50n, 30), v(1, 50n, 400)])
    expect(t).toMatchObject({ eligibleWallets: 10, voters: 5, votedPower: 1_000n, top1Bps: 6_000, top3Bps: 9_000, nakamoto: 1 })
    expect(t.options[0]).toEqual({ power: 800n, wallets: 2, avgLockDaysLeft: 285 }) // (600·360 + 200·60) / 800
    expect(t.options[1]).toEqual({ power: 150n, wallets: 2, avgLockDaysLeft: 200 }) // (100·100 + 50·400) / 150
    expect(t.options[2]).toEqual({ power: 50n, wallets: 1, avgLockDaysLeft: 30 })
  })
  it('Nakamoto is the fewest voters over half, strictly', () => {
    expect(transparency(2, at, 4, [v(0, 50n, 60), v(1, 50n, 60)]).nakamoto).toBe(2) // 50 is not over half of 100
    expect(transparency(2, at, 4, [v(0, 25n, 60), v(1, 25n, 60), v(0, 25n, 60), v(1, 25n, 60)]).nakamoto).toBe(3)
    expect(transparency(2, at, 4, [v(0, 51n, 60), v(1, 49n, 60)]).nakamoto).toBe(1)
  })
  it('is empty without votes', () => {
    expect(transparency(2, at, 3, [])).toEqual({
      eligibleWallets: 3,
      voters: 0,
      votedPower: 0n,
      top1Bps: 0,
      top3Bps: 0,
      nakamoto: 0,
      options: [
        { power: 0n, wallets: 0, avgLockDaysLeft: null },
        { power: 0n, wallets: 0, avgLockDaysLeft: null },
      ],
    })
  })
  it('rounds lock days to a tenth', () => {
    expect(transparency(1, at, 1, [{ option: 0, power: 3n, locks: [{ power: 1n, unlockAt: at + 31 * D }, { power: 2n, unlockAt: at + 32 * D }] }]).options[0]!.avgLockDaysLeft).toBe(31.7)
  })
})

describe('tally and the ballot', () => {
  it('adds power per option and refuses an option not on the ballot', () => {
    expect(tally(3, [{ option: 0, power: 5n }, { option: 2, power: 7n }, { option: 0, power: 1n }])).toEqual([6n, 0n, 7n])
    expect(() => tally(2, [{ option: 2, power: 1n }])).toThrow()
  })
  it('checks a poll\'s options', () => {
    expect(optionsProblem(['Yes', 'No'])).toBeNull()
    expect(optionsProblem(['Yes'])).toMatch(/2 to 5/)
    expect(optionsProblem(['Yes', 'yes'])).toMatch(/same/)
    expect(optionsProblem(['Yes', ' '])).toMatch(/1 to 80/)
    expect(optionsProblem(['a', 'b', 'c', 'd', 'e', 'f'])).toMatch(/2 to 5/)
  })
  it('the vote note names the proposal and its hash, the option as the wallet shows it, and the time', () => {
    const h = 'ab'.repeat(32)
    expect(voteNote('qwoop.fun', 4n, 1, 'No', 'ADDR', 1_800_000_000, h)).toBe(`qwoop.fun vote\nproposal: 4\nproposal sha256: ${h}\noption: 2. No\naddress: ADDR\nat: 1800000000\nThis transaction pays nothing and is never sent.`)
  })
})

describe('proposalHash and snapshotHash: what a vote signs', () => {
  const wallets = [
    { owner: 'B', power: 10n },
    { owner: 'A', power: 50n },
  ]
  const content = (o: Partial<ProposalContent> = {}): ProposalContent => ({
    lockerAppId: 77n,
    assetId: 3_802_719_869n,
    author: 'A',
    kind: 'standard',
    quorumBps: STANDARD_QUORUM_BPS,
    passBps: STANDARD_PASS_BPS,
    title: 'Back this project?',
    body: 'Yes or no.',
    options: ['For', 'Against', 'Abstain'],
    snapshotRound: 1_000n,
    snapshotAt: T0,
    endsAt: T0 + 7 * D,
    totalPower: 60n,
    snapshotHash: snapshotHash(wallets),
    ...o,
  })
  const sha = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
  it('is stable: 64 hex characters, the same for the same proposal, whatever the wallet order', () => {
    expect(snapshotHash(wallets)).toMatch(/^[0-9a-f]{64}$/)
    expect(snapshotHash([...wallets].reverse())).toBe(snapshotHash(wallets))
    expect(snapshotHash(wallets.map((w) => ({ owner: w.owner, power: w.power.toString() })))).toBe(snapshotHash(wallets))
    expect(proposalHash(content())).toBe(proposalHash(content()))
  })
  it('is SHA-256 over the documented JSON, so anyone recomputes it (Node, browser, by hand)', () => {
    expect(snapshotHash(wallets)).toBe(sha(['qwoop-snapshot-v2', [['A', '50'], ['B', '10']]]))
    const c = content()
    expect(proposalHash(c)).toBe(sha(['qwoop-proposal-v2', '77', '3802719869', 'A', 'standard', 1_000, 5_000, c.title, c.body, ['For', 'Against', 'Abstain'], '1000', T0, T0 + 7 * D, '60', c.snapshotHash]))
    expect(proposalHash(content({ kind: 'poll', passBps: null, quorumBps: 500 }))).toBe(sha(['qwoop-proposal-v2', '77', '3802719869', 'A', 'poll', 500, null, c.title, c.body, ['For', 'Against', 'Abstain'], '1000', T0, T0 + 7 * D, '60', c.snapshotHash]))
  })
  it('changes with every field of the proposal and with any wallet of the snapshot', () => {
    const base = proposalHash(content())
    const changes: Partial<ProposalContent>[] = [
      { lockerAppId: 78n }, { assetId: 1n }, { author: 'B' }, { kind: 'critical' }, { quorumBps: 1_001 }, { passBps: 5_001 },
      { kind: 'poll', passBps: null, quorumBps: POLL_QUORUM_BPS }, { title: 'Back this project? ' }, { body: 'Yes or no?' },
      { options: ['Against', 'For', 'Abstain'] }, { snapshotRound: 1_001n }, { snapshotAt: T0 + 1 }, { endsAt: T0 + 7 * D + 1 }, { totalPower: 61n },
      { snapshotHash: snapshotHash([{ owner: 'A', power: 51n }, { owner: 'B', power: 10n }]) },
      { snapshotHash: snapshotHash([...wallets, { owner: 'C', power: 1n }]) },
    ]
    const seen = new Set([base])
    for (const c of changes) {
      const h = proposalHash(content(c))
      expect(seen.has(h)).toBe(false)
      seen.add(h)
    }
  })
  it('no two splits of the text give the same hash (fields are JSON, not joined)', () => {
    expect(proposalHash(content({ title: 'ab', body: 'c' }))).not.toBe(proposalHash(content({ title: 'a', body: 'bc' })))
    expect(proposalHash(content({ options: ['a,b', 'c'] }))).not.toBe(proposalHash(content({ options: ['a', 'b,c'] })))
  })
  it('refuses a wallet listed twice, a malformed snapshot hash and an unknown kind', () => {
    expect(() => snapshotHash([...wallets, { owner: 'A', power: 1n }])).toThrow(/twice/)
    expect(() => proposalHash(content({ snapshotHash: 'xyz' }))).toThrow(/snapshotHash/)
    expect(() => proposalHash(content({ kind: 'binding' as ProposalKind }))).toThrow(/kind/)
  })
})
