import { sql } from 'kysely'
import type { QwoopDb } from '@qwoop/db'
import { shareOf } from './referrals.js'
import { notHidden } from './routes/calls.js'

/**
 * Call rewards (decided 7 Dec): the Terminal fee pays the writer of a call a trader liked.
 *
 * A trader's first like on a call (a top-level post, not a reply) about a token binds them to its
 * author for that token for 30 days: on each buy and sell of that token the trader makes through the
 * Terminal, the author gets CALL_AUTHOR_BPS of the Terminal fee, paid in the trader's own group
 * (note qwoop/call/<post id>), so it is on chain and nobody holds it for them. The author must hold
 * the token at the time of the trade; a like on one's own call, one taken back, or one on a call the
 * moderation log hides (or a deleted call) pays nothing.
 *
 * The rest of the fee (after referrals and the author): TREASURY_BPS to the treasury directly, and
 * the remainder to QwoopBuyback. An author share that is not paid goes to the treasury; a referral
 * share that is not paid stays with QwoopBuyback, as before.
 */

/** The author's share of the Terminal fee, in bps of the fee (15%). */
export const CALL_AUTHOR_BPS = 1_500n
/** The treasury's direct share of the Terminal fee, in bps of the fee (35%). */
export const TREASURY_BPS = 3_500n
/** How long a like binds a trader to the call's author for that token. */
export const CALL_BIND_DAYS = 30

export const callNote = (postId: string) => `qwoop/call/${postId}`
const NOTE_RE = /^qwoop\/call\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

/** The author's share of a Terminal fee. */
export const authorShareOf = (fee: bigint): bigint => (fee * CALL_AUTHOR_BPS) / 10_000n

/**
 * How one Terminal fee is split: each referral level paid its share, the author theirs when one is
 * paid, the treasury its 35% plus the author's 15% when no author is paid (only when a treasury is
 * known), and the rest, unpaid referral shares included, to QwoopBuyback. The parts add up to the fee.
 */
export function splitTerminalFee(fee: bigint, o: { refLevels: readonly number[]; author: boolean; treasury: boolean }): { refs: bigint[]; author: bigint; treasury: bigint; buyback: bigint } {
  const refs = o.refLevels.map((level) => shareOf(fee, level))
  const author = o.author ? authorShareOf(fee) : 0n
  const treasury = o.treasury ? (fee * TREASURY_BPS) / 10_000n + (o.author ? 0n : authorShareOf(fee)) : 0n
  return { refs, author, treasury, buyback: fee - refs.reduce((t, x) => t + x, 0n) - author - treasury }
}

/**
 * The call that binds a trader for a token now: the earliest like, in the last CALL_BIND_DAYS, that
 * the trader gave a top-level call on this token by someone else that is not hidden. Null when there is none.
 */
export async function boundCall(db: QwoopDb, trader: string, asset: bigint): Promise<{ postId: string; author: string } | null> {
  const r = await sql<{ post_id: string; author: string }>`
    select p.id as post_id, p.author
    from qwoop.reactions r
    join qwoop.posts p on p.id = r.post_id
    join qwoop.launches l on l.factory_app_id = p.factory_app_id and l.launch_id = p.launch_id
    where r.address = ${trader} and r.kind = 'like' and l.asset_id = ${asset}
      and p.parent_id is null and p.author <> ${trader} and ${notHidden}
      and r.created_at > now() - make_interval(days => ${CALL_BIND_DAYS})
    order by r.created_at asc, p.id asc
    limit 1`.execute(db)
  const row = r.rows[0]
  return row === undefined ? null : { postId: row.post_id, author: row.author }
}

/** The call payments in a group: post, author, trader, amount, from their notes. */
export function callPayments(txns: readonly { note?: Uint8Array; sender: { toString(): string }; payment?: { receiver: { toString(): string }; amount: bigint } }[]): { postId: string; author: string; trader: string; amount: bigint }[] {
  const out: { postId: string; author: string; trader: string; amount: bigint }[] = []
  for (const t of txns) {
    if (t.payment === undefined || t.note === undefined) continue
    const m = NOTE_RE.exec(new TextDecoder().decode(t.note))
    if (m === null) continue
    out.push({ postId: m[1]!, author: t.payment.receiver.toString(), trader: t.sender.toString(), amount: t.payment.amount })
  }
  return out
}

/** After a group is confirmed: keeps its call payouts. Never throws: the trade has landed. */
export async function recordCallPayouts(db: QwoopDb, o: { txid: string; round: bigint; asset: bigint | null; payments: ReturnType<typeof callPayments> }, log?: (e: unknown) => void): Promise<void> {
  if (o.payments.length === 0 || o.asset === null) return
  try {
    await db
      .insertInto('call_payouts')
      .values(o.payments.map((p) => ({ txid: o.txid, post_id: p.postId, author: p.author, trader: p.trader, asset_id: o.asset!, amount: p.amount, round: o.round })))
      .onConflict((c) => c.doNothing())
      .execute()
  } catch (e) {
    log?.(e)
  }
}
