import { AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import algosdk from 'algosdk'
import { BurnVaultClient, BurnVaultFactory } from '../clients/BurnVaultClient'
import { QwoopBuybackClient, QwoopBuybackFactory } from '../clients/QwoopBuybackClient'
import { QwoopFactoryClient, QwoopFactoryFactory } from '../clients/QwoopFactoryClient'
import { QwoopFactoryV2Client, QwoopFactoryV2Factory } from '../clients/QwoopFactoryV2Client'
import { QwoopRewardsClient, QwoopRewardsFactory } from '../clients/QwoopRewardsClient'
import { POOL_BOOTSTRAP_FUNDING, poolProgram } from '../integration/helpers'

/**
 * Deploys Qwoop in the only order that works with immutable apps:
 *   BurnVault -> QwoopBuyback (treasury, share, vault, Tinyman) -> QwoopRewards (buyback, poster,
 *   guardian) -> QwoopFactory (platform = the buyback, vault, Tinyman, rewards) ->
 *   buyback.setFactory(factory).
 * `setToken` comes later, once $QWOOP is launched on the factory (see setToken below).
 * The integration tests run this same code, so the deploy is tested on LocalNet.
 */

/** Tinyman v2 validator app ids. */
export const TINYMAN = { mainnet: 1_002_541_853n, testnet: 148_607_000n } as const

/** NFD registry app ids (the same ones Reti's pools link through). */
export const NFD_REGISTRY = { mainnet: 760_937_186n, testnet: 84_366_825n } as const

export type Signer = algosdk.Address & { signer: algosdk.TransactionSigner }

export interface DeployParams {
  deployer: Signer
  /** The treasury (a Falcon account on mainnet). */
  treasury: string
  /** Share of the platform fees kept by the treasury, in bps (0..5000). The rest buys and burns $QWOOP. */
  treasuryBps: bigint
  tinyman: bigint
  /** NFD registry app id, or 0 where there is none (LocalNet): linkToNfd then refuses. */
  nfdRegistry: bigint
  /** May put the factory's ALGO online for consensus, nothing else (default: the treasury). */
  nodeOperator?: string
  /** Posts the weekly cashback roots (the keeper's account; default: the treasury). */
  rewardsPoster?: string
  /** Can only cancel a cashback root before it goes live (default: the treasury). */
  rewardsGuardian?: string
  /** Called right after each app is created, before the next transaction, so no id is ever lost. */
  onCreated?: (name: 'burnVault' | 'buyback' | 'rewards' | 'factory', appId: bigint) => void
}

export interface Deployment {
  burnVault: BurnVaultClient
  buyback: QwoopBuybackClient
  factory: QwoopFactoryClient
  rewards: QwoopRewardsClient
}

/** Minimum balance of an app account with nothing in it. */
const APP_ACCOUNT_MBR = 100_000n

export async function deployQwoop(algorand: AlgorandClient, p: DeployParams): Promise<Deployment> {
  const fund = (receiver: string | algosdk.Address) =>
    algorand.send.payment({ sender: p.deployer, receiver, amount: microAlgo(APP_ACCOUNT_MBR) })

  const burnVault = (await algorand.client.getTypedAppFactory(BurnVaultFactory, { defaultSender: p.deployer }).send.create.bare()).appClient
  p.onCreated?.('burnVault', burnVault.appId)
  await fund(burnVault.appAddress)

  const buyback = (
    await algorand.client.getTypedAppFactory(QwoopBuybackFactory, { defaultSender: p.deployer }).send.create.createApplication({
      args: { treasury: p.treasury, treasuryBps: p.treasuryBps, burnVault: burnVault.appId, tinyman: p.tinyman },
    })
  ).appClient
  p.onCreated?.('buyback', buyback.appId)
  await fund(buyback.appAddress)

  const rewards = (
    await algorand.client.getTypedAppFactory(QwoopRewardsFactory, { defaultSender: p.deployer }).send.create.createApplication({
      args: { buyback: buyback.appAddress.toString(), poster: p.rewardsPoster ?? p.treasury, guardian: p.rewardsGuardian ?? p.treasury },
    })
  ).appClient
  p.onCreated?.('rewards', rewards.appId)
  await fund(rewards.appAddress)

  const factory = (
    await algorand.client.getTypedAppFactory(QwoopFactoryFactory, { defaultSender: p.deployer }).send.create.createApplication({
      args: { platform: buyback.appAddress.toString(), burnVault: burnVault.appId, tinyman: p.tinyman, nfdRegistry: p.nfdRegistry, nodeOperator: p.nodeOperator ?? p.treasury, rewards: rewards.appAddress.toString() },
    })
  ).appClient
  p.onCreated?.('factory', factory.appId)
  await fund(factory.appAddress)

  await buyback.send.setFactory({ sender: p.deployer, args: { factory: factory.appId }, populateAppCallResources: true })
  return { burnVault, buyback, factory, rewards }
}

/**
 * A later factory version next to a live deployment (the contracts are immutable: a fix is a new
 * factory, and the old one keeps trading). It shares everything else: its platform address is the
 * same buyback, so its fees reach the same buy and burn; its surplus goes to the same QwoopRewards;
 * same BurnVault and Tinyman. The buyback's setFactory stays on the first factory (it is set once),
 * so the keeper sweeps the new factory's platform fees itself. The LocalNet tests deploy v1's code
 * as a second version; a real v2 would pass its own typed factory here.
 */
export async function deployFactoryVersion(
  algorand: AlgorandClient,
  p: { deployer: Signer; tinyman: bigint; nfdRegistry: bigint; nodeOperator: string; version: string },
  live: Deployment,
): Promise<QwoopFactoryClient> {
  const factory = (
    await algorand.client.getTypedAppFactory(QwoopFactoryFactory, { defaultSender: p.deployer }).send.create.createApplication({
      args: { platform: live.buyback.appAddress.toString(), burnVault: live.burnVault.appId, tinyman: p.tinyman, nfdRegistry: p.nfdRegistry, nodeOperator: p.nodeOperator, rewards: live.rewards.appAddress.toString() },
      // names the version on chain, and keeps the create distinct from the first factory's (same sender and arguments)
      note: `qwoop:factory:${p.version}`,
    })
  ).appClient
  await algorand.send.payment({ sender: p.deployer, receiver: factory.appAddress, amount: microAlgo(APP_ACCOUNT_MBR) })
  return factory
}

/**
 * QwoopFactoryV2 (`qwoop-factory/2`, vested window shares) next to a live deployment, wired exactly
 * like deployFactoryVersion: same buyback as platform, same QwoopRewards, BurnVault and Tinyman.
 * Its own ARC-56 and typed client: the 1.1 client keeps talking to the 1.1 factory unchanged.
 */
export async function deployFactoryV2(
  algorand: AlgorandClient,
  p: { deployer: Signer; tinyman: bigint; nfdRegistry: bigint; nodeOperator: string },
  live: Deployment,
): Promise<QwoopFactoryV2Client> {
  const factory = (
    await algorand.client.getTypedAppFactory(QwoopFactoryV2Factory, { defaultSender: p.deployer }).send.create.createApplication({
      args: { platform: live.buyback.appAddress.toString(), burnVault: live.burnVault.appId, tinyman: p.tinyman, nfdRegistry: p.nfdRegistry, nodeOperator: p.nodeOperator, rewards: live.rewards.appAddress.toString() },
      note: 'qwoop:factory:2',
    })
  ).appClient
  await algorand.send.payment({ sender: p.deployer, receiver: factory.appAddress, amount: microAlgo(APP_ACCOUNT_MBR) })
  return factory
}

/** What set-token prints before it asks for the go-ahead. */
export interface QwoopLaunchInfo {
  assetName: string
  unitName: string
  creator: string
  launchRound: bigint
  /** Tokens of the creator's first buy, locked in the curve. */
  creatorLocked: bigint
}

/**
 * Checks, before the irreversible setToken, that launch `launchId` on `factory` is OUR $QWOOP:
 * its ASA is `assetId`, unit QWOOP, created by the factory, and the launch was made by `team` (the
 * team address). Anyone can launch a token named Qwoop with the unit QWOOP on the factory, but
 * only the team's key can make a launch whose creator is the team address. Throws on any mismatch.
 */
export async function checkQwoopLaunch(
  algorand: AlgorandClient,
  factory: QwoopFactoryClient,
  p: { launchId: bigint; assetId: bigint; team: string },
): Promise<QwoopLaunchInfo> {
  const factoryAddress = factory.appAddress.toString()
  const curve = (await factory.send.getCurve({ args: { launchId: p.launchId } })).return
  if (!curve) throw new Error(`launch ${p.launchId} not found on factory ${factory.appId}`)
  if (curve.asset !== p.assetId) throw new Error(`launch ${p.launchId} is ASA ${curve.asset}, not ${p.assetId}: check the launch id`)
  if (curve.creator !== p.team) {
    throw new Error(`launch ${p.launchId} was made by ${curve.creator}, not by the team ${p.team}: a copy, not our $QWOOP`)
  }
  const asa = await algorand.asset.getById(p.assetId)
  if (asa.unitName !== 'QWOOP') throw new Error(`ASA ${p.assetId} has unit name ${asa.unitName ?? '(none)'}, not QWOOP`)
  if (asa.creator !== factoryAddress) throw new Error(`ASA ${p.assetId} was created by ${asa.creator}, not by the factory ${factoryAddress}`)
  return { assetName: asa.assetName ?? '', unitName: asa.unitName, creator: curve.creator, launchRound: curve.launchRound, creatorLocked: curve.creatorLocked }
}

/**
 * Asks on the terminal and resolves true only if the answer is exactly `expected` (trimmed).
 * For the mainnet scripts only: a go-ahead typed by the owner, never a default.
 */
export async function confirmTyped(question: string, expected: string): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(question)).trim() === expected
  } finally {
    rl.close()
  }
}

/** After $QWOOP is launched on the factory: tell the buyback which launch it buys. Once, by the deployer. */
export async function setToken(buyback: QwoopBuybackClient, deployer: Signer, launchId: bigint): Promise<void> {
  await buyback.send.setToken({
    sender: deployer,
    args: { launchId },
    coverAppCallInnerTransactionFees: true,
    maxFee: microAlgo(5_000),
    populateAppCallResources: true,
  })
}

/**
 * Anyone: one buyback step. The fee covers every inner transaction; the reward pays it back.
 * poke touches more accounts, apps and boxes than one app call may reference (8), so a cheap
 * read-only call goes in front of it: the group shares the references of both.
 */
export async function poke(buyback: QwoopBuybackClient, caller: Signer): Promise<void> {
  await buyback
    .newGroup()
    .spendable({ sender: caller, args: [], maxFee: microAlgo(2_000) })
    .poke({ sender: caller, args: [], maxFee: microAlgo(50_000) })
    .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
}

/**
 * LocalNet only: Tinyman v2 from the mainnet bytecode (integration/tinyman, sha256 checked by the
 * tests), so graduation and the buyback run against the real pool code.
 */
export async function deployTinymanLocal(algorand: AlgorandClient, deployer: Signer): Promise<{ appId: bigint; appAddress: algosdk.Address }> {
  const { readFileSync } = await import('node:fs')
  const file = (name: string) => new Uint8Array(readFileSync(new URL(`../integration/tinyman/${name}`, import.meta.url)))
  const tm = await algorand.send.appCreate({
    sender: deployer,
    approvalProgram: file('amm_approval.teal.tok'),
    clearStateProgram: file('amm_clear_state.teal.tok'),
    schema: { globalInts: 0, globalByteSlices: 3, localInts: 12, localByteSlices: 2 },
    extraProgramPages: 3,
  })
  await algorand.send.payment({ sender: deployer, receiver: tm.appAddress, amount: microAlgo(1_000_000) })
  return { appId: tm.appId, appAddress: tm.appAddress }
}

/**
 * Anyone, after graduation: send the trading fees the locked LP earned on Tinyman to the creator,
 * the platform and the BurnVault. Returns the LP removed.
 * ALGO (asset 0) must be in this call's own asset references: the inner remove_liquidity names
 * both pool assets, and an inner transaction may only name assets the outer one made available.
 * With the token alone, Tinyman v2 does a single-asset withdrawal and pays no ALGO.
 */
export async function harvest(factory: QwoopFactoryClient, caller: Signer, launchId: bigint): Promise<bigint> {
  // The pool, Tinyman, the BurnVault, the token, the LP, ALGO and the curve box are more references
  // than one app call may hold (8): a cheap read-only call in front shares its slots, as in poke.
  const res = await factory
    .newGroup()
    .curveBoxMbr({ sender: caller, args: [], maxFee: microAlgo(2_000) })
    .harvest({ sender: caller, args: { launchId }, assetReferences: [0n], maxFee: microAlgo(20_000) })
    .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
  return res.returns[1] as bigint
}

/**
 * Anyone, once a curve is complete: one group that bootstraps the token's Tinyman v2 pool (unless
 * someone already did) and calls `graduate`. The caller pays the bootstrap (~0.94 ALGO) and the
 * opt-ins, and gets the 2 ALGO graduation reward back from the token's liquidity fund.
 * When the pool exists already, a cheap view call takes the bootstrap's place in the group: it
 * gives the graduate call room for its references.
 */
export async function graduate(algorand: AlgorandClient, factory: QwoopFactoryClient, caller: Signer, launchId: bigint, tinyman: bigint): Promise<void> {
  const asset = (await factory.send.getCurve({ sender: caller, args: { launchId } })).return!.asset
  const pool = algorand.account.logicsig(poolProgram(tinyman, asset))
  const cost = (await factory.send.graduationCost({ sender: caller, args: { launchId } })).return!
  const bootstrapped = await algorand.client.algod
    .accountApplicationInformation(pool.addr, tinyman)
    .do()
    .then(() => true)
    .catch(() => false)
  const group = algorand.newGroup()
  if (bootstrapped) {
    group.addAppCallMethodCall(await factory.params.holderBoxMbr({ sender: caller, args: [] }))
  } else {
    group
      .addPayment({ sender: caller, receiver: pool, amount: microAlgo(POOL_BOOTSTRAP_FUNDING) })
      .addAppCall({
        sender: pool,
        appId: tinyman,
        onComplete: algosdk.OnApplicationComplete.OptInOC,
        args: [new TextEncoder().encode('bootstrap')],
        assetReferences: [asset, 0n],
        rekeyTo: algosdk.getApplicationAddress(tinyman),
        staticFee: microAlgo(0),
      })
  }
  group.addAppCallMethodCall(
    await factory.params.graduate({
      sender: caller,
      args: {
        pay: algorand.createTransaction.payment({ sender: caller, receiver: factory.appAddress, amount: microAlgo(cost) }),
        launchId,
        pool: pool.addr.toString(),
      },
      // covers the bootstrap and every inner transaction (fee pooling)
      staticFee: microAlgo(bootstrapped ? 30_000 : 40_000),
    }),
  )
  await group.send({ populateAppCallResources: true })
}
