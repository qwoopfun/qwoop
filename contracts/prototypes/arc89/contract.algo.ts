/**
 * Arc89LaunchProto: a throwaway launch factory, for LocalNet and TestNet only (never mainnet).
 * NOT FOR REUSE as a factory: it is a test bed. Since the 18 Dec 2026 review, launch and create check
 * the payment covers what the factory spends, and the clearAllRoles test hook is creator-only (the first
 * TestNet app, 781672686, predates both fixes: it had no amount check and an open clearAllRoles).
 *
 * It answers one question for Qwoop's next factory: can an immutable factory create a token, write
 * its ARC-89 metadata (with the ARC-62 circulating supply flag), lock that metadata and clear the
 * ASA manager, all on its own, with no admin key at any point?
 *
 * ARC-89 only accepts metadata from the ASA manager, so the factory makes itself the manager at
 * creation and clears it as the last step. The reserve stays on the factory: an AssetConfig on an
 * existing ASA with all four role addresses empty is read by the ledger as a destroy, and the
 * factory (creator, manager, holder of the whole supply) would be allowed to destroy it.
 *
 * Two flows:
 * - launch: everything in one app call (create, metadata, lock, clear). The registry box is named by
 *   the ASA id, which only exists once the call runs, so the box reference has to be guessed.
 * - create + publish: create the ASA with its ARC-89 hash in the `am` field (a hash lock); anyone can
 *   then publish the metadata, and the registry rejects any body that does not match that hash.
 */
import type { bytes, uint64 } from '@algorandfoundation/algorand-typescript'
import { Application, assert, Asset, Contract, Global, gtxn, itxn, Txn, abimethod } from '@algorandfoundation/algorand-typescript'
import { abiCall, Byte, DynamicBytes, Uint16, Uint64 as Arc4Uint64 } from '@algorandfoundation/algorand-typescript/arc4'
import type { AsaMetadataRegistry } from '@algorandfoundation/asa-metadata-registry-sdk/avm'

const SUPPLY: uint64 = 1_000_000_000_000_000 // 1e9 tokens with 6 decimals, like Qwoop
const DECIMALS: uint64 = 6
/** Reversible flags: bit 1, the ASA declares an ARC-62 circulating supply app. */
const REV_FLAGS: uint64 = 0b0000_0010
/** Irreversible flags: bit 1, ARC-89 native ASA; MSB, immutable metadata. */
const IRR_NATIVE: uint64 = 0b0000_0010
const IRR_IMMUTABLE: uint64 = 0b1000_0000
/** What holding a new ASA adds to the factory's minimum balance. */
const ASA_MBR: uint64 = 100_000

export class Arc89LaunchProto extends Contract {
  /** The ASA: manager and reserve on this app, no freeze, no clawback. */
  private createToken(name: string, unitName: string, url: bytes, am: bytes<32>): Asset {
    return itxn
      .assetConfig({
        total: SUPPLY,
        decimals: DECIMALS,
        assetName: name,
        unitName: unitName,
        url: url,
        metadataHash: am,
        defaultFrozen: false,
        manager: Global.currentApplicationAddress,
        reserve: Global.currentApplicationAddress,
        fee: 0,
      })
      .submit().createdAsset
  }

  /** arc89_create_metadata, its MBR paid by this app, then arc89_set_immutable when asked. */
  private writeMetadata(registry: Application, asset: Asset, irrFlags: uint64, metadata: bytes, mbr: uint64, separateLock: boolean): void {
    abiCall<typeof AsaMetadataRegistry.prototype.arc89_create_metadata>({
      appId: registry,
      args: [
        new Arc4Uint64(asset.id),
        new Byte(REV_FLAGS),
        new Byte(irrFlags),
        new Uint16(metadata.length),
        new DynamicBytes(metadata),
        itxn.payment({ receiver: registry.address, amount: mbr, fee: 0 }),
      ],
      fee: 0,
    })
    if (separateLock) {
      abiCall<typeof AsaMetadataRegistry.prototype.arc89_set_immutable>({ appId: registry, args: [new Arc4Uint64(asset.id)], fee: 0 })
    }
  }

  /** Manager cleared for good; the reserve stays set so the ledger does not read a destroy. */
  private clearManager(asset: Asset): void {
    itxn
      .assetConfig({
        configAsset: asset,
        manager: Global.zeroAddress,
        reserve: Global.currentApplicationAddress,
        freeze: Global.zeroAddress,
        clawback: Global.zeroAddress,
        fee: 0,
      })
      .submit()
  }

  private checkPay(pay: gtxn.PaymentTxn): void {
    assert(pay.receiver === Global.currentApplicationAddress, 'pay the factory')
    assert(pay.sender === Txn.sender, 'payer is caller')
  }

  /**
   * Flow A, one app call: create the ASA, write the metadata, lock it, clear the manager.
   * `pay` covers the ASA minimum balance (0.1 ALGO) and `mbr`, the registry box MBR.
   * `separateLock`: true writes the metadata mutable and locks it with arc89_set_immutable,
   * false sets the immutable flag at creation. `am`: zero, or the ARC-89 hash (the registry checks it).
   */
  launch(pay: gtxn.PaymentTxn, registry: Application, name: string, unitName: string, url: bytes, am: bytes<32>, metadata: bytes, mbr: uint64, separateLock: boolean): uint64 {
    this.checkPay(pay)
    assert(pay.amount >= ASA_MBR + mbr, 'pay the ASA and registry box MBR')
    const asset = this.createToken(name, unitName, url, am)
    this.writeMetadata(registry, asset, separateLock ? IRR_NATIVE : IRR_NATIVE | IRR_IMMUTABLE, metadata, mbr, separateLock)
    this.clearManager(asset)
    return asset.id
  }

  /** Flow B, step 1: create the ASA with the ARC-89 hash of its future metadata in `am`. */
  create(pay: gtxn.PaymentTxn, name: string, unitName: string, url: bytes, am: bytes<32>): uint64 {
    this.checkPay(pay)
    assert(pay.amount >= ASA_MBR, 'pay the ASA MBR')
    return this.createToken(name, unitName, url, am).id
  }

  /**
   * Flow B, step 2, open to anyone: write the metadata (immutable at creation, as a nonzero `am`
   * requires) and clear the manager. The registry recomputes the ARC-89 hash and rejects a body that
   * does not match the ASA's `am`, so the caller cannot change what the launcher committed to.
   */
  publish(pay: gtxn.PaymentTxn, registry: Application, asset: Asset, metadata: bytes): void {
    assert(pay.receiver === Global.currentApplicationAddress, 'pay the factory')
    assert(asset.creator === Global.currentApplicationAddress, 'not our token')
    assert(asset.manager === Global.currentApplicationAddress, 'already published')
    this.writeMetadata(registry, asset, IRR_NATIVE | IRR_IMMUTABLE, metadata, pay.amount, false)
    this.clearManager(asset)
  }

  /**
   * Test hook, to show the trap on LocalNet: an AssetConfig with all four roles empty. The ledger
   * reads it as a destroy, and the factory may destroy (it is the manager and holds the whole supply).
   * Creator-only, so nobody else can destroy a token that is created but not yet published.
   */
  clearAllRoles(asset: Asset): void {
    assert(Txn.sender === Global.creatorAddress, 'test hook: creator only')
    assert(asset.creator === Global.currentApplicationAddress, 'not our token')
    itxn
      .assetConfig({
        configAsset: asset,
        manager: Global.zeroAddress,
        reserve: Global.zeroAddress,
        freeze: Global.zeroAddress,
        clawback: Global.zeroAddress,
        fee: 0,
      })
      .submit()
  }

  /** Empty call: carries extra box references for flow A (see run.ts). */
  pad(): void {}

  /** ARC-62: the supply outside the factory (the factory holds what is still on the curve). */
  @abimethod({ readonly: true })
  arc62_get_circulating_supply(asset_id: uint64): uint64 {
    const asset = Asset(asset_id)
    // the creator always holds the ASA: no opt-in to check
    return asset.total - asset.balance(Global.currentApplicationAddress)
  }
}

