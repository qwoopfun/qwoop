import { DAY_SECONDS, lockPower } from '@qwoop/market'
import { describe, expect, it } from 'vitest'
import { FIRST_VOTE, LOCK_BY, firstVoteNote, votePowerText, voteWeight } from '@/lib/firstVote'

const OPEN = FIRST_VOTE.opensAt
const d = DAY_SECONDS

describe('voteWeight', () => {
  it('is what the API counts for the same lock', () => {
    const amount = 1_000_000_000_000n
    for (const [left, age] of [[29.9, 5], [30, 5], [31, 0.5], [31, 1], [56, 4.5], [90, 14], [360, 20], [800, 7]] as const) {
      const l = { unlockAt: OPEN + Math.round(left * d), lockedAt: OPEN - Math.round(age * d) }
      const p = lockPower({ lockId: 1n, owner: 'A', amount, withdrawnAt: null, ...l }, OPEN, OPEN + FIRST_VOTE.days * d).power
      expect(Math.abs(voteWeight(l, OPEN).total - Number(p) / Number(amount))).toBeLessThan(1e-9)
    }
  })
})

describe('firstVoteNote', () => {
  const now = LOCK_BY - 3_600
  it('tells a wallet whose locks are too short to extend, until the vote opens', () => {
    const short = [{ unlockAt: OPEN + 26 * d, lockedAt: OPEN - 4 * d }]
    expect(firstVoteNote(now, short)).toMatchObject({ act: 'Extend my lock', title: 'Extend your lock to vote' })
    expect(firstVoteNote(now, short)!.text).toContain('19 Jan')
    expect(firstVoteNote(OPEN - 60, short)!.act).toBe('Extend my lock')
    // one lock long enough is all it takes; an expired one is not a lock
    expect(firstVoteNote(now, [...short, { unlockAt: OPEN + 80 * d, lockedAt: OPEN - 3 * d }])!.id).toContain('ready')
    expect(firstVoteNote(now, [{ unlockAt: now - 5, lockedAt: now - 40 * d }])!.act).toBe('Lock $QWOOP')
  })
  it('asks the others for a lock while a new one still counts, then says it is too late, then nothing', () => {
    const a = firstVoteNote(now)!
    expect([a.act, a.title]).toEqual(['Lock $QWOOP', 'First vote opens 24 Dec, 16:00 UTC'])
    expect(a.text).toContain('23 Dec, 16:00 UTC')
    const b = firstVoteNote(LOCK_BY)!
    expect(b.act).toBeNull()
    expect(b.text).toContain('24 Dec, 16:00 UTC')
    expect(b.id).not.toBe(a.id)
    expect(firstVoteNote(OPEN)).toBeNull()
  })
})

describe('votePowerText', () => {
  it('says a 30-day lock has none, before the first vote and after it', () => {
    const now = LOCK_BY - 3_600
    expect(votePowerText(now + 30 * d, now)).toMatchObject({ none: true })
    expect(votePowerText(OPEN + 30 * d, OPEN + d)).toMatchObject({ none: true })
    expect(votePowerText(OPEN + 195 * d, now, OPEN - 20 * d).text).toBe('50% of the amount in the 24 Dec vote')
    expect(votePowerText(OPEN + 400 * d, OPEN + 1, OPEN - 20 * d).text).toBe('100% of the amount today')
  })
  it('tells a new lock what it really has in the first vote, not what it will have at 14 days', () => {
    // made an hour before the deadline: 25 hours old when the vote opens, 7% of its way
    expect(votePowerText(OPEN + 400 * d, LOCK_BY - 3_600).text).toBe('7% of the amount in the 24 Dec vote, up to 100% once the lock is 14 days old')
    // too late for this one
    expect(votePowerText(OPEN + 400 * d, LOCK_BY + 60)).toMatchObject({ none: true, text: expect.stringContaining('under a day old') })
    expect(votePowerText(OPEN + 400 * d, OPEN + d).text).toBe('up to 100% of the amount once the lock is 14 days old')
  })
})
