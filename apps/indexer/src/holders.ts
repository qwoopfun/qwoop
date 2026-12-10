import type { HolderKind, QwoopDb } from '@qwoop/db'
import algosdk from 'algosdk'
import { sql } from 'kysely'

export interface HolderSyncOptions {
  db: QwoopDb
  algod: algosdk.Algodv2
  indexer: algosdk.Indexer
  /** Every factory served: their accounts (and their BurnVaults) are never counted as wallets. */
  factoryAppIds: readonly bigint[]
  buybackAppId: bigint
  /** The second buyback: an app, not a wallet (it holds $QWOOP only inside a poke, and its LP for good). */
  buybackV2AppId?: bigint
  /** QwoopLocker, when set: its account holds other people's locked tokens, never counted as a wallet (locks are in qwoop.locks). */
  lockerAppId?: bigint
  /** A token with activity is re-read at most this often (default 30 s). */
  minIntervalMs?: number
  /** Every graduated token is re-read at least this often, for transfers no trade announced (default 1 h). */
  maxAgeMs?: number
  /** Tokens re-read per pass, so one pass stays short (default 10). */
  perPass?: number
  /**
   * Wraps each snapshot, from the balance read to the write (main.ts: the lock the launchpad's
   * batch writes take). A trade applied between the read and the write would set holders_dirty
   * only for the write to clear it, leaving the snapshot without that trade for up to maxAge.
   * Default: none (one loop does both, one after the other).
   */
  lock?: <T>(fn: () => Promise<T>) => Promise<T>
}

const PAGE = 1_000
const CHUNK = 500

/**
 * After graduation a token moves by plain ASA transfers too, so the wallet balances of a graduated
 * launch come from the Algorand indexer's own balance list (a snapshot), not from adding up trades.
 * A snapshot is taken soon after activity (the applier sets launches.holders_dirty on pool trades,
 * claims, harvests and the graduation itself) and at least once per maxAge. It replaces every
 * wallet balance of the launch in one transaction; the in-app balances (unclaimed tokens) and the
 * creator's locked tokens are the contract's and are left as they are.
 * Cost: one indexer request per 1,000 holders of a token, per snapshot.
 */
export class HolderSync {
  private readonly minInterval: number
  private readonly maxAge: number
  private readonly perPass: number
  private systemAccounts: Map<string, HolderKind> | undefined

  constructor(private readonly o: HolderSyncOptions) {
    this.minInterval = o.minIntervalMs ?? 30_000
    this.maxAge = o.maxAgeMs ?? 3_600_000
    this.perPass = o.perPass ?? 10
  }

  /** The factories, the buyback and the BurnVaults (read from each factory's global state once). */
  private async system(): Promise<Map<string, HolderKind>> {
    if (this.systemAccounts !== undefined) return this.systemAccounts
    const m = new Map<string, HolderKind>()
    m.set(algosdk.getApplicationAddress(this.o.buybackAppId).toString(), 'app')
    if (this.o.buybackV2AppId !== undefined) m.set(algosdk.getApplicationAddress(this.o.buybackV2AppId).toString(), 'app')
    if (this.o.lockerAppId !== undefined) m.set(algosdk.getApplicationAddress(this.o.lockerAppId).toString(), 'app')
    for (const factory of this.o.factoryAppIds) {
      m.set(algosdk.getApplicationAddress(factory).toString(), 'app')
      const app = await this.o.algod.getApplicationByID(factory).do()
      for (const kv of app.params?.globalState ?? []) {
        // the factory keeps the BurnVault's app id under key 'v' (QwoopFactory.arc56.json)
        if (new TextDecoder().decode(kv.key) === 'v') {
          if (kv.value.uint > 0n) m.set(algosdk.getApplicationAddress(kv.value.uint).toString(), 'burn')
        }
      }
    }
    this.systemAccounts = m
    return m
  }

  /** The launches whose snapshot is due now, oldest first. */
  async due(now: Date = new Date()): Promise<{ factory_app_id: bigint; launch_id: bigint; asset_id: bigint; pool_address: string | null }[]> {
    const soon = new Date(now.getTime() - this.minInterval)
    const stale = new Date(now.getTime() - this.maxAge)
    return this.o.db
      .selectFrom('launches')
      .select(['factory_app_id', 'launch_id', 'asset_id', 'pool_address'])
      .where('status', '=', 'graduated')
      .where((eb) =>
        eb.or([
          eb('holders_at', 'is', null),
          eb('holders_at', '<', stale),
          eb.and([eb('holders_dirty', '=', true), eb('holders_at', '<', soon)]),
        ]),
      )
      .orderBy(sql`holders_at nulls first`)
      .limit(this.perPass)
      .execute()
  }

  /** Takes the snapshots that are due. Returns how many launches were re-read. */
  async pass(now: Date = new Date()): Promise<number> {
    const launches = await this.due(now)
    for (const l of launches) await this.snapshot({ factory: l.factory_app_id, launchId: l.launch_id }, l.asset_id, l.pool_address)
    return launches.length
  }

  async snapshot(k: { factory: bigint; launchId: bigint }, asset: bigint, pool: string | null): Promise<void> {
    const system = await this.system()
    const take = () => this.take(k, asset, pool, system)
    await (this.o.lock !== undefined ? this.o.lock(take) : take())
  }

  private async take(k: { factory: bigint; launchId: bigint }, asset: bigint, pool: string | null, system: Map<string, HolderKind>): Promise<void> {
    const balances: { address: string; amount: bigint }[] = []
    let round = 0n
    let next: string | undefined
    do {
      let q = this.o.indexer.lookupAssetBalances(asset).currencyGreaterThan(0).limit(PAGE)
      if (next !== undefined) q = q.nextToken(next)
      const r = await q.do()
      if (round === 0n) round = BigInt(r.currentRound)
      for (const b of r.balances) balances.push({ address: b.address.toString(), amount: b.amount })
      next = r.nextToken !== undefined && r.nextToken !== '' && r.balances.length === PAGE ? r.nextToken : undefined
    } while (next !== undefined)

    const kindOf = (a: string): HolderKind => (a === pool ? 'pool' : (system.get(a) ?? 'wallet'))
    await this.o.db.transaction().execute(async (trx) => {
      for (let i = 0; i < balances.length; i += CHUNK) {
        const rows = balances.slice(i, i + CHUNK).map((b) => ({
          factory_app_id: k.factory, launch_id: k.launchId, address: b.address, balance_asa: b.amount, kind: kindOf(b.address), first_round: round, last_round: round,
        }))
        await trx
          .insertInto('holders')
          .values(rows)
          .onConflict((oc) => oc.columns(['factory_app_id', 'launch_id', 'address']).doUpdateSet((eb) => ({ balance_asa: eb.ref('excluded.balance_asa'), kind: eb.ref('excluded.kind'), last_round: round })))
          .execute()
      }
      // whoever is not in the list holds no tokens in the wallet any more
      const present = balances.map((b) => b.address)
      await trx
        .updateTable('holders')
        .set({ balance_asa: 0n, last_round: round })
        .where('factory_app_id', '=', k.factory)
        .where('launch_id', '=', k.launchId)
        .where('balance_asa', '>', 0n)
        .where(sql<boolean>`address <> all(${present}::text[])`)
        .execute()
      await trx.updateTable('launches').set({ holders_dirty: false, holders_round: round, holders_at: new Date() }).where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId).execute()
    })
  }
}
