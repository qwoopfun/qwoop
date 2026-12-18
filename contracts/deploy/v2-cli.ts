import { AlgorandClient, Config } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import algosdk from 'algosdk'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { QwoopBuybackClient } from '../clients/QwoopBuybackClient'
import { QwoopFactoryClient } from '../clients/QwoopFactoryClient'
import { QwoopRewardsClient } from '../clients/QwoopRewardsClient'
import { MAINNET_TRUSTED_DEPLOYER_ADDR, TESTNET_TRUSTED_DEPLOYER_ADDR } from '@algorandfoundation/asa-metadata-registry-sdk'
import { ARC89_REGISTRY, BUYBACK_V2_MIN_SPEND, type V2Progress, type V2SetParams, arc89RegistryProblems, buybackV2PoolDepth, confirmTyped, deployV2Set, v2WiringProblems, verifyAppCode } from './deploy'

/**
 * npm run deploy:v2 -w @qwoop/contracts -- <testnet|mainnet> --metadata-registry=<app id|0> [--dry-run] [--yes-mainnet]
 *
 * Deploys the v2 set next to the live v1 of deploy/deployments/<network>.json:
 *   QwoopBuybackV2 -> setToken($QWOOP) -> QwoopRewardsV2 -> QwoopFactoryV2 -> buyback.setFactory.
 * The v1 apps stay live and untouched. Every parameter comes from the v1 apps' state ON CHAIN (not
 * from the json, since roles can move after a deploy): the treasury and its 20% share, the BurnVault,
 * Tinyman, $QWOOP's ASA (the one the v1 buyback burns), the node operator and NFD registry (v1
 * factory), the rewards poster and guardian (v1 rewards). The liquidity share is 5000 bps (half of
 * each spend locked as liquidity, half burned), as decided on Dec 10, 2026.
 *
 * --metadata-registry (required, no default: the factory keeps it forever): the ARC-89 ASA Metadata
 * Registry app the factory writes token metadata to, or 0 for tokens without metadata (launched as
 * before). A non-zero id is read on chain first: created by the ARC-89 trusted deployer of that
 * network (the SDK's), answering with the partial URI and the sizes the factory pays by. TestNet's
 * is 778764613 (ARC89_REGISTRY.testnet); MainNet has none yet (Dec 18, 2026), so a MainNet deploy today takes 0.
 *
 * Env (never in a file under git):
 *   DEPLOYER_MNEMONIC  the account that creates the v2 apps. It keeps no power over them afterwards
 *                      (setToken and setFactory are once only, both done here). A hot key: it must not
 *                      be the treasury, the poster or the guardian.
 *
 * --dry-run: every read and check, the parameters printed, nothing sent (the mainnet rehearsal: there
 * is no graduated $QWOOP on testnet, so setToken cannot run there).
 * Mainnet needs --yes-mainnet and QWOOP_MAINNET_OK=1 (the owner's explicit OK), then you type the
 * treasury's last 6 characters and $QWOOP's ASA id, read in your own wallet, by hand.
 *
 * Writes deploy/deployments/<network>.v2.json after each app is created ("complete": false), so a run
 * that stops halfway is resumed by running the same command again: it continues from those ids and
 * never creates an app twice. Once complete, a second run is refused.
 */

/** Creator MBR of the three apps (2.08 ALGO), their funding (0.5 ALGO) and the fees, with margin. */
const MIN_DEPLOYER_SPENDABLE = 2_700_000n
/** Decided on Dec 10, 2026: half of each spend burns, half is locked as liquidity. */
const LP_BPS = 5_000n
/** The platform rules: 20% to the treasury. */
const TREASURY_BPS = 2_000n

const network = process.argv[2]
const dryRun = process.argv.includes('--dry-run')
if (network !== 'testnet' && network !== 'mainnet') {
  console.error('usage: deploy:v2 <testnet|mainnet> --metadata-registry=<app id|0> [--dry-run] [--yes-mainnet]')
  process.exit(1)
}
const registryArg = process.argv.find((a) => a.startsWith('--metadata-registry='))?.split('=')[1]
if (registryArg === undefined || !/^\d+$/.test(registryArg)) {
  console.error('deploy:v2 needs --metadata-registry=<app id> (the ARC-89 registry) or --metadata-registry=0 (tokens without metadata): the factory keeps it forever')
  process.exit(1)
}
const metadataRegistry = BigInt(registryArg)
if (network === 'mainnet' && !dryRun && (!process.argv.includes('--yes-mainnet') || process.env.QWOOP_MAINNET_OK !== '1')) {
  console.error('mainnet deploy refused: needs --yes-mainnet and QWOOP_MAINNET_OK=1 (explicit owner approval); --dry-run sends nothing')
  process.exit(1)
}

// algokit logs each app call with its arguments, and a payment passed as an argument would print its
// signer, secret key included: these scripts print only what they choose to.
Config.configure({ debug: false, logger: nullLogger })
const algorand = network === 'testnet' ? AlgorandClient.testNet() : AlgorandClient.mainNet()

interface V1Record {
  deployer: string
  burnVault: { appId: string }
  buyback: { appId: string; address: string }
  factory: { appId: string; address: string }
  rewards: { appId: string; address: string }
}

interface V2Record {
  network: string
  complete: boolean
  startedAt: string
  deployedAt?: string
  /** The round before the first v2 app: an indexer reading the v2 apps from scratch starts here. */
  startRound: string
  deployer: string
  v1: { buyback: string; factory: string; rewards: string }
  params: Record<string, string>
  buybackV2?: { appId: string; address?: string }
  rewardsV2?: { appId: string; address?: string }
  factoryV2?: { appId: string; address?: string }
  code?: Record<string, string>
  commit: string
  dirty: boolean
}

async function main() {
  const v1 = JSON.parse(readFileSync(new URL(`./deployments/${network}.json`, import.meta.url), 'utf8')) as V1Record
  const outFile = new URL(`./deployments/${network}.v2.json`, import.meta.url)
  const previous = existsSync(outFile) ? (JSON.parse(readFileSync(outFile, 'utf8')) as V2Record) : undefined
  if (previous?.complete) throw new Error(`deployments/${network}.v2.json says the v2 set is complete: refused (the apps are immutable and live)`)

  // ---- the live v1, read on chain
  const bb1 = algorand.client.getTypedAppClientById(QwoopBuybackClient, { appId: BigInt(v1.buyback.appId) })
  const f1 = algorand.client.getTypedAppClientById(QwoopFactoryClient, { appId: BigInt(v1.factory.appId) })
  const r1 = algorand.client.getTypedAppClientById(QwoopRewardsClient, { appId: BigInt(v1.rewards.appId) })
  const b = await bb1.state.global.getAll()
  const f = await f1.state.global.getAll()
  const r = await r1.state.global.getAll()
  if (!b.tokenSet || !b.asset) throw new Error(`the v1 buyback ${v1.buyback.appId} has no token yet: $QWOOP must be graduated and set on v1 first`)
  const params: Omit<V2SetParams, 'deployer'> = {
    treasury: String(b.treasury),
    treasuryBps: b.treasuryBps!,
    lpBps: LP_BPS,
    burnVault: b.burnVault!,
    tinyman: b.tinyman!,
    nfdRegistry: f.nfdRegistry!,
    metadataRegistry,
    nodeOperator: String(f.nodeOperator),
    rewardsPoster: String(r.poster),
    rewardsGuardian: String(r.guardian),
    asset: b.asset,
  }
  // the v1 apps must agree with each other: one BurnVault, one Tinyman, the factory paying this buyback
  const v1Checks: [string, unknown, unknown][] = [
    ['v1 factory.platform', f.platform, v1.buyback.address],
    ['v1 factory.rewards', f.rewards, v1.rewards.address],
    ['v1 factory.burnVault', f.burnVault, params.burnVault],
    ['v1 factory.tinyman', f.tinyman, params.tinyman],
    ['v1 burnVault (json)', v1.burnVault.appId, params.burnVault],
    ['treasury share', params.treasuryBps, TREASURY_BPS],
  ]
  const v1Bad = v1Checks.filter(([, got, exp]) => String(got) !== String(exp))
  if (v1Bad.length > 0) throw new Error(`the live v1 does not match: ${v1Bad.map(([k, got, exp]) => `${k} = ${String(got)}, expected ${String(exp)}`).join('; ')}`)
  for (const [name, value] of [
    ['treasury', params.treasury],
    ['node operator', params.nodeOperator],
    ['rewards poster', params.rewardsPoster],
    ['rewards guardian', params.rewardsGuardian],
  ] as const) {
    if (!algosdk.isValidAddress(value) || value === algosdk.ALGORAND_ZERO_ADDRESS_STRING) throw new Error(`the v1 ${name} is not a live account: ${value}`)
  }
  if (params.rewardsPoster === params.rewardsGuardian) throw new Error('the rewards poster and guardian are the same account')
  const asa = await algorand.asset.getById(params.asset)
  if (asa.unitName !== 'QWOOP') throw new Error(`ASA ${params.asset} has unit ${asa.unitName ?? '(none)'}, not QWOOP`)
  if (asa.creator !== v1.factory.address) throw new Error(`ASA ${params.asset} was created by ${asa.creator}, not by the v1 factory`)

  // the buyback v2 refuses to start on a pool where a poke could never spend MIN_SPEND
  const depth = await buybackV2PoolDepth(algorand, params.tinyman, params.asset)
  if (!depth.deepEnough) {
    throw new Error(
      `the $QWOOP pool holds ${depth.algoReserve} microAlgo at ${depth.feeBps} bps: a poke cap of ${depth.cap}, below the buyback v2's minimum spend ${BUYBACK_V2_MIN_SPEND}. setToken would refuse it: nothing was sent`,
    )
  }

  // the ARC-89 registry the factory will write to forever: read it on chain before anything is sent
  let registryUri = 'off (tokens without metadata)'
  if (metadataRegistry !== 0n) {
    const reg = await arc89RegistryProblems(algorand, metadataRegistry, {
      netauth: network === 'mainnet' ? '' : 'net:testnet',
      creator: network === 'mainnet' ? MAINNET_TRUSTED_DEPLOYER_ADDR : TESTNET_TRUSTED_DEPLOYER_ADDR,
      reader: params.treasury,
    })
    if (network === 'testnet' && metadataRegistry !== ARC89_REGISTRY.testnet) reg.problems.push(`TestNet's registry is ${ARC89_REGISTRY.testnet}`)
    if (reg.problems.length > 0) throw new Error(`metadata registry ${metadataRegistry}: ${reg.problems.join('; ')}. Nothing was sent.`)
    registryUri = `${reg.partialUri}#arc89 (tokens' URL)`
  }

  console.info(`v2 set on ${network}, next to v1 (buyback ${v1.buyback.appId}, factory ${v1.factory.appId}, rewards ${v1.rewards.appId})`)
  console.info('immutable parameters (fixed forever once deployed), read from the v1 apps on chain:')
  console.info(`  treasury          ${params.treasury}`)
  console.info(`  treasury share    ${params.treasuryBps} bps`)
  console.info(`  liquidity share   ${params.lpBps} bps of the rest (the other half burns)`)
  console.info(`  $QWOOP            ASA ${params.asset} (${asa.assetName ?? ''}, unit ${asa.unitName})`)
  console.info(`  BurnVault         ${params.burnVault}`)
  console.info(`  Tinyman           ${params.tinyman}`)
  console.info(`  $QWOOP pool       ${depth.algoReserve} microAlgo at ${depth.feeBps} bps: first poke cap ${depth.cap} (minimum ${BUYBACK_V2_MIN_SPEND})`)
  console.info(`  NFD registry      ${params.nfdRegistry}`)
  console.info(`  ARC-89 registry   ${params.metadataRegistry}: ${registryUri}`)
  console.info(`  node operator     ${params.nodeOperator}`)
  console.info(`  rewards poster    ${params.rewardsPoster}`)
  console.info(`  rewards guardian  ${params.rewardsGuardian}`)

  const mnemonic = process.env.DEPLOYER_MNEMONIC
  if (!mnemonic) {
    if (dryRun) {
      console.info('dry run: DEPLOYER_MNEMONIC is not set, so the deployer checks were skipped. Nothing was sent.')
      return
    }
    throw new Error('DEPLOYER_MNEMONIC is not set')
  }
  const deployer = algorand.account.fromMnemonic(mnemonic)
  const me = deployer.toString()
  if ([params.treasury, params.rewardsPoster, params.rewardsGuardian].includes(me)) {
    throw new Error('the deployer (a hot key) must not be the treasury, the rewards poster or the guardian')
  }
  if (previous && previous.deployer !== me) throw new Error(`deployments/${network}.v2.json was started by ${previous.deployer}, this mnemonic is ${me}`)
  const progress: V2Progress = {
    buyback: previous?.buybackV2 ? BigInt(previous.buybackV2.appId) : undefined,
    rewards: previous?.rewardsV2 ? BigInt(previous.rewardsV2.appId) : undefined,
    factory: previous?.factoryV2 ? BigInt(previous.factoryV2.appId) : undefined,
  }
  if (previous) console.info(`resuming the run started ${previous.startedAt}: buyback v2 ${progress.buyback ?? '-'}, rewards v2 ${progress.rewards ?? '-'}, factory v2 ${progress.factory ?? '-'}`)
  // a resumed run already spent part of it
  const info = await algorand.account.getInformation(deployer)
  const spendable = info.balance.microAlgo - info.minBalance.microAlgo
  if (!previous && spendable < MIN_DEPLOYER_SPENDABLE) {
    throw new Error(`the deployer ${me} has ${spendable} microAlgo spendable, the v2 deploy needs at least ${MIN_DEPLOYER_SPENDABLE}`)
  }
  console.info(`  deployer          ${me} (${spendable} microAlgo spendable)`)
  if (dryRun) {
    console.info('dry run: every check passed. Nothing was sent.')
    return
  }

  if (network === 'mainnet') {
    if (!(await confirmTyped('check the treasury against the Falcon account in Pera, then type its last 6 characters: ', params.treasury.slice(-6)))) {
      throw new Error('treasury not confirmed: nothing was sent')
    }
    if (!(await confirmTyped('type $QWOOP\'s ASA id as your own wallet shows it (the buyback v2 burns it forever): ', params.asset.toString()))) {
      throw new Error('ASA not confirmed: nothing was sent')
    }
  }

  const git = gitState()
  if (git.dirty) console.warn(`warning: the worktree is not clean; the record will say dirty: true for commit ${git.commit}`)
  const record: V2Record = previous ?? {
    network,
    complete: false,
    startedAt: new Date().toISOString(),
    startRound: (await algorand.client.algod.status().do()).lastRound.toString(),
    deployer: me,
    v1: { buyback: v1.buyback.appId, factory: v1.factory.appId, rewards: v1.rewards.appId },
    params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    commit: git.commit,
    dirty: git.dirty,
  }
  const save = () => writeFileSync(outFile, JSON.stringify(record, null, 2) + '\n')
  save()

  const set = await deployV2Set(algorand, { deployer, ...params }, progress, (name, appId) => {
    // each app is immutable the moment it exists: print and record its id before the next transaction
    console.info(`created ${name} v2 ${appId}`)
    record[`${name}V2`] = { appId: appId.toString() }
    save()
  })
  console.info(`created (not yet verified, do not announce): buyback v2 ${set.buyback.appId}, rewards v2 ${set.rewards.appId}, factory v2 ${set.factory.appId}`)

  const problems = await v2WiringProblems(set, params)
  if (problems.length > 0) throw new Error(`v2 wiring mismatch: ${problems.join('; ')}`)
  console.info('wiring verified on chain: buyback v2 (treasury, shares, BurnVault, Tinyman, $QWOOP, factory), rewards v2, factory v2')
  const code = {
    buybackV2: await verifyAppCode(algorand, set.buyback.appId, 'qwoop_buyback_v2/QwoopBuybackV2'),
    rewardsV2: await verifyAppCode(algorand, set.rewards.appId, 'qwoop_rewards_v2/QwoopRewardsV2'),
    factoryV2: await verifyAppCode(algorand, set.factory.appId, 'qwoop_factory_v2/QwoopFactoryV2'),
  }
  console.info(`code verified on chain: ${Object.entries(code).map(([k, v]) => `${k} ${v}`).join(', ')}`)

  record.buybackV2 = { appId: set.buyback.appId.toString(), address: set.buyback.appAddress.toString() }
  record.rewardsV2 = { appId: set.rewards.appId.toString(), address: set.rewards.appAddress.toString() }
  record.factoryV2 = { appId: set.factory.appId.toString(), address: set.factory.appAddress.toString() }
  record.code = code
  record.deployedAt = new Date().toISOString()
  record.complete = true
  save()
  console.info(JSON.stringify(record, null, 2))
  console.info('next: docs/MAINNET-V2.md, from step 3 (migrations, then the env vars)')
}

/** The current commit, and whether the worktree has changes or untracked files (a warning, not a refusal). */
function gitState(): { commit: string; dirty: boolean } {
  const cwd = fileURLToPath(new URL('.', import.meta.url))
  try {
    const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    return { commit: run(['rev-parse', 'HEAD']), dirty: run(['status', '--porcelain']) !== '' }
  } catch {
    return { commit: 'unknown', dirty: true }
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  // exitCode, not exit(): exiting with network handles still open crashes Node on Windows and loses the message
  process.exitCode = 1
})
