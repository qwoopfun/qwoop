import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { beforeAll, describe, expect, it } from 'vitest'
import { type Deployment, type Signer, checkQwoopLaunch, deployQwoop, deployTinymanLocal } from '../deploy/deploy'

/**
 * set-token's checks on a real chain (AlgoKit LocalNet): setToken can be done once and never
 * changed, so the script must refuse a QWOOP launched by anyone but the team, even when the copy
 * has the same name and unit and its ASA was created by the factory, like ours.
 *
 * Run: npm run test:localnet -w @qwoop/contracts
 */

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
let dispenser: Signer
let d: Deployment

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}

/** Launches a token from `creator`; returns its launch id and ASA id. */
async function launch(creator: Signer, name: string, unitName: string, creatorBuy = 0n): Promise<{ launchId: bigint; asset: bigint }> {
  const launchId = (await d.factory.state.global.launches()) ?? 0n
  const cost = (await d.factory.send.launchCost({ args: { creatorBuy } })).return!
  const asset = (
    await d.factory.send.launch({
      sender: creator,
      args: {
        pay: algorand.createTransaction.payment({ sender: creator, receiver: d.factory.appAddress, amount: microAlgo(cost) }),
        name,
        unitName,
        url: 'https://qwoop.fun/t/qwoop.json',
        metadataHash: new Uint8Array(32),
        creatorBuy,
      },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(10_000),
    })
  ).return!
  return { launchId, asset }
}

let team: Signer
let ours: { launchId: bigint; asset: bigint }
let copy: { launchId: bigint; asset: bigint }
let other: { launchId: bigint; asset: bigint }

beforeAll(async () => {
  try {
    await algorand.client.algod.status().do()
  } catch {
    throw new Error('LocalNet is not running: start it with `algokit localnet start` (Docker Desktop on Hyper-V, no WSL).')
  }
  dispenser = await algorand.account.localNetDispenser()
  const deployer = await funded(algo(100).microAlgo)
  const treasury = await funded(algo(1).microAlgo)
  const tinyman = await deployTinymanLocal(algorand, deployer)
  d = await deployQwoop(algorand, { deployer, treasury: treasury.toString(), treasuryBps: 2_000n, tinyman: tinyman.appId, nfdRegistry: 0n })

  team = await funded(algo(50).microAlgo)
  const impostor = await funded(algo(50).microAlgo)
  // a copy right before ours, same name and unit, on the same factory
  copy = await launch(impostor, 'Qwoop', 'QWOOP')
  ours = await launch(team, 'Qwoop', 'QWOOP', 10_000_000n)
  other = await launch(team, 'Not it', 'NOPE')
}, 300_000)

describe('set-token checks the launch before the irreversible setToken, on LocalNet', () => {
  it('accepts the team launch and reports its name, unit, round and locked first buy', async () => {
    const info = await checkQwoopLaunch(algorand, d.factory, { launchId: ours.launchId, assetId: ours.asset, team: team.toString() })
    expect(info.assetName).toBe('Qwoop')
    expect(info.unitName).toBe('QWOOP')
    expect(info.creator).toBe(team.toString())
    expect(info.launchRound).toBeGreaterThan(0n)
    expect(info.creatorLocked).toBeGreaterThan(0n)
  })

  it('refuses a QWOOP launched by another account, even with the same name, unit and factory', async () => {
    await expect(checkQwoopLaunch(algorand, d.factory, { launchId: copy.launchId, assetId: copy.asset, team: team.toString() })).rejects.toThrow(
      /not by the team .*a copy, not our \$QWOOP/,
    )
  })

  it('refuses a launch id and ASA that do not match, and a team token that is not QWOOP', async () => {
    await expect(checkQwoopLaunch(algorand, d.factory, { launchId: ours.launchId, assetId: copy.asset, team: team.toString() })).rejects.toThrow(
      /check the launch id/,
    )
    await expect(checkQwoopLaunch(algorand, d.factory, { launchId: other.launchId, assetId: other.asset, team: team.toString() })).rejects.toThrow(
      /not QWOOP/,
    )
  })
})
