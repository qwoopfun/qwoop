import { type AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import type { AppClient } from '@algorandfoundation/algokit-utils/types/app-client'
import buybackSpec from '@qwoop/contracts/artifacts/qwoop_buyback/QwoopBuyback.arc56.json' with { type: 'json' }
import buybackV2Spec from '@qwoop/contracts/artifacts/qwoop_buyback_v2/QwoopBuybackV2.arc56.json' with { type: 'json' }
import { WINDOW_ROUNDS } from '@qwoop/curve'
import type { QwoopDb } from '@qwoop/db'
import { type AppReader, POOL_BOOTSTRAP_FUNDING, decodeBuybackV2Log, decodeFactoryLog, decodeTinymanPoolState, poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import { sql } from 'kysely'
import { type AlertSink, consoleAlert } from './alert.js'
import { type FactoryVersions, specOf } from './factories.js'
import { ALARM_POOLS, recentAlerts } from './poolwatch.js'
import { appProblem } from './startup.js'

export type KeeperSigner = algosdk.Address & { signer: algosdk.TransactionSigner }
export type JobKind = 'settle' | 'graduate' | 'harvest' | 'poke'

export interface KeeperOptions {
  db: QwoopDb
  algorand: AlgorandClient
  /** Every factory served, oldest first: each launch's calls go to the factory that holds it. */
  factoryAppIds: readonly bigint[]
  /** The version each factory runs (the startup checks): each is called through its own ARC-56. */
  factoryVersions?: FactoryVersions
  buybackAppId: bigint
  /**
   * The second buyback (qwoop-buyback/2), kept beside the first: poked on its own pacing, its locked
   * LP's fees harvested once per harvestEveryRounds, and observed when its price average went stale.
   * Unset: no second buyback.
   */
  buybackV2AppId?: bigint
  tinymanAppId: bigint
  /** A hot account holding only fee money: the contracts have no admin, it can move nothing but its own ALGO. */
  signer: KeeperSigner
  /** A graduated launch is harvested at most once per this many rounds (default ~4 hours on mainnet: a small harvest leaves little room to push the price for it across blocks). */
  harvestEveryRounds?: bigint
  /** A harvest is sent only if it pays out at least this much ALGO (default 1 ALGO), so its ~0.02 ALGO fee is worth it. */
  harvestMinAlgo?: bigint
  /**
   * The first buyback caps a poke from the pool's live reserve (GHSA-88xf, fixed only in QwoopBuybackV2):
   * once what a poke could spend passes this share of the pool's ALGO, a sandwich across groups in
   * one block can pay. Above it the keeper raises buyback_exposed (default 40 bps = 0.4%).
   */
  exposureAlertBps?: bigint
  /** Platform fees are swept to the buyback once they reach this (default 1 ALGO). */
  sweepMinAlgo?: bigint
  /** Attempts before a job that keeps failing for an unexpected reason is marked failed (default 5). */
  maxAttempts?: number
  /** A failed attempt waits this long, doubled each time, up to an hour (default 30 s). */
  retryBaseMs?: number
  /** A network error, 429 or timeout waits this long and does not count as an attempt (default 30 s). */
  transientRetryMs?: number
  /** A skipped settle or graduation whose launch is still waiting for it is tried again after this (default 2 min). */
  rearmSkippedMs?: number
  /** A failed settle or graduation whose launch is still waiting for it is tried again after this (default 1 h). */
  rearmFailedMs?: number
  /** The buyback's state is re-read at least this often while no poke is due (default 300 rounds, one pacing interval). */
  pokeRecheckRounds?: bigint
  /** Where a job that failed for good is reported (default: a JSON line on stderr). */
  alert?: AlertSink
  /** The keeper's balance is read at most this often in the tick, for the low-balance alert (default 5 min). */
  balanceEveryMs?: number
  /** Below this spendable ALGO the keeper raises keeper_low_balance (default KEEPER_LOW_BALANCE, 5 ALGO). */
  lowBalance?: bigint
}

/** Spendable microAlgo under which the keeper asks to be topped up. */
export const KEEPER_LOW_BALANCE = 5_000_000n
/** The fees of a graduation group, with room to spare (the graduate call's 0.04 ALGO plus the payments). */
export const GRADUATION_FEES = 50_000n

/**
 * The spendable microAlgo the keeper must hold to send a graduation: the pool's bootstrap funding
 * (unless someone bootstrapped it already), the factory's graduationCost and the fees. The 2 ALGO
 * reward comes back only once the group has gone through, so it cannot pay for any of this.
 */
export function graduationNeeds(cost: bigint, bootstrapped: boolean): bigint {
  return (bootstrapped ? 0n : POOL_BOOTSTRAP_FUNDING) + cost + GRADUATION_FEES
}

export interface JobOutcome {
  kind: JobKind
  /**
   * The launch's factory; 0 for a poke (a buyback job: launch -1 for the first buyback, -2 for the
   * second); the second buyback's app id for its harvest (launch -1).
   */
  factoryAppId: bigint
  launchId: bigint
  dueRound: bigint
  state: 'done' | 'skipped' | 'pending' | 'failed'
  txid?: string
  note?: string
}

/**
 * What is wrong with QWOOP_BUYBACK_V2_APP_ID, in words; null when the app runs this build's
 * QwoopBuybackV2 code. The keeper sends it ALGO for fees only, but it must never poke an app
 * that merely looks like the buyback.
 */
export const buybackV2Problem = (algod: AppReader, appId: bigint): Promise<string | null> =>
  appProblem(algod, appId, buybackV2Spec.byteCode!.approval, `buyback v2 ${appId} (QWOOP_BUYBACK_V2_APP_ID)`, 'QwoopBuybackV2')

/** The buyback's pacing (contract constant): one poke per this many rounds. */
const POKE_INTERVAL = 300n
/** keeper_jobs keys of the second buyback: the poke is (poke, 0, -2), the harvest (harvest, its app id, -1). */
const V2_POKE_LAUNCH = -2n
const V2_HARVEST_LAUNCH = -1n
/** While a reserve-watch alarm lasts, the alert is repeated this often. */
const ALARM_REMIND_MS = 15 * 60_000

/**
 * Assertions that mean "nothing to do (any more)", not "broken": someone else got there first, the
 * indexer is a few rounds behind, or there is not enough to spend. The job is closed as skipped.
 */
const NOTHING_TO_DO = [
  'already settled', 'window open', 'curve not complete', 'already graduated', 'pool already has liquidity',
  'nothing to harvest', 'harvest too small', 'not graduated', 'too soon', 'nothing to spend', 'waiting for graduation',
  'below minimum buy', 'nothing to do', 'token not set', 'nothing to sweep',
  // the second buyback: too little budget, or its price average restarted less than 10 min ago
  'below minimum spend', 'price average too short',
]

/** The second buyback refused because the pool's price is more than 5% off its average. */
const PRICE_STRAYED = ['price above its average', 'price below its average']

class Skip extends Error {}

function strayed(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e)
  return PRICE_STRAYED.some((s) => msg.includes(s))
}

/**
 * The node could not answer (connection refused or reset, a timeout, 429, a 5xx), as opposed to
 * the contract or the node refusing the call: the job is tried again later without counting.
 */
export function isTransient(e: unknown): boolean {
  const o = e as { status?: unknown; response?: { status?: unknown }; code?: unknown; cause?: { code?: unknown } } | null
  const status = Number(o?.response?.status ?? o?.status ?? Number.NaN)
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return true
  const code = String(o?.code ?? o?.cause?.code ?? '')
  if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_\w+)$/.test(code)) return true
  const msg = e instanceof Error ? `${e.name} ${e.message}` : String(e)
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|network error|timed out|timeout|AbortError|too many requests|\b(429|502|503|504)\b/i.test(msg)
}

interface DueJob {
  kind: 'settle' | 'graduate' | 'harvest'
  factory_app_id: bigint
  launch_id: bigint
  due_round: bigint
  asset_id: bigint
  state: string | null
  attempts: number | null
}

function returned<T>(r: { return?: unknown }): T {
  const v = r.return as { returnValue?: unknown } | undefined
  return (v !== undefined && typeof v === 'object' && v !== null && 'returnValue' in v ? v.returnValue : v) as T
}

/**
 * The keeper does the calls that anyone may make and that someone has to: it settles a window
 * that closed with no trade after it, graduates a complete curve (the 2 ALGO reward pays for it),
 * harvests the locked LP's fees, sweeps the platform fees to the buyback and pokes it. It reads
 * what to do from the indexed tables and the chain, never acts on its own guess: every call goes
 * through algod's simulation first (the composer simulates to fill references and fees), and a
 * call the contract refuses costs nothing. Each attempt is a row in qwoop.keeper_jobs, keyed on
 * (kind, factory, launch, due round), so a job is tried once per slot and a restart does not repeat
 * work. Every configured factory is kept: a launch's calls go to the factory that holds it, and the
 * poke sweeps the platform fees of every factory into the one buyback before its buy.
 * It runs in the indexer's process, right after each sync: no cron, no extra service.
 */
export class QwoopKeeper {
  /** One client per factory, by app id. */
  private readonly factories: Map<bigint, AppClient>
  private readonly buyback: AppClient
  private readonly buybackV2: AppClient | undefined
  private readonly harvestEvery: bigint
  private readonly harvestMin: bigint
  private exposureAlertedAt: number | null = null
  private readonly sweepMin: bigint
  private readonly maxAttempts: number
  private readonly alert: AlertSink
  /** No need to read the buyback's state before this round (M4: one read per pacing interval). */
  private pokeCheckAt = 0n
  /** The same for the second buyback. */
  private pokeV2CheckAt = 0n
  /** Whether the second buyback holds its token (read with its pacing; once true it stays true). */
  private v2TokenSet = false
  /** The second buyback's harvest slot handled in this process (its row says so after a restart). */
  private harvestV2Slot = -1n
  /** When the current Tinyman-wide alarm was last reported (null: no alarm). */
  private alarmAlertedAt: number | null = null
  /** When the tick last read the keeper's balance (0: never). */
  private balanceAt = 0

  constructor(private readonly o: KeeperOptions) {
    o.algorand.setSigner(o.signer, o.signer.signer)
    const client = (spec: unknown, appId: bigint) =>
      o.algorand.client.getAppClientById({ appSpec: JSON.stringify(spec), appId, defaultSender: o.signer })
    if (o.factoryAppIds.length === 0) throw new Error('the keeper needs at least one factory')
    // every version is called through its own ARC-56 (settleWindow, graduationCost, graduate,
    // harvest, sweepPlatformFees keep their signatures across versions, but the spec follows the code)
    this.factories = new Map(o.factoryAppIds.map((id) => [id, client(specOf(id, o.factoryVersions), id)]))
    this.buyback = client(buybackSpec, o.buybackAppId)
    this.buybackV2 = o.buybackV2AppId !== undefined && o.buybackV2AppId > 0n ? client(buybackV2Spec, o.buybackV2AppId) : undefined
    this.harvestEvery = o.harvestEveryRounds ?? 5_000n
    this.harvestMin = o.harvestMinAlgo ?? 1_000_000n
    this.sweepMin = o.sweepMinAlgo ?? 1_000_000n
    this.maxAttempts = o.maxAttempts ?? 5
    this.alert = o.alert ?? consoleAlert
  }

  /**
   * One pass over everything that is due at the chain's current round. `round` is the round the
   * caller already knows (the loop's statusAfterBlock), which saves a status call.
   */
  async tick(round?: bigint): Promise<JobOutcome[]> {
    const now = round ?? BigInt((await this.o.algorand.client.algod.status().do()).lastRound)
    const out: JobOutcome[] = []
    await this.balanceCheck()
    // a Tinyman-wide alarm from the reserve watch: nothing goes into Tinyman until it passes
    // (graduations, harvests and buyback pokes stay due and run once it is over; settles go on)
    const alarm = (await recentAlerts(this.o.db)) >= ALARM_POOLS
    let held = 0

    for (const j of await this.due(now)) {
      if (alarm && j.kind !== 'settle') {
        held++
        continue
      }
      const f = this.factoryClient(j.factory_app_id)
      const run =
        j.kind === 'settle' ? () => this.settle(f, j.launch_id) : j.kind === 'graduate' ? () => this.graduate(f, j.launch_id, j.asset_id) : () => this.harvest(f, j.launch_id)
      out.push(await this.job(j, run))
    }

    if (alarm) {
      // once when the alarm starts, then a reminder every ALARM_REMIND_MS, not once per block
      if (held > 0 && (this.alarmAlertedAt === null || Date.now() - this.alarmAlertedAt >= ALARM_REMIND_MS)) {
        this.alarmAlertedAt = Date.now()
        this.alert({ kind: 'tinyman_alarm', message: `reserve watch alarm: ${held} Tinyman job(s) held until it passes`, held })
      }
      return out
    }
    this.alarmAlertedAt = null
    if (await this.pokeDue(now)) {
      const slot = now - (now % POKE_INTERVAL)
      const row = await this.o.db
        .selectFrom('keeper_jobs')
        .select(['state', 'attempts', sql<boolean>`next_attempt_at <= now()`.as('ready')])
        .where('kind', '=', 'poke')
        .where('factory_app_id', '=', 0n)
        .where('launch_id', '=', -1n)
        .where('due_round', '=', slot)
        .executeTakeFirst()
      if (row === undefined || (row.state === 'pending' && row.ready)) {
        const o = await this.job({ kind: 'poke', factory_app_id: 0n, launch_id: -1n, due_round: slot, state: row?.state ?? null, attempts: row?.attempts ?? null }, () => this.poke())
        out.push(o)
        // done: lastPoke moved, read it again; otherwise this slot is handled, look again at the next one
        this.pokeCheckAt = o.state === 'done' ? 0n : o.state === 'pending' ? now + 1n : slot + POKE_INTERVAL
      } else if (row.state !== 'pending') {
        this.pokeCheckAt = slot + POKE_INTERVAL
      }
    }
    if (this.buybackV2 !== undefined) await this.buybackV2Jobs(now, this.buybackV2, out)
    return out
  }

  /**
   * The second buyback: a poke when its pacing allows, and a harvest of its locked LP's fees once
   * per harvest slot. Each is a keeper_jobs row like the others, so a restart repeats nothing.
   */
  private async buybackV2Jobs(now: bigint, b: AppClient, out: JobOutcome[]): Promise<void> {
    if (now >= this.pokeV2CheckAt) {
      const g = await b.state.global.getAll()
      const next = ((g.lastPoke as bigint | undefined) ?? 0n) + POKE_INTERVAL
      this.v2TokenSet = g.tokenSet === 1n || g.tokenSet === true
      if (!this.v2TokenSet) {
        // nothing to poke or harvest before it holds $QWOOP: look again in one pacing interval
        this.pokeV2CheckAt = now + POKE_INTERVAL
        return
      }
      if (now < next) {
        this.pokeV2CheckAt = next
      } else {
        const slot = now - (now % POKE_INTERVAL)
        const o = await this.slotJob('poke', 0n, V2_POKE_LAUNCH, slot, () => this.pokeV2(b))
        if (o === 'handled') {
          this.pokeV2CheckAt = slot + POKE_INTERVAL
        } else if (o === 'waiting') {
          // a retry whose wait is not over: look again next round, as the first buyback's poke does
          this.pokeV2CheckAt = now + 1n
        } else {
          out.push(o)
          this.pokeV2CheckAt = o.state === 'done' ? 0n : o.state === 'pending' ? now + 1n : slot + POKE_INTERVAL
        }
      }
    }
    const harvestSlot = now - (now % this.harvestEvery)
    if (this.v2TokenSet && harvestSlot !== this.harvestV2Slot) {
      const o = await this.slotJob('harvest', this.o.buybackV2AppId!, V2_HARVEST_LAUNCH, harvestSlot, () => this.harvestV2(b))
      if (typeof o === 'object') out.push(o)
      // handled for this slot unless it is waiting for a retry
      if (o === 'handled' || (typeof o === 'object' && o.state !== 'pending')) this.harvestV2Slot = harvestSlot
    }
  }

  /**
   * One attempt at a buyback job's slot, if its row allows one: no row yet, or pending and its wait
   * is over. 'handled' when the slot is closed (done, skipped, failed); 'waiting' when it is pending
   * and its retry wait is not over (the caller must look again, not move on to the next slot).
   */
  private async slotJob(kind: JobKind, factoryAppId: bigint, launchId: bigint, slot: bigint, run: () => Promise<string>): Promise<JobOutcome | 'handled' | 'waiting'> {
    const row = await this.o.db
      .selectFrom('keeper_jobs')
      .select(['state', 'attempts', sql<boolean>`next_attempt_at <= now()`.as('ready')])
      .where('kind', '=', kind)
      .where('factory_app_id', '=', factoryAppId)
      .where('launch_id', '=', launchId)
      .where('due_round', '=', slot)
      .executeTakeFirst()
    if (row !== undefined && row.state !== 'pending') return 'handled'
    if (row !== undefined && !row.ready) return 'waiting'
    return this.job({ kind, factory_app_id: factoryAppId, launch_id: launchId, due_round: slot, state: row?.state ?? null, attempts: row?.attempts ?? null }, run)
  }

  /** The keeper's spendable microAlgo: its balance less its minimum balance. */
  private async spendable(): Promise<bigint> {
    const a = await this.o.algorand.client.algod.accountInformation(this.o.signer).do()
    const s = BigInt(a.amount) - BigInt(a.minBalance)
    return s > 0n ? s : 0n
  }

  private lowBalanceAlert(spendable: bigint, why: string): void {
    const low = this.o.lowBalance ?? KEEPER_LOW_BALANCE
    this.alert({
      kind: 'keeper_low_balance',
      message: `keeper ${this.o.signer.toString()} has ${Number(spendable) / 1e6} ALGO spendable (${why}): top it up`,
      keeper: this.o.signer.toString(),
      spendable,
      threshold: low,
    })
  }

  /**
   * At most once every balanceEveryMs: reads the keeper's balance and raises keeper_low_balance
   * under the threshold. Returns the spendable microAlgo read, or null when it was not read now
   * (too soon, or the node did not answer: never a reason to stop the pass).
   */
  async balanceCheck(): Promise<bigint | null> {
    if (Date.now() - this.balanceAt < (this.o.balanceEveryMs ?? 300_000)) return null
    this.balanceAt = Date.now()
    let s: bigint
    try {
      s = await this.spendable()
    } catch (e) {
      console.error('keeper balance read failed:', (e as Error).message)
      return null
    }
    const low = this.o.lowBalance ?? KEEPER_LOW_BALANCE
    if (s < low) this.lowBalanceAlert(s, `below ${Number(low) / 1e6} ALGO`)
    return s
  }

  private factoryClient(id: bigint): AppClient {
    const f = this.factories.get(id)
    if (f === undefined) throw new Error(`factory ${id} is not configured`)
    return f
  }

  /**
   * Settles, graduations and harvests that are due and not handled yet, in one query: the launches
   * waiting for something, left-joined with their job row for the slot. Only slots with no row, a
   * pending row whose wait is over, or a skipped/failed settle or graduation whose launch is still
   * waiting (re-armed after a while: a stale node said "not yet", or the network was down) come back.
   * Launches of a factory that is not configured are left alone.
   */
  private async due(round: bigint): Promise<DueJob[]> {
    const harvestSlot = round - (round % this.harvestEvery)
    const rearmSkipped = (this.o.rearmSkippedMs ?? 120_000) / 1_000
    const rearmFailed = (this.o.rearmFailedMs ?? 3_600_000) / 1_000
    const factories = this.o.factoryAppIds.map((id) => id.toString())
    const r = await sql<DueJob>`
      with l as (select * from qwoop.launches where factory_app_id = any(${factories}::bigint[])),
      c (kind, factory_app_id, launch_id, due_round, asset_id, ord) as (
        select 'settle'::text, l.factory_app_id, l.launch_id, l.launch_round + ${WINDOW_ROUNDS}::bigint, l.asset_id, 0
          from l where l.status = 'window' and l.launch_round <= ${round - WINDOW_ROUNDS}::bigint
        union all
        select 'graduate', l.factory_app_id, l.launch_id, coalesce(l.completed_round, 0), l.asset_id, 1
          from l where l.status = 'completed'
        union all
        select 'harvest', l.factory_app_id, l.launch_id, ${harvestSlot}::bigint, l.asset_id, 2
          from l where l.status = 'graduated' and l.graduated_round <= ${round - this.harvestEvery}::bigint
      )
      select c.kind, c.factory_app_id, c.launch_id, c.due_round, c.asset_id, j.state, j.attempts
        from c left join qwoop.keeper_jobs j
          on j.kind = c.kind and j.factory_app_id = c.factory_app_id and j.launch_id = c.launch_id and j.due_round = c.due_round
       where j.kind is null
          or (j.state = 'pending' and j.next_attempt_at <= now())
          or (c.kind <> 'harvest' and j.state = 'skipped' and j.updated_at <= now() - make_interval(secs => ${rearmSkipped}::float8))
          or (c.kind <> 'harvest' and j.state = 'failed' and j.updated_at <= now() - make_interval(secs => ${rearmFailed}::float8))
       order by c.ord, c.factory_app_id, c.launch_id`.execute(this.o.db)
    return r.rows
  }

  /** Whether a poke can be due: the buyback's state is read only when its pacing says so. */
  private async pokeDue(round: bigint): Promise<boolean> {
    if (round < this.pokeCheckAt) return false
    const recheck = this.o.pokeRecheckRounds ?? POKE_INTERVAL
    const g = await this.buyback.state.global.getAll()
    const tokenSet = g.tokenSet as bigint | boolean | undefined
    const lastPoke = (g.lastPoke as bigint | undefined) ?? 0n
    if (!(tokenSet === 1n || tokenSet === true)) {
      this.pokeCheckAt = round + recheck
      return false
    }
    const next = lastPoke + POKE_INTERVAL
    if (round >= next) {
      await this.exposureCheck(g).catch((e: unknown) => console.warn(`buyback exposure check skipped: ${e instanceof Error ? e.message : String(e)}`))
      return true
    }
    this.pokeCheckAt = next < round + recheck ? next : round + recheck
    return false
  }

  /**
   * What the first buyback's next poke could spend, against the ALGO in the $QWOOP pool: its budget,
   * the ALGO that came in since (less the treasury share) and the factories' unswept platform fees
   * (anyone may sweep them). Above exposureAlertBps of the pool it raises buyback_exposed, at most
   * once an hour; the keeper still pokes on time, which is what keeps it small.
   */
  private async exposureCheck(g: Record<string, unknown>): Promise<void> {
    if (this.exposureAlertedAt !== null && Date.now() - this.exposureAlertedAt < 3_600_000) return
    const algod = this.o.algorand.client.algod
    const asset = g.asset as bigint | undefined
    const tinyman = g.tinyman as bigint | undefined
    if (asset === undefined || tinyman === undefined) return
    const budget = (g.budget as bigint | undefined) ?? 0n
    const treasuryBps = (g.treasuryBps as bigint | undefined) ?? 0n
    const acct = await algod.accountInformation(this.buyback.appAddress).do()
    const free = BigInt(acct.amount) > BigInt(acct.minBalance) ? BigInt(acct.amount) - BigInt(acct.minBalance) : 0n
    let fresh = free > budget ? free - budget : 0n
    for (const factory of this.factories.values()) fresh += ((await factory.state.global.getValue('platformFees')) as bigint | undefined) ?? 0n
    const exposure = budget + (fresh * (10_000n - treasuryBps)) / 10_000n
    const pool = new algosdk.LogicSigAccount(poolProgram(tinyman, asset)).address().toString()
    const info = await algod.accountApplicationInformation(pool, Number(tinyman)).do()
    const reserveAlgo = decodeTinymanPoolState(info.appLocalState?.keyValue).reserveAlgo
    if (reserveAlgo === undefined || reserveAlgo === 0n) return
    const bps = this.o.exposureAlertBps ?? 40n
    if (exposure * 10_000n <= reserveAlgo * bps) return
    this.exposureAlertedAt = Date.now()
    this.alert({
      kind: 'buyback_exposed',
      message: `QwoopBuyback 1 could spend ${Number(exposure) / 1e6} ALGO at its next poke, ${Number((exposure * 10_000n) / reserveAlgo) / 100}% of the pool's ${Number(reserveAlgo) / 1e6} ALGO: above ${Number(bps) / 100}%, a same-block sandwich (GHSA-88xf) can pay. Watch the next pokes.`,
      exposure,
      reserveAlgo,
      thresholdBps: bps,
    })
  }

  /** One attempt at a slot. `j.state` is the row as the caller read it (null: no row yet). */
  private async job(j: { kind: JobKind; factory_app_id: bigint; launch_id: bigint; due_round: bigint; state: string | null; attempts: number | null }, run: () => Promise<string>): Promise<JobOutcome> {
    const db = this.o.db
    const { kind } = j
    const factoryAppId = j.factory_app_id
    const launchId = j.launch_id
    const dueRound = j.due_round
    const key = <Q extends { where: (...a: any[]) => Q }>(q: Q): Q =>
      q.where('kind', '=', kind).where('factory_app_id', '=', factoryAppId).where('launch_id', '=', launchId).where('due_round', '=', dueRound)
    const base = { kind, factoryAppId, launchId, dueRound }
    if (j.state === null) {
      await db
        .insertInto('keeper_jobs')
        .values({ kind, factory_app_id: factoryAppId, launch_id: launchId, due_round: dueRound })
        .onConflict((oc) => oc.columns(['kind', 'factory_app_id', 'launch_id', 'due_round']).doNothing())
        .execute()
    } else if (j.state !== 'pending') {
      // re-armed: the launch is still waiting for this call
      await key(db.updateTable('keeper_jobs').set({ state: 'pending', updated_at: new Date() })).execute()
    }
    const attemptsBefore = j.attempts ?? 0
    const update = (set: Record<string, unknown>) => key(db.updateTable('keeper_jobs').set({ ...set, updated_at: new Date() })).execute()
    const later = (ms: number) => sql<Date>`now() + make_interval(secs => ${ms / 1_000}::float8)`
    try {
      const txid = await run()
      await update({ state: 'done', txid, attempts: attemptsBefore + 1, last_error: null })
      return { ...base, state: 'done', txid }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (e instanceof Skip || NOTHING_TO_DO.some((s) => msg.includes(s))) {
        const note = e instanceof Skip ? msg : NOTHING_TO_DO.find((s) => msg.includes(s))!
        // a deferral (Skip: too little ALGO in the keeper) is not a failed try: it does not count, or the
        // first real error after a refill would mark the job failed straight away
        await update({ state: 'skipped', attempts: e instanceof Skip ? attemptsBefore : attemptsBefore + 1, last_error: note })
        return { ...base, state: 'skipped', note }
      }
      if (isTransient(e)) {
        // the node did not answer: not the job's fault, so it does not count
        await update({ state: 'pending', last_error: msg.slice(0, 2_000), next_attempt_at: later(this.o.transientRetryMs ?? 30_000) })
        return { ...base, state: 'pending', note: `network: ${msg.slice(0, 300)}` }
      }
      const attempts = attemptsBefore + 1
      const state = attempts >= this.maxAttempts ? 'failed' : 'pending'
      const wait = Math.min((this.o.retryBaseMs ?? 30_000) * 2 ** Math.min(attempts - 1, 20), 3_600_000)
      await update({ state, attempts, last_error: msg.slice(0, 2_000), next_attempt_at: later(wait) })
      if (state === 'failed') {
        this.alert({ kind: 'keeper_job_failed', message: `keeper ${kind} ${factoryAppId}/#${launchId} @${dueRound} failed ${attempts} times`, job: kind, factoryAppId, launchId, dueRound, attempts, error: msg.slice(0, 500) })
      }
      return { ...base, state, note: msg.slice(0, 300) }
    }
  }

  private sendOpts = { populateAppCallResources: true, coverAppCallInnerTransactionFees: true } as const

  private async settle(factory: AppClient, launchId: bigint): Promise<string> {
    const r = await this.o.algorand
      .newGroup()
      .addAppCallMethodCall(await factory.params.call({ method: 'settleWindow', args: [launchId], maxFee: microAlgo(20_000) }))
      .send(this.sendOpts)
    return r.txIds.at(-1)!
  }

  /**
   * Bootstraps the token's Tinyman pool (unless someone already did) and graduates, in one group
   * (contracts/deploy/deploy.ts `graduate` does the same). The caller pays ~0.94 ALGO of pool
   * funding and the fees, and the contract pays 2 ALGO back from the token's liquidity fund.
   */
  private async graduate(factory: AppClient, launchId: bigint, asset: bigint): Promise<string> {
    const { algorand } = this.o
    const tinyman = this.o.tinymanAppId
    const pool = algorand.account.logicsig(poolProgram(tinyman, asset))
    const cost = returned<bigint>(await factory.send.call({ method: 'graduationCost', args: [launchId] }))
    const bootstrapped = await algorand.client.algod
      .accountApplicationInformation(pool.addr, tinyman)
      .do()
      .then(() => true)
      .catch(() => false)
    // too little ALGO: the group would fail with overspend and count as an attempt; deferred instead
    // (skipped, re-armed after rearmSkippedMs), while settles go on
    const needs = graduationNeeds(cost, bootstrapped)
    const has = await this.spendable()
    if (has < needs) {
      this.lowBalanceAlert(has, `a graduation needs ${Number(needs) / 1e6} ALGO, deferred`)
      throw new Skip(`keeper balance too low: ${has} microAlgo spendable, the graduation needs ${needs}`)
    }
    const group = algorand.newGroup()
    if (bootstrapped) {
      group.addAppCallMethodCall(await factory.params.call({ method: 'holderBoxMbr', args: [] }))
    } else {
      group
        .addPayment({ sender: this.o.signer, receiver: pool, amount: microAlgo(POOL_BOOTSTRAP_FUNDING) })
        .addAppCall({
          sender: pool,
          appId: tinyman,
          onComplete: algosdk.OnApplicationComplete.OptInOC,
          args: [new TextEncoder().encode('bootstrap')],
          assetReferences: [asset, 0n],
          rekeyTo: algosdk.getApplicationAddress(tinyman),
          staticFee: microAlgo(0),
        })
    }
    group.addAppCallMethodCall(
      await factory.params.call({
        method: 'graduate',
        args: [algorand.createTransaction.payment({ sender: this.o.signer, receiver: factory.appAddress, amount: microAlgo(cost) }), launchId, pool.addr.toString()],
        staticFee: microAlgo(bootstrapped ? 30_000 : 40_000),
      }),
    )
    const r = await group.send({ populateAppCallResources: true })
    return r.txIds.at(-1)!
  }

  /** The harvest group (a read-only call in front lends its reference slots, as in deploy.ts). */
  private async harvestGroup(factory: AppClient, launchId: bigint, fees: 'static' | 'covered') {
    const fee = fees === 'static' ? { staticFee: microAlgo(20_000) } : { maxFee: microAlgo(20_000) }
    return this.o.algorand
      .newGroup()
      .addAppCallMethodCall(await factory.params.call({ method: 'curveBoxMbr', args: [], ...(fees === 'static' ? { staticFee: microAlgo(1_000) } : { maxFee: microAlgo(2_000) }) }))
      .addAppCallMethodCall(await factory.params.call({ method: 'harvest', args: [launchId], assetReferences: [0n], ...fee }))
  }

  /** Simulates the harvest, and sends it only if the ALGO it pays out is worth the fee. */
  private async harvest(factory: AppClient, launchId: bigint): Promise<string> {
    const sim = await (await this.harvestGroup(factory, launchId, 'static')).simulate({ skipSignatures: true, allowUnnamedResources: true })
    let algo = 0n
    for (const log of sim.confirmations.at(-1)?.logs ?? []) {
      const ev = decodeFactoryLog(log)
      if (ev?.name === 'Harvested') algo = ev.algo
    }
    if (algo < this.harvestMin) throw new Skip(`harvest would pay ${algo} microAlgo, below ${this.harvestMin}`)
    const r = await (await this.harvestGroup(factory, launchId, 'covered')).send(this.sendOpts)
    return r.txIds.at(-1)!
  }

  /**
   * Sweeps every factory's platform fees to the buyback when there is enough, then one buyback step.
   * The buyback pulls fees from the one factory it was set to; a later factory pays the same buyback
   * (its platform address), so its fees come in only by this sweep.
   */
  private async poke(): Promise<string> {
    for (const factory of this.factories.values()) {
      const fees = ((await factory.state.global.getValue('platformFees')) as bigint | undefined) ?? 0n
      if (fees >= this.sweepMin) {
        await this.o.algorand.newGroup().addAppCallMethodCall(await factory.params.call({ method: 'sweepPlatformFees', args: [], maxFee: microAlgo(5_000) })).send(this.sendOpts)
      }
    }
    const r = await this.o.algorand
      .newGroup()
      .addAppCallMethodCall(await this.buyback.params.call({ method: 'spendable', args: [], maxFee: microAlgo(2_000) }))
      .addAppCallMethodCall(await this.buyback.params.call({ method: 'poke', args: [], maxFee: microAlgo(50_000) }))
      .send(this.sendOpts)
    return r.txIds.at(-1)!
  }

  /**
   * One step of the second buyback. It sweeps its own factory's fees itself; the first buyback's
   * poke already sweeps every factory whose fees reached sweepMinAlgo. A price more than 5% off
   * its average is not an error: the poke waits, and the average is restarted once it is an hour old.
   */
  private async pokeV2(b: AppClient): Promise<string> {
    try {
      const r = await this.o.algorand
        .newGroup()
        .addAppCallMethodCall(await b.params.call({ method: 'spendable', args: [], maxFee: microAlgo(2_000) }))
        .addAppCallMethodCall(await b.params.call({ method: 'poke', args: [], assetReferences: [0n], maxFee: microAlgo(100_000) }))
        .send(this.sendOpts)
      return r.txIds.at(-1)!
    } catch (e) {
      if (strayed(e)) throw new Skip(await this.observeV2(b, 'poke'))
      throw e
    }
  }

  /** Simulates the second buyback's harvest, and sends it only if the ALGO it pays out is worth the fee. */
  private async harvestV2(b: AppClient): Promise<string> {
    const group = async (fees: 'static' | 'covered') =>
      this.o.algorand
        .newGroup()
        .addAppCallMethodCall(await b.params.call({ method: 'spendable', args: [], ...(fees === 'static' ? { staticFee: microAlgo(1_000) } : { maxFee: microAlgo(2_000) }) }))
        .addAppCallMethodCall(
          await b.params.call({ method: 'harvest', args: [], assetReferences: [0n], ...(fees === 'static' ? { staticFee: microAlgo(30_000) } : { maxFee: microAlgo(30_000) }) }),
        )
    try {
      const sim = await (await group('static')).simulate({ skipSignatures: true, allowUnnamedResources: true })
      let algo = 0n
      for (const log of sim.confirmations.at(-1)?.logs ?? []) {
        const ev = decodeBuybackV2Log(log)
        if (ev?.name === 'HarvestedV2') algo = ev.algo
      }
      if (algo < this.harvestMin) throw new Skip(`harvest would pay ${algo} microAlgo, below ${this.harvestMin}`)
      const r = await (await group('covered')).send(this.sendOpts)
      return r.txIds.at(-1)!
    } catch (e) {
      if (strayed(e)) throw new Skip(await this.observeV2(b, 'harvest'))
      throw e
    }
  }

  /**
   * The pool's price is more than 5% off the average since the last observation (a real move over
   * a long gap, or someone pushing the price): restarts the average if the contract allows it (the
   * last observation is at least an hour old). Anyone may call observe; it moves no funds.
   */
  private async observeV2(b: AppClient, what: 'poke' | 'harvest'): Promise<string> {
    const why = `${what} waits: the pool's price is more than 5% off its average`
    try {
      const r = await this.o.algorand
        .newGroup()
        .addAppCallMethodCall(await b.params.call({ method: 'observe', args: [], maxFee: microAlgo(2_000) }))
        .send({ populateAppCallResources: true })
      return `${why}; observed (${r.txIds.at(-1)}), the average starts again`
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg.includes('observed recently')) return `${why}; last observation under an hour old`
      throw e
    }
  }
}
