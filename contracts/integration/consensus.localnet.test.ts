import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import algosdk from 'algosdk'
import { randomBytes } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { type Deployment, type Signer, deployQwoop, deployTinymanLocal } from '../deploy/deploy'

/**
 * The factory's ALGO online for consensus, on a real chain (AlgoKit LocalNet).
 * The node operator registers participation keys (keyreg from the app account) and nothing else:
 * the keyreg fee comes out of the operator's own payment, what the app owes never moves, and
 * nobody else can touch it. Block rewards and stray ALGO become platform fees through sweepSurplus.
 *
 * Run: npm run test:localnet -w @qwoop/contracts
 */

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
let dispenser: Signer
let operator: Signer
let stranger: Signer
let d: Deployment

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}
/** Identical calls in the same rounds are the same transaction: a note keeps each one unique. */
let n = 0
const note = () => `t${n++}`
const info = (a: string | algosdk.Address) => algorand.client.algod.accountInformation(a).do()
const balance = async (a: string | algosdk.Address) => (await algorand.account.getInformation(a)).balance.microAlgo
const keys = async (from: Signer, fee: bigint) => {
  const now = BigInt((await algorand.client.algod.status().do()).lastRound)
  return {
    pay: algorand.createTransaction.payment({ sender: from, receiver: d.factory.appAddress, amount: microAlgo(fee) }),
    voteKey: new Uint8Array(randomBytes(32)),
    selectionKey: new Uint8Array(randomBytes(32)),
    stateProofKey: new Uint8Array(randomBytes(64)),
    voteFirst: now,
    voteLast: now + 3_000_000n,
    voteKeyDilution: 1_733n,
  }
}
const goOnline = async (from: Signer, fee: bigint) =>
  d.factory.send.goOnline({ sender: from, note: note(), args: await keys(from, fee), staticFee: microAlgo(fee === 0n ? 2_000 : 1_000) })

beforeAll(async () => {
  try {
    await algorand.client.algod.status().do()
  } catch {
    throw new Error('LocalNet is not running: start it with `algokit localnet start` (Docker Desktop on Hyper-V, no WSL).')
  }
  dispenser = await algorand.account.localNetDispenser()
  const deployer = await funded(algo(100).microAlgo)
  const treasury = await funded(algo(1).microAlgo)
  operator = await funded(algo(20).microAlgo)
  stranger = await funded(algo(20).microAlgo)
  const tinyman = await deployTinymanLocal(algorand, deployer)
  d = await deployQwoop(algorand, { deployer, treasury: treasury.toString(), treasuryBps: 2_000n, tinyman: tinyman.appId, nfdRegistry: 0n, nodeOperator: operator.toString() })
}, 120_000)

describe('the factory online for consensus', () => {
  it('lets only the node operator register keys', async () => {
    expect(await d.factory.state.global.nodeOperator()).toBe(operator.toString())
    await expect(goOnline(stranger, 2_000_000n)).rejects.toThrow(/only the node operator/)
    await expect(d.factory.send.goOffline({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })).rejects.toThrow(/only the node operator/)
    await expect(d.factory.send.setNodeOperator({ sender: stranger, note: note(), args: { next: stranger.toString() } })).rejects.toThrow(/only the node operator/)
  })

  it('goes online, eligible for block rewards, with the 2 ALGO fee paid by the operator', async () => {
    const before = await balance(d.factory.appAddress)
    const owed = (await d.factory.state.global.liabilities()) ?? 0n
    await goOnline(operator, 2_000_000n)
    const a = await info(d.factory.appAddress)
    expect(a.status).toBe('Online')
    expect(a.incentiveEligible).toBe(true)
    // the fee left with the operator's payment: the app holds and owes exactly what it did
    expect(await balance(d.factory.appAddress)).toBe(before)
    expect((await d.factory.state.global.liabilities()) ?? 0n).toBe(owed)
  })

  it('cannot spend what the app holds on the keyreg fee', async () => {
    // a fee above the payment is not possible (the fee is the payment); a payment of 0 registers
    // with the fee pooled from the caller's own transaction
    const before = await balance(d.factory.appAddress)
    await goOnline(operator, 0n)
    expect(await balance(d.factory.appAddress)).toBe(before)
    expect((await info(d.factory.appAddress)).status).toBe('Online')
  })

  it('goes offline', async () => {
    await d.factory.send.goOffline({ sender: operator, note: note(), args: [], staticFee: microAlgo(2_000) })
    expect((await info(d.factory.appAddress)).status).toBe('Offline')
  })

  it('hands the role on, and the zero address ends it', async () => {
    await d.factory.send.setNodeOperator({ sender: operator, note: note(), args: { next: stranger.toString() } })
    await expect(d.factory.send.goOffline({ sender: operator, note: note(), args: [], staticFee: microAlgo(2_000) })).rejects.toThrow(/only the node operator/)
    await d.factory.send.goOffline({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })
    await d.factory.send.setNodeOperator({ sender: stranger, note: note(), args: { next: algosdk.ALGORAND_ZERO_ADDRESS_STRING } })
    await expect(goOnline(stranger, 2_000_000n)).rejects.toThrow(/only the node operator/)
  })
})

describe('sweepSurplus', () => {
  it('pays ALGO the app does not owe to the cashback, and nothing else', async () => {
    await expect(d.factory.send.sweepSurplus({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })).rejects.toThrow(/no surplus/)
    // stands in for block rewards: ALGO that arrives with no call
    await algorand.send.payment({ sender: stranger, receiver: d.factory.appAddress, amount: algo(3) })
    const toRewards = await balance(d.rewards.appAddress)
    const r = await d.factory.send.sweepSurplus({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })
    expect(r.return).toBe(algo(3).microAlgo)
    expect(await balance(d.rewards.appAddress)).toBe(toRewards + algo(3).microAlgo)
    await expect(d.factory.send.sweepSurplus({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })).rejects.toThrow(/no surplus/)
    const i = await algorand.account.getInformation(d.factory.appAddress)
    expect(i.balance.microAlgo - i.minBalance.microAlgo).toBeGreaterThanOrEqual((await d.factory.state.global.liabilities()) ?? 0n)
  })
})
