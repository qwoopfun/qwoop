import { AlgorandClient, Config, algo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Signer } from './deploy'
import { APP_ACCOUNT_MBR, deployLocker } from './locker'

/**
 * npm run deploy:locker -w @qwoop/contracts -- <localnet|testnet> [--force]
 *
 * Deploys QwoopLocker alone (it has no parameters, no admin and no link to the other apps).
 * Env (never in a file under git):
 *   DEPLOYER_MNEMONIC   the deploy account on testnet (it has no power over the locker after the
 *                       create). On LocalNet a funded random account is used.
 *
 * Mainnet is refused: this script is for LocalNet and the private testnet rehearsal only. A
 * mainnet deploy needs --yes-mainnet AND QWOOP_MAINNET_OK=1 (the owner's explicit OK), and even
 * then it refuses to overwrite deployments/locker-v2-mainnet.json without --force.
 * Writes deploy/deployments/locker-v2-<network>.json (app id, address, code hash, git commit).
 * Version 1 (qwoop-locker/1, testnet app 781582293) keeps its own record, locker-testnet.json: a
 * new version is a new app, never a replacement of the old one's record.
 */

/** The version this script deploys; the record's file name carries it. */
const VERSION = 'qwoop-locker/2'

/** Create fee + the app account MBR + the funding fee, with room to spare. */
const MIN_DEPLOYER_SPENDABLE = 200_000n

const network = process.argv[2]
if (network !== 'localnet' && network !== 'testnet' && network !== 'mainnet') {
  console.error('usage: deploy:locker <localnet|testnet> [--force]')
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

async function main() {
  const outFile = new URL(`./deployments/locker-v2-${network}.json`, import.meta.url)
  if (network !== 'localnet' && existsSync(outFile) && !process.argv.includes('--force')) {
    throw new Error(`deployments/locker-v2-${network}.json already exists: a locker v2 was deployed. Refused (pass --force to deploy a new one on purpose)`)
  }
  const git = gitState()
  if (git.dirty) console.warn(`warning: the worktree is not clean; the record will say dirty: true for commit ${git.commit}`)

  let deployer: Signer
  if (network === 'localnet') {
    const dispenser = await algorand.account.localNetDispenser()
    deployer = algorand.account.random()
    await algorand.send.payment({ sender: dispenser, receiver: deployer, amount: algo(1) })
  } else {
    const mnemonic = process.env.DEPLOYER_MNEMONIC
    if (!mnemonic) throw new Error('DEPLOYER_MNEMONIC is not set')
    deployer = algorand.account.fromMnemonic(mnemonic)
  }
  const info = await algorand.account.getInformation(deployer)
  const spendable = info.balance.microAlgo - info.minBalance.microAlgo
  if (spendable < MIN_DEPLOYER_SPENDABLE) {
    throw new Error(`the deployer ${deployer.toString()} has ${spendable} microAlgo spendable, the deploy needs at least ${MIN_DEPLOYER_SPENDABLE}`)
  }

  const startRound = BigInt((await algorand.client.algod.status().do()).lastRound)
  const locker = await deployLocker(algorand, { deployer, onCreated: (id) => console.info(`created locker ${id} (not yet verified)`) })

  // read back what is on chain before anything is announced
  const acct = await algorand.account.getInformation(locker.appAddress)
  if (acct.balance.microAlgo !== APP_ACCOUNT_MBR) throw new Error(`locker account holds ${acct.balance.microAlgo}, expected ${APP_ACCOUNT_MBR}`)
  if ((await locker.send.version()).return !== VERSION) throw new Error(`locker version mismatch: expected ${VERSION}`)
  const code = await verifyCode(locker.appId)

  const out = {
    network,
    version: VERSION,
    deployedAt: new Date().toISOString(),
    startRound: startRound.toString(),
    deployer: deployer.toString(),
    locker: { appId: locker.appId.toString(), address: locker.appAddress.toString(), code },
    commit: git.commit,
    dirty: git.dirty,
  }
  mkdirSync(new URL('./deployments/', import.meta.url), { recursive: true })
  writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n')
  console.info(JSON.stringify(out, null, 2))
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

/** The approval and clear programs on chain equal the TEAL in this commit; returns the approval's sha256. */
async function verifyCode(appId: bigint): Promise<string> {
  const algod = algorand.client.algod
  const params = (await algod.getApplicationByID(appId).do()).params
  if (!params) throw new Error(`locker: app ${appId} not found`)
  const compile = async (part: 'approval' | 'clear') => {
    const teal = readFileSync(new URL(`../smart_contracts/artifacts/qwoop_locker/QwoopLocker.${part}.teal`, import.meta.url), 'utf8')
    return new Uint8Array(Buffer.from((await algod.compile(teal).do()).result, 'base64'))
  }
  const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i])
  if (!same(params.approvalProgram, await compile('approval'))) throw new Error('locker: the approval program on chain is not the compiled TEAL of this commit')
  if (!same(params.clearStateProgram, await compile('clear'))) throw new Error('locker: the clear program on chain is not the compiled TEAL of this commit')
  const hash = createHash('sha256').update(params.approvalProgram).digest('hex')
  console.info(`locker code verified on chain: sha256 ${hash}`)
  return hash
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exitCode = 1
})
