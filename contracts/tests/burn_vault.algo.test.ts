import { Global } from '@algorandfoundation/algorand-typescript'
import { TestExecutionContext } from '@algorandfoundation/algorand-typescript-testing'
import { afterEach, describe, expect, it } from 'vitest'
import { BurnVault } from '../smart_contracts/burn_vault/contract.algo'

describe('BurnVault', () => {
  const ctx = new TestExecutionContext()
  afterEach(() => ctx.reset())

  it('opts into an ASA when paid the minimum balance', () => {
    const vault = ctx.contract.create(BurnVault)
    const app = ctx.ledger.getApplicationForContract(vault)
    const asset = ctx.any.asset({ total: 1_000 })
    const pay = ctx.any.txn.payment({ receiver: app.address, amount: Global.assetOptInMinBalance })

    vault.optIn(pay, asset)

    const inner = ctx.txn.lastGroup.lastItxnGroup().getAssetTransferInnerTxn(0)
    expect(inner.assetReceiver).toEqual(app.address)
    expect(inner.assetAmount).toEqual(0)
    expect(inner.xferAsset).toEqual(asset)
    expect(inner.fee).toEqual(0)
  })

  it('names its version for indexers and wallets', () => {
    expect(ctx.contract.create(BurnVault).version()).toBe('burn-vault/1')
  })

  it('rejects an MBR payment sent elsewhere', () => {
    const vault = ctx.contract.create(BurnVault)
    const asset = ctx.any.asset({ total: 1_000 })
    const pay = ctx.any.txn.payment({ receiver: ctx.any.account(), amount: Global.assetOptInMinBalance })
    expect(() => vault.optIn(pay, asset)).toThrow(/MBR payment must go to the vault/)
  })

  it('rejects an MBR payment that is too small', () => {
    const vault = ctx.contract.create(BurnVault)
    const app = ctx.ledger.getApplicationForContract(vault)
    const asset = ctx.any.asset({ total: 1_000 })
    const pay = ctx.any.txn.payment({ receiver: app.address, amount: Global.assetOptInMinBalance - 1 })
    expect(() => vault.optIn(pay, asset)).toThrow(/MBR payment too small/)
  })

  it('reports burned balances', () => {
    const vault = ctx.contract.create(BurnVault)
    const app = ctx.ledger.getApplicationForContract(vault)
    const asset = ctx.any.asset({ total: 1_000 })
    expect(vault.burned(asset)).toEqual(0)
    ctx.ledger.updateAssetHolding(app.address, asset, 420)
    expect(vault.burned(asset)).toEqual(420)
  })
})
