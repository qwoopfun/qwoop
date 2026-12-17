import type { QwoopDb } from '@qwoop/db'
import { DAY_SECONDS, minUnlockAt } from '@qwoop/market'
import { readFile } from 'node:fs/promises'
import {
  type ChainReader,
  type GovScope,
  type OpenResult,
  type RequestView,
  approveRequest,
  lockedPastEnd,
  openProposal,
  pendingRequests,
  proposalInput,
  rejectRequest,
  requestById,
  snapshotClock,
  tokens,
} from './governance.js'

/**
 * The team's governance commands (Lucian, 17 Dec), run by Claude on Lucian's word through
 * scripts/gov-review.ts: the review queue of proposals submitted from outside the team, and the team's
 * own proposals posted without a wallet.
 *
 *   list                     the requests waiting for review, oldest first
 *   show <id>                one request, and whether its author still has 1% locked past a vote opening now
 *   approve <id>             the vote opens now (snapshot at the approval, the length the author chose);
 *                            refused when the author no longer has 1% locked past its end
 *   reject <id> "<reason>"   rejected; the author sees the reason (1 to 300 characters)
 *   propose <file.json>      a team proposal, open now: { "kind", "title", "body", "options"?, "days", "author"? }
 *                            (author: a team wallet, by default the first of QWOOP_GOV_TEAM)
 */
export interface ReviewDeps {
  db: QwoopDb
  algod: ChainReader
  scope: GovScope
  /** What a wallet outside the team needs locked: 1% of the supply (or the testnet rehearsal's amount). */
  minLocked: bigint
  /** The team's wallets (QWOOP_GOV_TEAM). */
  team: readonly string[]
  /** Reads the proposal file of "propose" (a test passes its own). */
  readFile?: (path: string) => Promise<string>
}

export const REVIEW_USAGE = 'usage: gov-review.ts list | show <id> | approve <id> | reject <id> "<reason>" | propose <file.json>'

const when = (s: number | null) => (s === null ? '-' : new Date(s * 1000).toISOString().replace('.000Z', 'Z'))

function describe(r: RequestView): string[] {
  return [
    `#${r.id} [${r.status}] ${r.kind}, ${r.days} days: ${r.title}`,
    `  author ${r.author}, submitted ${when(r.createdAt)} with ${tokens(BigInt(r.locked))} locked`,
    ...(r.kind === 'poll' ? [`  options: ${r.options.map((o, i) => `${i + 1}. ${o}`).join(' | ')}`] : []),
    ...r.body.split('\n').map((l) => `  > ${l}`),
    ...(r.status === 'rejected' ? [`  rejected ${when(r.reviewedAt)}: ${r.rejectReason}`] : []),
    ...(r.status === 'approved' ? [`  approved ${when(r.reviewedAt)}: proposal ${r.proposalId}`] : []),
  ]
}

const opened = (r: Extract<OpenResult, { ok: true }>, what: string) => [
  `${what}: proposal ${r.id} is open, ${r.kind}, ends ${when(r.endsAt)}`,
  `  snapshot at round ${r.snapshotRound} (${when(r.snapshotAt)}), ${r.wallets} wallet(s) with power, hash ${r.hash}`,
]

const id = (s: string | undefined): bigint | null => (s !== undefined && /^[1-9][0-9]{0,17}$/.test(s) ? BigInt(s) : null)

/** Runs one command; returns the exit code and the lines to print. Nothing is written unless the command says so. */
export async function runReview(args: readonly string[], d: ReviewDeps): Promise<{ code: number; lines: string[] }> {
  const [cmd, a, ...rest] = args
  const fail = (m: string) => ({ code: 1, lines: [m] })
  switch (cmd) {
    case 'list': {
      const rs = await pendingRequests(d.db, d.scope)
      if (rs.length === 0) return { code: 0, lines: ['No proposal waits for review.'] }
      return { code: 0, lines: rs.flatMap((r) => [...describe(r), '']) }
    }
    case 'show': {
      const n = id(a)
      if (n === null) return fail(REVIEW_USAGE)
      const r = await requestById(d.db, d.scope, n)
      if (r === undefined) return fail(`No request ${n}.`)
      const lines = describe(r)
      if (r.status === 'pending') {
        const clock = await snapshotClock(d.db, d.algod)
        if (clock.ok) {
          const locked = await lockedPastEnd(d.db, d.scope, r.author, clock.round, minUnlockAt(r.kind, clock.at + r.days * DAY_SECONDS))
          lines.push(`  locked now past the end of a vote opening now: ${tokens(locked)} (needs ${tokens(d.minLocked)}): ${locked >= d.minLocked ? 'approve would open it' : 'approve would be refused'}`)
        } else {
          lines.push(`  the chain cannot be read right now (${clock.reason}): approve would wait`)
        }
      }
      return { code: 0, lines }
    }
    case 'approve': {
      const n = id(a)
      if (n === null || rest.length > 0) return fail(REVIEW_USAGE)
      const r = await approveRequest(d.db, d.algod, d.scope, n, d.minLocked)
      return r.ok ? { code: 0, lines: opened(r, `Request ${n} approved`) } : fail(`Not approved (${r.error}): ${r.message}`)
    }
    case 'reject': {
      const n = id(a)
      const reason = rest.join(' ').trim()
      if (n === null || reason === '') return fail(REVIEW_USAGE)
      const r = await rejectRequest(d.db, d.scope, n, reason)
      return r.ok ? { code: 0, lines: [`Request ${n} rejected: ${reason}`] } : fail(`Not rejected (${r.error}): ${r.message}`)
    }
    case 'propose': {
      if (a === undefined || rest.length > 0) return fail(REVIEW_USAGE)
      let raw: unknown
      try {
        raw = JSON.parse(await (d.readFile ?? ((p: string) => readFile(p, 'utf8')))(a))
      } catch (e) {
        return fail(`Could not read ${a}: ${(e as Error).message}`)
      }
      const author = (raw as { author?: unknown }).author ?? d.team[0]
      if (typeof author !== 'string' || !d.team.includes(author)) return fail('The author must be a team wallet (QWOOP_GOV_TEAM).')
      const input = proposalInput(raw)
      if (!input.ok) return fail(input.message)
      const r = await openProposal(d.db, d.algod, d.scope, author, input.value)
      return r.ok ? { code: 0, lines: opened(r, 'Team proposal posted') } : fail(`Not posted (${r.error}): ${r.message}`)
    }
    default:
      return fail(REVIEW_USAGE)
  }
}
