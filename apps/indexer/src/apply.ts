import * as C from '@qwoop/curve'
import { type QwoopDb, priceDecimal, recordTrade } from '@qwoop/db'
import { type FactoryEvent, cidOfUrl, parseThesis } from '@qwoop/market'
import { sql, type Transaction } from 'kysely'
import type { Database } from '@qwoop/db'
import type { ChainEvent, PoolSwap } from './events.js'
import { applyLockerEvent, assetOfLock, isLockerEvent, launchOfLockedAsset } from './locker.js'

type Trx = Transaction<Database>

const P = C.DEFAULT_PARAMS

/** Spot price on the curve after a state, as the decimal string the database stores. */
export function curvePrice(realAlgo: bigint, tokenReserve: bigint): string {
  const s = C.spotPrice(P, { realAlgo, tokenReserve })
  return priceDecimal(s.num, s.den)
}

/**
 * A launch as the chain names it: each factory numbers its launches from 0, so the factory's app id
 * is part of the key (an asset id alone is unique too, and is how events point at a launch).
 */
export interface LaunchKey {
  factory: bigint
  launchId: bigint
}

/** JSON for the outbox: bigints as strings. */
function payload(e: ChainEvent, k: LaunchKey | null): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(e.event)) fields[key] = typeof v === 'bigint' ? v.toString() : v
  return {
    ...fields,
    launchId: k?.launchId.toString() ?? null,
    factoryAppId: k?.factory.toString() ?? null,
    txid: e.txid, eventIndex: e.eventIndex, round: e.round.toString(), time: e.time.toISOString(),
  }
}

/** `where factory_app_id = .. and launch_id = ..` on any query builder of a table keyed by a launch. */
function of<Q extends { where: (...a: any[]) => Q }>(q: Q, k: LaunchKey): Q {
  return q.where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId)
}

export class Applier {
  /** asset id -> launch; the mapping never changes once a launch exists. */
  private readonly launchOf = new Map<bigint, LaunchKey>()
  /** Tinyman pool address -> (launch, asset id), for graduated launches only. */
  private readonly poolOf = new Map<string, LaunchKey & { asset: bigint }>()
  /** Pools seen that are not a launch's (most Tinyman swaps): no query per swap. Cleared by a graduation. */
  private readonly notOurs = new Set<string>()

  /**
   * The launch of an asset, checked against the factory that logged the event: a factory only ever
   * logs about the launches it holds, so anything else is a bug worth stopping the batch for.
   */
  async launchOfAsset(trx: Trx, asset: bigint, factory: bigint): Promise<LaunchKey> {
    let k = this.launchOf.get(asset)
    if (k === undefined) {
      const row = await trx.selectFrom('launches').select(['factory_app_id', 'launch_id']).where('asset_id', '=', asset).executeTakeFirst()
      if (row === undefined) throw new Error(`event for asset ${asset}, which no indexed launch created`)
      k = { factory: row.factory_app_id, launchId: row.launch_id }
      this.launchOf.set(asset, k)
    }
    if (k.factory !== factory) throw new Error(`factory ${factory} logged an event for asset ${asset}, a launch of factory ${k.factory}`)
    return k
  }

  /**
   * Applies events in chain order, `Launched` first within its transaction: factories before 1.1
   * log the creator's window deposit before `Launched`; later ones log `Launched`, then the
   * creator's first buy (`CreatorBought`).
   */
  async apply(trx: Trx, events: readonly ChainEvent[]): Promise<void> {
    const ordered: ChainEvent[] = []
    for (let i = 0; i < events.length; ) {
      let j = i
      while (j < events.length && events[j]!.txid === events[i]!.txid) j++
      const group = events.slice(i, j)
      ordered.push(...group.filter((e) => e.event.name === 'Launched'), ...group.filter((e) => e.event.name !== 'Launched'))
      i = j
    }
    for (const e of ordered) await this.one(trx, e)
  }

  private async holder(trx: Trx, k: LaunchKey, address: string, round: bigint, d: { balance?: bigint; locked?: bigint; asa?: bigint }): Promise<void> {
    // Postgres checks the domain on the proposed row before ON CONFLICT, so a negative delta (a
    // sell) can never sit in VALUES: the insert takes max(0, delta), the update takes the delta.
    const pos = (v: bigint | undefined): bigint => (v !== undefined && v > 0n ? v : 0n)
    await trx
      .insertInto('holders')
      .values({ factory_app_id: k.factory, launch_id: k.launchId, address, balance: pos(d.balance), locked: pos(d.locked), balance_asa: pos(d.asa), first_round: round, last_round: round })
      .onConflict((oc) =>
        oc.columns(['factory_app_id', 'launch_id', 'address']).doUpdateSet({
          balance: sql`holders.balance + ${d.balance ?? 0n}`,
          locked: sql`holders.locked + ${d.locked ?? 0n}`,
          // wallet balances also move by plain transfers, which are not indexed: never below zero
          balance_asa: sql`greatest(0, holders.balance_asa + ${d.asa ?? 0n})`,
          last_round: round,
        }),
      )
      .execute()
  }

  /**
   * Whether a trade later in chain order is already stored for the launch. Normally never: rounds
   * are applied in order. But the tail read again on each pass can bring an event a lagging node
   * left out, after later ones were applied; such a trade still adds its volume and fees, but must
   * not put the curve's state (reserves, price) back to what it was at that point.
   */
  private async newerTrade(trx: Trx, k: LaunchKey, e: ChainEvent): Promise<boolean> {
    const r = await of(trx.selectFrom('trades').select('txid'), k)
      .where(sql<boolean>`(round, intra_round_offset, event_index) > (${e.round}, ${e.offset}, ${e.eventIndex})`)
      .limit(1)
      .executeTakeFirst()
    return r !== undefined
  }

  /** Something moved the token's wallet balances: the holder snapshot (holders.ts) is due again. */
  private async dirty(trx: Trx, k: LaunchKey): Promise<void> {
    await of(trx.updateTable('launches').set({ holders_dirty: true }), k).execute()
  }

  private async outbox(trx: Trx, e: ChainEvent, k: LaunchKey | null): Promise<void> {
    await trx.insertInto('outbox').values({ topic: `chain.${e.event.name}`, payload: JSON.stringify(payload(e, k)) }).execute()
  }

  /** A thesis in the note of the transaction that logged `e`, written by that transaction's sender. */
  private async thesis(trx: Trx, e: ChainEvent, k: LaunchKey, expected: 'launch' | 'window' | 'buy' | 'exit', author: string, algo: bigint, tokens: bigint): Promise<void> {
    const t = parseThesis(e.note)
    if (t === null || t.kind !== expected || author !== e.sender) return
    await trx
      .insertInto('theses')
      .values({ txid: e.txid, factory_app_id: k.factory, launch_id: k.launchId, author, kind: t.kind, body: t.body, algo_micro: algo, tokens, round: e.round, block_time: e.time })
      .onConflict((oc) => oc.column('txid').doNothing())
      .execute()
  }

  /** Each chain row is keyed on (txid, event_index): a round applied twice changes nothing. */
  private async one(trx: Trx, e: ChainEvent): Promise<void> {
    const ev = e.event
    if (ev.name === 'Poked') {
      const r = await trx
        .insertInto('pokes')
        .values({ txid: e.txid, event_index: e.eventIndex, caller: e.sender, treasury_cut: ev.treasuryCut, spent: ev.spent, on_curve: ev.onCurve, burned: ev.burned, reward: ev.reward, round: e.round, block_time: e.time })
        .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
        .executeTakeFirst()
      if (r.numInsertedOrUpdatedRows === 1n) await this.outbox(trx, e, null)
      return
    }
    if (ev.name === 'PokedV2') {
      // the second buyback: on the pool only; spent = burnSpend + lpSpend
      const r = await trx
        .insertInto('pokes')
        .values({
          txid: e.txid, event_index: e.eventIndex, caller: e.sender, treasury_cut: ev.treasuryCut, spent: ev.spent, on_curve: false, burned: ev.burned, reward: ev.reward,
          round: e.round, block_time: e.time, buyback_app_id: e.appId, burn_spend: ev.burnSpend, lp_spend: ev.lpSpend, lp_added: ev.lpAdded,
        })
        .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
        .executeTakeFirst()
      if (r.numInsertedOrUpdatedRows === 1n) await this.outbox(trx, e, null)
      return
    }
    if (ev.name === 'HarvestedV2') {
      const r = await trx
        .insertInto('buyback_harvests')
        .values({ txid: e.txid, event_index: e.eventIndex, buyback_app_id: e.appId, caller: e.sender, lp_removed: ev.lpRemoved, algo: ev.algo, burned: ev.burned, round: e.round, block_time: e.time })
        .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
        .executeTakeFirst()
      if (r.numInsertedOrUpdatedRows === 1n) await this.outbox(trx, e, null)
      return
    }
    // the second buyback taking its token: public on chain, nothing to index
    if (ev.name === 'TokenSetV2') return
    if (ev.name === 'PlatformSwept') {
      const r = await trx
        .insertInto('platform_sweeps')
        .values({ txid: e.txid, event_index: e.eventIndex, factory_app_id: e.appId, platform: ev.platform, amount: ev.amount, round: e.round, block_time: e.time })
        .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
        .executeTakeFirst()
      if (r.numInsertedOrUpdatedRows === 1n) await this.outbox(trx, e, null)
      return
    }
    if (ev.name === 'RewardsClaimed') {
      const r = await trx
        .insertInto('reward_claims')
        .values({ txid: e.txid, event_index: e.eventIndex, rewards_app_id: e.appId, account: ev.account, amount: ev.amount, total: ev.total, round: e.round, block_time: e.time })
        .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
        .executeTakeFirst()
      if (r.numInsertedOrUpdatedRows === 1n) await this.outbox(trx, e, null)
      return
    }
    // the factory's own ALGO and consensus keys: public on chain, nothing to index yet
    if (ev.name === 'SurplusSwept' || ev.name === 'NodeOnline' || ev.name === 'NodeOffline' || ev.name === 'NodeOperatorSet') return
    if (ev.name === 'Launched') return this.launched(trx, e, ev)
    if (isLockerEvent(ev)) return this.locker(trx, e)
    if (ev.name === 'PoolSwap') return this.poolSwap(trx, e, ev)

    const k = await this.launchOfAsset(trx, ev.asset, e.appId)
    const fk = { factory_app_id: k.factory, launch_id: k.launchId }
    // Every other event is guarded by its own unique row: when the row already exists, the round
    // was applied before and nothing else may move (curves, holders, the outbox).
    switch (ev.name) {
      case 'CreatorBought': {
        // The creator's first buy (factories from 1.1): in the launch call, on the fresh curve, before
        // the window, from the start price and with the normal fee. A curve buy by the creator, so a
        // trade and a print at launch, but its tokens stay locked in the curve until graduation (as
        // the creator's window share was on older factories).
        const l = await of(trx.selectFrom('launches').select('creator'), k).executeTakeFirstOrThrow()
        if (l.creator !== ev.creator) throw new Error(`first buy on asset ${ev.asset} by ${ev.creator}, not its creator ${l.creator}`)
        const before = await of(trx.selectFrom('curves').select('price'), k).executeTakeFirstOrThrow()
        const price = curvePrice(ev.realAlgo, ev.tokenReserve)
        const isNew = await recordTrade(
          trx as unknown as QwoopDb,
          {
            txid: e.txid, event_index: e.eventIndex, ...fk, round: e.round, intra_round_offset: e.offset, trader: ev.creator,
            side: 'buy', algo_micro: ev.algo, tokens: ev.tokens, fee_creator: ev.feeCreator, fee_platform: ev.feePlatform,
            fee_liquidity: ev.feeLiquidity, real_algo_after: ev.realAlgo, token_reserve_after: ev.tokenReserve, price_after: price, phase: 'curve', signer: e.signer, block_time: e.time,
          },
          before.price,
        )
        if (!isNew) return
        const latest = !(await this.newerTrade(trx, k, e))
        await of(trx
          .updateTable('curves')
          .set({
            ...(latest ? { real_algo: ev.realAlgo, token_reserve: ev.tokenReserve, price, last_trade_at: e.time, last_round: e.round } : {}),
            creator_fees: sql`creator_fees + ${ev.feeCreator}`, liquidity_fund: sql`liquidity_fund + ${ev.feeLiquidity}`,
            volume_micro: sql`volume_micro + ${ev.algo}`, trades: sql`trades + 1`,
          }), k).execute()
        await this.holder(trx, k, ev.creator, e.round, { locked: ev.tokens })
        // the launch's thesis (written with Launched, same transaction) gets the tokens it bought
        await of(trx.updateTable('theses').set({ tokens: ev.tokens }), k).where('txid', '=', e.txid).where('kind', '=', 'launch').execute()
        break
      }
      case 'Deposited': {
        const r = await trx
          .insertInto('window_deposits')
          .values({ txid: e.txid, event_index: e.eventIndex, ...fk, depositor: ev.depositor, amount: ev.amount, wallet_total: ev.walletTotal, window_total: ev.windowTotal, round: e.round, signer: e.signer, block_time: e.time })
          .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
          .executeTakeFirst()
        if (r.numInsertedOrUpdatedRows !== 1n) return
        await of(trx
          .updateTable('curves')
          .set({
            window_total: ev.windowTotal,
            window_depositors: sql`window_depositors + ${ev.walletTotal === ev.amount ? 1 : 0}`,
            last_round: e.round,
          }), k).execute()
        await this.thesis(trx, e, k, 'window', ev.depositor, ev.amount, 0n)
        break
      }
      case 'WindowSettled': {
        const r = await trx
          .insertInto('window_settlements')
          .values({
            ...fk, txid: e.txid, event_index: e.eventIndex, deposits: ev.deposits, algo_spent: ev.algoSpent, tokens: ev.tokens, refund: ev.refund,
            fee_creator: ev.feeCreator, fee_platform: ev.feePlatform, fee_liquidity: ev.feeLiquidity, real_algo: ev.realAlgo, token_reserve: ev.tokenReserve, round: e.round, block_time: e.time,
          })
          .onConflict((oc) => oc.columns(['factory_app_id', 'launch_id']).doNothing())
          .executeTakeFirst()
        if (r.numInsertedOrUpdatedRows !== 1n) return
        const before = await of(trx.selectFrom('curves').select('price'), k).executeTakeFirstOrThrow()
        const price = curvePrice(ev.realAlgo, ev.tokenReserve)
        if (ev.tokens > 0n) {
          await recordTrade(
            trx as unknown as QwoopDb,
            {
              txid: e.txid, event_index: e.eventIndex, ...fk, round: e.round, intra_round_offset: e.offset, trader: null, side: 'buy',
              algo_micro: ev.algoSpent, tokens: ev.tokens, fee_creator: ev.feeCreator, fee_platform: ev.feePlatform, fee_liquidity: ev.feeLiquidity,
              real_algo_after: ev.realAlgo, token_reserve_after: ev.tokenReserve, price_after: price, phase: 'window', signer: e.signer, block_time: e.time,
            },
            before.price,
          )
        }
        await of(trx
          .updateTable('curves')
          .set({
            real_algo: ev.realAlgo, token_reserve: ev.tokenReserve, price,
            creator_fees: sql`creator_fees + ${ev.feeCreator}`, liquidity_fund: sql`liquidity_fund + ${ev.feeLiquidity}`,
            volume_micro: sql`volume_micro + ${ev.algoSpent}`, trades: sql`trades + ${ev.tokens > 0n ? 1 : 0}`,
            last_trade_at: ev.tokens > 0n ? e.time : sql`last_trade_at`, last_round: e.round,
          }), k).execute()
        await of(trx.updateTable('launches').set({ status: sql`case when status = 'window' then 'curve' else status end`, settled_round: e.round }), k).execute()
        break
      }
      case 'WindowClaimed': {
        const r = await trx
          .insertInto('window_claims')
          .values({ txid: e.txid, event_index: e.eventIndex, ...fk, holder: ev.holder, deposit: ev.deposit, tokens: ev.tokens, refund: ev.refund, locked: ev.locked, round: e.round })
          .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
          .executeTakeFirst()
        if (r.numInsertedOrUpdatedRows !== 1n) return
        await this.holder(trx, k, ev.holder, e.round, ev.locked ? { locked: ev.tokens } : { balance: ev.tokens })
        break
      }
      case 'Traded': {
        const before = await of(trx.selectFrom('curves').select('price'), k).executeTakeFirstOrThrow()
        const price = curvePrice(ev.realAlgo, ev.tokenReserve)
        const isNew = await recordTrade(
          trx as unknown as QwoopDb,
          {
            txid: e.txid, event_index: e.eventIndex, ...fk, round: e.round, intra_round_offset: e.offset, trader: ev.trader,
            side: ev.isBuy ? 'buy' : 'sell', algo_micro: ev.algo, tokens: ev.tokens, fee_creator: ev.feeCreator, fee_platform: ev.feePlatform,
            fee_liquidity: ev.feeLiquidity, real_algo_after: ev.realAlgo, token_reserve_after: ev.tokenReserve, price_after: price, phase: 'curve', signer: e.signer, block_time: e.time,
          },
          before.price,
        )
        if (!isNew) return
        const latest = !(await this.newerTrade(trx, k, e))
        await of(trx
          .updateTable('curves')
          .set({
            ...(latest ? { real_algo: ev.realAlgo, token_reserve: ev.tokenReserve, price, last_trade_at: e.time, last_round: e.round } : {}),
            creator_fees: sql`creator_fees + ${ev.feeCreator}`, liquidity_fund: sql`liquidity_fund + ${ev.feeLiquidity}`,
            volume_micro: sql`volume_micro + ${ev.algo}`, trades: sql`trades + 1`,
          }), k).execute()
        // after the exit opens (a complete curve that never graduated), the creator's sell takes the
        // locked tokens first (the first buy at launch, or the window share on factories before
        // 1.1), then the balance: the same order as the contract
        let fromLocked = 0n
        if (!ev.isBuy) {
          const l = await of(trx.selectFrom('launches').select(['status', 'creator']), k).executeTakeFirstOrThrow()
          if (l.status === 'completed' && l.creator === ev.trader) {
            const h = await of(trx.selectFrom('holders').select('locked'), k).where('address', '=', ev.trader).executeTakeFirst()
            fromLocked = h ? (ev.tokens < h.locked ? ev.tokens : h.locked) : 0n
          }
        }
        await this.holder(trx, k, ev.trader, e.round, ev.isBuy ? { balance: ev.tokens } : { balance: -(ev.tokens - fromLocked), locked: -fromLocked })
        await this.thesis(trx, e, k, ev.isBuy ? 'buy' : 'exit', ev.trader, ev.algo, ev.tokens)
        break
      }
      case 'CurveCompleted': {
        // no row of its own: the launch's completed_round is its guard. A replayed round must not
        // write the curve's state at completion over what later events (the exit's sells) made it.
        const r = await of(trx.updateTable('launches').set({ status: 'completed', completed_round: e.round }), k)
          .where('completed_round', 'is', null)
          .executeTakeFirst()
        if (r.numUpdatedRows !== 1n) return
        await of(trx.updateTable('curves').set({ real_algo: ev.realAlgo, token_reserve: ev.tokenReserve, liquidity_fund: ev.liquidityFund, last_round: e.round }), k).execute()
        break
      }
      case 'Graduated': {
        const r = await trx
          .insertInto('graduations')
          .values({
            ...fk, txid: e.txid, event_index: e.eventIndex, caller: e.sender, pool_address: ev.pool, lp_asset_id: ev.lpAsset, lp_locked: ev.lpLocked,
            pool_algo: ev.poolAlgo, pool_tokens: ev.poolTokens, locked_tokens: ev.lockedTokens, reward: ev.reward, round: e.round, block_time: e.time,
          })
          .onConflict((oc) => oc.columns(['factory_app_id', 'launch_id']).doNothing())
          .executeTakeFirst()
        if (r.numInsertedOrUpdatedRows !== 1n) return
        await of(trx.updateTable('launches').set({ status: 'graduated', graduated_round: e.round, pool_address: ev.pool, lp_asset_id: ev.lpAsset }), k).execute()
        this.poolOf.set(ev.pool, { ...k, asset: ev.asset })
        this.notOurs.delete(ev.pool)
        await this.dirty(trx, k)
        // the pool's opening price is the curve's last price (graduation adds liquidity at it)
        await of(trx.updateTable('curves').set({ price: priceDecimal(ev.poolAlgo, ev.poolTokens), last_round: e.round }), k).execute()
        break
      }
      case 'Harvested': {
        const r = await trx
          .insertInto('harvests')
          .values({ txid: e.txid, event_index: e.eventIndex, ...fk, caller: e.sender, lp_removed: ev.lpRemoved, algo: ev.algo, creator: ev.creator, platform: ev.platform, burned: ev.burned, round: e.round, block_time: e.time })
          .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
          .executeTakeFirst()
        if (r.numInsertedOrUpdatedRows !== 1n) return
        await of(trx.updateTable('curves').set({ creator_fees: sql`creator_fees + ${ev.creator}`, last_round: e.round }), k).execute()
        await this.dirty(trx, k) // the burned tokens moved to the BurnVault
        break
      }
      case 'TokensClaimed': {
        const r = await trx
          .insertInto('token_claims')
          .values({ txid: e.txid, event_index: e.eventIndex, ...fk, holder: ev.holder, amount: ev.amount, round: e.round })
          .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
          .executeTakeFirst()
        if (r.numInsertedOrUpdatedRows !== 1n) return
        // a claim empties the in-app balance and the creator's locked tokens into the wallet
        await of(trx.updateTable('holders').set({ balance: 0n, locked: 0n, balance_asa: sql`balance_asa + ${ev.amount}`, last_round: e.round }), k)
          .where('address', '=', ev.holder)
          .execute()
        await this.dirty(trx, k)
        break
      }
      case 'TokensClaimedVested': {
        // qwoop-factory/2: a claim sends what is free (the balance, the unlocked part of a window
        // share, the creator's first buy); window tokens still vesting stay in the factory, and the
        // event says how many: that is the holder's in-app position afterwards
        const r = await trx
          .insertInto('token_claims')
          .values({ txid: e.txid, event_index: e.eventIndex, ...fk, holder: ev.holder, amount: ev.amount, round: e.round })
          .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
          .executeTakeFirst()
        if (r.numInsertedOrUpdatedRows !== 1n) return
        await of(trx.updateTable('holders').set({ balance: ev.vesting, locked: 0n, balance_asa: sql`balance_asa + ${ev.amount}`, last_round: e.round }), k)
          .where('address', '=', ev.holder)
          .execute()
        await this.dirty(trx, k)
        break
      }
      case 'WindowUnlocked':
        // qwoop-factory/2: window tokens leaving the vesting box. The holder's position already
        // moves with the Traded sell or the TokensClaimedVested claim of the same call (the
        // WindowClaimed of the share counted the whole share once). No row of its own, so no
        // outbox either: a replayed round must not publish it twice.
        return
      case 'CreatorClaimed': {
        const r = await trx
          .insertInto('creator_claims')
          .values({ txid: e.txid, event_index: e.eventIndex, ...fk, creator: ev.creator, amount: ev.amount, round: e.round })
          .onConflict((oc) => oc.columns(['txid', 'event_index']).doNothing())
          .executeTakeFirst()
        if (r.numInsertedOrUpdatedRows !== 1n) return
        await of(trx.updateTable('curves').set({ creator_fees: sql`greatest(0, creator_fees - ${ev.amount})`, last_round: e.round }), k).execute()
        break
      }
    }
    await this.outbox(trx, e, k)
  }

  /**
   * A QwoopLocker event (locker.ts). Locks are of any ASA; when the ASA is a Qwoop launch, the outbox
   * row names the launch, so its page's live channel reloads.
   */
  private async locker(trx: Trx, e: ChainEvent): Promise<void> {
    const ev = e.event
    if (!isLockerEvent(ev)) return
    if (!(await applyLockerEvent(trx, { ...e, event: ev }))) return
    const asset = ev.name === 'LockerExtended' ? await assetOfLock(trx, e.appId, ev.id) : ev.asset
    const launch = asset === null ? null : await launchOfLockedAsset(trx, asset)
    // a lock or a withdrawal moves tokens between the owner's wallet and the locker: the wallet
    // balances are re-read soon (without this, a fresh lock showed next to the old wallet balance
    // until the next pool trade, the locked tokens counted twice; 20 Dec)
    if (launch !== null && ev.name !== 'LockerExtended') await this.dirty(trx, launch)
    await this.outbox(trx, e, launch)
  }

  private async pool(trx: Trx, address: string): Promise<(LaunchKey & { asset: bigint }) | undefined> {
    const cached = this.poolOf.get(address)
    if (cached !== undefined) return cached
    if (this.notOurs.has(address)) return undefined
    const row = await trx.selectFrom('launches').select(['factory_app_id', 'launch_id', 'asset_id']).where('pool_address', '=', address).executeTakeFirst()
    if (row === undefined) {
      this.notOurs.add(address)
      return undefined
    }
    const p = { factory: row.factory_app_id, launchId: row.launch_id, asset: row.asset_id }
    this.poolOf.set(address, p)
    return p
  }

  /**
   * A trade on the Tinyman pool of a graduated launch. The trader is the app call's sender: for a
   * swap routed through an aggregator that is the router's account. The fees are Tinyman's (the
   * locked LP's share comes back through harvest), so the Qwoop fee columns stay 0. `via` is
   * 'qwoop' when the swap carries a Qwoop note (the Terminal sets one): a statistic, not a proof.
   */
  private async poolSwap(trx: Trx, e: ChainEvent, ev: PoolSwap): Promise<void> {
    const p = await this.pool(trx, ev.pool)
    if (p === undefined) return
    const isBuy = ev.inputAsset === 0n && ev.outputAsset === p.asset
    const isSell = ev.inputAsset === p.asset && ev.outputAsset === 0n
    if (!isBuy && !isSell) return
    const algo = isBuy ? ev.inputAmount - ev.change : ev.outputAmount
    const tokens = isBuy ? ev.outputAmount : ev.inputAmount - ev.change
    if (algo <= 0n || tokens <= 0n) return
    const price = ev.reserve1 !== null && ev.reserve2 !== null && ev.reserve1 > 0n && ev.reserve2 > 0n ? priceDecimal(ev.reserve2, ev.reserve1) : priceDecimal(algo, tokens)
    const before = await of(trx.selectFrom('curves').select('price'), p).executeTakeFirstOrThrow()
    const via = new TextDecoder().decode(e.note.subarray(0, 6)) === 'qwoop/' ? 'qwoop' : 'extern'
    const isNew = await recordTrade(
      trx as unknown as QwoopDb,
      {
        txid: e.txid, event_index: e.eventIndex, factory_app_id: p.factory, launch_id: p.launchId, round: e.round, intra_round_offset: e.offset, trader: e.sender,
        side: isBuy ? 'buy' : 'sell', algo_micro: algo, tokens, real_algo_after: ev.reserve2, token_reserve_after: ev.reserve1,
        price_after: price, phase: 'pool', via, signer: e.signer, block_time: e.time,
      },
      before.price,
    )
    if (!isNew) return
    const latest = !(await this.newerTrade(trx, p, e))
    await of(trx.updateTable('curves').set({ ...(latest ? { price, last_trade_at: e.time, last_round: e.round } : {}), volume_micro: sql`volume_micro + ${algo}`, trades: sql`trades + 1` }), p).execute()
    // a router's swap moves the router's balance here; the next snapshot puts it right
    await this.holder(trx, p, e.sender, e.round, { asa: isBuy ? tokens : -tokens })
    await this.dirty(trx, p)
    await this.thesis(trx, e, p, isBuy ? 'buy' : 'exit', e.sender, algo, tokens)
    await this.outbox(trx, e, p)
  }

  private async launched(trx: Trx, e: ChainEvent, ev: Extract<FactoryEvent, { name: 'Launched' }>): Promise<void> {
    // the ASA's parameters come from the inner acfg that created it
    const acfg = (e.tx.innerTxns ?? []).find((t) => t.createdAssetIndex === ev.asset)
    const params = acfg?.assetConfigTransaction?.params
    // the factory that logged it holds it: launch ids restart at 0 on every factory
    const k: LaunchKey = { factory: e.appId, launchId: ev.launchId }
    const r = await trx
      .insertInto('launches')
      .values({
        factory_app_id: k.factory,
        launch_id: ev.launchId,
        asset_id: ev.asset,
        creator: ev.creator,
        name: params?.name ?? '',
        unit_name: params?.unitName ?? '',
        url: params?.url ?? '',
        image_cid: cidOfUrl(params?.url),
        metadata_hash: params?.metadataHash ? Buffer.from(params.metadataHash) : null,
        // the creator's first buy, gross (0: none); on factories before 1.1 it was a window deposit
        creator_deposit: ev.creatorBuy,
        launch_round: ev.round,
        launch_txid: e.txid,
        launched_at: e.time,
      })
      .onConflict((oc) => oc.columns(['factory_app_id', 'launch_id']).doNothing())
      .executeTakeFirst()
    if (r.numInsertedOrUpdatedRows !== 1n) return
    this.launchOf.set(ev.asset, k)
    const s = C.initialState(P)
    await trx
      .insertInto('curves')
      .values({ factory_app_id: k.factory, launch_id: ev.launchId, real_algo: s.realAlgo, token_reserve: s.tokenReserve, price: curvePrice(s.realAlgo, s.tokenReserve), last_round: e.round })
      .execute()
    // the tokens of a first buy at launch come with CreatorBought, right after this event
    await this.thesis(trx, e, k, 'launch', ev.creator, ev.creatorBuy, 0n)
    await this.outbox(trx, e, k)
  }
}
