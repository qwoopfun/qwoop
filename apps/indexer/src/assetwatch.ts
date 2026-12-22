import type { QwoopDb } from '@qwoop/db'
import type algosdk from 'algosdk'
import { PAGE, type Scan, scanPages } from './scan.js'

/**
 * Who controls each ASA the Terminal lists, kept as the chain has it (migrations/0039_asset_changes):
 * every asset configuration on the chain is read in round order, the ones that touch a listed asset
 * update market_assets and leave one row per address changed, with the transaction that did it.
 *
 * What the protocol does with a configuration of an existing asset, followed here to the letter:
 *  - no parameters at all destroys the asset;
 *  - otherwise the four addresses are replaced by the ones given, none when left out;
 *  - an address that is already none stays none, whatever the transaction says.
 *
 * Two readers, one hand-over: backfill() reads an asset's history up to the round pass() has reached
 * and marks it (history_at); pass() applies what comes after, to marked assets only. So every change is
 * applied once, on the state it really followed.
 */

const ROLES = ['manager', 'reserve', 'freeze', 'clawback'] as const
type Role = (typeof ROLES)[number]
export type Roles = Record<Role, string | null>

/** The parts of an indexer transaction read here (algosdk's model has them all). */
export interface ConfigTxn {
  id?: string | undefined
  sender: string
  confirmedRound?: bigint | undefined
  roundTime?: number | undefined
  intraRoundOffset?: number | undefined
  createdAssetIndex?: bigint | undefined
  assetConfigTransaction?: { assetId?: bigint | number | undefined; params?: Partial<Record<Role, string>> & { total?: bigint | number; name?: string; unitName?: string; url?: string; decimals?: bigint | number; defaultFrozen?: boolean } } | undefined
  innerTxns?: readonly ConfigTxn[] | undefined
}

export interface AssetChange {
  asset_id: bigint
  round: bigint
  intra: number
  step: number
  field: Role | 'destroyed'
  old: string | null
  new: string | null
  txid: string
  sender: string
  block_time: Date
}

const NONE: Roles = { manager: null, reserve: null, freeze: null, clawback: null }
const ZERO = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
const addr = (v: unknown): string | null => (typeof v === 'string' && v !== '' && v !== ZERO ? v : null)
const rolesOf = (p: Partial<Record<Role, string>>): Roles => ({ manager: addr(p.manager), reserve: addr(p.reserve), freeze: addr(p.freeze), clawback: addr(p.clawback) })

interface Step {
  assetId: bigint
  kind: 'create' | 'config' | 'destroy'
  roles: Roles
  round: bigint
  intra: number
  step: number
  txid: string
  sender: string
  time: Date
}

/** Every asset configuration in a transaction and its inner ones, in execution order. */
export function configSteps(root: ConfigTxn): Step[] {
  const out: Step[] = []
  let step = 0
  const walk = (t: ConfigTxn) => {
    const at = step++
    const c = t.assetConfigTransaction
    if (c !== undefined && root.confirmedRound !== undefined && root.id !== undefined) {
      const id = BigInt(c.assetId ?? 0)
      const p = c.params
      // the protocol's rule: a configuration whose parameters are all empty is a destroy
      const empty = p === undefined || (ROLES.every((r) => addr(p[r]) === null) && !Number(p.total ?? 0) && !p.name && !p.unitName && !p.url && !Number(p.decimals ?? 0) && !p.defaultFrozen)
      const created = t.createdAssetIndex === undefined ? 0n : BigInt(t.createdAssetIndex)
      const base = { round: BigInt(root.confirmedRound), intra: root.intraRoundOffset ?? 0, step: at, txid: root.id, sender: t.sender, time: new Date(Number(root.roundTime ?? 0) * 1000) }
      if (id === 0n && created > 0n) out.push({ ...base, assetId: created, kind: 'create', roles: rolesOf(p ?? {}) })
      else if (id > 0n) out.push({ ...base, assetId: id, kind: empty ? 'destroy' : 'config', roles: empty ? NONE : rolesOf(p!) })
    }
    for (const i of t.innerTxns ?? []) walk(i)
  }
  walk(root)
  return out
}

/** The addresses after `s`, and one change per address that moved. */
export function applyStep(prev: Roles, s: Step): { roles: Roles; destroyed: boolean; changes: AssetChange[] } {
  const row = { asset_id: s.assetId, round: s.round, intra: s.intra, step: s.step, txid: s.txid, sender: s.sender, block_time: s.time }
  if (s.kind === 'create') return { roles: s.roles, destroyed: false, changes: [] }
  if (s.kind === 'destroy') return { roles: NONE, destroyed: true, changes: [{ ...row, field: 'destroyed', old: null, new: null }] }
  const roles = { ...prev }
  const changes: AssetChange[] = []
  for (const r of ROLES) {
    if (prev[r] === null || prev[r] === s.roles[r]) continue
    roles[r] = s.roles[r]
    changes.push({ ...row, field: r, old: prev[r], new: s.roles[r] })
  }
  return { roles, destroyed: false, changes }
}

const inOrder = (a: Step, b: Step) => (a.round !== b.round ? (a.round < b.round ? -1 : 1) : a.intra !== b.intra ? a.intra - b.intra : a.step - b.step)

export interface AssetWatchOptions {
  db: QwoopDb
  indexer: algosdk.Indexer
  /** Rounds to stay behind the indexer's tip (see QwoopIndexer). */
  tipLagRounds?: number
  /** Rounds per pass at most: after downtime the catch-up is cut into short passes. */
  maxRounds?: number
  name?: string
}

/** A history read again after this long: the check that nothing was missed. */
export const HISTORY_REFRESH_MS = 30 * 86_400_000
/** Pages of one asset's history at most (an asset reconfigured by a program can have thousands). */
const HISTORY_PAGES = 3

export class AssetWatch {
  private readonly name: string
  constructor(private readonly o: AssetWatchOptions) {
    this.name = o.name ?? 'asset-watch'
  }

  private search(from: bigint, to: bigint): Promise<Scan<ConfigTxn>> {
    return scanPages(async (next) => {
      let q = this.o.indexer.searchForTransactions().txType('acfg').minRound(from).maxRound(to).limit(PAGE)
      if (next !== undefined) q = q.nextToken(next)
      const r = await q.do()
      return { items: r.transactions as unknown as ConfigTxn[], currentRound: BigInt(r.currentRound), nextToken: r.nextToken }
    })
  }

  /**
   * The configurations since the last pass. The first pass only sets the place to start from: what came
   * before is each asset's own history (backfill). Returns the changes recorded.
   */
  async pass(): Promise<AssetChange[]> {
    const { db } = this.o
    const lag = BigInt(this.o.tipLagRounds ?? 2)
    const tip = BigInt((await this.o.indexer.makeHealthCheck().do()).round) - lag
    const at = await db.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).executeTakeFirst()
    const mark = (round: bigint, trx: QwoopDb) =>
      trx.insertInto('indexer_state').values({ name: this.name, last_round: round, updated_at: new Date(), heartbeat_at: new Date() })
        .onConflict((oc) => oc.column('name').doUpdateSet({ last_round: round, updated_at: new Date(), heartbeat_at: new Date() })).execute()
    if (at === undefined) {
      if (tip > 0n) await mark(tip, db)
      return []
    }
    if (tip <= at.last_round) return []
    const max = BigInt(this.o.maxRounds ?? 2_000)
    let to = tip - at.last_round > max ? at.last_round + max : tip
    const s = await this.search(at.last_round + 1n, to)
    // never past a round the node behind any page had not read yet
    if (s.upTo !== null && s.upTo < to) to = s.upTo
    if (to <= at.last_round) return []
    const steps = s.items.flatMap(configSteps).filter((x) => x.kind !== 'create' && x.round <= to).sort(inOrder)
    return db.transaction().execute(async (trx) => {
      const now = await trx.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).forUpdate().executeTakeFirst()
      if (now?.last_round !== at.last_round) throw new Error('asset watch moved during the pass: another indexer is running')
      const done = await this.apply(trx, steps)
      // told to the event stream in the same transaction as the data (the outbox's rule)
      for (const c of done) {
        await trx.insertInto('outbox').values({
          topic: 'market.asset_changed',
          payload: JSON.stringify({ txid: c.txid, round: c.round.toString(), time: c.block_time.toISOString(), assetId: c.asset_id.toString(), field: c.field, from: c.old, to: c.new, sender: c.sender }),
        }).execute()
      }
      await mark(to, trx)
      return done
    })
  }

  /** Applies steps, in order, to the listed assets they are about; returns the changes that were new. */
  private async apply(trx: QwoopDb, steps: readonly Step[]): Promise<AssetChange[]> {
    const ids = [...new Set(steps.map((s) => s.assetId))]
    if (ids.length === 0) return []
    const rows = await trx.selectFrom('market_assets').select(['asset_id', 'manager', 'reserve', 'freeze', 'clawback']).where('asset_id', 'in', ids).where('deleted', '=', false).where('history_at', 'is not', null).forUpdate().execute()
    const out: AssetChange[] = []
    for (const r of rows) {
      let roles: Roles = { manager: r.manager, reserve: r.reserve, freeze: r.freeze, clawback: r.clawback }
      const before = roles
      let destroyed = false
      for (const s of steps) {
        if (s.assetId !== r.asset_id) continue
        const a = applyStep(roles, s)
        roles = a.roles
        destroyed = a.destroyed
        await this.record(trx, a.changes)
        out.push(...a.changes)
      }
      await this.save(trx, r.asset_id, before, roles, destroyed)
    }
    return out
  }

  private async record(trx: QwoopDb, changes: readonly AssetChange[]): Promise<void> {
    for (let i = 0; i < changes.length; i += 100) await trx.insertInto('market_asset_changes').values(changes.slice(i, i + 100)).onConflict((oc) => oc.doNothing()).execute()
  }

  private async save(trx: QwoopDb, assetId: bigint, before: Roles, roles: Roles, destroyed: boolean): Promise<void> {
    await trx.updateTable('market_assets')
      // a new reserve address: what the old one held says nothing about the supply in circulation
      .set({ ...(destroyed ? { deleted: true } : roles), ...(before.reserve !== roles.reserve ? { reserve_balance: null, reserve_balance_at: null } : {}) })
      .where('asset_id', '=', assetId).execute()
  }

  /**
   * The whole history of up to `limit` assets whose history was never read (or not for
   * HISTORY_REFRESH_MS), the ones that trade most recently first. One indexer request each, usually.
   */
  async backfill(limit = 2, now = new Date()): Promise<number> {
    const { db } = this.o
    if ((await db.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).executeTakeFirst()) === undefined) return 0
    const due = await db
      .selectFrom('market_assets as a')
      .select(['a.asset_id', 'a.manager', 'a.reserve', 'a.freeze', 'a.clawback'])
      .where('a.deleted', '=', false)
      .where((eb) => eb.or([eb('a.history_at', 'is', null), eb('a.history_at', '<', new Date(now.getTime() - HISTORY_REFRESH_MS))]))
      .orderBy('a.history_at', (o) => o.asc().nullsFirst())
      .orderBy('a.asset_id', 'desc')
      .limit(limit)
      .execute()
    let n = 0
    for (const r of due) {
      const s = await scanPages(async (next) => {
        let q = this.o.indexer.lookupAssetTransactions(r.asset_id).txType('acfg').limit(PAGE)
        if (next !== undefined) q = q.nextToken(next)
        const p = await q.do()
        return { items: p.transactions as unknown as ConfigTxn[], currentRound: BigInt(p.currentRound), nextToken: p.nextToken }
      }, HISTORY_PAGES)
      const all = s.items.flatMap(configSteps).filter((x) => x.assetId === r.asset_id).sort(inOrder)
      const read = await db.transaction().execute(async (trx) => {
        // the round pass() has reached, held still while this asset is handed over to it
        const mark = (await trx.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).forUpdate().executeTakeFirstOrThrow()).last_round
        // a node behind that round, or an asset made after it: next time
        if (s.upTo === null || s.upTo < mark || (all[0] !== undefined && all[0].round > mark)) return false
        let roles: Roles | null = null
        let destroyed = false
        for (const x of all) {
          if (x.round > mark) break
          // a history that does not start at the creation cannot say what an address was before
          if (roles === null && x.kind !== 'create') break
          const a = applyStep(roles ?? NONE, x)
          roles = a.roles
          destroyed = a.destroyed
          await this.record(trx, a.changes)
        }
        // the state as of that round: what an earlier single read left behind is put right
        if (roles !== null && s.complete) await this.save(trx, r.asset_id, { manager: r.manager, reserve: r.reserve, freeze: r.freeze, clawback: r.clawback }, roles, destroyed)
        await trx.updateTable('market_assets').set({ history_at: now }).where('asset_id', '=', r.asset_id).execute()
        return true
      })
      if (read) n++
    }
    return n
  }
}
