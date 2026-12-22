import type { QwoopDb } from '@qwoop/db'
import type algosdk from 'algosdk'
import { sql } from 'kysely'
import { PAGE, scanPages } from './scan.js'

/**
 * What was done with an asset's freeze and clawback (migrations/0040_asset_uses). For each listed asset
 * that has, or ever had, one of the two addresses, every freeze and clawback on the chain is read, inner
 * transactions included, and kept as totals, the last state of each wallet touched, and the latest uses.
 *
 * The reads are per asset and incremental: read_to is the round applied so far, moved in the transaction
 * that adds what came before it, so a use is counted once. The addresses that could claw back come from
 * AssetWatch, so nothing is read past the round it has reached.
 */

/** The parts of an indexer transaction read here (algosdk's model has them all). */
export interface UseTxn {
  id?: string | undefined
  sender: string
  confirmedRound?: bigint | undefined
  roundTime?: number | undefined
  intraRoundOffset?: number | undefined
  assetFreezeTransaction?: { address: string; assetId: bigint | number; newFreezeStatus: boolean } | undefined
  /** `sender` is only there for a clawback: the wallet the tokens were taken from. */
  assetTransferTransaction?: { assetId: bigint | number; amount: bigint | number; receiver: string; sender?: string | undefined } | undefined
  innerTxns?: readonly UseTxn[] | undefined
}

export interface AssetUse {
  round: bigint
  intra: number
  step: number
  kind: 'freeze' | 'unfreeze' | 'clawback'
  wallet: string
  receiver: string | null
  amount: string | null
  contract: boolean
  sender: string
  txid: string
  block_time: Date
}

const ZERO = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'

/** Every use of this asset's freeze or clawback in a transaction and its inner ones, in execution order. */
export function usesIn(root: UseTxn, assetId: bigint): AssetUse[] {
  const out: AssetUse[] = []
  if (root.id === undefined || root.confirmedRound === undefined) return out
  let step = 0
  const walk = (t: UseTxn, contract: boolean) => {
    const base = { round: BigInt(root.confirmedRound!), intra: root.intraRoundOffset ?? 0, step: step++, contract, sender: t.sender, txid: root.id!, block_time: new Date(Number(root.roundTime ?? 0) * 1000) }
    const f = t.assetFreezeTransaction
    const x = t.assetTransferTransaction
    if (f !== undefined && BigInt(f.assetId) === assetId && f.address) out.push({ ...base, kind: f.newFreezeStatus ? 'freeze' : 'unfreeze', wallet: f.address, receiver: null, amount: null })
    else if (x !== undefined && BigInt(x.assetId) === assetId && x.sender && x.sender !== ZERO && BigInt(x.amount) > 0n) out.push({ ...base, kind: 'clawback', wallet: x.sender, receiver: x.receiver, amount: BigInt(x.amount).toString() })
    for (const i of t.innerTxns ?? []) walk(i, true)
  }
  walk(root, false)
  return out
}

/** An asset's uses are read again after this long. */
export const USE_REFRESH_MS = 6 * 3_600_000
/** The latest uses kept per asset. */
export const USE_LOG = 50
/** Pages one search may take before the span of rounds is cut: an asset that freezes on each trade has thousands of uses a week. */
const PAGES = 10

const inOrder = (a: AssetUse, b: AssetUse) => (a.round !== b.round ? (a.round < b.round ? -1 : 1) : a.intra !== b.intra ? a.intra - b.intra : a.step - b.step)

export interface AssetUsesOptions {
  db: QwoopDb
  indexer: algosdk.Indexer
  /** The indexer_state row of the AssetWatch that knows the addresses. */
  watchName?: string
  pages?: number
}

export class AssetUses {
  /** Rounds to ask for at once, for an asset whose uses did not fit (in memory: found again after a restart). */
  private readonly span = new Map<bigint, bigint>()
  constructor(private readonly o: AssetUsesOptions) {}

  /** The asset to read next: never read, then still catching up, then the one read longest ago. */
  private async due(now: Date) {
    const r = await sql<{ asset_id: string; clawback: string | null; read_to: string | null }>`
      select a.asset_id::text, a.clawback, u.read_to::text
      from qwoop.market_assets a
      left join qwoop.market_asset_use u on u.asset_id = a.asset_id
      left join lateral (
        select max(c.round) as gone from qwoop.market_asset_changes c where c.asset_id = a.asset_id and c.field in ('freeze', 'clawback', 'destroyed')
      ) h on true
      where a.history_at is not null
        and (a.freeze is not null or a.clawback is not null or h.gone is not null)
        and (u.asset_id is null or not u.complete or u.read_at < ${new Date(now.getTime() - USE_REFRESH_MS)})
        -- both addresses gone: read once more up to the round that dropped them, then never again
        and (u.asset_id is null or not u.complete or (not a.deleted and (a.freeze is not null or a.clawback is not null)) or u.read_to < h.gone)
      order by (u.asset_id is null) desc, u.complete, u.read_at, a.asset_id desc
      limit 1`.execute(this.o.db)
    return r.rows[0]
  }

  private async search(from: bigint, to: bigint, assetId: bigint, clawback?: string) {
    return scanPages<UseTxn>(async (next) => {
      let q = this.o.indexer.lookupAssetTransactions(assetId).txType(clawback === undefined ? 'afrz' : 'axfer').minRound(from).maxRound(to).limit(PAGE)
      if (clawback !== undefined) q = q.address(clawback).addressRole('sender')
      if (next !== undefined) q = q.nextToken(next)
      const p = await q.do()
      return { items: p.transactions as unknown as UseTxn[], currentRound: BigInt(p.currentRound), nextToken: p.nextToken }
    }, this.o.pages ?? PAGES)
  }

  /** One asset's next stretch of rounds. Returns the asset and the uses added, or null when none is due. */
  async pass(now = new Date()): Promise<{ assetId: bigint; added: number; complete: boolean } | null> {
    const { db } = this.o
    // the round up to which who-could-claw-back is known
    const mark = (await db.selectFrom('indexer_state').select('last_round').where('name', '=', this.o.watchName ?? 'asset-watch').executeTakeFirst())?.last_round
    if (mark === undefined) return null
    const a = await this.due(now)
    if (a === undefined) return null
    const id = BigInt(a.asset_id)
    const readTo = BigInt(a.read_to ?? 0)
    const moved = await db.selectFrom('market_asset_changes').select(['old', 'new']).where('asset_id', '=', id).where('field', '=', 'clawback').execute()
    // a destroyed asset keeps the address it had last in market_assets
    const clawers = [...new Set([a.clawback, ...moved.flatMap((m) => [m.old, m.new])].filter((x): x is string => x !== null))]

    const span = this.span.get(id)
    let to = span !== undefined && readTo + span < mark ? readTo + span : mark
    const uses = new Map<string, AssetUse>()
    if (to > readTo) {
      for (const who of [undefined, ...clawers]) {
        const asked = to - readTo
        const s = await this.search(readTo + 1n, to, id, who).catch((e: unknown) => {
          // the indexer gives up on a search over too many rounds (a statement timeout): ask for fewer next time
          this.span.set(id, asked / 4n > 0n ? asked / 4n : 1n)
          throw e
        })
        if (!s.complete) {
          // too many for one pass: a quarter of the rounds next time (nothing is kept from this one)
          if (asked <= 1n) throw new Error(`asset ${id}: one round has more uses than ${this.o.pages ?? PAGES} pages`)
          this.span.set(id, asked / 4n > 0n ? asked / 4n : 1n)
          return { assetId: id, added: 0, complete: false }
        }
        // never past a round the node behind any page had not read yet
        if (s.upTo !== null && s.upTo < to) to = s.upTo
        // the same outer transaction can answer two searches: each use once
        for (const t of s.items) for (const u of usesIn(t, id)) uses.set(`${u.round}:${u.intra}:${u.step}`, u)
      }
      if (span !== undefined) this.span.set(id, span * 2n)
    }
    if (to < readTo) to = readTo
    const list = [...uses.values()].filter((u) => u.round <= to).sort(inOrder)
    const complete = to >= mark
    const added = await db.transaction().execute(async (trx) => {
      await trx.insertInto('market_asset_use').values({ asset_id: id, read_to: 0n, read_at: now, complete: false, first_at: null, last_at: null }).onConflict((oc) => oc.doNothing()).execute()
      const held = await trx.selectFrom('market_asset_use').select('read_to').where('asset_id', '=', id).forUpdate().executeTakeFirstOrThrow()
      if (held.read_to !== readTo) throw new Error('asset uses moved during the pass: another indexer is running')
      await this.write(trx, id, list)
      await trx.updateTable('market_asset_use').set({ read_to: to, read_at: now, complete }).where('asset_id', '=', id).execute()
      return list.length
    })
    if (complete) this.span.delete(id)
    return { assetId: id, added, complete }
  }

  private async write(trx: QwoopDb, id: bigint, list: readonly AssetUse[]): Promise<void> {
    if (list.length === 0) return
    const n = (kind: AssetUse['kind'], contract = false) => list.filter((u) => u.kind === kind && (!contract || u.contract)).length
    const clawed = list.reduce((s, u) => s + BigInt(u.amount ?? 0), 0n)
    await sql`
      update qwoop.market_asset_use set
        freezes = freezes + ${n('freeze')}, freezes_contract = freezes_contract + ${n('freeze', true)},
        unfreezes = unfreezes + ${n('unfreeze')}, unfreezes_contract = unfreezes_contract + ${n('unfreeze', true)},
        clawbacks = clawbacks + ${n('clawback')}, clawbacks_contract = clawbacks_contract + ${n('clawback', true)},
        clawed_back = clawed_back + ${clawed.toString()}::numeric,
        first_at = coalesce(first_at, ${list[0]!.block_time}), last_at = ${list[list.length - 1]!.block_time}
      where asset_id = ${id}`.execute(trx)
    const wallets = new Map<string, { frozen: boolean; ever_frozen: boolean; round: bigint }>()
    for (const u of list) {
      if (u.kind === 'clawback') continue
      const frozen = u.kind === 'freeze'
      wallets.set(u.wallet, { frozen, ever_frozen: frozen || (wallets.get(u.wallet)?.ever_frozen ?? false), round: u.round })
    }
    const rows = [...wallets].map(([wallet, w]) => ({ asset_id: id, wallet, ...w }))
    for (let i = 0; i < rows.length; i += 500) {
      await trx.insertInto('market_asset_wallets').values(rows.slice(i, i + 500))
        .onConflict((oc) => oc.columns(['asset_id', 'wallet']).doUpdateSet((eb) => ({
          frozen: eb.ref('excluded.frozen'),
          ever_frozen: sql<boolean>`market_asset_wallets.ever_frozen or excluded.ever_frozen`,
          round: eb.ref('excluded.round'),
        }))).execute()
    }
    await trx.insertInto('market_asset_use_log').values(list.slice(-USE_LOG).map((u) => ({ asset_id: id, ...u }))).execute()
    await sql`
      delete from qwoop.market_asset_use_log l using (
        select round, intra, step from qwoop.market_asset_use_log where asset_id = ${id} order by round desc, intra desc, step desc offset ${USE_LOG}
      ) x where l.asset_id = ${id} and (l.round, l.intra, l.step) = (x.round, x.intra, x.step)`.execute(trx)
  }
}
