import { type MarketTrade, type QwoopDb, priceDecimal, recordMarketTrade } from '@qwoop/db'
import { PACT_MAINNET, type PactIds, type PactPool, type StateEntry, decodePactSwapped, isPactSwap, pactPoolOf } from '@qwoop/market'
import algosdk from 'algosdk'

/**
 * The Terminal's Pact V2 pass: every swap on a real Pact pool of (ALGO, token), into the same
 * market tables as Tinyman's (market_pools.amm = 'pact'). Its own watermark (indexer_state
 * 'market-pact'), same rules as MarketIndexer: the trades and the watermark go in one transaction,
 * and a round read twice changes nothing.
 *
 * One vault holds every Pact pool's funds and takes part in every swap, so one indexer search
 * (application-id = the vault) finds them all, with the whole tree of each root: the pool call
 * (swap selector, its Swapped log, its reserves in the state delta) may be the root or sit inside
 * an aggregator's call. A pool counts only after its app is checked on chain (pactPoolOf): any app
 * can log what looks like a Swapped event.
 */
export interface PactIndexerOptions {
  db: QwoopDb
  algod: algosdk.Algodv2
  indexer: algosdk.Indexer
  startRound: bigint
  /** Rounds per pass (default 300). */
  maxRounds?: number
  /** Indexer pages of 1000 per range read (default 50); a busier range is split, so spam cannot stall the sync. */
  maxPages?: number
  name?: string
  tipLagRounds?: number
  rescanRounds?: number
  ids?: PactIds
}

/** A node of an indexer transaction tree, as the REST JSON gives it (ints as bigint). */
interface Node {
  id?: string
  sender: string
  note?: string
  'tx-type': string
  'confirmed-round'?: bigint
  'intra-round-offset'?: bigint
  'round-time'?: bigint
  signature?: { sig?: string; multisig?: unknown; logicsig?: { 'pq-sig'?: unknown; pqsig?: unknown } | unknown; pqsig?: unknown; 'pq-sig'?: unknown }
  'application-transaction'?: { 'application-id': bigint; 'application-args'?: string[] }
  logs?: string[]
  'global-state-delta'?: { key: string; value: { action: bigint; uint?: bigint } }[]
  'inner-txns'?: Node[]
}

const b64 = (s: string) => Uint8Array.from(Buffer.from(s, 'base64'))

/** How the root was signed (inner transactions carry none). */
function signerOfNode(n: Node): MarketTrade['signer'] {
  const s = n.signature as Record<string, unknown> | undefined
  if (s === undefined) return null
  const ls = s.logicsig as Record<string, unknown> | undefined
  if (s.pqsig || s['pq-sig'] || ls?.pqsig || ls?.['pq-sig']) return 'pqsig'
  if (ls) return 'lsig'
  if (s.multisig) return 'msig'
  if (s.sig) return 'sig'
  return null
}

/** A swap found in a tree, before its pool is checked. */
export interface PactSwapFound {
  txid: string
  app: bigint
  sender: string
  note: Uint8Array
  assetIn: bigint
  amountIn: bigint
  assetOut: bigint
  amountOut: bigint
  reserveAlgo: bigint | null
  reserveAsset: bigint | null
}

/**
 * Every pool swap in one root's tree, in execution order. A swap inside another call gets the id
 * `<root>/inner/<n>` (n counts the tree's nodes depth first from 1), so two swaps of one group never share a key.
 */
export function pactSwapsIn(root: Node): PactSwapFound[] {
  const out: PactSwapFound[] = []
  let n = 0
  const walk = (t: Node, top: boolean) => {
    const at = n++
    const call = t['application-transaction']
    const args = call?.['application-args']?.map(b64)
    if (call !== undefined && isPactSwap(args)) {
      const ev = (t.logs ?? []).map(b64).map(decodePactSwapped).find((e) => e !== null)
      if (ev) {
        const delta = new Map((t['global-state-delta'] ?? []).map((d) => [Buffer.from(d.key, 'base64').toString(), d.value.uint]))
        out.push({
          txid: top ? root.id! : `${root.id}/inner/${at}`,
          app: call['application-id'],
          sender: t.sender,
          note: t.note ? b64(t.note) : new Uint8Array(),
          ...ev,
          reserveAlgo: delta.get('reserve_a') ?? null,
          reserveAsset: delta.get('reserve_b') ?? null,
        })
      }
    }
    for (const i of t['inner-txns'] ?? []) walk(i, false)
  }
  walk(root, true)
  return out
}

/** A checked swap as a market trade, or null when it is not an ALGO/token trade. */
export function pactTradeOf(s: PactSwapFound, pool: PactPool, at: { round: bigint; offset: number; time: Date; signer: MarketTrade['signer'] }): MarketTrade | null {
  const buy = s.assetIn === 0n && s.assetOut === pool.asset
  const sell = s.assetOut === 0n && s.assetIn === pool.asset
  if (!buy && !sell) return null
  const algo = buy ? s.amountIn : s.amountOut
  const tokens = buy ? s.amountOut : s.amountIn
  if (algo <= 0n || tokens <= 0n) return null
  const reserves = s.reserveAlgo !== null && s.reserveAsset !== null && s.reserveAlgo > 0n && s.reserveAsset > 0n
  return {
    txid: s.txid,
    event_index: 0,
    pool: algosdk.getApplicationAddress(s.app).toString(),
    app_id: s.app,
    amm: 'pact',
    asset_id: pool.asset,
    round: at.round,
    intra_round_offset: at.offset,
    trader: s.sender,
    side: buy ? 'buy' : 'sell',
    algo_micro: algo,
    tokens,
    price_after: reserves ? priceDecimal(s.reserveAlgo!, s.reserveAsset!) : priceDecimal(algo, tokens),
    reserve_asset: reserves ? s.reserveAsset : null,
    reserve_algo: reserves ? s.reserveAlgo : null,
    via: new TextDecoder().decode(s.note.subarray(0, 6)) === 'qwoop/' ? 'qwoop' : 'extern',
    signer: at.signer,
    block_time: at.time,
  }
}

export class PactIndexer {
  readonly name: string
  private readonly ids: PactIds
  /** Pool app -> the pool as checked (null: not one the Terminal trades on). A pool's checks never change. */
  private readonly pools = new Map<bigint, PactPool | null>()
  /** Rounds per pass right now: halved when a range is too busy to read in the page cap, doubled back after each pass that fits. */
  private window: bigint | undefined

  constructor(private readonly o: PactIndexerOptions) {
    this.name = o.name ?? 'market-pact'
    this.ids = o.ids ?? PACT_MAINNET
  }

  async watermark(): Promise<bigint> {
    const row = await this.o.db.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).executeTakeFirst()
    return row?.last_round ?? this.o.startRound - 1n
  }

  /** The pool behind an app, checked on chain once. A failed read is retried on the next pass. */
  async poolOf(app: bigint): Promise<PactPool | null> {
    if (this.pools.has(app)) return this.pools.get(app)!
    let pool: PactPool | null = null
    try {
      const p = (await this.o.algod.getApplicationByID(app).do()).params
      const state: StateEntry[] = (p?.globalState ?? []).map((kv) => ({ key: Buffer.from(kv.key).toString(), ...(kv.value.type === 2 ? { uint: BigInt(kv.value.uint) } : { bytes: kv.value.bytes }) }))
      const r = p === undefined ? null : pactPoolOf(app, p.creator.toString(), state, this.ids)
      pool = r !== null && 'pool' in r ? r.pool : null
    } catch (e) {
      // a deleted app is not a pool; anything else is read again on the next pass
      if ((e as { status?: number }).status !== 404 && !/404|not found|does not exist/i.test((e as Error).message)) throw e
    }
    if (this.pools.size > 5_000) this.pools.clear()
    this.pools.set(app, pool)
    return pool
  }

  /** Every root that touched the vault in [from, to], all pages; null when the range holds more than the page cap. */
  private roots(from: bigint, to: bigint): Promise<Node[] | null> {
    return scanVault(this.o.indexer, this.ids.vault, from, to, this.o.maxPages ?? 50)
  }

  async syncOnce(): Promise<{ from: bigint; to: bigint; trades: number }> {
    const watermark = await this.watermark()
    const h = await this.o.indexer.makeHealthCheck().do()
    const tip = BigInt(h.round) - BigInt(this.o.tipLagRounds ?? 0)
    if (tip <= watermark) return { from: watermark, to: watermark, trades: 0 }
    const floor = this.o.startRound - 1n
    const rescan = BigInt(Math.max(0, this.o.rescanRounds ?? 8))
    const max = BigInt(this.o.maxRounds ?? 300)
    let win = this.window ?? max
    let from = watermark - rescan > floor ? watermark - rescan + 1n : floor + 1n
    let to = tip - from + 1n > win ? from + win - 1n : tip
    let roots = await this.roots(from, to)
    while (roots === null) {
      // too many transactions for one read: drop the rescan, then halve the range down to one round
      // (one round always fits: a block holds far fewer than maxPages * 1000 transactions)
      const fresh = watermark + 1n > floor + 1n ? watermark + 1n : floor + 1n
      if (from < fresh) from = fresh
      else if (to > from) win = (to - from + 1n) / 2n
      else throw new Error(`pact: round ${from} holds more than the page cap`)
      to = tip - from + 1n > win ? from + win - 1n : tip
      roots = await this.roots(from, to)
    }
    this.window = win * 2n < max ? win * 2n : undefined
    const trades: MarketTrade[] = []
    for (const root of roots) {
      const at = {
        round: root['confirmed-round'] ?? 0n,
        offset: Number(root['intra-round-offset'] ?? 0n),
        time: new Date(Number(root['round-time'] ?? 0n) * 1000),
        signer: signerOfNode(root),
      }
      for (const s of pactSwapsIn(root)) {
        const pool = await this.poolOf(s.app)
        if (pool === null) continue
        const t = pactTradeOf(s, pool, at)
        if (t !== null) trades.push(t)
      }
    }
    trades.sort((a, b) => (a.round !== b.round ? (a.round < b.round ? -1 : 1) : a.intra_round_offset - b.intra_round_offset))
    let added = 0
    await this.o.db.transaction().execute(async (trx) => {
      const current = await trx.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).forUpdate().executeTakeFirst()
      if ((current?.last_round ?? floor) !== watermark) throw new Error('pact watermark moved during the sync: another indexer is running')
      for (const t of trades) if (await recordMarketTrade(trx, t)) added++
      const last = to > watermark ? to : watermark
      await trx
        .insertInto('indexer_state')
        .values({ name: this.name, last_round: last, updated_at: new Date(), heartbeat_at: new Date() })
        .onConflict((oc) => oc.column('name').doUpdateSet({ last_round: last, updated_at: new Date(), heartbeat_at: new Date() }))
        .execute()
    })
    return { from, to, trades: added }
  }
}

interface VaultSearch {
  searchForTransactions(): {
    applicationID(id: bigint | number): { minRound(r: bigint): { maxRound(r: bigint): { limit(n: number): VaultQuery } } }
  }
}
interface VaultQuery {
  nextToken(t: string): VaultQuery
  doRaw(): Promise<Uint8Array>
}

/** Every root that touched `vault` in [from, to], or null when it takes more than `maxPages` pages of 1000. */
export async function scanVault(indexer: VaultSearch, vault: bigint, from: bigint, to: bigint, maxPages: number): Promise<Node[] | null> {
  const out: Node[] = []
  let next: string | undefined
  for (let page = 0; page < maxPages; page++) {
    let q = indexer.searchForTransactions().applicationID(vault).minRound(from).maxRound(to).limit(1000)
    if (next !== undefined) q = q.nextToken(next)
    const raw = await q.doRaw()
    const body = algosdk.parseJSON(new TextDecoder().decode(raw), { intDecoding: algosdk.IntDecoding.BIGINT }) as { transactions?: Node[]; 'next-token'?: string }
    const txns = body.transactions ?? []
    out.push(...txns)
    if (txns.length < 1000 || body['next-token'] === undefined) return out
    next = body['next-token']
  }
  return null
}
