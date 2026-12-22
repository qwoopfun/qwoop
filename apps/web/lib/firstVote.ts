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
  question: 'How big should a launch’s pool be before it bonds?',
  // as in the proposal (docs/marketing/postari/gov)
  options: ['Keep 40,000 ALGO for every launch', 'One lower size for every launch: 20,000 ALGO', 'The creator picks a size, from sizes set by governance'],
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
 * opening now. Only the time left counts here; the first 14 days' warm-up is said, not multiplied in.
 */
export function votePowerText(unlockAt: number, now: number): { none: boolean; text: string } {
  const first = now < FIRST_VOTE.opensAt
  const { time } = voteWeight({ unlockAt, lockedAt: 0 }, first ? FIRST_VOTE.opensAt : now)
  if (time <= 0) return { none: true, text: `none${first ? ' in the 24 Dec vote' : ''}: it needs over 30 days left when a vote opens` }
  const pct = time * 100
  return { none: false, text: `${pct >= 99.95 ? '100' : pct < 1 ? 'under 1' : pct.toFixed(0)}% of the amount${first ? ' in the 24 Dec vote' : ' today'}, once the lock is 14 days old (less before)` }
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
      text: `The first vote opens ${when(opensAt)}. Your $QWOOP lock ends ${day(last)}: under 30 days will be left, so it has no vote power. Extend it before then and it counts. It keeps its age.`,
      act: 'Extend my lock',
    }
  }
  if (old.some((l) => voteWeight(l, opensAt).total > 0)) return { id: `${id}-ready`, title: 'Your lock counts in the first vote', text: `It opens ${when(opensAt)}, for ${days} days. Voting is a free wallet signature. More time left on a lock means more vote power.`, act: null }
  if (now < LOCK_BY) return { id, title: 'First vote opens 24 Dec', text: `To take part, lock $QWOOP by ${when(LOCK_BY)}. A lock has vote power only with over 30 days left when the vote opens; more time left means more power.`, act: 'Lock $QWOOP' }
  return { id: `${id}-soon`, title: 'First vote opens soon', text: `It opens ${when(opensAt)}, for ${days} days. Locks made by ${when(LOCK_BY)} count in it, later ones from the next vote.`, act: null }
}
