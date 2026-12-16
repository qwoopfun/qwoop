import { AlgorandClient, Config, algo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import algosdk from 'algosdk'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { TINYMAN, confirmTyped, deployTinymanLocal, type Signer, verifyAppCode } from './deploy'
import { APP_ACCOUNT_MBR, OPT_IN_RESERVE, checkOrders, deployOrders } from './orders'

/**
 * npm run deploy:orders -w @qwoop/contracts -- <localnet|testnet|mainnet> [--yes-mainnet] [--force]
 *
 * Deploys QwoopOrders (limit orders) alone: two parameters fixed forever, the Tinyman v2 app and
 * the treasury that receives the 1% fee; no admin, no update, no delete.
 * Env (never in a file under git):
 *   DEPLOYER_MNEMONIC     the deploy account on testnet and mainnet (it has no power over the app
 *                         after the create). On LocalNet a funded random account is used.
 *   QWOOP_TREASURY        the fee's receiver; default: the treasury of deployments/<network>.json.
 *   QWOOP_ORDERS_RESERVE  ALGO the deployer adds to the app for asset opt-ins (0.1 ALGO each);
 *                         default 1 on testnet and LocalNet, 0 on mainnet, where the treasury
 *                         sends the reserve (20 ALGO) itself, by a plain payment after the deploy.
 *
 * Mainnet needs --yes-mainnet and QWOOP_MAINNET_OK=1 (the owner's explicit OK), shows the fixed
 * parameters and asks for the treasury's last 6 characters, and refuses to overwrite
 * deployments/orders-mainnet.json without --force.
 * Writes deploy/deployments/orders-<network>.json (app id, address, parameters, code hash, commit).
 */

const network = process.argv[2]
if (network !== 'localnet' && network !== 'testnet' && network !== 'mainnet') {
  console.error('usage: deploy:orders <localnet|testnet|mainnet> [--yes-mainnet] [--force]')
  process.exit(1)
}
if (network === 'mainnet' && (!process.argv.includes('--yes-mainnet') || process.env.QWOOP_MAINNET_OK !== '1')) {
  console.error('mainnet deploy refused: needs --yes-mainnet and QWOOP_MAINNET_OK=1 (explicit owner approval)')
  process.exit(1)
}

// algokit would log each call with its arguments: these scripts print only what they choose to.
Config.configure({ debug: false, logger: nullLogger })
const algorand =
  network === 'localnet' ? AlgorandClient.defaultLocalNet() : network === 'testnet' ? AlgorandClient.testNet() : AlgorandClient.mainNet()

/** Create fee, the funding payment's fee and room to spare, on top of the MBR and the reserve. */
const FEES = 10_000n

async function main() {
  const outFile = new URL(`./deployments/orders-${network}.json`, import.meta.url)
  if (network !== 'localnet' && existsSync(outFile) && !process.argv.includes('--force')) {
    throw new Error(`deployments/orders-${network}.json already exists: an orders app was deployed. Refused (pass --force to deploy a new one on purpose)`)
  }
  const git = gitState()
  if (git.dirty) console.warn(`warning: the worktree is not clean; the record will say dirty: true for commit ${git.commit}`)

  let deployer: Signer
  if (network === 'localnet') {
    const dispenser = await algorand.account.localNetDispenser()
    deployer = algorand.account.random()
    await algorand.send.payment({ sender: dispenser, receiver: deployer, amount: algo(10_000) })
  } else {
    const mnemonic = process.env.DEPLOYER_MNEMONIC
    if (!mnemonic) throw new Error('DEPLOYER_MNEMONIC is not set')
    deployer = algorand.account.fromMnemonic(mnemonic)
  }

  const tinyman = network === 'localnet' ? await localTinyman(deployer) : TINYMAN[network as 'testnet' | 'mainnet']
  const treasury = process.env.QWOOP_TREASURY ?? (network === 'localnet' ? deployer.toString() : treasuryOf(network as 'testnet' | 'mainnet'))
  if (!algosdk.isValidAddress(treasury)) throw new Error(`the treasury is not a valid Algorand address: ${treasury}`)
  const reserveAlgo = process.env.QWOOP_ORDERS_RESERVE ?? (network === 'mainnet' ? '0' : '1')
  if (!/^\d+(\.\d{1,6})?$/.test(reserveAlgo)) throw new Error(`QWOOP_ORDERS_RESERVE must be ALGO, e.g. 1 or 0.5: ${reserveAlgo}`)
  const reserve = BigInt(Math.round(Number(reserveAlgo) * 1e6))

  const info = await algorand.account.getInformation(deployer)
  const spendable = info.balance.microAlgo - info.minBalance.microAlgo
  // the create raises the deployer's own minimum balance (one created app with its global schema)
  const need = APP_ACCOUNT_MBR + reserve + FEES + 300_000n
  if (spendable < need) throw new Error(`the deployer ${deployer.toString()} has ${spendable} microAlgo spendable, the deploy needs at least ${need}`)

  if (network === 'mainnet') {
    if (treasury === deployer.toString()) throw new Error('the treasury must not be the deployer (a hot key)')
    console.info('immutable parameters (fixed forever once deployed):')
    console.info(`  Tinyman   ${tinyman}`)
    console.info(`  treasury  ${treasury}  (receives the 1% fee on every fill)`)
    console.info(`  reserve   ${reserveAlgo} ALGO from the deployer (the treasury sends the 20 ALGO reserve after the deploy)`)
    const ok = await confirmTyped('check the treasury against the Falcon account in Pera, then type its last 6 characters: ', treasury.slice(-6))
    if (!ok) throw new Error('treasury not confirmed: nothing was sent')
  }

  const startRound = BigInt((await algorand.client.algod.status().do()).lastRound)
  const orders = await deployOrders(algorand, { deployer, tinyman, treasury, reserve, onCreated: (id) => console.info(`created orders app ${id} (not yet verified)`) })

  // read back what is on chain before anything is announced
  await checkOrders(algorand, orders, { tinyman, treasury, reserve })
  const code = await verifyAppCode(algorand, orders.appId, 'qwoop_orders/QwoopOrders')
  console.info(`orders code verified on chain: sha256 ${code}`)

  const out = {
    network,
    deployedAt: new Date().toISOString(),
    startRound: startRound.toString(),
    deployer: deployer.toString(),
    orders: { appId: orders.appId.toString(), address: orders.appAddress.toString(), code },
    tinyman: tinyman.toString(),
    treasury,
    reserve: reserve.toString(),
    optInsPaidByReserve: (reserve / OPT_IN_RESERVE).toString(),
    commit: git.commit,
    dirty: git.dirty,
  }
  mkdirSync(new URL('./deployments/', import.meta.url), { recursive: true })
  writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n')
  console.info(JSON.stringify(out, null, 2))
}

/** LocalNet: the Tinyman of the main LocalNet deploy while it still exists, else a fresh one. */
async function localTinyman(deployer: Signer): Promise<bigint> {
  const f = new URL('./deployments/localnet.json', import.meta.url)
  if (existsSync(f)) {
    const id = BigInt((JSON.parse(readFileSync(f, 'utf8')) as { tinyman: string }).tinyman)
    const there = await algorand.client.algod
      .getApplicationByID(id)
      .do()
      .then(() => true, () => false)
    if (there) return id
  }
  return (await deployTinymanLocal(algorand, deployer)).appId
}

/** The treasury the main deploy of this network recorded (deployments/<network>.json). */
function treasuryOf(net: 'testnet' | 'mainnet'): string {
  const f = new URL(`./deployments/${net}.json`, import.meta.url)
  if (!existsSync(f)) throw new Error(`no deployments/${net}.json: set QWOOP_TREASURY`)
  const t = (JSON.parse(readFileSync(f, 'utf8')) as { treasury?: string }).treasury
  if (!t) throw new Error(`deployments/${net}.json has no treasury: set QWOOP_TREASURY`)
  return t
}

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
  process.exitCode = 1
})
