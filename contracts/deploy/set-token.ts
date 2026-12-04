import { AlgorandClient, Config } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { readFileSync } from 'node:fs'
import { QwoopBuybackClient } from '../clients/QwoopBuybackClient'
import { QwoopFactoryClient } from '../clients/QwoopFactoryClient'
import { setToken } from './deploy'

/**
 * npm run set-token -w @qwoop/contracts -- <localnet|testnet|mainnet> <launchId> <assetId> [--yes-mainnet]
 *
 * After $QWOOP is launched on the factory: tells the buyback which launch it buys and burns. It can
 * be done ONCE and never changed, so this script refuses unless everything matches first:
 *  - the launch exists on the factory of deploy/deployments/<network>.json, and its ASA is <assetId>
 *    (the id you read in your own wallet or on allo.info, typed by hand, not copied from this script);
 *  - that ASA's unit name is QWOOP and its creator is the factory (a token launched on Qwoop);
 *  - the buyback has no token yet, and the deployer is the buyback's creator.
 * Then it calls setToken and reads the buyback back.
 *
 * Env: DEPLOYER_MNEMONIC (testnet/mainnet), never in a file under git. Mainnet needs --yes-mainnet and
 * QWOOP_MAINNET_OK=1, like the deploy.
 */

const [network, launchArg, assetArg] = process.argv.slice(2)
if ((network !== 'localnet' && network !== 'testnet' && network !== 'mainnet') || !/^\d+$/.test(launchArg ?? '') || !/^\d+$/.test(assetArg ?? '')) {
  console.error('usage: set-token <localnet|testnet|mainnet> <launchId> <assetId> [--yes-mainnet]')
  process.exit(1)
}
if (network === 'mainnet' && (!process.argv.includes('--yes-mainnet') || process.env.QWOOP_MAINNET_OK !== '1')) {
  console.error('mainnet set-token refused: needs --yes-mainnet and QWOOP_MAINNET_OK=1 (explicit owner approval)')
  process.exit(1)
}
const launchId = BigInt(launchArg!)
const assetId = BigInt(assetArg!)

// algokit logs each app call with its arguments, and a payment passed as an argument would print its
// signer, secret key included: these scripts print only what they choose to.
Config.configure({ debug: false, logger: nullLogger })
const algorand =
  network === 'localnet' ? AlgorandClient.defaultLocalNet() : network === 'testnet' ? AlgorandClient.testNet() : AlgorandClient.mainNet()

async function main() {
  const d = JSON.parse(readFileSync(new URL(`./deployments/${network}.json`, import.meta.url), 'utf8')) as {
    deployer: string
    factory: { appId: string; address: string }
    buyback: { appId: string }
  }
  const mnemonic = process.env.DEPLOYER_MNEMONIC
  if (!mnemonic) throw new Error('DEPLOYER_MNEMONIC is not set (the account that deployed the apps)')
  const deployer = algorand.account.fromMnemonic(mnemonic)
  if (deployer.toString() !== d.deployer) throw new Error(`this mnemonic is ${deployer.toString()}, the deploy was made by ${d.deployer}`)

  const factory = algorand.client.getTypedAppClientById(QwoopFactoryClient, { appId: BigInt(d.factory.appId), defaultSender: deployer })
  const buyback = algorand.client.getTypedAppClientById(QwoopBuybackClient, { appId: BigInt(d.buyback.appId), defaultSender: deployer })

  const before = await buyback.state.global.getAll()
  if (before.tokenSet) throw new Error(`the buyback already buys launch ${String(before.launchId)} (ASA ${String(before.asset)}): set once, never changed`)
  if (String(before.factory) !== d.factory.appId) throw new Error(`the buyback's factory is ${String(before.factory)}, the deployment file says ${d.factory.appId}`)

  const curve = (await factory.send.getCurve({ args: { launchId } })).return
  if (!curve) throw new Error(`launch ${launchId} not found on factory ${d.factory.appId}`)
  if (curve.asset !== assetId) throw new Error(`launch ${launchId} is ASA ${curve.asset}, not ${assetId}: check the launch id`)
  const asa = await algorand.asset.getById(assetId)
  if (asa.unitName !== 'QWOOP') throw new Error(`ASA ${assetId} has unit name ${asa.unitName ?? '(none)'}, not QWOOP`)
  if (asa.creator !== d.factory.address) throw new Error(`ASA ${assetId} was created by ${asa.creator}, not by the factory ${d.factory.address}`)
  console.info(`launch ${launchId} on factory ${d.factory.appId} = ASA ${assetId} (${asa.unitName}, ${asa.assetName ?? ''}), creator ${curve.creator}`)

  await setToken(buyback, deployer, launchId)

  const after = await buyback.state.global.getAll()
  if (!after.tokenSet || after.launchId !== launchId || after.asset !== assetId) {
    throw new Error(`read back: tokenSet ${String(after.tokenSet)}, launch ${String(after.launchId)}, ASA ${String(after.asset)}`)
  }
  console.info(`buyback ${d.buyback.appId} now buys and burns ASA ${assetId} (launch ${launchId}); this cannot be changed`)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  // exitCode, not exit(): exiting with network handles still open crashes Node on Windows and loses the message
  process.exitCode = 1
})
