import { POWER_FULL_REMAINING_SECONDS, POWER_MIN_REMAINING_SECONDS, WARMUP_FULL_AGE_SECONDS, WARMUP_MIN_AGE_SECONDS } from '@qwoop/market'

/**
 * The first $QWOOP vote, announced ahead (moved from 22 to 24 Dec, so holders have time), and what a lock
 * is worth in it. The rules are the API's (packages/market, lockPower): at the moment a vote opens a lock
 * must be at least a day old and have at least 30 days left. A 30-day lock therefore has no vote power a
 * minute after it is made; an extended lock keeps its age, so extending works until the vote opens.
 */
export const VOTE_ASSET = '3802719869'
export const FIRST_VOTE = {
  id: 'launch-24dec',
  opensAt: Date.UTC(2026, 11, 24, 16) / 1000,
  days: 7,
  question: 'How much ALGO should a launch’s curve raise before it graduates?',
  // word for word what the proposal will offer
  options: ['Keep 40,000 ALGO for every launch', 'Lower it to 20,000 ALGO for every launch', 'Let the creator pick from sizes set by governance'],
}
/** The last moment a new lock can be made and still be a day old when it opens. */
export const LOCK_BY = FIRST_VOTE.opensAt - WARMUP_MIN_AGE_SECONDS

export interface VoteLock {
  readonly unlockAt: number
  /** When it was made; now, for one about to be. */
  readonly lockedAt: number
}

/** The share of its amount a lock is worth in a vote opening at `at`: time left, and age. */
export function voteWeight(l: VoteLock, at: number): { time: number; age: number; total: number } {
  const left = l.unlockAt - at
  const old = at - l.lockedAt
  const time = left < POWER_MIN_REMAINING_SECONDS ? 0 : Math.min(1, (left - POWER_MIN_REMAINING_SECONDS) / (POWER_FULL_REMAINING_SECONDS - POWER_MIN_REMAINING_SECONDS))
  const age = old < WARMUP_MIN_AGE_SECONDS ? 0 : Math.min(1, old / WARMUP_FULL_AGE_SECONDS)
  return { time, age, total: time * age }
}

const when = (t: number) => `${new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`
const day = (t: number) => new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })

/**
 * A lock's vote power in words, for the lock forms: for the first vote until it opens, then for a vote
 * opening now. A new lock (`lockedAt` is now) is told both numbers: what it really has in that vote, a day
 * or two into its 14-day warm-up, and what it can have once the warm-up is over.
 */
export function votePowerText(unlockAt: number, now: number, lockedAt = now): { none: boolean; text: string } {
  const first = now < FIRST_VOTE.opensAt
  const { time, age, total } = voteWeight({ unlockAt, lockedAt }, first ? FIRST_VOTE.opensAt : now)
  const pct = (x: number) => `${x >= 0.9995 ? '100' : x < 0.01 ? 'under 1' : (x * 100).toFixed(0)}%`
  if (time <= 0) return { none: true, text: `none${first ? ' in the 24 Dec vote' : ''} (needs over 30 days left when a vote opens)` }
  if (age >= 1) return { none: false, text: `${pct(time)} of the amount${first ? ' in the 24 Dec vote' : ' today'}` }
  const later = `up to ${pct(time)} of the amount once the lock is 14 days old`
  if (age <= 0) return { none: first, text: first ? `none in the 24 Dec vote (the lock will be under a day old), then ${later}` : later }
  return { none: false, text: `${pct(total)} of the amount${first ? ' in the 24 Dec vote' : ' today'}, ${later.replace(' of the amount', '')}` }
}

export interface VoteNote {
  readonly id: string
  readonly title: string
  readonly text: string
  /** The button's words when there is something to do at the Locker, else null. */
  readonly act: string | null
}

/**
 * What to tell a visitor about it now (`now` in unix seconds), given the wallet's own open $QWOOP locks:
 * extend one that would count for nothing, lock while a new lock still counts, or just when it opens.
 * Null once its time has come: the open proposal speaks for itself.
 */
export function firstVoteNote(now: number, locks: readonly VoteLock[] = []): VoteNote | null {
  const { id, opensAt, days } = FIRST_VOTE
  if (now >= opensAt) return null
  const old = locks.filter((l) => l.unlockAt > now)
  // a wallet with a lock too short to count: the one thing it can still do, up to the last minute
  if (old.length > 0 && !old.some((l) => voteWeight(l, opensAt).time > 0)) {
    const last = Math.max(...old.map((l) => l.unlockAt))
    return {
      id: `${id}-extend`,
      title: 'Extend your lock to vote',
      text: `The first vote opens ${when(opensAt)}. Your $QWOOP lock ends ${day(last)}: 30 days or less will be left, so it has no vote power. Extend it before then and it counts. It keeps its age.`,
      act: 'Extend my lock',
    }
  }
  if (old.some((l) => voteWeight(l, opensAt).total > 0)) return { id: `${id}-ready`, title: 'Your lock counts in the first vote', text: `It opens ${when(opensAt)}, for ${days} days. Voting is a free wallet signature. More time left on a lock means more vote power.`, act: null }
  if (now < LOCK_BY) return { id, title: 'First vote opens 24 Dec, 16:00 UTC', text: `To take part, lock $QWOOP by ${when(LOCK_BY)}. A lock has vote power only with over 30 days left when the vote opens; more time left means more power.`, act: 'Lock $QWOOP' }
  return { id: `${id}-soon`, title: 'First vote opens soon', text: `It opens ${when(opensAt)} and stays open for ${days} days. Locks made by ${when(LOCK_BY)} count in this vote; later locks count from the next one.`, act: null }
}
