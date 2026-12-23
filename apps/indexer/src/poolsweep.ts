import { type PoolRead, type QwoopDb, recordPoolReads } from '@qwoop/db'
import { PACT_MAINNET, type PactIds, type StateEntry, decodeTinymanPoolState, pactPoolOf, poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import { scanPages } from './scan.js'

/**
 * Every pool's own state, read from the chain a few times a day: what gives a price to a token nobody
 * has traded since the Terminal started reading (5 Dec 2026), and what corrects the reserves of a listed
 * pool after liquidity was added or taken out without a swap.
 *
 * No list from anyone: a Tinyman v2 pool is an account opted in to the Tinyman app, a Pact V2 pool an app
 * the Pact factory created, and the indexer returns both with their state, a page at a time. So a read
 * costs a few searches, not one request per pool, and a new pool is found without anyone naming it.
 *
 * The reserves come from the contract's state only, never from the pool's balance (which also holds the
 * minimum balance, fees not collected yet and whatever anyone sends it).
 */
export interface PoolSweepOptions {
  db: QwoopDb
  indexer: algosdk.Indexer
  tinyman: bigint
  /** Pact V2's ids, or null to leave Pact out (any network but mainnet). Default: mainnet's. */
  pact?: PactIds | null
  /** Accounts or apps per page (default 500). */
  page?: number
  /** The wait between two pages (default 1 s), so a read never takes the whole of a node's rate. */
  pauseMs?: number
  /** The indexer_state row that says when the last full read ended (default 'pool-sweep'). */
  name?: string
}

/** An account far past this many pages is not what we think it is: the read stops instead of paging forever. */
const MAX_PAGES = 200

type KeyValue = NonNullable<algosdk.indexerModels.ApplicationLocalState['keyValue']>[number]
const keyOf = (k: string | Uint8Array): string => (typeof k === 'string' ? Buffer.from(k, 'base64') : Buffer.from(k)).toString('latin1')

/**
 * The (token, ALGO) pool an account opted in to Tinyman is, or null: an ASA/ASA pool, an account that is
 * not a pool, or one whose address is not the pool address of the pair its state names.
 */
export function tinymanPoolRead(address: string, keyValue: readonly KeyValue[] | undefined, tinyman: bigint, round: bigint): PoolRead | null {
  if (keyValue === undefined) return null
  const ids = new Map(keyValue.map((kv) => [keyOf(kv.key), BigInt(kv.value.uint ?? 0)]))
  const asset = ids.get('asset_1_id')
  // the larger id first: ALGO (0) is always asset 2
  if (asset === undefined || asset <= 0n || ids.get('asset_2_id') !== 0n) return null
  const s = decodeTinymanPoolState(keyValue)
  if (s.reserveAsset === undefined || s.reserveAlgo === undefined) return null
  if (new algosdk.LogicSigAccount(poolProgram(tinyman, asset)).address().toString() !== address) return null
  return { pool: address, app_id: tinyman, amm: 'tinyman', asset_id: asset, reserve_asset: s.reserveAsset, reserve_algo: s.reserveAlgo, round }
}

/** The Pact pool an app is, or null when it is not one the Terminal trades on (pactPoolOf). */
export function pactPoolRead(app: algosdk.indexerModels.Application, round: bigint, ids: PactIds): PoolRead | null {
  if (app.deleted || app.params.creator === undefined) return null
  const state: StateEntry[] = (app.params.globalState ?? []).map((kv) => ({ key: keyOf(kv.key), ...(kv.value.type === 2 ? { uint: BigInt(kv.value.uint) } : {}) }))
  const r = pactPoolOf(app.id, app.params.creator.toString(), state, ids)
  if ('reason' in r) return null
  return { pool: algosdk.getApplicationAddress(app.id).toString(), app_id: app.id, amm: 'pact', asset_id: r.pool.asset, reserve_asset: r.pool.reserveAsset, reserve_algo: r.pool.reserveAlgo, round }
}

export interface SweepResult {
  /** Pools read: every one with ALGO on one side, funded or not. */
  pools: number
  /** Pools listed for the first time. */
  added: number
  requests: number
}

export class PoolSweep {
  readonly name: string
  constructor(private readonly o: PoolSweepOptions) {
    this.name = o.name ?? 'pool-sweep'
  }

  /** When the last full read ended (null: never). */
  async lastAt(): Promise<Date | null> {
    const row = await this.o.db.selectFrom('indexer_state').select('updated_at').where('name', '=', this.name).executeTakeFirst()
    return row?.updated_at ?? null
  }

  private async pages<T>(fetch: (next: string | undefined) => Promise<{ items: readonly T[]; round: bigint; next: string | undefined }>): Promise<{ items: { item: T; round: bigint }[]; requests: number }> {
    const pause = this.o.pauseMs ?? 1_000
    const s = await scanPages<{ item: T; round: bigint }>(async (next) => {
      if (next !== undefined && pause > 0) await new Promise((r) => setTimeout(r, pause))
      const p = await fetch(next)
      // each page with its own round: the node behind it had the state as of then
      return { items: p.items.map((item) => ({ item, round: p.round })), currentRound: p.round, nextToken: p.next }
    }, MAX_PAGES)
    if (!s.complete) throw new Error(`more than ${MAX_PAGES} pages`)
    return s
  }

  /** One full read: every pool, then the rows. A search that fails leaves everything as it was. */
  async run(now = new Date()): Promise<SweepResult> {
    const { indexer, tinyman } = this.o
    const limit = this.o.page ?? 500
    const reads: PoolRead[] = []
    const accounts = await this.pages(async (next) => {
      let q = indexer.searchAccounts().applicationID(tinyman).exclude('assets,created-assets,created-apps').limit(limit)
      if (next !== undefined) q = q.nextToken(next)
      const r = await q.do()
      return { items: r.accounts, round: r.currentRound, next: r.nextToken }
    })
    for (const { item: a, round } of accounts.items) {
      const ls = a.appsLocalState?.find((l) => l.id === tinyman && !l.deleted)
      const p = ls === undefined ? null : tinymanPoolRead(a.address.toString(), ls.keyValue, tinyman, round)
      if (p !== null) reads.push(p)
    }
    let requests = accounts.requests
    const ids = this.o.pact === undefined ? PACT_MAINNET : this.o.pact
    if (ids !== null) {
      const apps = await this.pages(async (next) => {
        let q = indexer.lookupAccountCreatedApplications(ids.factoryAddress).limit(limit)
        if (next !== undefined) q = q.nextToken(next)
        const r = await q.do()
        return { items: r.applications, round: r.currentRound, next: r.nextToken }
      })
      requests += apps.requests
      for (const { item, round } of apps.items) {
        const p = pactPoolRead(item, round, ids)
        if (p !== null) reads.push(p)
      }
    }
    // no pool at all is a node without its index, not a chain without pools
    if (reads.length === 0) throw new Error('the search returned no pool')
    const top = reads.reduce((m, r) => (r.round > m ? r.round : m), 0n)
    const added = await this.o.db.transaction().execute(async (trx) => {
      const before = await trx.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).forUpdate().executeTakeFirst()
      const n = await recordPoolReads(trx, reads, { first: before === undefined, at: now })
      await trx
        .insertInto('indexer_state')
        .values({ name: this.name, last_round: top, updated_at: now, heartbeat_at: now })
        .onConflict((oc) => oc.column('name').doUpdateSet({ last_round: top, updated_at: now, heartbeat_at: now }))
        .execute()
      return n
    })
    return { pools: reads.length, added, requests }
  }
}
