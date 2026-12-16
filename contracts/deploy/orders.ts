import { AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import { QwoopOrdersClient, QwoopOrdersFactory } from '../clients/QwoopOrdersClient'
import type { Signer } from './deploy'

/**
 * QwoopOrders deploy. The orders app stands alone: no other Qwoop app points at it, it points only
 * at Tinyman v2 (to find an asset's pool) and at the treasury (the 1% fee), both fixed at create.
 * It can be deployed, or replaced by a new version, at any time without touching the factory.
 */

/** Minimum balance of an app account with nothing in it. */
export const APP_ACCOUNT_MBR = 100_000n

/** What one asset opt-in takes from the reserve (the asset holding minimum). */
export const OPT_IN_RESERVE = 100_000n

export const ORDERS_VERSION = 'qwoop-orders/1'

/**
 * Creates the orders app with its two fixed parameters, then funds its account: the app MBR plus
 * `reserve` microALGO for the asset opt-ins (one per asset ever traded, 0.1 ALGO each). More
 * reserve can be sent later by a plain payment from anyone (on mainnet, the treasury).
 */
export async function deployOrders(
  algorand: AlgorandClient,
  p: { deployer: Signer; tinyman: bigint; treasury: string; reserve: bigint; note?: string; onCreated?: (appId: bigint) => void },
): Promise<QwoopOrdersClient> {
  const orders = (
    await algorand.client.getTypedAppFactory(QwoopOrdersFactory, { defaultSender: p.deployer }).send.create.createApplication({
      args: { tinyman: p.tinyman, treasury: p.treasury },
      note: p.note ?? 'qwoop:orders:1',
    })
  ).appClient
  p.onCreated?.(orders.appId)
  await algorand.send.payment({ sender: p.deployer, receiver: orders.appAddress, amount: microAlgo(APP_ACCOUNT_MBR + p.reserve) })
  return orders
}

/** Reads back what a deploy must have produced; throws on the first difference. */
export async function checkOrders(
  algorand: AlgorandClient,
  orders: QwoopOrdersClient,
  want: { tinyman: bigint; treasury: string; reserve: bigint },
): Promise<void> {
  const g = await orders.state.global.getAll()
  if (g.tinyman !== want.tinyman) throw new Error(`orders: Tinyman is ${g.tinyman}, expected ${want.tinyman}`)
  if (g.treasury !== want.treasury) throw new Error(`orders: treasury is ${g.treasury}, expected ${want.treasury}`)
  if ((g.orderCount ?? 0n) !== 0n || (g.escrowedAlgo ?? 0n) !== 0n) throw new Error('orders: the app is not fresh (orders or escrow already there)')
  const version = (await orders.send.version({ args: [] })).return
  if (version !== ORDERS_VERSION) throw new Error(`orders: version ${version}, expected ${ORDERS_VERSION}`)
  const acct = await algorand.account.getInformation(orders.appAddress)
  if (acct.balance.microAlgo < APP_ACCOUNT_MBR + want.reserve) throw new Error(`orders: the app holds ${acct.balance.microAlgo}, expected at least ${APP_ACCOUNT_MBR + want.reserve}`)
}
