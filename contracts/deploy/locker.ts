import { AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import { QwoopLockerClient, QwoopLockerFactory } from '../clients/QwoopLockerClient'
import type { Signer } from './deploy'

/**
 * QwoopLocker deploy and the groups its callers send. The LocalNet tests run this same code, and
 * the web app should compose its groups the same way (see lockTokens).
 *
 * The locker stands alone: no other Qwoop app points at it and it points at none, so it can be
 * deployed (or replaced by a new version) at any time without touching the factory.
 */

/** Minimum balance of an app account with nothing in it. */
export const APP_ACCOUNT_MBR = 100_000n

/** Fees: one per transaction the caller sends plus one per inner transaction (fee pooling). */
export const LOCKER_FEES = { optIn: 2_000n, lock: 1_000n, withdraw: 3_000n, extend: 1_000n } as const

/** Creates the locker (bare create, no arguments: it has no parameters and no admin) and funds its account MBR. */
export async function deployLocker(
  algorand: AlgorandClient,
  p: { deployer: Signer; note?: string; onCreated?: (appId: bigint) => void },
): Promise<QwoopLockerClient> {
  const locker = (
    await algorand.client
      .getTypedAppFactory(QwoopLockerFactory, { defaultSender: p.deployer })
      .send.create.bare({ note: p.note ?? 'qwoop:locker:2' })
  ).appClient
  p.onCreated?.(locker.appId)
  await algorand.send.payment({ sender: p.deployer, receiver: locker.appAddress, amount: microAlgo(APP_ACCOUNT_MBR) })
  return locker
}

/**
 * Locks `amount` of `asset` from `owner` until `unlockAt` (unix seconds) in one atomic group:
 * [pay optInCost, optIn(asset)] only when the locker does not hold the ASA yet, then
 * [axfer amount, pay lockBoxMbr, lock(unlockAt)]. Returns the lock id.
 */
export async function lockTokens(
  algorand: AlgorandClient,
  locker: QwoopLockerClient,
  p: { owner: Signer; asset: bigint; amount: bigint; unlockAt: bigint; note?: string },
): Promise<bigint> {
  const app = locker.appAddress
  const ready = (await locker.send.isOptedIn({ sender: p.owner, args: { asset: p.asset } })).return!
  const boxMbr = (await locker.send.lockBoxMbr({ sender: p.owner, args: [] })).return!
  const group = algorand.newGroup()
  if (!ready) {
    const cost = (await locker.send.optInCost({ sender: p.owner, args: [] })).return!
    group.addAppCallMethodCall(
      await locker.params.optIn({
        sender: p.owner,
        args: { pay: algorand.createTransaction.payment({ sender: p.owner, receiver: app, amount: microAlgo(cost) }), asset: p.asset },
        staticFee: microAlgo(LOCKER_FEES.optIn),
      }),
    )
  }
  group.addAppCallMethodCall(
    await locker.params.lock({
      sender: p.owner,
      args: {
        axfer: algorand.createTransaction.assetTransfer({ sender: p.owner, receiver: app, assetId: p.asset, amount: p.amount }),
        pay: algorand.createTransaction.payment({ sender: p.owner, receiver: app, amount: microAlgo(boxMbr) }),
        unlockAt: p.unlockAt,
      },
      // lock reads the locker's holding of the ASA (version 2): the asset is named on the call itself
      assetReferences: [p.asset],
      staticFee: microAlgo(LOCKER_FEES.lock),
      ...(p.note ? { note: p.note } : {}),
    }),
  )
  const r = await group.send({ populateAppCallResources: true })
  return r.returns!.at(-1)!.returnValue as bigint
}

/** The owner takes a lock back once it is unlocked (tokens + the box MBR). */
export async function withdrawLock(locker: QwoopLockerClient, p: { owner: Signer; id: bigint; note?: string }): Promise<void> {
  await locker.send.withdraw({
    sender: p.owner,
    args: { id: p.id },
    staticFee: microAlgo(LOCKER_FEES.withdraw),
    populateAppCallResources: true,
    ...(p.note ? { note: p.note } : {}),
  })
}

/** The owner moves a lock's unlock time later. */
export async function extendLock(
  locker: QwoopLockerClient,
  p: { owner: Signer; id: bigint; newUnlockAt: bigint; note?: string },
): Promise<void> {
  await locker.send.extend({
    sender: p.owner,
    args: { id: p.id, newUnlockAt: p.newUnlockAt },
    staticFee: microAlgo(LOCKER_FEES.extend),
    populateAppCallResources: true,
    ...(p.note ? { note: p.note } : {}),
  })
}
