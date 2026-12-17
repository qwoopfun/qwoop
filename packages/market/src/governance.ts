/**
 * Qwoop governance (plan of 9 Dec; anti-whale package decided on
 * 16 Dec after Neon's second opinion): $QWOOP locked in QwoopLocker gives vote power, the team posts
 * proposals (and approves those holders with 1% of the supply locked submit, 17 Dec), votes are signed
 * with the wallet and never sent.
 *
 * Everything here is pure so anyone can recount a proposal from the chain:
 *   - the snapshot is taken when a proposal opens; a lock counts only if it was made by then and
 *     stays locked until the proposal ends (no lock, vote, withdraw); a critical proposal asks for
 *     CRITICAL_EXTRA_LOCK_SECONDS more after its end;
 *   - a lock's power is amount × durationFactor × warmupFactor, computed once in integers and floored
 *     once: durationFactor grows linearly from 0 at 30 days left to 1 at 360 days left (no steps),
 *     warmupFactor is 0 for a lock younger than a day, then grows linearly to 1 at 14 days old;
 *   - there is no per-wallet cap (removed 16 Dec): voting is permissionless with no KYC, so a cap only
 *     invites splitting across wallets. Power depends on capital × time, and splitting never adds power
 *     (floor(a·k) + floor(b·k) <= floor((a + b)·k));
 *   - each proposal has a kind (poll, standard, critical) with its own quorum and majority;
 *   - a vote signs the proposal's hash (proposalHash), which covers its kind and rules, its text, its
 *     options, its times and its snapshot (snapshotHash), so the proposal cannot change under the votes.
 *
 * Governance is advisory: the result is shown and the team acts on it; nothing is enforced on chain.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

export const DAY_SECONDS = 86_400

/** A lock needs at least this much time left at the snapshot to count: 30 days, where its weight is 0. */
export const POWER_MIN_REMAINING_SECONDS = 30 * DAY_SECONDS
/** From this much time left at the snapshot on, a lock counts in full: 360 days. */
export const POWER_FULL_REMAINING_SECONDS = 360 * DAY_SECONDS
/** A lock younger than this at the snapshot has no power yet: 1 day. */
export const WARMUP_MIN_AGE_SECONDS = DAY_SECONDS
/** A lock this old at the snapshot counts in full: 14 days (linear from 0 before). */
export const WARMUP_FULL_AGE_SECONDS = 14 * DAY_SECONDS

const RAMP = BigInt(POWER_FULL_REMAINING_SECONDS - POWER_MIN_REMAINING_SECONDS) // 330 days
const WARMUP = BigInt(WARMUP_FULL_AGE_SECONDS)
const PPM = 1_000_000n

/**
 * Who posts a proposal (17 Dec): the team's proposals open directly; anyone else submits one
 * for review, and only with at least this share of the vote token's total supply locked in QwoopLocker
 * (the raw amount, not the weighted power), every counted lock running past the vote's end. 100 bps = 1%.
 */
export const PROPOSAL_MIN_LOCKED_BPS = 100

/** The locked amount (base units) PROPOSAL_MIN_LOCKED_BPS of `supply` comes to, rounded up: at least that share. */
export function proposalMinLocked(supply: bigint, bps: number = PROPOSAL_MIN_LOCKED_BPS): bigint {
  if (supply < 0n || !Number.isInteger(bps) || bps < 1 || bps > 10_000) throw new Error('supply >= 0 and bps from 1 to 10000')
  return (supply * BigInt(bps) + 9_999n) / 10_000n
}

export const PROPOSAL_DAYS = { min: 3, max: 14 } as const
/** A poll's options; standard and critical proposals always have STANDARD_OPTIONS. */
export const PROPOSAL_OPTIONS = { min: 2, max: 5 } as const

/** How many proposals may be open at a time for one governed token. */
export const MAX_ACTIVE_PROPOSALS = 5

/** How far a vote's signed time may sit from the server's clock. */
export const VOTE_CLOCK_SKEW_SECONDS = 600

export const PROPOSAL_KINDS = ['poll', 'standard', 'critical'] as const
export type ProposalKind = (typeof PROPOSAL_KINDS)[number]

/** The fixed ballot of a standard or critical proposal. Abstain counts toward quorum, not toward the majority. */
export const STANDARD_OPTIONS = ['For', 'Against', 'Abstain'] as const
export const OPTION_FOR = 0
export const OPTION_AGAINST = 1
export const OPTION_ABSTAIN = 2

/** Quorum per kind: the voted power (all options) over the snapshot's total power, in bps. */
export const POLL_QUORUM_BPS = 500
export const STANDARD_QUORUM_BPS = 1_000
export const CRITICAL_QUORUM_BPS = 2_000
/** A standard proposal passes when For is MORE than this share of For + Against (50%). */
export const STANDARD_PASS_BPS = 5_000
/** A critical proposal passes when For is AT LEAST this share of For + Against (66.7%). */
export const CRITICAL_PASS_BPS = 6_670
/** A critical proposal counts only locks still locked this long after its end: 30 days. */
export const CRITICAL_EXTRA_LOCK_SECONDS = 30 * DAY_SECONDS
/** A critical proposal that passes is not implemented before its end plus this: 7 days (shown, not enforced). */
export const CRITICAL_COOLING_OFF_SECONDS = 7 * DAY_SECONDS

export interface KindRules {
  quorumBps: number
  /** Null for a poll (plurality wins). */
  passBps: number | null
  /** Whether For must be strictly over passBps (standard) or at least passBps (critical). */
  passStrict: boolean
  /** Seconds a lock must outlive the proposal's end to count. */
  extraLockSeconds: number
  /** Seconds after the end before a passed proposal may be implemented. */
  coolingOffSeconds: number
}

export const PROPOSAL_RULES: Readonly<Record<ProposalKind, KindRules>> = {
  poll: { quorumBps: POLL_QUORUM_BPS, passBps: null, passStrict: false, extraLockSeconds: 0, coolingOffSeconds: 0 },
  standard: { quorumBps: STANDARD_QUORUM_BPS, passBps: STANDARD_PASS_BPS, passStrict: true, extraLockSeconds: 0, coolingOffSeconds: 0 },
  critical: { quorumBps: CRITICAL_QUORUM_BPS, passBps: CRITICAL_PASS_BPS, passStrict: false, extraLockSeconds: CRITICAL_EXTRA_LOCK_SECONDS, coolingOffSeconds: CRITICAL_COOLING_OFF_SECONDS },
}

export const isProposalKind = (k: unknown): k is ProposalKind => typeof k === 'string' && (PROPOSAL_KINDS as readonly string[]).includes(k)

/** The earliest unlock time a lock needs to count in a proposal of `kind` ending at `endsAt`. */
export function minUnlockAt(kind: ProposalKind, endsAt: number): number {
  return endsAt + PROPOSAL_RULES[kind].extraLockSeconds
}

export interface PowerLock {
  lockId: bigint
  owner: string
  /** Base units of the governance token. */
  amount: bigint
  /** Unix seconds: when the lock was made (its block time; an extension keeps it). */
  lockedAt: number
  /** Unix seconds: the unlock time in force at the snapshot. */
  unlockAt: number
  /** Unix seconds, or null while locked (or withdrawn after the snapshot). */
  withdrawnAt: number | null
}

export interface LockWeight {
  power: bigint
  /** floor(durationFactor × 1e6), for display: the power itself is computed exactly. */
  durationPpm: number
  /** floor(warmupFactor × 1e6), for display. */
  warmupPpm: number
}

const NONE: LockWeight = { power: 0n, durationPpm: 0, warmupPpm: 0 }

const whole = (n: number, what: string): bigint => {
  if (!Number.isSafeInteger(n)) throw new Error(`${what} is not a whole number of seconds`)
  return BigInt(n)
}

/**
 * A lock's power at a snapshot taken at `snapshotAt`, for a proposal whose locks must run until
 * `minUnlock` (minUnlockAt: the end, or the end plus 30 days for a critical one). 0 when it does not count.
 *
 *   rem   = unlockAt - snapshotAt   counts from 30 days; durationFactor = clamp((rem - 30d) / 330d, 0, 1)
 *   age   = snapshotAt - lockedAt   warmupFactor = 0 under 1 day, else min(1, age / 14d)
 *   power = floor(amount × min(rem - 30d, 330d) × min(age, 14d) / (330d × 14d)), all in seconds
 */
export function lockPower(lock: PowerLock, snapshotAt: number, minUnlock: number): LockWeight {
  const at = whole(snapshotAt, 'snapshotAt')
  const lockedAt = whole(lock.lockedAt, 'lockedAt')
  const unlockAt = whole(lock.unlockAt, 'unlockAt')
  if (lock.amount <= 0n || lockedAt > at) return NONE
  if (lock.withdrawnAt !== null && whole(lock.withdrawnAt, 'withdrawnAt') <= at) return NONE
  // it must stay locked for the whole vote (and 30 days more for a critical one)
  if (unlockAt < whole(minUnlock, 'minUnlock')) return NONE
  const rem = unlockAt - at
  if (rem < BigInt(POWER_MIN_REMAINING_SECONDS)) return NONE
  const age = at - lockedAt
  if (age < BigInt(WARMUP_MIN_AGE_SECONDS)) return NONE
  const d = rem - BigInt(POWER_MIN_REMAINING_SECONDS)
  const dur = d < RAMP ? d : RAMP
  const warm = age < WARMUP ? age : WARMUP
  return {
    power: (lock.amount * dur * warm) / (RAMP * WARMUP),
    durationPpm: Number((dur * PPM) / RAMP),
    warmupPpm: Number((warm * PPM) / WARMUP),
  }
}

export interface SnapshotLock {
  lockId: bigint
  amount: bigint
  lockedAt: number
  unlockAt: number
  durationPpm: number
  warmupPpm: number
  power: bigint
}

export interface WalletPower {
  owner: string
  /** The sum of the wallet's counted locks. */
  power: bigint
  locks: SnapshotLock[]
}

export interface Snapshot {
  kind: ProposalKind
  snapshotAt: number
  endsAt: number
  /** The unlock time a lock needed to count. */
  minUnlockAt: number
  /** The sum of every wallet's power: the base of the quorum. */
  totalPower: bigint
  /** Wallets with power, largest first, then by address. */
  wallets: WalletPower[]
}

/** Every wallet's power for a proposal of `kind` opening at `snapshotAt` and ending at `endsAt`. */
export function takeSnapshot(locks: readonly PowerLock[], snapshotAt: number, endsAt: number, kind: ProposalKind): Snapshot {
  if (!isProposalKind(kind)) throw new Error(`unknown proposal kind ${String(kind)}`)
  if (!(endsAt > snapshotAt)) throw new Error('a proposal ends after its snapshot')
  const minUnlock = minUnlockAt(kind, endsAt)
  const by = new Map<string, WalletPower>()
  const seen = new Set<string>()
  for (const l of locks) {
    const key = `${l.lockId}`
    if (seen.has(key)) throw new Error(`lock ${key} listed twice`)
    seen.add(key)
    const w8 = lockPower(l, snapshotAt, minUnlock)
    if (w8.power === 0n) continue
    const w = by.get(l.owner) ?? { owner: l.owner, power: 0n, locks: [] }
    w.power += w8.power
    w.locks.push({ lockId: l.lockId, amount: l.amount, lockedAt: l.lockedAt, unlockAt: l.unlockAt, durationPpm: w8.durationPpm, warmupPpm: w8.warmupPpm, power: w8.power })
    by.set(l.owner, w)
  }
  let totalPower = 0n
  for (const w of by.values()) {
    totalPower += w.power
    w.locks.sort((a, b) => (a.lockId < b.lockId ? -1 : a.lockId > b.lockId ? 1 : 0))
  }
  const wallets = [...by.values()].sort((a, b) => (a.power > b.power ? -1 : a.power < b.power ? 1 : a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0))
  return { kind, snapshotAt, endsAt, minUnlockAt: minUnlock, totalPower, wallets }
}

/** Power per option from each wallet's latest vote. */
export function tally(optionCount: number, votes: readonly { option: number; power: bigint }[]): bigint[] {
  const out = Array.from({ length: optionCount }, () => 0n)
  for (const v of votes) {
    if (!Number.isInteger(v.option) || v.option < 0 || v.option >= optionCount) throw new Error(`option ${v.option} is not on the ballot`)
    if (v.power < 0n) throw new Error('negative power')
    out[v.option]! += v.power
  }
  return out
}

export type OutcomeStatus =
  /** Under the kind's quorum. */
  | 'no-quorum'
  /** Standard or critical: the majority was reached. */
  | 'passed'
  /** Standard or critical: quorum reached, majority not (all-abstain included). */
  | 'failed'
  /** Poll: one option has strictly more power than every other. */
  | 'winner'
  /** Poll: two or more options share the most power, so there is no winner. */
  | 'tie'

export interface Outcome {
  status: OutcomeStatus
  /** Poll with a winner: its option index; null otherwise. */
  winner: number | null
  votedPower: bigint
  totalPower: bigint
  quorumBps: number
  quorumReached: boolean
  /** floor(votedPower × 10000 / totalPower). */
  turnoutBps: number
  /** Standard or critical: floor(For × 10000 / (For + Against)); null for a poll or with no For/Against power. */
  forBps: number | null
  /** Critical: endsAt + CRITICAL_COOLING_OFF_SECONDS (shown, not enforced on chain); null otherwise. */
  implementNotBefore: number | null
}

/**
 * The result of a proposal from its per-option power (tally), deterministic for anyone recounting:
 *   quorum   votedPower × 10000 >= quorumBps × totalPower (every option counts, Abstain included);
 *   poll     the option with strictly the most power wins; a tie for the most is no winner;
 *   standard For × 10000 >  passBps × (For + Against)   (passBps 5000: more than 50%);
 *   critical For × 10000 >= passBps × (For + Against)   (passBps 6670: at least 66.7%).
 * With no For and no Against power (everyone abstained), a standard or critical proposal fails.
 * The thresholds come from the proposal (they are in its hash), so a recount uses the rules it opened with.
 */
export function proposalOutcome(
  p: { kind: ProposalKind; quorumBps: number; passBps: number | null; endsAt: number; totalPower: bigint },
  perOption: readonly bigint[],
): Outcome {
  if (!isProposalKind(p.kind)) throw new Error(`unknown proposal kind ${String(p.kind)}`)
  if (!Number.isInteger(p.quorumBps) || p.quorumBps < 1 || p.quorumBps > 10_000) throw new Error('quorumBps is 1..10000')
  const rules = PROPOSAL_RULES[p.kind]
  let voted = 0n
  for (const v of perOption) {
    if (v < 0n) throw new Error('negative power')
    voted += v
  }
  const total = p.totalPower
  const quorumReached = total > 0n && voted * 10_000n >= BigInt(p.quorumBps) * total
  const turnoutBps = total > 0n ? Number((voted * 10_000n) / total) : 0
  const implementNotBefore = p.kind === 'critical' ? p.endsAt + rules.coolingOffSeconds : null
  const base = { votedPower: voted, totalPower: total, quorumBps: p.quorumBps, quorumReached, turnoutBps, implementNotBefore }

  if (p.kind === 'poll') {
    if (p.passBps !== null) throw new Error('a poll has no pass threshold')
    if (!quorumReached) return { ...base, status: 'no-quorum', winner: null, forBps: null }
    let best = -1
    let tie = false
    for (let i = 0; i < perOption.length; i++) {
      if (best < 0 || perOption[i]! > perOption[best]!) {
        best = i
        tie = false
      } else if (perOption[i]! === perOption[best]!) tie = true
    }
    return tie || best < 0 ? { ...base, status: 'tie', winner: null, forBps: null } : { ...base, status: 'winner', winner: best, forBps: null }
  }

  if (perOption.length !== STANDARD_OPTIONS.length) throw new Error(`a ${p.kind} proposal has ${STANDARD_OPTIONS.length} options`)
  if (p.passBps === null || !Number.isInteger(p.passBps) || p.passBps < 1 || p.passBps > 10_000) throw new Error('passBps is 1..10000')
  const f = perOption[OPTION_FOR]!
  const decided = f + perOption[OPTION_AGAINST]!
  const forBps = decided > 0n ? Number((f * 10_000n) / decided) : null
  if (!quorumReached) return { ...base, status: 'no-quorum', winner: null, forBps }
  const need = BigInt(p.passBps) * decided
  const passed = decided > 0n && (rules.passStrict ? f * 10_000n > need : f * 10_000n >= need)
  return { ...base, status: passed ? 'passed' : 'failed', winner: null, forBps }
}

export interface Transparency {
  /** Wallets with power in the snapshot. */
  eligibleWallets: number
  /** Wallets that voted. */
  voters: number
  votedPower: bigint
  /** floor(largest voter's power × 10000 / votedPower); 0 with no votes. */
  top1Bps: number
  /** The same for the 3 largest voters together. */
  top3Bps: number
  /** The fewest voters whose power together is more than half the voted power; 0 with no votes. */
  nakamoto: number
  options: {
    power: bigint
    wallets: number
    /** The power-weighted average lock time left at the snapshot, in days (1 decimal); null with no votes. */
    avgLockDaysLeft: number | null
  }[]
}

/**
 * The transparency card of a proposal: per option the voted power, the number of wallets and the
 * power-weighted average lock time left at the snapshot; overall the eligible wallets, the share of
 * the voted power held by the largest 1 and 3 voters, and the Nakamoto coefficient (the fewest voters
 * reaching more than 50% of the voted power). Plain arithmetic over public data, no clustering.
 * `votes` carry the locks behind each voter's power (from the snapshot).
 */
export function transparency(
  optionCount: number,
  snapshotAt: number,
  eligibleWallets: number,
  votes: readonly { option: number; power: bigint; locks: readonly { power: bigint; unlockAt: number }[] }[],
): Transparency {
  const at = whole(snapshotAt, 'snapshotAt')
  const opts = Array.from({ length: optionCount }, () => ({ power: 0n, wallets: 0, weighted: 0n, lockPower: 0n }))
  let voted = 0n
  for (const v of votes) {
    const o = opts[v.option]
    if (o === undefined) throw new Error(`option ${v.option} is not on the ballot`)
    if (v.power < 0n) throw new Error('negative power')
    o.power += v.power
    o.wallets++
    voted += v.power
    for (const l of v.locks) {
      const rem = whole(l.unlockAt, 'unlockAt') - at
      o.weighted += l.power * (rem > 0n ? rem : 0n)
      o.lockPower += l.power
    }
  }
  const sorted = votes.map((v) => v.power).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
  const share = (n: number) => (voted > 0n ? Number((sorted.slice(0, n).reduce((a, b) => a + b, 0n) * 10_000n) / voted) : 0)
  let nakamoto = 0
  if (voted > 0n) {
    let sum = 0n
    for (const p of sorted) {
      sum += p
      nakamoto++
      if (sum * 2n > voted) break
    }
  }
  return {
    eligibleWallets,
    voters: votes.length,
    votedPower: voted,
    top1Bps: share(1),
    top3Bps: share(3),
    nakamoto,
    options: opts.map((o) => ({
      power: o.power,
      wallets: o.wallets,
      // tenths of a day, rounded half up, from the exact power-weighted average in seconds
      avgLockDaysLeft: o.lockPower > 0n ? Number(((o.weighted * 10n) / o.lockPower + BigInt(DAY_SECONDS / 2)) / BigInt(DAY_SECONDS)) / 10 : null,
    })),
  }
}

/**
 * The hash of a snapshot: every wallet with its power, ordered by address. Anyone can recompute it
 * from GET /v1/proposals/:id/snapshot. Hex SHA-256 of a JSON array, so the same input gives the same
 * bytes in Node and in the browser.
 */
export function snapshotHash(wallets: readonly { owner: string; power: bigint | string }[]): string {
  const rows = wallets.map((w) => [w.owner, BigInt(w.power).toString()] as const)
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  for (let i = 1; i < rows.length; i++) if (rows[i]![0] === rows[i - 1]![0]) throw new Error(`wallet ${rows[i]![0]} listed twice`)
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(['qwoop-snapshot-v2', rows]))))
}

/** What defines a proposal: what is voted on, how, when, and with which power. Every field goes into proposalHash. */
export interface ProposalContent {
  lockerAppId: bigint
  assetId: bigint
  author: string
  kind: ProposalKind
  /** The kind's quorum when the proposal opened. */
  quorumBps: number
  /** The kind's majority when the proposal opened; null for a poll. */
  passBps: number | null
  title: string
  body: string
  options: readonly string[]
  snapshotRound: bigint
  /** Unix seconds. */
  snapshotAt: number
  /** Unix seconds. */
  endsAt: number
  totalPower: bigint
  /** snapshotHash of the proposal's wallets. */
  snapshotHash: string
}

/**
 * The hash a vote signs (in its note): hex SHA-256 over every field of the proposal, the snapshot's
 * hash included. A kind, a threshold, a title, a description, an option, a time or a power that changes
 * after a vote no longer matches the vote's signature, so a changed proposal shows on any recount. The
 * proposal id is not in it (the id comes from the database once the row is written); the note names
 * the id on its own line.
 */
export function proposalHash(p: ProposalContent): string {
  for (const t of [p.snapshotAt, p.endsAt, p.quorumBps]) if (!Number.isSafeInteger(t)) throw new Error('a proposal time or threshold is not a whole number')
  if (p.passBps !== null && !Number.isSafeInteger(p.passBps)) throw new Error('passBps is a whole number or null')
  if (!isProposalKind(p.kind)) throw new Error(`unknown proposal kind ${String(p.kind)}`)
  if (!/^[0-9a-f]{64}$/.test(p.snapshotHash)) throw new Error('snapshotHash is 64 hex characters')
  const fields = [
    'qwoop-proposal-v2',
    p.lockerAppId.toString(),
    p.assetId.toString(),
    p.author,
    p.kind,
    p.quorumBps,
    p.passBps,
    p.title,
    p.body,
    [...p.options],
    p.snapshotRound.toString(),
    p.snapshotAt,
    p.endsAt,
    p.totalPower.toString(),
    p.snapshotHash,
  ]
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(fields))))
}

/**
 * The note of the vote transaction: a 0 ALGO payment to oneself with fee 0, signed and never sent
 * (as at sign-in). Anyone can check the signature later; the label shows in the wallet before signing.
 * `at` (unix seconds) orders a wallet's votes, so an old signed vote cannot be replayed over a newer one.
 * `hash` is the proposal's proposalHash: the signature covers the exact proposal voted on.
 */
export function voteNote(domain: string, proposalId: bigint, option: number, label: string, address: string, at: number, hash: string): string {
  return `${domain} vote\nproposal: ${proposalId}\nproposal sha256: ${hash}\noption: ${option + 1}. ${label}\naddress: ${address}\nat: ${at}\nThis transaction pays nothing and is never sent.`
}

/** A poll's options: 2 to 5, trimmed, 1 to 80 characters, no two alike. Null when they are fine, else what is wrong. */
export function optionsProblem(options: readonly string[]): string | null {
  if (options.length < PROPOSAL_OPTIONS.min || options.length > PROPOSAL_OPTIONS.max) return `A poll has ${PROPOSAL_OPTIONS.min} to ${PROPOSAL_OPTIONS.max} options.`
  const seen = new Set<string>()
  for (const o of options) {
    const t = o.trim()
    if (t.length < 1 || t.length > 80) return 'Each option is 1 to 80 characters.'
    if (/[\r\n]/.test(t)) return 'An option is one line.'
    const k = t.toLowerCase()
    if (seen.has(k)) return 'Two options are the same.'
    seen.add(k)
  }
  return null
}
