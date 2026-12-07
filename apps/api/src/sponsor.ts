import type { AlgorandClient } from '@algorandfoundation/algokit-utils'
import type { QwoopDb } from '@qwoop/db'
import algosdk from 'algosdk'
import { sql } from 'kysely'

/** The sponsor's hot account: it holds only fee money and signs only 0 ALGO payments to itself. */
export interface SponsorAccount {
  addr: algosdk.Address
  sign(txn: algosdk.Transaction): Uint8Array
}

/** A raw 64-byte Ed25519 secret key (seed + public key), base64: the format of QWOOP_SPONSOR_SK. */
export function sponsorAccountFromSecret(base64: string): SponsorAccount {
  const sk = new Uint8Array(Buffer.from(base64, 'base64'))
  if (sk.length !== 64) throw new Error('QWOOP_SPONSOR_SK must be a 64-byte secret key, base64')
  const addr = new algosdk.Address(sk.slice(32))
  return { addr, sign: (txn) => txn.signTxn(sk) }
}

export interface SponsorLimits {
  /** Sponsored transactions per address per UTC day (default 30). */
  perAddressDaily: number
  /** Sponsored transactions per IP per UTC day (default 100). */
  perIpDaily: number
  /** Total fees the sponsor pays per UTC day, microAlgo (default 10 ALGO). */
  dailyBudgetMicro: bigint
  /** The most it pays for one group, microAlgo (default 0.02 ALGO): dearer groups pay their own fee. */
  maxGroupFeeMicro: bigint
  /** Trades below this pay their own fee (default 1 ALGO): cheap spam is not worth sponsoring. */
  minTradeMicro: bigint
  /**
   * The most the sponsor pays for a trade, in basis points of the trade (default 15 = 0.15%, half of
   * the platform's 0.3% cut), so the fee we pay is always covered by what the trade earns us.
   */
  maxFeeBpsOfTrade: number
  /** A cashback claim is sponsored only from this payout up (default 0.25 ALGO). */
  minClaimMicro: bigint
  /**
   * Groups that earn the platform nothing (claims, locks and their extensions, a launch): sponsored at
   * most this many times per address per UTC day (default 3). Without it, an extension of a lock by
   * one second, or a claim of a few vested units, is a free sponsored group, 30 times a day per address.
   */
  nonTradePerAddressDaily: number
  /** The share of the day's budget those groups can spend together, microAlgo (default 2 ALGO). */
  nonTradeDailyBudgetMicro: bigint
}

export const DEFAULT_LIMITS: SponsorLimits = {
  perAddressDaily: 30,
  perIpDaily: 100,
  dailyBudgetMicro: 10_000_000n,
  maxGroupFeeMicro: 20_000n,
  minTradeMicro: 1_000_000n,
  maxFeeBpsOfTrade: 15,
  minClaimMicro: 250_000n,
  nonTradePerAddressDaily: 3,
  nonTradeDailyBudgetMicro: 2_000_000n,
}

export type SponsorDecision = { sponsored: true } | { sponsored: false; reason: string }

/** Fee the transaction builder puts on a group only while simulating it, before the real fee is known. */
export const SIM_FEE = 50_000n
/**
 * What the sponsor must hold above its minimum balance for its carrier to go into a group: the
 * simulation's fee and a margin. Below it, sponsoring is off and users pay their own fee.
 */
export const MIN_SPENDABLE_MICRO = SIM_FEE + 20_000n
/** How long the sponsor's balance is kept between node reads. */
const BALANCE_TTL_MS = 20_000

/** The row of the whole day's spend in qwoop.sponsor_ledger. */
const ALL = 'ALL'

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

/** The ledger key of an IP: its salted hash, never the IP itself. */
const ipKey = (ipHash: Buffer) => `IP:${ipHash.toString('hex').padEnd(64, '0').slice(0, 64)}`
/** The ledger rows of the groups that are not trades: all of them together, and one address's. */
const NT_ALL = 'NT:ALL'
const ntKey = (address: string) => `NT:${address}`

/**
 * Pays the network fee of eligible groups: the user's
 * transactions carry fee 0 and the sponsor adds a 0 ALGO payment to itself that carries the fee of
 * the whole group. The group is built by the API and checked byte for byte at submit, so the
 * sponsor's signature is only ever valid inside a group we built; it never pays for MBR or any
 * amount, only fees, under daily caps per address, per IP and in total.
 */
export class Sponsor {
  readonly limits: SponsorLimits
  /** The last balance read (one node call for every request in BALANCE_TTL_MS); null amount: the read failed. */
  private funds: { at: number; read: Promise<{ amount: bigint | null; spendable: bigint }> } | null = null

  constructor(
    private readonly db: QwoopDb,
    private readonly algorand: AlgorandClient,
    readonly account: SponsorAccount,
    limits: Partial<SponsorLimits> = {},
    private readonly now: () => number = Date.now,
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...limits }
  }

  get address(): string {
    return this.account.addr.toString()
  }

  /** The account's balance and what it can spend above its minimum balance, kept BALANCE_TTL_MS. */
  private balance(): Promise<{ amount: bigint | null; spendable: bigint }> {
    const t = this.now()
    if (this.funds !== null && t - this.funds.at < BALANCE_TTL_MS) return this.funds.read
    const read = this.algorand.client.algod
      .accountInformation(this.account.addr)
      .do()
      .then((a) => {
        const amount = BigInt(a.amount)
        const min = BigInt(a.minBalance)
        return { amount, spendable: amount > min ? amount - min : 0n }
      })
      // a node that does not answer: nothing to spend, so users pay their own fee until it answers
      .catch(() => ({ amount: null, spendable: 0n }))
    this.funds = { at: t, read }
    return read
  }

  /** What the sponsor can pay in fees right now (balance minus minimum balance), microAlgo. */
  async spendable(): Promise<bigint> {
    return (await this.balance()).spendable
  }

  /** Whether a group would be sponsored now (checked again, atomically, at submit). */
  async decide(o: { address: string; ipHash: Buffer; method: string; tradeMicro: bigint | null; feeMicro: bigint; claimMicro?: bigint }): Promise<SponsorDecision> {
    if (o.claimMicro !== undefined && o.claimMicro < this.limits.minClaimMicro) return { sponsored: false, reason: 'claim_below_minimum' }
    if (o.tradeMicro !== null && o.tradeMicro < this.limits.minTradeMicro) return { sponsored: false, reason: 'trade_below_minimum' }
    if (o.feeMicro > this.limits.maxGroupFeeMicro) return { sponsored: false, reason: 'group_fee_above_cap' }
    if (o.tradeMicro !== null && o.feeMicro * 10_000n > o.tradeMicro * BigInt(this.limits.maxFeeBpsOfTrade)) return { sponsored: false, reason: 'fee_above_trade_share' }
    const day = today()
    const ip = ipKey(o.ipHash)
    const nonTrade = o.tradeMicro === null
    const keys = nonTrade ? [o.address, ALL, ip, NT_ALL, ntKey(o.address)] : [o.address, ALL, ip]
    const rows = await this.db.selectFrom('sponsor_ledger').select(['address', 'txns', 'fee_micro']).where('day', '=', sql<Date>`${day}::date`).where('address', 'in', keys).execute()
    const mine = rows.find((r) => r.address === o.address)
    const all = rows.find((r) => r.address === ALL)
    const fromIp = rows.find((r) => r.address === ip)
    if ((all?.fee_micro ?? 0n) + o.feeMicro > this.limits.dailyBudgetMicro) return { sponsored: false, reason: 'daily_budget_spent' }
    if ((mine?.txns ?? 0) >= this.limits.perAddressDaily) return { sponsored: false, reason: 'address_daily_limit' }
    if ((fromIp?.txns ?? 0) >= this.limits.perIpDaily) return { sponsored: false, reason: 'ip_daily_limit' }
    if (nonTrade) {
      if ((rows.find((r) => r.address === NT_ALL)?.fee_micro ?? 0n) + o.feeMicro > this.limits.nonTradeDailyBudgetMicro) return { sponsored: false, reason: 'daily_budget_spent' }
      if ((rows.find((r) => r.address === ntKey(o.address))?.txns ?? 0) >= this.limits.nonTradePerAddressDaily) return { sponsored: false, reason: 'address_daily_limit' }
    }
    return { sponsored: true }
  }

  /**
   * Takes a slot under the caps (total budget, address, IP), atomically: two submits at once cannot
   * both pass the last slot. Returns the day it was taken on (for release), or null when a cap was
   * reached since the quote.
   */
  async reserve(address: string, ipHash: Buffer, feeMicro: bigint, nonTrade = false): Promise<string | null> {
    const day = today()
    const ip = ipKey(ipHash)
    return this.db.transaction().execute(async (trx) => {
      const all = await sql<{ fee_micro: bigint }>`
        insert into qwoop.sponsor_ledger (address, day, txns, fee_micro) values (${ALL}, ${day}, 1, ${feeMicro})
        on conflict (address, day) do update set txns = sponsor_ledger.txns + 1, fee_micro = sponsor_ledger.fee_micro + ${feeMicro}
        where sponsor_ledger.fee_micro + ${feeMicro} <= ${this.limits.dailyBudgetMicro}
        returning fee_micro`.execute(trx)
      if (all.rows.length === 0 || feeMicro > this.limits.dailyBudgetMicro) throw new CapReached()
      const mine = await sql<{ txns: number }>`
        insert into qwoop.sponsor_ledger (address, day, txns, fee_micro) values (${address}, ${day}, 1, ${feeMicro})
        on conflict (address, day) do update set txns = sponsor_ledger.txns + 1, fee_micro = sponsor_ledger.fee_micro + ${feeMicro}
        where sponsor_ledger.txns < ${this.limits.perAddressDaily}
        returning txns`.execute(trx)
      if (mine.rows.length === 0) throw new CapReached()
      const fromIp = await sql<{ txns: number }>`
        insert into qwoop.sponsor_ledger (address, day, txns, fee_micro) values (${ip}, ${day}, 1, ${feeMicro})
        on conflict (address, day) do update set txns = sponsor_ledger.txns + 1, fee_micro = sponsor_ledger.fee_micro + ${feeMicro}
        where sponsor_ledger.txns < ${this.limits.perIpDaily}
        returning txns`.execute(trx)
      if (fromIp.rows.length === 0) throw new CapReached()
      if (nonTrade) {
        const nt = await sql<{ fee_micro: bigint }>`
          insert into qwoop.sponsor_ledger (address, day, txns, fee_micro) values (${NT_ALL}, ${day}, 1, ${feeMicro})
          on conflict (address, day) do update set txns = sponsor_ledger.txns + 1, fee_micro = sponsor_ledger.fee_micro + ${feeMicro}
          where sponsor_ledger.fee_micro + ${feeMicro} <= ${this.limits.nonTradeDailyBudgetMicro}
          returning fee_micro`.execute(trx)
        if (nt.rows.length === 0 || feeMicro > this.limits.nonTradeDailyBudgetMicro) throw new CapReached()
        const ntMine = await sql<{ txns: number }>`
          insert into qwoop.sponsor_ledger (address, day, txns, fee_micro) values (${ntKey(address)}, ${day}, 1, ${feeMicro})
          on conflict (address, day) do update set txns = sponsor_ledger.txns + 1, fee_micro = sponsor_ledger.fee_micro + ${feeMicro}
          where sponsor_ledger.txns < ${this.limits.nonTradePerAddressDaily}
          returning txns`.execute(trx)
        if (ntMine.rows.length === 0) throw new CapReached()
      }
      return day
    }).catch((e: unknown) => {
      if (e instanceof CapReached) return null
      throw e
    })
  }

  /** Gives a reserved slot back, on the day it was taken, when the group certainly did not land (it cost nothing). */
  async release(address: string, ipHash: Buffer, feeMicro: bigint, day: string, nonTrade = false): Promise<void> {
    await this.db
      .updateTable('sponsor_ledger')
      .set((eb) => ({ txns: sql`greatest(0, ${eb.ref('txns')} - 1)`, fee_micro: sql`greatest(0, ${eb.ref('fee_micro')} - ${feeMicro})` }))
      .where('day', '=', sql<Date>`${day}::date`)
      .where('address', 'in', nonTrade ? [address, ALL, ipKey(ipHash), NT_ALL, ntKey(address)] : [address, ALL, ipKey(ipHash)])
      .execute()
  }

  /** The 0 ALGO self-payment that carries the group's fee. */
  feeCarrier(sp: algosdk.SuggestedParams, feeMicro: bigint): algosdk.Transaction {
    return algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: this.account.addr,
      receiver: this.account.addr,
      amount: 0,
      suggestedParams: { ...sp, fee: feeMicro, flatFee: true },
    })
  }

  /** Signs the carrier, after checking it is exactly that: nothing else ever gets this signature. */
  sign(txn: algosdk.Transaction): Uint8Array {
    const pay = txn.payment
    const ok =
      txn.type === algosdk.TransactionType.pay &&
      pay !== undefined &&
      txn.sender.equals(this.account.addr) &&
      pay.receiver.equals(this.account.addr) &&
      pay.amount === 0n &&
      pay.closeRemainderTo === undefined &&
      txn.rekeyTo === undefined &&
      txn.fee <= this.limits.maxGroupFeeMicro &&
      txn.group !== undefined &&
      txn.lastValid - txn.firstValid <= 1000n
    if (!ok) throw new Error('sponsor refused to sign a transaction that is not its fee carrier')
    return this.account.sign(txn)
  }

  async status(): Promise<{ enabled: boolean; address: string; spentTodayMicro: bigint; budgetMicro: bigint; balanceMicro: bigint | null }> {
    const row = await this.db.selectFrom('sponsor_ledger').select('fee_micro').where('address', '=', ALL).where('day', '=', sql<Date>`${today()}::date`).executeTakeFirst()
    const funds = await this.balance()
    const spent = row?.fee_micro ?? 0n
    // a drained account sponsors nothing, whatever is left of the day's budget (a monitor reads this)
    const enabled = spent < this.limits.dailyBudgetMicro && funds.spendable >= MIN_SPENDABLE_MICRO
    return { enabled, address: this.address, spentTodayMicro: spent, budgetMicro: this.limits.dailyBudgetMicro, balanceMicro: funds.amount }
  }
}

class CapReached extends Error {}
