import { Bytes, Uint64 } from '@algorandfoundation/algorand-typescript'
import type { Account, Application, Asset } from '@algorandfoundation/algorand-typescript'
import { TestExecutionContext } from '@algorandfoundation/algorand-typescript-testing'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { tinymanPoolAddress } from '../smart_contracts/lib/tinyman.algo'
import { QwoopBuybackV2 } from '../smart_contracts/qwoop_buyback_v2/contract.algo'

/**
 * Offline tests for QwoopBuybackV2's setToken floor (Neon review, 16 Dec): the anchor starts at the
 * pool's ALGO reserve, and a poke spends at most the pool fee times half the anchor. setToken
 * refuses a pool where that cap is below MIN_SPEND, since every poke there would stop at
 * 'below minimum spend'. Tinyman is played by the ledger (the pool's local state); the rest of the
 * contract runs on a real chain in integration/buyback-v2.localnet.test.ts.
 */

const MIN_SPEND = 5_000_000n
const BPS = 10_000n
const T0 = 1_800_000_000n

const ctx = new TestExecutionContext()
const n = (v: unknown): bigint => BigInt((v as { valueOf(): bigint | number }).valueOf())

function closeScope(): void {
  if (ctx.txn.hasActiveGroup) ctx.txn.createScope([]).execute(() => undefined)
}

/** The cap a poke has at the starting anchor, as the contract computes it. */
const capAt = (algoReserve: bigint, feeBps: bigint) => (algoReserve * feeBps) / (2n * BPS)

class Harness {
  readonly b: QwoopBuybackV2
  readonly app: Application
  readonly creator: Account
  readonly tinyman: Application
  readonly vault: Application
  readonly asset: Asset
  readonly pool: Account

  constructor() {
    this.creator = ctx.any.account()
    ctx.defaultSender = this.creator
    this.tinyman = ctx.any.application()
    this.vault = ctx.any.application()
    this.asset = ctx.any.asset()
    this.b = ctx.contract.create(QwoopBuybackV2)
    this.b.createApplication(ctx.any.account(), Uint64(2_000), Uint64(5_000), this.vault, this.tinyman)
    this.app = ctx.ledger.getApplicationForContract(this.b)
    ctx.ledger.patchAccountData(this.app.address, { account: { balance: Uint64(10n ** 12n), minBalance: Uint64(0) } })
    ctx.ledger.patchGlobalData({ latestTimestamp: Uint64(T0) })
    // the BurnVault already holds $QWOOP, as setToken requires
    ctx.ledger.updateAssetHolding(this.vault.address, this.asset, Uint64(0))
    const address = tinymanPoolAddress(this.tinyman.id, this.asset.id)
    this.pool = ctx.any.account({ address: address.bytes as never, optedApplications: [this.tinyman] })
  }

  /** A bootstrapped pool with liquidity: `algo` ALGO reserve, and Tinyman's fee unless `feeBps` is null. */
  seed(algo: bigint, feeBps: bigint | null = 30n): void {
    const lp = ctx.any.asset()
    const set = (k: string, v: unknown) => ctx.ledger.setLocalState(this.tinyman, this.pool, k, v)
    set('asset_1_id', Uint64(n(this.asset.id)))
    set('asset_2_id', Uint64(0))
    set('pool_token_asset_id', Uint64(n(lp.id)))
    set('issued_pool_tokens', Uint64(1_000_000n))
    set('asset_1_reserves', Uint64(1_000_000_000_000n))
    set('asset_2_reserves', Uint64(algo))
    if (feeBps !== null) set('total_fee_share', Uint64(feeBps))
    set('asset_1_cumulative_price', Bytes(''))
    set('cumulative_price_update_timestamp', Uint64(T0))
  }

  setToken(): void {
    ctx.defaultSender = this.creator
    this.b.setToken(this.asset)
  }
}

afterEach(() => {
  closeScope()
  ctx.reset()
})

describe('setToken: the pool must be deep enough for a poke', () => {
  it('refuses one microALGO below the floor at Tinyman 0.3%, and takes the floor itself', () => {
    // floor(r × 30 / 20,000) >= 5,000,000  <=>  r >= 3,333,333,334
    const low = new Harness()
    low.seed(3_333_333_333n)
    expect(() => low.setToken()).toThrow(/pool too small for a poke/)
    closeScope()
    expect(low.b.tokenSet.value).toBe(false)
    expect(n(low.b.anchor.value)).toBe(0n)

    const ok = new Harness()
    ok.seed(3_333_333_334n)
    ok.setToken()
    expect(ok.b.tokenSet.value).toBe(true)
    expect(n(ok.b.anchor.value)).toBe(3_333_333_334n)
    expect(capAt(n(ok.b.anchor.value), 30n)).toBe(MIN_SPEND)
  })

  it("uses the pool's own fee: a 1% pool needs 1,000 ALGO, a pool without the key is read at 0.3%", () => {
    const low = new Harness()
    low.seed(999_999_999n, 100n)
    expect(() => low.setToken()).toThrow(/pool too small for a poke/)
    closeScope()
    const ok = new Harness()
    ok.seed(1_000_000_000n, 100n)
    ok.setToken()
    expect(n(ok.b.anchor.value)).toBe(1_000_000_000n)

    const noKey = new Harness()
    noKey.seed(3_333_333_333n, null)
    expect(() => noKey.setToken()).toThrow(/pool too small for a poke/)
    closeScope()
    const noKeyOk = new Harness()
    noKeyOk.seed(3_333_333_334n, null)
    noKeyOk.setToken()
    expect(noKeyOk.b.tokenSet.value).toBe(true)
  })

  it('a pool with no fee at all can never start', () => {
    const h = new Harness()
    h.seed(10n ** 15n, 0n)
    expect(() => h.setToken()).toThrow(/pool too small for a poke/)
  })

  it('property: setToken starts exactly when the first poke could spend MIN_SPEND', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 10n ** 14n }), fc.bigInt({ min: 1n, max: 100n }), (algo, fee) => {
        const h = new Harness()
        h.seed(algo, fee)
        const deep = capAt(algo, fee) >= MIN_SPEND
        if (deep) {
          h.setToken()
          expect(n(h.b.anchor.value)).toBe(algo)
        } else {
          expect(() => h.setToken()).toThrow(/pool too small for a poke/)
          closeScope()
          expect(h.b.tokenSet.value).toBe(false)
        }
        ctx.reset()
      }),
      { numRuns: 200 },
    )
  })
})
