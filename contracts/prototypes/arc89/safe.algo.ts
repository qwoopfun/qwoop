/**
 * Arc89LaunchSafe: flow B of the prototype (create with a hash lock, then publish), with the gaps of
 * Arc89LaunchProto closed. LocalNet only for now; a reference pattern, not a Qwoop factory.
 *
 * 1. The registry is a template variable, so it is part of the program bytes: checking the deployed
 *    program against this source also checks which registry it writes to. Creation refuses an app id
 *    that does not exist.
 * 2. launch() refuses a zero `am` and builds the ASA URL itself from the registry's partial URI, so a
 *    launcher cannot point the ASA anywhere else. With `am` set, the registry rejects any body whose
 *    ARC-89 hash differs, so whoever calls publish() cannot change what the launcher committed to.
 * 3. Exact payments: launch() takes exactly the ASA and pending-box MBR; publish() takes exactly the MBR
 *    the registry quotes for that body, and forwards exactly that. Nothing is overpaid or left behind.
 * 4. Liveness: publish() is open for PUBLISH_WINDOW rounds after launch. After that, anyone may call
 *    abandon(), which destroys the ASA (the factory still holds the whole supply) and refunds the
 *    launcher everything launch() took. A token either gets its committed metadata or stops existing.
 *
 * No admin, no update, no delete: the methods below are the whole surface.
 */
import type { bytes, uint64 } from '@algorandfoundation/algorand-typescript'
import { abimethod, Account, Application, assert, Asset, BoxMap, Bytes, clone, Contract, Global, gtxn, itxn, op, TemplateVar, Txn } from '@algorandfoundation/algorand-typescript'
import { abiCall, Byte, DynamicBytes, Uint16, Uint64 as Arc4Uint64 } from '@algorandfoundation/algorand-typescript/arc4'
import type { AsaMetadataRegistry } from '@algorandfoundation/asa-metadata-registry-sdk/avm'

const SUPPLY: uint64 = 1_000_000_000_000_000
const DECIMALS: uint64 = 6
/** Reversible flags: bit 1, the ASA declares an ARC-62 circulating supply app. */
const REV_FLAGS: uint64 = 0b0000_0010
/** Irreversible flags: bit 1, ARC-89 native ASA; MSB, immutable metadata (a nonzero `am` requires it). */
const IRR_NATIVE_IMMUTABLE: uint64 = 0b1000_0010
/** What holding a new ASA adds to the factory's minimum balance. */
const ASA_MBR: uint64 = 100_000
/** The pending box: key "d" + 8-byte asset id; value the 8-byte deadline round and the 32-byte launcher. */
const PENDING_BOX_MBR: uint64 = 2_500 + 400 * (1 + 8 + 8 + 32)
/** What launch() takes, and what abandon() gives back. */
const LAUNCH_PAYMENT: uint64 = ASA_MBR + PENDING_BOX_MBR
/** The bounds a deployment's publish window must fall in (rounds). */
const MIN_WINDOW: uint64 = 1
const MAX_WINDOW: uint64 = 1_000_000
/** Rounds after launch during which publish() is open (set at deploy). */
const PUBLISH_WINDOW = TemplateVar<uint64>('PUBLISH_WINDOW')
/** The ARC-89 registry's app id (set at deploy, part of the program bytes). */
const REGISTRY = TemplateVar<uint64>('REGISTRY')

type Pending = { deadline: uint64; launcher: Account }

export class Arc89LaunchSafe extends Contract {
  /** Tokens created and not yet published or abandoned. */
  pending = BoxMap<uint64, Pending>({ keyPrefix: 'd' })

  @abimethod({ onCreate: 'require' })
  createApplication(): void {
    assert(PUBLISH_WINDOW >= MIN_WINDOW && PUBLISH_WINDOW <= MAX_WINDOW, 'window out of bounds')
    const [, registryExists] = op.AppParams.appCreator(Application(REGISTRY))
    assert(registryExists, 'registry does not exist')
  }

  /** The ASA: manager and reserve on this app, no freeze, no clawback, `am` the ARC-89 hash to come. */
  launch(pay: gtxn.PaymentTxn, name: string, unitName: string, am: bytes<32>): uint64 {
    assert(pay.receiver === Global.currentApplicationAddress, 'pay the factory')
    assert(pay.sender === Txn.sender, 'payer is caller')
    assert(pay.amount === LAUNCH_PAYMENT, 'pay exactly the ASA and pending box MBR')
    assert(am !== op.bzero(32), 'hash lock required')
    const partialUri = abiCall<typeof AsaMetadataRegistry.prototype.arc89_get_metadata_partial_uri>({ appId: REGISTRY, fee: 0 }).returnValue
    const asset = itxn
      .assetConfig({
        total: SUPPLY,
        decimals: DECIMALS,
        assetName: name,
        unitName: unitName,
        url: Bytes(partialUri.native).concat(Bytes('#arc89')),
        metadataHash: am,
        defaultFrozen: false,
        manager: Global.currentApplicationAddress,
        reserve: Global.currentApplicationAddress,
        fee: 0,
      })
      .submit().createdAsset
    this.pending(asset.id).value = { deadline: Global.round + PUBLISH_WINDOW, launcher: Txn.sender }
    return asset.id
  }

  /**
   * Open to anyone holding the committed body, until the window closes: write it (immutable) into the
   * registry and clear the manager. `pay` must be exactly the registry's quote for this body; the
   * pending box's MBR goes back to the caller (usually the launcher, in the same group).
   */
  publish(pay: gtxn.PaymentTxn, asset: Asset, metadata: bytes): void {
    assert(pay.receiver === Global.currentApplicationAddress, 'pay the factory')
    assert(pay.sender === Txn.sender, 'payer is caller')
    assert(this.pending(asset.id).exists, 'not pending')
    assert(Global.round <= this.pending(asset.id).value.deadline, 'publish window closed')
    const quote = abiCall<typeof AsaMetadataRegistry.prototype.arc89_get_metadata_mbr_delta>({
      appId: REGISTRY,
      args: [new Arc4Uint64(asset.id), new Uint16(metadata.length)],
      fee: 0,
    }).returnValue
    assert(quote.sign.asUint64() === 1, 'registry quote is not a charge')
    assert(pay.amount === quote.amount.asUint64(), 'pay exactly the registry quote')
    abiCall<typeof AsaMetadataRegistry.prototype.arc89_create_metadata>({
      appId: REGISTRY,
      args: [
        new Arc4Uint64(asset.id),
        new Byte(REV_FLAGS),
        new Byte(IRR_NATIVE_IMMUTABLE),
        new Uint16(metadata.length),
        new DynamicBytes(metadata),
        itxn.payment({ receiver: Application(REGISTRY).address, amount: pay.amount, fee: 0 }),
      ],
      fee: 0,
    })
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
    this.pending(asset.id).delete()
    itxn.payment({ receiver: Txn.sender, amount: PENDING_BOX_MBR, fee: 0 }).submit()
  }

  /**
   * After the window, anyone may end a token nobody published: the ASA is destroyed (legal while the
   * factory is its creator and manager and holds the whole supply, which no method ever moves) and the
   * launcher gets back what launch() took. That refund is above the 0.1 ALGO a closed account must be
   * paid, so the launcher closing their account cannot block it.
   */
  abandon(asset: Asset): void {
    assert(this.pending(asset.id).exists, 'not pending')
    const p = clone(this.pending(asset.id).value)
    assert(Global.round > p.deadline, 'publish window still open')
    assert(asset.balance(Global.currentApplicationAddress) === asset.total, 'supply moved')
    itxn.assetConfig({ configAsset: asset, fee: 0 }).submit()
    this.pending(asset.id).delete()
    itxn.payment({ receiver: p.launcher, amount: LAUNCH_PAYMENT, fee: 0 }).submit()
  }

  /** ARC-62: the supply outside the factory, for tokens this factory created. */
  @abimethod({ readonly: true })
  arc62_get_circulating_supply(asset_id: uint64): uint64 {
    const asset = Asset(asset_id)
    assert(asset.creator === Global.currentApplicationAddress, 'not a token of this factory')
    return asset.total - asset.balance(Global.currentApplicationAddress)
  }
}
