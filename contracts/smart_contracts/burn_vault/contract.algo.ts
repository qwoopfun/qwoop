import { Asset, Contract, Global, assert, gtxn, itxn, readonly } from '@algorandfoundation/algorand-typescript'
import type { uint64 } from '@algorandfoundation/algorand-typescript'

/**
 * BurnVault: the place where tokens go to die.
 *
 * ASAs on Algorand have no burn opcode, so "burned" means "sent here". This application has
 * no way out by construction:
 *  - no update, no delete (no allowActions anywhere), so the code below is final;
 *  - no admin, no owner, no stored address;
 *  - the only inner transaction it can ever send is a 0-amount opt-in to itself.
 * Anyone can verify this by reading the approval program on chain.
 *
 * $QWOOP bought back with platform fees, and the tokens locked at graduation, are sent here.
 */
export class BurnVault extends Contract {
  /**
   * Opt the vault into an ASA so it can receive it. Anyone can call it.
   * The caller pays the 0.1 ALGO minimum balance in the same group, and the inner fee
   * through fee pooling (the inner transaction has fee 0).
   */
  optIn(mbrPayment: gtxn.PaymentTxn, asset: Asset): void {
    const self = Global.currentApplicationAddress
    assert(mbrPayment.receiver === self, 'MBR payment must go to the vault')
    assert(mbrPayment.amount >= Global.assetOptInMinBalance, 'MBR payment too small')
    assert(!self.isOptedIn(asset), 'already opted in')

    itxn
      .assetTransfer({
        xferAsset: asset,
        assetReceiver: self,
        assetAmount: 0,
        fee: 0,
      })
      .submit()
  }

  /** Contract name and version, for indexers and wallets. */
  @readonly
  version(): string {
    return 'burn-vault/1'
  }

  /** Read-only helper for the transparency page: how much of an ASA is locked here forever. */
  @readonly
  burned(asset: Asset): uint64 {
    const self = Global.currentApplicationAddress
    if (!self.isOptedIn(asset)) return 0
    return asset.balance(self)
  }
}
