/**
 * Governance (apps/api/src/routes/governance.ts), only for $QWOOP for now: $QWOOP locked in QwoopLocker
 * gives vote power, the team posts proposals, a holder with 1% of the supply locked submits one for the
 * team's review, and every wallet with power at a proposal's snapshot votes by signing a free note (a
 * 0 ALGO transaction to itself that is never sent).
 */
import { API, ApiError, humanError } from './api'

export type ProposalKind = 'poll' | 'standard' | 'critical'

export interface KindRules {
  quorumBps: number
  /** Null for a poll (plurality wins). */
  passBps: number | null
  /** Standard: For must be more than passBps of For + Against; critical: at least passBps. */
  passStrict: boolean
  /** A poll: { min, max } options; standard and critical: the fixed ballot. */
  options: { min: number; max: number } | string[]
  lockDaysPastEnd: number
  coolingOffDays: number
}

export interface GovConfig {
  enabled: boolean
  lockerAppId?: string
  assetId?: string
  /** power = amount × clamp((days left - minDaysLeft) / (fullDaysLeft - minDaysLeft), 0, 1) × warm-up */
  power?: { minDaysLeft: number; fullDaysLeft: number; warmupMinDays: number; warmupFullDays: number }
  kinds?: Record<ProposalKind, KindRules>
  maxActiveProposals?: number
  /** Who posts: the team directly; anyone else with minLocked (minLockedBps of the supply) locked past the end, after review. */
  proposals?: { minLockedBps: number; minLocked: string | null; supply: string | null; review: boolean }
  days?: { min: number; max: number }
}

export interface PowerLockView {
  lockId: string
  amount: string
  lockedAt: number
  unlockAt: number
  /** The time-left factor and the warm-up factor, in millionths (display only). */
  durationPpm: number
  warmupPpm: number
  power: string
}

export interface MyPower {
  enabled: boolean
  address: string
  days: number
  kind: ProposalKind
  power: string
  /** The raw amount locked past that end (what the 1% rule measures). */
  locked: string
  /** A team wallet: its proposals open at once. */
  team: boolean
  /** A team wallet, or one with enough locked to submit for review. */
  canPropose: boolean
  locks: PowerLockView[]
}

/** A proposal its author submitted for review, as only the author sees it. */
export interface ProposalRequest {
  id: string
  author: string
  kind: ProposalKind
  title: string
  body: string
  options: string[]
  days: number
  locked: string
  status: 'pending' | 'approved' | 'rejected'
  rejectReason: string | null
  /** The proposal the approval opened. */
  proposalId: string | null
  createdAt: number
  reviewedAt: number | null
}

export interface ProposalResult {
  /** True once the vote has ended. */
  final: boolean
  status: 'no-quorum' | 'passed' | 'failed' | 'winner' | 'tie'
  winner: number | null
  quorumReached: boolean
  turnoutBps: number
  forBps: number | null
  /** Critical: the end plus the 7-day cooling-off (shown, not enforced on chain). */
  implementNotBefore: number | null
}

export interface TransparencyCard {
  eligibleWallets: number
  voters: number
  votedPower: string
  top1Bps: number
  top3Bps: number
  nakamoto: number
  options: { power: string; wallets: number; avgLockDaysLeft: number | null }[]
}

export interface Proposal {
  id: string
  author: string
  kind: ProposalKind
  quorumBps: number
  passBps: number | null
  title: string
  body: string
  options: { label: string; power: string; votes: number }[]
  snapshotRound: string
  snapshotAt: number
  endsAt: number
  /** The unlock time a lock needed to count. */
  minUnlockAt: number
  open: boolean
  totalPower: string
  lockerAppId: string
  assetId: string
  /** The hash of the snapshot's wallets, and the proposal's hash over everything (what a vote signs). */
  snapshotHash: string | null
  hash: string | null
  votedPower: string
  result: ProposalResult
  /** Only on GET /v1/proposals/:id. */
  transparency?: TransparencyCard
  createdAt: number
  outcome: { note: string | null; txid: string | null } | null
}

export interface SnapshotWallet {
  address: string
  power: string
  locks: PowerLockView[]
}

export interface Vote {
  voter: string
  option: number
  power: string
  at: number
  signer: string
  /** null for a few hours when the wallet put a fee on it (Falcon accounts in Pera): it could still be sent until its rounds end */
  signedTxn: string | null
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${API}${path}`, { credentials: 'include', cache: 'no-cache', ...init, headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers } })
  const body = (await r.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!r.ok) throw new ApiError(r.status, body.error ?? 'error', body.message ?? (r.status === 401 ? 'Sign in with your wallet first.' : humanError(body.error ?? 'error')))
  return body as T
}

export const governance = {
  config: () => call<GovConfig>('/v1/governance/config'),
  power: (address: string, days = 7, kind: ProposalKind = 'standard') => call<MyPower>(`/v1/governance/power/${address}?days=${days}&kind=${kind}`),
  list: () => call<{ enabled: boolean; proposals?: Proposal[] }>('/v1/proposals'),
  get: (id: string) => call<{ enabled: boolean; proposal?: Proposal }>(`/v1/proposals/${encodeURIComponent(id)}`),
  snapshot: (id: string) => call<{ wallets: SnapshotWallet[]; totalPower: string; minUnlockAt: number }>(`/v1/proposals/${encodeURIComponent(id)}/snapshot`),
  votes: (id: string) => call<{ votes: Vote[] }>(`/v1/proposals/${encodeURIComponent(id)}/votes`),
  /** A team wallet's proposal opens at once; anyone else's waits for the team's review. */
  propose: (p: { kind: ProposalKind; title: string; body: string; options?: string[]; days: number }) =>
    call<{ status: 'open'; id: string } | { status: 'pending'; requestId: string }>('/v1/proposals', { method: 'POST', body: JSON.stringify(p) }),
  /** The signed-in wallet's own submissions (pending, approved or rejected with the reason). */
  mine: () => call<{ enabled: boolean; requests?: ProposalRequest[] }>('/v1/proposals/mine'),
  voteTxn: (id: string, address: string, option: number) => call<{ at: number; note: string; proposalHash: string; txn: string }>(`/v1/proposals/${encodeURIComponent(id)}/vote/txn`, { method: 'POST', body: JSON.stringify({ address, option }) }),
  vote: (id: string, body: { address: string; option: number; at: number; signedTxn: string }) =>
    call<{ ok: true; option: number; power: string }>(`/v1/proposals/${encodeURIComponent(id)}/vote`, { method: 'POST', body: JSON.stringify(body) }),
}

/** Base units of $QWOOP (6 decimals) as a short number: 1,250,000 → "1.25M". */
export function fmtPower(base: string | bigint): string {
  const v = Number(BigInt(base) / 1_000n) / 1_000
  if (v >= 1e9) return `${(v / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1).replace(/\.0$/, '')}K`
  return v.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

/** Basis points as a percent: 6670 → "66.7%", 500 → "5%". */
export const bpsPct = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : bps % 10 === 0 ? 1 : 2)}%`

export const KIND_LABEL: Record<ProposalKind, string> = { poll: 'Poll', standard: 'Standard', critical: 'Critical' }

/** A share in percent, from two base-unit amounts. */
export function pct(part: string | bigint, whole: string | bigint): string {
  const w = BigInt(whole)
  if (w === 0n) return '0%'
  const bps = Number((BigInt(part) * 10_000n) / w)
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 1)}%`
}

export const utcDate = (s: number) => new Date(s * 1000).toUTCString().replace(/:\d\d GMT$/, ' UTC')
