import { randomBytes } from 'node:crypto'
import type { QwoopDb } from '@qwoop/db'
import { sql } from 'kysely'

/**
 * Terminal referrals, three levels (migrations/0015_referrals.up.sql). On every swap that carries the
 * Terminal fee, the trader's referrer gets 20% of that fee, the referrer's referrer 3%, the level
 * above 2%. Each share is a plain payment in the trader's own group, right after the fee to
 * QwoopBuyback, which gets the rest: the trader pays the same 1% with or without a referrer.
 *
 * A share is left out (it stays with QwoopBuyback) when it is under REF_MIN_MICRO, so a level
 * never costs the trader more in network fees than it pays, or when the referrer's account holds
 * under 0.1 ALGO: a payment under the minimum balance into an empty account would fail the trade.
 *
 * Who brought whom is set once, by the trader's first confirmed swap that paid a level-1 share to
 * the referrer in the link they opened; it is never changed after that.
 */

/** Each level's share of the Terminal fee, in bps of the fee (20%, 3%, 2%). */
export const REF_LEVEL_BPS: readonly bigint[] = [2_000n, 300n, 200n]
/** The smallest share worth a payment: two min fees. */
export const REF_MIN_MICRO = 2_000n
/** Algorand's minimum balance: a referrer account under it cannot take a small payment. */
const MIN_BALANCE = 100_000n

/** The note of a level's payment: the browser's check and the payout records read it. */
export const refNote = (level: number) => `qwoop/ref/${level}`
const NOTE_RE = /^qwoop\/ref\/([123])$/

const B32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** A fresh 8-character link code: 40 random bits, base32. Random, so nobody can work out (and take first) the code another address will get. */
export function newRefCode(): string {
  const b = randomBytes(5)
  let bits = 0n
  for (let i = 0; i < 5; i++) bits = (bits << 8n) | BigInt(b[i]!)
  let out = ''
  for (let i = 7; i >= 0; i--) out += B32[Number((bits >> BigInt(i * 5)) & 31n)]
  return out
}

export const isRefCode = (s: unknown): s is string => typeof s === 'string' && /^[a-z2-7]{8}$/.test(s)

/**
 * The code of an address's link: the one already stored for it, or a new random one. It always
 * returns the code the table holds for this address, so a link shown to someone always pays them.
 */
export async function ensureCode(db: QwoopDb, address: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const have = await db.selectFrom('referral_codes').select('code').where('address', '=', address).executeTakeFirst()
    if (have !== undefined) return have.code
    await db.insertInto('referral_codes').values({ code: newRefCode(), address }).onConflict((c) => c.doNothing()).execute()
  }
  throw new Error('referral code: no free code after 5 attempts')
}

export async function addressOfCode(db: QwoopDb, code: string): Promise<string | null> {
  const r = await db.selectFrom('referral_codes').select('address').where('code', '=', code).executeTakeFirst()
  return r?.address ?? null
}

export interface RefChain {
  /** Level 1, 2, 3 referrers, in order (fewer when the chain is shorter). */
  readonly levels: readonly string[]
  /** The level-1 referrer from the link, when the trader has none yet: bound on confirmation. */
  readonly pending: string | null
}

/** Referrers read after the first: the level loop reads 3 at most, a link's loop check 64 more. */
const WALK_MAX_DEPTH = 67

/**
 * The referrers of a trader's swap: the bound chain, or, for a trader with no referrer yet, the
 * address behind the link code they bring. No address appears twice and none is the trader, so a
 * loop of referrals (A brought B, B brought A) pays nobody twice.
 *
 * One query walks the chain (it was one query per step, up to 68 on a swap with a link): from the
 * trader's referrer, or the link's address, up the referrals, stopping after the trader or an
 * address already met, and after 3 steps on a bound chain or WALK_MAX_DEPTH with a link. The steps
 * below then read that list where they used to read the table, in the same order.
 */
export async function chainFor(db: QwoopDb, trader: string, code: string | undefined): Promise<RefChain> {
  const link = code !== undefined && isRefCode(code) ? code : null
  const r = await sql<{ a: string; linked: boolean }>`
    with recursive bound as (
      select referrer from qwoop.referrals where trader = ${trader}
    ), first as (
      select referrer as a, false as linked from bound
      union all
      select c.address, true from qwoop.referral_codes c
      where c.code = ${link} and c.address <> ${trader} and not exists (select 1 from bound)
    ), walk (a, linked, depth, before) as (
      select a, linked, 0, array[]::text[] from first
      union all
      select r.referrer, w.linked, w.depth + 1, w.before || w.a::text
      from walk w join qwoop.referrals r on r.trader = w.a
      where w.a <> ${trader} and not (w.a::text = any(w.before)) and w.depth < (case when w.linked then ${WALK_MAX_DEPTH}::int else ${REF_LEVEL_BPS.length}::int end)
    )
    select a, linked from walk order by depth`.execute(db)
  const seq = r.rows.map((x) => x.a)
  let i = 0
  const next = () => seq[++i] ?? null
  let at: string | null = seq[0] ?? null
  let pending: string | null = r.rows[0]?.linked === true ? at : null
  const levels: string[] = []
  while (at !== null && levels.length < REF_LEVEL_BPS.length) {
    if (at === trader || levels.includes(at)) break
    levels.push(at)
    at = next()
  }
  // a link that would close a loop (the link's referrer was brought in, at any depth, by this
  // trader) binds nothing: walk the rest of the referrer's chain up to the top
  if (pending !== null) {
    const seen = new Set(levels)
    for (let step = 0; at !== null && !seen.has(at) && step < 64; step++) {
      if (at === trader) {
        pending = null
        break
      }
      seen.add(at)
      at = next()
    }
  }
  return { levels, pending }
}

/** Each level's share of a Terminal fee. */
export const shareOf = (fee: bigint, level: number): bigint => (fee * REF_LEVEL_BPS[level - 1]!) / 10_000n

/**
 * The levels that get a payment, decided before the group is built (both passes must hold the same
 * transactions): the share of the fee estimate is worth a payment and the account can take it.
 */
export async function payableLevels(chain: RefChain, feeEstimate: bigint, balanceOf: (a: string) => Promise<bigint>): Promise<{ level: number; address: string }[]> {
  const out: { level: number; address: string }[] = []
  for (let i = 0; i < chain.levels.length; i++) {
    if (shareOf(feeEstimate, i + 1) < REF_MIN_MICRO) continue
    const address = chain.levels[i]!
    if ((await balanceOf(address)) < MIN_BALANCE) continue
    out.push({ level: i + 1, address })
  }
  return out
}

/** The referral payments in a group: level, receiver, amount, from their notes. */
export function refPayments(txns: readonly { type?: string; note?: Uint8Array; sender: { toString(): string }; payment?: { receiver: { toString(): string }; amount: bigint } }[]): { level: number; referrer: string; trader: string; amount: bigint }[] {
  const out: { level: number; referrer: string; trader: string; amount: bigint }[] = []
  for (const t of txns) {
    if (t.payment === undefined || t.note === undefined) continue
    const m = NOTE_RE.exec(new TextDecoder().decode(t.note))
    if (m === null) continue
    out.push({ level: Number(m[1]), referrer: t.payment.receiver.toString(), trader: t.sender.toString(), amount: t.payment.amount })
  }
  return out
}

/**
 * After a group is confirmed: binds the trader to the link's referrer (first one wins) and keeps
 * the payouts. Never throws: the trade has landed, a database hiccup only costs the record.
 */
export async function recordConfirmed(db: QwoopDb, o: { txid: string; round: bigint; pending: string | null; payments: ReturnType<typeof refPayments> }, log?: (e: unknown) => void): Promise<void> {
  try {
    const level1 = o.payments.find((p) => p.level === 1)
    if (o.pending !== null && level1 !== undefined && level1.referrer === o.pending) {
      await db.insertInto('referrals').values({ trader: level1.trader, referrer: o.pending }).onConflict((c) => c.doNothing()).execute()
    }
    if (o.payments.length > 0) {
      await db
        .insertInto('referral_payouts')
        .values(o.payments.map((p) => ({ txid: o.txid, level: p.level, referrer: p.referrer, trader: p.trader, amount: p.amount, round: o.round })))
        .onConflict((c) => c.doNothing())
        .execute()
    }
  } catch (e) {
    log?.(e)
  }
}
