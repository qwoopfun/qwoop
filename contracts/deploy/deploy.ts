import { AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import algosdk from 'algosdk'
import { BurnVaultClient, BurnVaultFactory } from '../clients/BurnVaultClient'
import { QwoopBuybackClient, QwoopBuybackFactory } from '../clients/QwoopBuybackClient'
import { QwoopBuybackV2Client, QwoopBuybackV2Factory } from '../clients/QwoopBuybackV2Client'
import { QwoopFactoryClient, QwoopFactoryFactory } from '../clients/QwoopFactoryClient'
import { QwoopFactoryV2Client, QwoopFactoryV2Factory } from '../clients/QwoopFactoryV2Client'
import { QwoopRewardsClient, QwoopRewardsFactory } from '../clients/QwoopRewardsClient'
import { QwoopRewardsV2Client, QwoopRewardsV2Factory } from '../clients/QwoopRewardsV2Client'
import { POOL_BOOTSTRAP_FUNDING, poolProgram } from '../integration/helpers'
import { generated as arc89 } from '@algorandfoundation/asa-metadata-registry-sdk'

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

/**
 * ARC-89 ASA Metadata Registry app ids (the singleton of @algorandfoundation/asa-metadata-registry-sdk).
 * MainNet: not deployed yet (checked on chain on Dec 18, 2026: none of the trusted deployer's apps is
 * the registry), so there is no MainNet entry. A factory v2 made with 0 makes tokens without metadata.
 */
export const ARC89_REGISTRY = { testnet: 778_764_613n } as const

/**
 * What QwoopFactoryV2 assumes of the ARC-89 registry (its ARC89_KEY_SIZE, ARC89_HEADER_SIZE and
 * MAX_METADATA_BYTES, and the network's box MBR): publishMetadata pays the registry exactly
 * flatMbr + byteMbr x (keySize + headerSize + body), so a registry that counts otherwise would refuse
 * every publish (or keep the difference).
 */
export const ARC89_EXPECTED = { keySize: 8n, headerSize: 51n, flatMbr: 2_500n, byteMbr: 400n, minMaxMetadataSize: 2_000n } as const

/**
 * Reads an ARC-89 registry app on chain (simulated, nothing sent) and returns what does not match a
 * factory v2: the creator, the ARC-90 partial URI tokens must carry as their URL, and the sizes and
 * MBR the factory pays by. `netauth`: '' on MainNet, 'net:testnet', 'net:localnet'. Empty: all good.
 */
export async function arc89RegistryProblems(
  algorand: AlgorandClient,
  appId: bigint,
  want: { netauth: string; creator?: string; reader: string },
): Promise<{ problems: string[]; partialUri?: string }> {
  let creator: string
  try {
    creator = (await algorand.app.getById(appId)).creator.toString()
  } catch {
    return { problems: [`app ${appId} was not found`] }
  }
  const problems: string[] = []
  if (want.creator !== undefined && creator !== want.creator) problems.push(`app ${appId} was created by ${creator}, not by the ARC-89 trusted deployer ${want.creator}`)
  const client = new arc89.AsaMetadataRegistryClient({ algorand, appId, defaultSender: want.reader })
  let p: { keySize: number | bigint; headerSize: number | bigint; maxMetadataSize: number | bigint; flatMbr: bigint; byteMbr: bigint }
  let partialUri: string
  try {
    p = (await client.send.arc89GetMetadataRegistryParameters()).return!
    partialUri = (await client.send.arc89GetMetadataPartialUri()).return!
  } catch (e) {
    return { problems: [...problems, `app ${appId} does not answer as an ARC-89 registry: ${(e as Error).message.split('\n')[0]}`] }
  }
  const prefix = want.netauth === '' ? 'algorand://' : `algorand://${want.netauth}/`
  if (partialUri !== `${prefix}app/${appId}?box=`) problems.push(`partial URI ${partialUri}, expected ${prefix}app/${appId}?box=`)
  const checks: [string, bigint, bigint][] = [
    ['keySize', BigInt(p.keySize), ARC89_EXPECTED.keySize],
    ['headerSize', BigInt(p.headerSize), ARC89_EXPECTED.headerSize],
    ['flatMbr', BigInt(p.flatMbr), ARC89_EXPECTED.flatMbr],
    ['byteMbr', BigInt(p.byteMbr), ARC89_EXPECTED.byteMbr],
  ]
  for (const [k, got, exp] of checks) if (got !== exp) problems.push(`registry ${k} = ${got}, the factory pays by ${exp}`)
  if (BigInt(p.maxMetadataSize) < ARC89_EXPECTED.minMaxMetadataSize) problems.push(`registry maxMetadataSize = ${p.maxMetadataSize}, below the factory's ${ARC89_EXPECTED.minMaxMetadataSize}`)
  return { problems, partialUri }
}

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
 * `metadataRegistry`: the ARC-89 registry app (0 or left out: no token metadata).
 */
export async function deployFactoryV2(
  algorand: AlgorandClient,
  p: { deployer: Signer; tinyman: bigint; nfdRegistry: bigint; nodeOperator: string; metadataRegistry?: bigint },
  live: Deployment,
): Promise<QwoopFactoryV2Client> {
  const factory = (
    await algorand.client.getTypedAppFactory(QwoopFactoryV2Factory, { defaultSender: p.deployer }).send.create.createApplication({
      args: {
        platform: live.buyback.appAddress.toString(),
        burnVault: live.burnVault.appId,
        tinyman: p.tinyman,
        nfdRegistry: p.nfdRegistry,
        nodeOperator: p.nodeOperator,
        rewards: live.rewards.appAddress.toString(),
        // 0 (the default): tokens without ARC-89 metadata, launched exactly as before
        metadataRegistry: p.metadataRegistry ?? 0n,
      },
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

// ---------------------------------------------------------------- v2: buyback with locked liquidity, rewards with the buyback share at activation

/** App account MBR plus the buyback v2's two holdings ($QWOOP and its LP). */
export const BUYBACK_V2_FUNDING = 300_000n

/** QwoopBuybackV2's MIN_SPEND: setToken refuses a pool whose poke cap at the start is below it. */
export const BUYBACK_V2_MIN_SPEND = 5_000_000n

/**
 * The (asset, ALGO) Tinyman v2 pool as QwoopBuybackV2.setToken reads it: the ALGO reserve, the pool
 * fee (30 bps when the pool does not say) and the cap a poke has at the starting anchor,
 * floor(reserve × fee / 20,000). setToken refuses the pool when `cap` < BUYBACK_V2_MIN_SPEND.
 */
export async function buybackV2PoolDepth(
  algorand: AlgorandClient,
  tinyman: bigint,
  asset: bigint,
): Promise<{ algoReserve: bigint; feeBps: bigint; cap: bigint; deepEnough: boolean }> {
  const pool = algorand.account.logicsig(poolProgram(tinyman, asset)).addr
  const local = await algorand.app.getLocalState(tinyman, pool)
  const num = (k: string): bigint | undefined => (local[k] as { value?: bigint } | undefined)?.value
  const algoReserve = num('asset_2_reserves') ?? 0n
  const feeBps = num('total_fee_share') ?? 30n
  const cap = (algoReserve * feeBps) / 20_000n
  return { algoReserve, feeBps, cap, deepEnough: cap >= BUYBACK_V2_MIN_SPEND }
}

/**
 * QwoopBuybackV2 (`qwoop-buyback/2`): created and funded for its account and its two opt-ins.
 * `lpBps` of each spend adds liquidity (locked here, fees-only harvest); the rest burns.
 */
export async function deployBuybackV2(
  algorand: AlgorandClient,
  p: { deployer: Signer; treasury: string; treasuryBps: bigint; lpBps: bigint; burnVault: bigint; tinyman: bigint },
): Promise<QwoopBuybackV2Client> {
  const buyback = (
    await algorand.client.getTypedAppFactory(QwoopBuybackV2Factory, { defaultSender: p.deployer }).send.create.createApplication({
      args: { treasury: p.treasury, treasuryBps: p.treasuryBps, lpBps: p.lpBps, burnVault: p.burnVault, tinyman: p.tinyman },
      note: 'qwoop:buyback:2',
    })
  ).appClient
  await algorand.send.payment({ sender: p.deployer, receiver: buyback.appAddress, amount: microAlgo(BUYBACK_V2_FUNDING) })
  return buyback
}

/** QwoopRewardsV2 (`qwoop-rewards/2`), paying its over-the-cap share to `buyback` when a root goes live. */
export async function deployRewardsV2(
  algorand: AlgorandClient,
  p: { deployer: Signer; buyback: string; poster: string; guardian: string },
): Promise<QwoopRewardsV2Client> {
  const rewards = (
    await algorand.client.getTypedAppFactory(QwoopRewardsV2Factory, { defaultSender: p.deployer }).send.create.createApplication({
      args: { buyback: p.buyback, poster: p.poster, guardian: p.guardian },
      note: 'qwoop:rewards:2',
    })
  ).appClient
  await algorand.send.payment({ sender: p.deployer, receiver: rewards.appAddress, amount: microAlgo(APP_ACCOUNT_MBR) })
  return rewards
}

/**
 * A QwoopFactoryV2 whose platform is a QwoopBuybackV2 (and whose surplus goes to a QwoopRewardsV2),
 * then the buyback's setFactory. Same BurnVault and Tinyman as the live deployment.
 */
export async function deployFactoryForBuybackV2(
  algorand: AlgorandClient,
  p: { deployer: Signer; burnVault: bigint; tinyman: bigint; nfdRegistry: bigint; nodeOperator: string; rewards: string; metadataRegistry?: bigint },
  buyback: QwoopBuybackV2Client,
): Promise<QwoopFactoryV2Client> {
  const factory = (
    await algorand.client.getTypedAppFactory(QwoopFactoryV2Factory, { defaultSender: p.deployer }).send.create.createApplication({
      args: {
        platform: buyback.appAddress.toString(),
        burnVault: p.burnVault,
        tinyman: p.tinyman,
        nfdRegistry: p.nfdRegistry,
        nodeOperator: p.nodeOperator,
        rewards: p.rewards,
        metadataRegistry: p.metadataRegistry ?? 0n,
      },
      note: 'qwoop:factory:2:buyback-2',
    })
  ).appClient
  await algorand.send.payment({ sender: p.deployer, receiver: factory.appAddress, amount: microAlgo(APP_ACCOUNT_MBR) })
  await buyback.send.setFactory({ sender: p.deployer, args: { factory: factory.appId }, populateAppCallResources: true })
  return factory
}

/** Once, by the deployer: $QWOOP's ASA (graduated, its pool live, the BurnVault holding it). */
export async function setTokenV2(buyback: QwoopBuybackV2Client, deployer: Signer, asset: bigint): Promise<void> {
  await buyback.send.setToken({
    sender: deployer,
    args: { asset },
    coverAppCallInnerTransactionFees: true,
    maxFee: microAlgo(5_000),
    populateAppCallResources: true,
  })
}

/** Anyone: one buyback v2 step (a view call in front lends its reference slots, as in poke). */
export async function pokeV2(buyback: QwoopBuybackV2Client, caller: Signer): Promise<void> {
  await buyback
    .newGroup()
    .spendable({ sender: caller, args: [], maxFee: microAlgo(2_000) })
    .poke({ sender: caller, args: [], assetReferences: [0n], maxFee: microAlgo(100_000) })
    .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
}

/** Anyone: the locked LP's trading fees out (the $QWOOP burned, the ALGO to the treasury). Returns the LP removed. */
export async function harvestV2(buyback: QwoopBuybackV2Client, caller: Signer): Promise<bigint> {
  const res = await buyback
    .newGroup()
    .spendable({ sender: caller, args: [], maxFee: microAlgo(2_000) })
    .harvest({ sender: caller, args: [], assetReferences: [0n], maxFee: microAlgo(30_000) })
    .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
  return res.returns[1] as bigint
}

// ---------------------------------------------------------------- the v2 set next to the live v1 (the mainnet move)

/** What the v2 set is wired to: the live v1's treasury, BurnVault, Tinyman, roles and $QWOOP. */
export interface V2SetParams {
  deployer: Signer
  treasury: string
  treasuryBps: bigint
  /** Share of each spend added as locked liquidity, in bps (0..5000); the rest burns. */
  lpBps: bigint
  burnVault: bigint
  tinyman: bigint
  nfdRegistry: bigint
  /** The ARC-89 ASA Metadata Registry app, or 0: the factory v2 then makes tokens without metadata (immutable choice). */
  metadataRegistry: bigint
  nodeOperator: string
  rewardsPoster: string
  rewardsGuardian: string
  /** $QWOOP's ASA: graduated, its Tinyman pool live, the BurnVault holding it. */
  asset: bigint
}

/** App ids a run already created: a run that stopped halfway passes them back, so no app is made twice. */
export interface V2Progress {
  buyback?: bigint
  rewards?: bigint
  factory?: bigint
}

export interface V2Set {
  buyback: QwoopBuybackV2Client
  rewards: QwoopRewardsV2Client
  factory: QwoopFactoryV2Client
}

/** Pays `address` up to `target` microAlgo, if it holds less (a resumed run tops up what a failed one left). */
async function topUp(algorand: AlgorandClient, from: Signer, address: algosdk.Address, target: bigint): Promise<void> {
  const have = (await algorand.account.getInformation(address)).balance.microAlgo
  if (have < target) await algorand.send.payment({ sender: from, receiver: address, amount: microAlgo(target - have) })
}

/** A resumed app id must be one of the deployer's: never wire someone else's app into the set. */
async function ownApp(algorand: AlgorandClient, appId: bigint, deployer: Signer, name: string): Promise<void> {
  const app = await algorand.app.getById(appId)
  if (app.creator.toString() !== deployer.toString()) throw new Error(`${name} ${appId} was created by ${app.creator.toString()}, not by the deployer ${deployer.toString()}`)
}

/**
 * Deploys the v2 set next to a live v1, in the only order that works with immutable apps:
 *   QwoopBuybackV2 (funded for its account and two holdings) -> setToken($QWOOP) ->
 *   QwoopRewardsV2 (its buyback share to the buyback v2) -> QwoopFactoryV2 (platform = buyback v2,
 *   rewards = rewards v2, the v1 BurnVault and Tinyman) -> buyback.setFactory.
 * Every step reads the chain first and is skipped when done, so a run that failed halfway continues
 * from the ids it printed (`progress`) and never creates a second app. `onCreated` runs as soon as
 * an app exists, before the next transaction.
 */
export async function deployV2Set(
  algorand: AlgorandClient,
  p: V2SetParams,
  progress: V2Progress = {},
  onCreated?: (name: 'buyback' | 'rewards' | 'factory', appId: bigint) => void,
): Promise<V2Set> {
  const opts = { defaultSender: p.deployer }

  // setToken would refuse a shallow pool: check before the first app exists, not after
  if (!progress.buyback) {
    const depth = await buybackV2PoolDepth(algorand, p.tinyman, p.asset)
    if (!depth.deepEnough) {
      throw new Error(
        `the $QWOOP pool is too small for the buyback v2: ${depth.algoReserve} microAlgo at ${depth.feeBps} bps gives a poke cap of ${depth.cap}, below ${BUYBACK_V2_MIN_SPEND}. Nothing was sent.`,
      )
    }
  }

  let buyback: QwoopBuybackV2Client
  if (progress.buyback) {
    await ownApp(algorand, progress.buyback, p.deployer, 'buyback v2')
    buyback = algorand.client.getTypedAppClientById(QwoopBuybackV2Client, { appId: progress.buyback, ...opts })
  } else {
    buyback = (
      await algorand.client.getTypedAppFactory(QwoopBuybackV2Factory, opts).send.create.createApplication({
        args: { treasury: p.treasury, treasuryBps: p.treasuryBps, lpBps: p.lpBps, burnVault: p.burnVault, tinyman: p.tinyman },
        note: 'qwoop:buyback:2',
      })
    ).appClient
    onCreated?.('buyback', buyback.appId)
  }
  if (!(await buyback.state.global.tokenSet())) {
    await topUp(algorand, p.deployer, buyback.appAddress, BUYBACK_V2_FUNDING)
    await setTokenV2(buyback, p.deployer, p.asset)
  }

  let rewards: QwoopRewardsV2Client
  if (progress.rewards) {
    await ownApp(algorand, progress.rewards, p.deployer, 'rewards v2')
    rewards = algorand.client.getTypedAppClientById(QwoopRewardsV2Client, { appId: progress.rewards, ...opts })
  } else {
    rewards = (
      await algorand.client.getTypedAppFactory(QwoopRewardsV2Factory, opts).send.create.createApplication({
        args: { buyback: buyback.appAddress.toString(), poster: p.rewardsPoster, guardian: p.rewardsGuardian },
        note: 'qwoop:rewards:2',
      })
    ).appClient
    onCreated?.('rewards', rewards.appId)
  }
  await topUp(algorand, p.deployer, rewards.appAddress, APP_ACCOUNT_MBR)

  let factory: QwoopFactoryV2Client
  if (progress.factory) {
    await ownApp(algorand, progress.factory, p.deployer, 'factory v2')
    factory = algorand.client.getTypedAppClientById(QwoopFactoryV2Client, { appId: progress.factory, ...opts })
  } else {
    factory = (
      await algorand.client.getTypedAppFactory(QwoopFactoryV2Factory, opts).send.create.createApplication({
        args: {
          platform: buyback.appAddress.toString(),
          burnVault: p.burnVault,
          tinyman: p.tinyman,
          nfdRegistry: p.nfdRegistry,
          nodeOperator: p.nodeOperator,
          rewards: rewards.appAddress.toString(),
          metadataRegistry: p.metadataRegistry,
        },
        note: 'qwoop:factory:2:buyback-2',
      })
    ).appClient
    onCreated?.('factory', factory.appId)
  }
  await topUp(algorand, p.deployer, factory.appAddress, APP_ACCOUNT_MBR)

  if (((await buyback.state.global.factory()) ?? 0n) === 0n) {
    await buyback.send.setFactory({ sender: p.deployer, args: { factory: factory.appId }, populateAppCallResources: true })
  }
  return { buyback, rewards, factory }
}

/**
 * Reads the v2 set back from the chain: every parameter, the wiring between the three apps and
 * their version strings. Returns the mismatches (empty when all is as wanted).
 */
export async function v2WiringProblems(set: V2Set, want: Omit<V2SetParams, 'deployer'>): Promise<string[]> {
  const b = await set.buyback.state.global.getAll()
  const r = await set.rewards.state.global.getAll()
  const f = await set.factory.state.global.getAll()
  const checks: [string, unknown, unknown][] = [
    ['buyback.version', (await set.buyback.send.version()).return, 'qwoop-buyback/2'],
    ['buyback.treasury', b.treasury, want.treasury],
    ['buyback.treasuryBps', b.treasuryBps, want.treasuryBps],
    ['buyback.lpBps', b.lpBps, want.lpBps],
    ['buyback.burnVault', b.burnVault, want.burnVault],
    ['buyback.tinyman', b.tinyman, want.tinyman],
    ['buyback.tokenSet', b.tokenSet, 1n],
    ['buyback.asset', b.asset, want.asset],
    ['buyback.factory', b.factory, set.factory.appId],
    ['rewards.version', (await set.rewards.send.version()).return, 'qwoop-rewards/2'],
    ['rewards.buyback', r.buyback, set.buyback.appAddress.toString()],
    ['rewards.poster', r.poster, want.rewardsPoster],
    ['rewards.guardian', r.guardian, want.rewardsGuardian],
    ['factory.version', (await set.factory.send.version()).return, 'qwoop-factory/2'],
    ['factory.platform', f.platform, set.buyback.appAddress.toString()],
    ['factory.burnVault', f.burnVault, want.burnVault],
    ['factory.tinyman', f.tinyman, want.tinyman],
    ['factory.nfdRegistry', f.nfdRegistry, want.nfdRegistry],
    ['factory.metadataRegistry', f.metadataRegistry, want.metadataRegistry],
    ['factory.nodeOperator', f.nodeOperator, want.nodeOperator],
    ['factory.rewards', f.rewards, set.rewards.appAddress.toString()],
  ]
  return checks.filter(([, got, exp]) => String(got) !== String(exp)).map(([k, got, exp]) => `${k} = ${String(got)}, expected ${String(exp)}`)
}

/**
 * The code on chain is the code in this commit: the app's approval and clear programs, read back
 * from algod, must equal the TEAL in smart_contracts/artifacts compiled by the same node. Returns
 * the sha256 of the approval program (anyone can recompute it from GET /v2/applications/<id>).
 */
export async function verifyAppCode(algorand: AlgorandClient, appId: bigint, artifact: string): Promise<string> {
  const algod = algorand.client.algod
  const params = (await algod.getApplicationByID(appId).do()).params
  if (!params) throw new Error(`app ${appId} not found`)
  const compile = async (part: 'approval' | 'clear') => {
    const teal = readFileSync(new URL(`../smart_contracts/artifacts/${artifact}.${part}.teal`, import.meta.url), 'utf8')
    return new Uint8Array(Buffer.from((await algod.compile(teal).do()).result, 'base64'))
  }
  const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i])
  if (!same(params.approvalProgram, await compile('approval'))) throw new Error(`app ${appId}: the approval program on chain is not the compiled TEAL of ${artifact} in this commit`)
  if (!same(params.clearStateProgram, await compile('clear'))) throw new Error(`app ${appId}: the clear program on chain is not the compiled TEAL of ${artifact} in this commit`)
  return createHash('sha256').update(params.approvalProgram).digest('hex')
}
