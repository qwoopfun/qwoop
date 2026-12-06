import { AlgorandClient, Config, algo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import algosdk from 'algosdk'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { NFD_REGISTRY, TINYMAN, confirmTyped, deployQwoop, deployTinymanLocal, type Signer } from './deploy'

/**
 * npm run deploy -w @qwoop/contracts -- <localnet|testnet|mainnet> [--yes-mainnet] [--force]
 *
 * Env (never in a file under git):
 *   DEPLOYER_MNEMONIC   the deploy account (testnet/mainnet). It has no power after the deploy,
 *                       except setToken once. On LocalNet a funded random account is used.
 *   QWOOP_TREASURY      treasury address (the Falcon account on mainnet)
 *   QWOOP_TREASURY_BPS  share of the platform fees kept by the treasury, 0..5000 (default 2000: 20% to the
 *                       team, 80% buys and burns $QWOOP, per the platform rules)
 *   QWOOP_NODE_OPERATOR may put the factory's ALGO online (keyreg), never move it (default: treasury)
 *   QWOOP_REWARDS_POSTER posts the weekly cashback roots: the poster account's address (the same key as
 *                       QWOOP_POSTER_MNEMONIC), otherwise the keeper's address (required on mainnet)
 *   QWOOP_REWARDS_GUARDIAN can only cancel a root before it goes live (default: treasury)
 *   QWOOP_TEAM_ADDRESS  optional, mainnet: the team account; the treasury must not be it
 *
 * Before the first transaction it checks every address and the deployer's spendable balance
 * (MIN_DEPLOYER_SPENDABLE). On mainnet it also refuses to overwrite deployments/mainnet.json
 * (unless --force), refuses a treasury equal to the deployer, the poster or QWOOP_TEAM_ADDRESS,
 * prints every immutable parameter and asks you to type the last 6 characters of the treasury.
 * Each app id is printed as soon as the app exists, so a deploy that fails halfway loses none.
 *
 * Mainnet needs --yes-mainnet and QWOOP_MAINNET_OK=1: nothing goes on mainnet without the owner's explicit OK.
 * Writes deploy/deployments/<network>.json (app ids, addresses, code hashes and the git commit).
 */

/** The deploy spends ~2.27 ALGO (4 apps, their MBR and fees): refuse to start below this. */
const MIN_DEPLOYER_SPENDABLE = 2_400_000n

const network = process.argv[2]
if (network !== 'localnet' && network !== 'testnet' && network !== 'mainnet') {
  console.error('usage: deploy <localnet|testnet|mainnet> [--yes-mainnet] [--force]')
  process.exit(1)
}
if (network === 'mainnet' && (!process.argv.includes('--yes-mainnet') || process.env.QWOOP_MAINNET_OK !== '1')) {
  console.error('mainnet deploy refused: needs --yes-mainnet and QWOOP_MAINNET_OK=1 (explicit owner approval)')
  process.exit(1)
}

// algokit logs each app call with its arguments, and a payment passed as an argument would print its
// signer, secret key included: these scripts print only what they choose to.
Config.configure({ debug: false, logger: nullLogger })
const algorand =
  network === 'localnet' ? AlgorandClient.defaultLocalNet() : network === 'testnet' ? AlgorandClient.testNet() : AlgorandClient.mainNet()

async function main() {
  const outFile = new URL(`./deployments/${network}.json`, import.meta.url)
  // a second run must never overwrite the record of a live deploy (set-token, Railway and Vercel read it)
  if (network === 'mainnet' && existsSync(outFile) && !process.argv.includes('--force')) {
    throw new Error('deployments/mainnet.json already exists: a deploy was made. Refused (pass --force only to deploy a new set on purpose)')
  }
  const git = gitState()
  if (git.dirty) console.warn(`warning: the worktree is not clean (git status --porcelain); the record will say dirty: true for commit ${git.commit}`)
  let deployer: Signer
  if (network === 'localnet') {
    const dispenser = await algorand.account.localNetDispenser()
    deployer = algorand.account.random()
    await algorand.send.payment({ sender: dispenser, receiver: deployer, amount: algo(100) })
  } else {
    const mnemonic = process.env.DEPLOYER_MNEMONIC
    if (!mnemonic) throw new Error('DEPLOYER_MNEMONIC is not set')
    deployer = algorand.account.fromMnemonic(mnemonic)
  }
  const treasury = process.env.QWOOP_TREASURY ?? (network === 'localnet' ? algorand.account.random().toString() : undefined)
  if (!treasury) throw new Error('QWOOP_TREASURY is not set')
  const treasuryBps = BigInt(process.env.QWOOP_TREASURY_BPS ?? '2000')
  // the platform rules: 20% to the treasury, fixed forever on mainnet
  if (network === 'mainnet' && treasuryBps !== 2_000n) throw new Error('mainnet treasury share must be 2000 bps (platform rules)')

  const tinyman = network === 'localnet' ? (await deployTinymanLocal(algorand, deployer)).appId : TINYMAN[network as 'testnet' | 'mainnet']
  console.info(`deploying on ${network}: treasury ${treasury}, treasury share ${treasuryBps} bps, Tinyman ${tinyman}`)
  const nfdRegistry = network === 'localnet' ? 0n : NFD_REGISTRY[network as 'testnet' | 'mainnet']
  // the indexer starts here: the round before the first app exists
  const startRound = BigInt((await algorand.client.algod.status().do()).lastRound)
  // the node operator can only put the factory's ALGO online (keyreg), never move it
  const nodeOperator = process.env.QWOOP_NODE_OPERATOR ?? treasury
  // cashback roots: posted by the poster account (the key in QWOOP_POSTER_MNEMONIC), otherwise the
  // keeper; cancellable by the treasury; on mainnet two different accounts
  const rewardsPoster = process.env.QWOOP_REWARDS_POSTER ?? (network === 'mainnet' ? undefined : treasury)
  if (!rewardsPoster) {
    throw new Error('QWOOP_REWARDS_POSTER is not set (the poster account address, the same key as QWOOP_POSTER_MNEMONIC; otherwise the keeper address)')
  }
  const rewardsGuardian = process.env.QWOOP_REWARDS_GUARDIAN ?? treasury
  if (network === 'mainnet' && rewardsPoster === rewardsGuardian) throw new Error('the rewards poster and guardian must be different accounts on mainnet')

  // ---- preflight: nothing below is sent before every check passes
  const addresses: [string, string][] = [
    ['QWOOP_TREASURY', treasury],
    ['QWOOP_NODE_OPERATOR', nodeOperator],
    ['QWOOP_REWARDS_POSTER', rewardsPoster],
    ['QWOOP_REWARDS_GUARDIAN', rewardsGuardian],
  ]
  for (const [name, value] of addresses) {
    if (!algosdk.isValidAddress(value)) throw new Error(`${name} is not a valid Algorand address: ${value}`)
  }
  const info = await algorand.account.getInformation(deployer)
  const spendable = info.balance.microAlgo - info.minBalance.microAlgo
  if (spendable < MIN_DEPLOYER_SPENDABLE) {
    throw new Error(`the deployer ${deployer.toString()} has ${spendable} microAlgo spendable, the deploy needs at least ${MIN_DEPLOYER_SPENDABLE}`)
  }
  if (network === 'mainnet') {
    const team = process.env.QWOOP_TEAM_ADDRESS
    if (treasury === deployer.toString()) throw new Error('the treasury must not be the deployer (a hot key)')
    if (treasury === rewardsPoster) throw new Error('the treasury must not be the rewards poster (a hot key)')
    if (team && treasury === team) throw new Error('the treasury must not be the team account (QWOOP_TEAM_ADDRESS)')
    console.info('immutable parameters (fixed forever once deployed):')
    console.info(`  treasury        ${treasury}`)
    console.info(`  treasury share  ${treasuryBps} bps`)
    console.info(`  Tinyman         ${tinyman}`)
    console.info(`  NFD registry    ${nfdRegistry}`)
    console.info(`  node operator   ${nodeOperator}`)
    console.info(`  rewards poster  ${rewardsPoster}`)
    console.info(`  rewards guardian ${rewardsGuardian}`)
    const ok = await confirmTyped('check the treasury against the Falcon account in Pera, then type its last 6 characters: ', treasury.slice(-6))
    if (!ok) throw new Error('treasury not confirmed: nothing was sent')
  }

  const d = await deployQwoop(algorand, {
    deployer,
    treasury,
    treasuryBps,
    tinyman,
    nfdRegistry,
    nodeOperator,
    rewardsPoster,
    rewardsGuardian,
    // each app is immutable the moment it exists: print its id at once, so a failure halfway loses none
    onCreated: (name, appId) => console.info(`created ${name} ${appId}`),
  })
  // the apps exist from here on: print their ids before any check can stop the script, so they are never lost
  console.info(`created (not yet verified, do not announce): burnVault ${d.burnVault.appId}, buyback ${d.buyback.appId}, rewards ${d.rewards.appId}, factory ${d.factory.appId}, startRound ${startRound}`)
  await verifyWiring(d, { treasury, treasuryBps, tinyman, nfdRegistry, nodeOperator, rewardsPoster, rewardsGuardian })
  const code = {
    factory: await verifyCode('factory', d.factory.appId, 'qwoop_factory/QwoopFactory'),
    buyback: await verifyCode('buyback', d.buyback.appId, 'qwoop_buyback/QwoopBuyback'),
    burnVault: await verifyCode('burnVault', d.burnVault.appId, 'burn_vault/BurnVault'),
    rewards: await verifyCode('rewards', d.rewards.appId, 'qwoop_rewards/QwoopRewards'),
  }

  const out = {
    network,
    deployedAt: new Date().toISOString(),
    startRound: startRound.toString(),
    deployer: deployer.toString(),
    treasury,
    treasuryBps: treasuryBps.toString(),
    tinyman: tinyman.toString(),
    nfdRegistry: nfdRegistry.toString(),
    nodeOperator,
    rewardsPoster,
    rewardsGuardian,
    burnVault: { appId: d.burnVault.appId.toString(), address: d.burnVault.appAddress.toString() },
    buyback: { appId: d.buyback.appId.toString(), address: d.buyback.appAddress.toString() },
    factory: { appId: d.factory.appId.toString(), address: d.factory.appAddress.toString() },
    rewards: { appId: d.rewards.appId.toString(), address: d.rewards.appAddress.toString() },
    // sha256 of the approval program on chain, equal to the compiled TEAL in this commit: anyone can
    // recompute it (algod: GET /v2/applications/<id>, params.approval-program)
    code,
    // the commit the TEAL above was compiled from; dirty: the worktree had changes or untracked files
    commit: git.commit,
    dirty: git.dirty,
  }
  mkdirSync(new URL('./deployments/', import.meta.url), { recursive: true })
  writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n')
  console.info(JSON.stringify(out, null, 2))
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

/**
 * Reads back what is on chain before anything is announced: the buyback buys for this factory,
 * with this treasury and share, on this Tinyman; the factory pays this buyback and burns into this
 * vault. A mismatch stops here, before the ids are written anywhere.
 */
async function verifyWiring(
  d: Awaited<ReturnType<typeof deployQwoop>>,
  want: { treasury: string; treasuryBps: bigint; tinyman: bigint; nfdRegistry: bigint; nodeOperator: string; rewardsPoster: string; rewardsGuardian: string },
): Promise<void> {
  const b = await d.buyback.state.global.getAll()
  const f = await d.factory.state.global.getAll()
  const r = await d.rewards.state.global.getAll()
  const checks: [string, unknown, unknown][] = [
    ['buyback.factory', b.factory, d.factory.appId],
    ['buyback.treasury', b.treasury, want.treasury],
    ['buyback.treasuryBps', b.treasuryBps, want.treasuryBps],
    ['buyback.tinyman', b.tinyman, want.tinyman],
    ['buyback.burnVault', b.burnVault, d.burnVault.appId],
    ['factory.platform', f.platform, d.buyback.appAddress.toString()],
    ['factory.burnVault', f.burnVault, d.burnVault.appId],
    ['factory.tinyman', f.tinyman, want.tinyman],
    ['factory.nfdRegistry', f.nfdRegistry, want.nfdRegistry],
    ['factory.nodeOperator', f.nodeOperator, want.nodeOperator],
    ['factory.rewards', f.rewards, d.rewards.appAddress.toString()],
    ['rewards.buyback', r.buyback, d.buyback.appAddress.toString()],
    ['rewards.poster', r.poster, want.rewardsPoster],
    ['rewards.guardian', r.guardian, want.rewardsGuardian],
  ]
  const bad = checks.filter(([, got, exp]) => String(got) !== String(exp))
  if (bad.length > 0) throw new Error(`deploy wiring mismatch: ${bad.map(([k, got, exp]) => `${k} = ${String(got)}, expected ${String(exp)}`).join('; ')}`)
  console.info('wiring verified on chain: factory, buyback, rewards, treasury share, Tinyman, BurnVault')
}

/**
 * The code on chain is the code in this commit: the approval and clear programs of the app, read
 * back from algod, must equal the TEAL in smart_contracts/artifacts compiled by the same node.
 * (A contract cannot check this itself: the AVM refuses to read an approval program above 4096
 * bytes, and the factory's is larger, so the buyback cannot pin the factory's hash on chain.)
 * Returns the sha256 of the approval program.
 */
async function verifyCode(name: string, appId: bigint, artifact: string): Promise<string> {
  const algod = algorand.client.algod
  const params = (await algod.getApplicationByID(appId).do()).params
  if (!params) throw new Error(`${name}: app ${appId} not found`)
  const compile = async (part: 'approval' | 'clear') => {
    const teal = readFileSync(new URL(`../smart_contracts/artifacts/${artifact}.${part}.teal`, import.meta.url), 'utf8')
    return new Uint8Array(Buffer.from((await algod.compile(teal).do()).result, 'base64'))
  }
  const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i])
  if (!same(params.approvalProgram, await compile('approval'))) throw new Error(`${name}: the approval program on chain is not the compiled TEAL of this commit`)
  if (!same(params.clearStateProgram, await compile('clear'))) throw new Error(`${name}: the clear program on chain is not the compiled TEAL of this commit`)
  const hash = createHash('sha256').update(params.approvalProgram).digest('hex')
  console.info(`${name} code verified on chain: sha256 ${hash}`)
  return hash
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exitCode = 1
})
