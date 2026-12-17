import type { QwoopDb } from '@qwoop/db'
import { type FactoryEvent, decodeFactoryLogs } from '@qwoop/market'
import type algosdk from 'algosdk'
import { callPayments, recordCallPayouts } from './callRewards.js'
import { recordConfirmed, refPayments } from './referrals.js'
import { type TokenLinks, writeTokenLinks } from './routes/links.js'

/**
 * What the API keeps of a group it built and saw confirmed: the referral binding and payouts, the
 * call payouts, and a launch form's links on the new token. The submit route used to do this only
 * when its own wait saw the confirmation: a wait that timed out (or a 502 from the node) answered
 * 202, the group landed, and these rows were never written. A late confirmation now goes through
 * the same function (LateConfirmations below).
 *
 * Why the API and not the indexer, as the 16 Dec review proposed: these tables are people's data
 * the indexer never sees (migrations 0015 and 0023 grant them to qwoop_api only), and the indexer
 * cannot tell a group the API built and checked byte for byte from one anybody sends with the same
 * notes (a qwoop/ref/1 payment of 1 microAlgo would bind a referrer of their choosing).
 */
export interface Settled {
  /** The wallet that built the group (the launch's creator, for links). */
  address: string
  refPending: string | null
  txns: readonly algosdk.Transaction[]
  links: Partial<TokenLinks> | null
  /** The asset the group trades (call payouts are kept per asset), or null. */
  asset: bigint | null
}

/**
 * Writes the rows of a confirmed group. Every insert is idempotent (the payouts' keys are the txid
 * with the level or the post), so a second call writes nothing. `late`: the confirmation came after
 * the route answered; the links then never replace links already saved (the creator may have set
 * them meanwhile), where the route's own write is an upsert.
 */
export async function recordConfirmation(
  db: QwoopDb,
  q: Settled,
  txid: string,
  confirmed: Pick<algosdk.modelsv2.PendingTransactionResponse, 'confirmedRound' | 'logs'>,
  o: { late: boolean; log: (e: unknown, what: string) => void },
): Promise<FactoryEvent[]> {
  const round = BigInt(confirmed.confirmedRound ?? 0n)
  await recordConfirmed(db, { txid, round, pending: q.refPending, payments: refPayments(q.txns) }, (e) => o.log(e, 'referral record failed'))
  await recordCallPayouts(db, { txid, round, asset: q.asset, payments: callPayments(q.txns) }, (e) => o.log(e, 'call payout record failed'))
  const events = decodeFactoryLogs(confirmed.logs ?? [])
  if (q.links !== null) {
    // the launch form's links, on the token this confirmed launch created, as set by its creator
    const launched = events.find((e) => e.name === 'Launched')
    if (launched?.name === 'Launched' && launched.creator === q.address) {
      await writeTokenLinks(db, launched.asset, q.links, q.address, { keep: o.late }).catch((e: unknown) => o.log(e, 'launch links not saved'))
    }
  }
  return events
}

/** How long a sent group is followed after the route answered 202: its validity window is 20 rounds (~1 min). */
export const LATE_FOLLOW_MS = 5 * 60_000
/** The pause after a failed read of the node, before the next try. */
export const LATE_RETRY_MS = 10_000

type Wait = (txid: string) => Promise<algosdk.modelsv2.PendingTransactionResponse>

/**
 * Groups the submit route sent but did not see confirmed: each is followed in the background until
 * it confirms (then `then` runs once), the node says it was rejected or not confirmed within the
 * wait (its validity window is over: it can never land), or LATE_FOLLOW_MS passes. A node error in
 * between (a timeout, a 502) is retried after LATE_RETRY_MS. In memory: an API restart in those
 * minutes loses the follow-up (the chain keeps the payments either way).
 */
export class LateConfirmations {
  private readonly running = new Set<Promise<void>>()
  private readonly stop = new AbortController()

  constructor(
    private readonly o: {
      /** Waits for the txid's confirmation over a number of rounds that covers its validity window. */
      wait: Wait
      log: (e: unknown, what: string) => void
      followMs?: number
      retryMs?: number
      now?: () => number
    },
  ) {}

  /** Follows a txid; `then` gets the confirmation. Never throws. */
  follow(txid: string, then: (confirmed: algosdk.modelsv2.PendingTransactionResponse) => Promise<unknown>): void {
    if (this.stop.signal.aborted) return
    const p = this.run(txid, then)
      .catch((e: unknown) => this.o.log(e, 'late confirmation failed'))
      .finally(() => this.running.delete(p))
    this.running.add(p)
  }

  /** Follow-ups still running. */
  get size(): number {
    return this.running.size
  }

  /** Stops the follow-ups (at their next step) and waits for them, at most `ms`. */
  async close(ms = 3_000): Promise<void> {
    this.stop.abort()
    let timer: NodeJS.Timeout | undefined
    await Promise.race([Promise.allSettled([...this.running]), new Promise<void>((r) => (timer = setTimeout(r, ms)))])
    clearTimeout(timer)
  }

  private async run(txid: string, then: (confirmed: algosdk.modelsv2.PendingTransactionResponse) => Promise<unknown>): Promise<void> {
    const now = this.o.now ?? Date.now
    const until = now() + (this.o.followMs ?? LATE_FOLLOW_MS)
    while (!this.stop.signal.aborted && now() < until) {
      let confirmed: algosdk.modelsv2.PendingTransactionResponse
      try {
        confirmed = await this.o.wait(txid)
      } catch (e) {
        // the node's answer about the group itself is final; anything else is the node, try again
        if (e instanceof Error && /Transaction Rejected|not confirmed after/i.test(e.message)) return
        await this.pause(this.o.retryMs ?? LATE_RETRY_MS)
        continue
      }
      if (this.stop.signal.aborted) return
      await then(confirmed)
      return
    }
  }

  private pause(ms: number): Promise<void> {
    const signal = this.stop.signal
    // closed already (between the wait and this pause): an abort that happened fires no event
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const t = setTimeout(done, ms)
      signal.addEventListener('abort', done)
    })
  }
}
