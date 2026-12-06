import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { addShares, allocateEpoch, buildRewardTree } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type QwoopRewardsClient, QwoopRewardsFactory } from '../clients/QwoopRewardsClient'
import { type Deployment, type Signer, deployQwoop, deployTinymanLocal } from '../deploy/deploy'

/**
 * The traders' cashback on a real chain (AlgoKit LocalNet, dev mode: the block clock is moved
 * forward to pass the 48 h challenge and the 30-day stale time).
 * Money path: factory surplus -> QwoopRewards -> traders (by Merkle proof) / buyback (over the cap).
 *
 * Run: npm run test:localnet -w @qwoop/contracts
 */

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
let dispenser: Signer
let poster: Signer
let guardian: Signer
let stranger: Signer
let alice: Signer
let bob: Signer
let d: Deployment

const CHALLENGE = 172_800
const STALE = 2_592_000
const CLAIM_BOX_MBR = 2_500n + 400n * 41n

let n = 0
const note = () => `r${n++}`
const balance = async (a: string | algosdk.Address) => (await algorand.account.getInformation(a)).balance.microAlgo
const hash = (s: string) => new Uint8Array(32).fill(s.charCodeAt(0))

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}

const latest = async () => {
  const s = await algod.status().do()
  return Number((await algod.block(s.lastRound).do()).block.header.timestamp)
}

/**
 * Moves the block clock forward: in dev mode the offset is added to every new block, so it is set
 * for one block only. Afterwards blocks keep a timestamp at least the last one.
 */
async function wait(seconds: number) {
  const before = await latest()
  await algod.setBlockOffsetTimestamp(seconds).do()
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note() })
  await algod.setBlockOffsetTimestamp(0).do()
  expect(await latest()).toBeGreaterThanOrEqual(before + seconds)
}

const post = (from: Signer, root: Uint8Array, total: bigint, toBuyback: bigint) =>
  d.rewards.send.postRoot({ sender: from, note: note(), args: { root, total, toBuyback, dataHash: hash('d') }, staticFee: microAlgo(2_000) })

const claim = (from: Signer, account: string, total: bigint, proof: Uint8Array) =>
  d.rewards.send.claim({ sender: from, note: note(), args: { account, total, proof }, staticFee: microAlgo(2_000), populateAppCallResources: true })

beforeAll(async () => {
  try {
    await algod.status().do()
  } catch {
    throw new Error('LocalNet is not running: start it with `algokit localnet start` (Docker Desktop on Hyper-V, no WSL).')
  }
  dispenser = await algorand.account.localNetDispenser()
  const deployer = await funded(algo(100).microAlgo)
  const treasury = await funded(algo(1).microAlgo)
  poster = await funded(algo(10).microAlgo)
  guardian = await funded(algo(10).microAlgo)
  stranger = await funded(algo(100).microAlgo)
  alice = await funded(algo(1).microAlgo)
  bob = await funded(algo(1).microAlgo)
  const tinyman = await deployTinymanLocal(algorand, deployer)
  d = await deployQwoop(algorand, {
    deployer,
    treasury: treasury.toString(),
    treasuryBps: 2_000n,
    tinyman: tinyman.appId,
    nfdRegistry: 0n,
    rewardsPoster: poster.toString(),
    rewardsGuardian: guardian.toString(),
  })
}, 120_000)

afterAll(async () => {
  // back to the real clock for the other test files (dev mode keeps block times monotonic)
  await algod.setBlockOffsetTimestamp(0).do()
})

describe('the factory surplus goes to the cashback', () => {
  it('is wired at deploy', async () => {
    expect(await d.factory.state.global.rewards()).toBe(d.rewards.appAddress.toString())
    expect(await d.rewards.state.global.buyback()).toBe(d.buyback.appAddress.toString())
  })

  it('names each contract and its version', async () => {
    const v = async (c: { send: { version: (p: { sender: Signer; note: string; args: [] }) => Promise<{ return?: string }> } }) =>
      (await c.send.version({ sender: stranger, note: note(), args: [] })).return
    expect(await v(d.factory)).toBe('qwoop-factory/1.1')
    expect(await v(d.rewards)).toBe('qwoop-rewards/1')
    expect(await v(d.buyback)).toBe('qwoop-buyback/1')
    expect(await v(d.burnVault)).toBe('burn-vault/1')
  })

  it('pays block rewards and stray ALGO to QwoopRewards, and nothing the factory owes', async () => {
    // stands in for block rewards: ALGO that arrives with no call
    await algorand.send.payment({ sender: stranger, receiver: d.factory.appAddress, amount: algo(20) })
    const owed = (await d.factory.state.global.liabilities()) ?? 0n
    const fees = (await d.factory.state.global.platformFees()) ?? 0n
    const before = await balance(d.rewards.appAddress)
    const r = await d.factory.send.sweepSurplus({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })
    expect(r.return).toBe(algo(20).microAlgo)
    expect(await balance(d.rewards.appAddress)).toBe(before + algo(20).microAlgo)
    expect((await d.factory.state.global.liabilities()) ?? 0n).toBe(owed)
    expect((await d.factory.state.global.platformFees()) ?? 0n).toBe(fees)
    await expect(d.factory.send.sweepSurplus({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })).rejects.toThrow(/no surplus/)
    expect((await d.rewards.send.unallocated({ sender: stranger, note: note(), args: [] })).return).toBe(algo(20).microAlgo)
  })
})

describe('weekly roots and claims', () => {
  // week 1: 20 ALGO for traders who paid 6 and 2 ALGO of platform fees: capped at half, 16 to the buyback
  let totals = new Map<string, bigint>()
  let tree = buildRewardTree(totals)

  it('lets only the poster post, and never more than the app holds', async () => {
    const fees = new Map([
      [alice.toString(), algo(6).microAlgo],
      [bob.toString(), algo(2).microAlgo],
    ])
    const a = allocateEpoch(algo(20).microAlgo, fees)
    expect([a.shares.get(alice.toString()), a.shares.get(bob.toString()), a.toBuyback]).toEqual([algo(3).microAlgo, algo(1).microAlgo, algo(16).microAlgo])
    totals = addShares(totals, a.shares)
    tree = buildRewardTree(totals)

    await expect(post(stranger, tree.root, tree.sum, a.toBuyback)).rejects.toThrow(/only the poster/)
    await expect(post(poster, tree.root, tree.sum, a.toBuyback + 1n)).rejects.toThrow(/more than this app holds/)
    await expect(post(poster, tree.root, algo(21).microAlgo, 0n)).rejects.toThrow(/more than this app holds/)

    const toBuyback = await balance(d.buyback.appAddress)
    await post(poster, tree.root, tree.sum, a.toBuyback)
    expect(await balance(d.buyback.appAddress)).toBe(toBuyback + algo(16).microAlgo)
    expect(await d.rewards.state.global.epoch()).toBe(1n)
    await expect(post(poster, tree.root, tree.sum, 0n)).rejects.toThrow(/already waiting/)
  })

  it('opens claims only after the 48 h challenge', async () => {
    await expect(claim(alice, alice.toString(), algo(3).microAlgo, tree.proof(alice.toString()))).rejects.toThrow(/not in the live root/)
    await expect(d.rewards.send.activate({ sender: stranger, note: note(), args: [] })).rejects.toThrow(/nothing to activate/)
    await wait(CHALLENGE + 5)
  })

  it('pays each trader their total once, minus the claim box on the first claim, whoever sends it', async () => {
    const aBefore = await balance(alice)
    const r = await claim(alice, alice.toString(), algo(3).microAlgo, tree.proof(alice.toString()))
    expect(r.return).toBe(algo(3).microAlgo - CLAIM_BOX_MBR)
    expect(await balance(alice)).toBe(aBefore + algo(3).microAlgo - CLAIM_BOX_MBR - 2_000n)
    await expect(claim(alice, alice.toString(), algo(3).microAlgo, tree.proof(alice.toString()))).rejects.toThrow(/nothing to claim/)

    // a wrong amount or a proof for someone else fails
    await expect(claim(bob, bob.toString(), algo(2).microAlgo, tree.proof(bob.toString()))).rejects.toThrow(/not in the live root/)
    await expect(claim(bob, bob.toString(), algo(1).microAlgo, tree.proof(alice.toString()))).rejects.toThrow(/not in the live root/)

    // a stranger sends Bob's claim: the ALGO still goes to Bob
    const bBefore = await balance(bob)
    await claim(stranger, bob.toString(), algo(1).microAlgo, tree.proof(bob.toString()))
    expect(await balance(bob)).toBe(bBefore + algo(1).microAlgo - CLAIM_BOX_MBR)
    expect(await d.rewards.state.global.claimedTotal()).toBe(algo(4).microAlgo)
  })

  it('lets the guardian, and only the guardian or the poster, cancel a root before it goes live', async () => {
    await algorand.send.payment({ sender: stranger, receiver: d.rewards.appAddress, amount: algo(5) })
    const evil = buildRewardTree(new Map([[stranger.toString(), algo(5).microAlgo + tree.sum]]))
    await post(poster, evil.root, evil.sum, 0n)
    await expect(d.rewards.send.cancelRoot({ sender: stranger, note: note(), args: [] })).rejects.toThrow(/only the guardian or the poster/)
    await d.rewards.send.cancelRoot({ sender: guardian, note: note(), args: [] })
    await wait(CHALLENGE + 5)
    await expect(claim(stranger, stranger.toString(), evil.sum, evil.proof(stranger.toString()))).rejects.toThrow(/not in the live root/)
  })

  it('carries totals over: the next week pays only what is new', async () => {
    const a = allocateEpoch(algo(5).microAlgo, new Map([[alice.toString(), algo(40).microAlgo]]))
    expect(a.shares.get(alice.toString())).toBe(algo(5).microAlgo)
    totals = addShares(totals, a.shares)
    tree = buildRewardTree(totals)
    await expect(post(poster, tree.root, algo(3).microAlgo, 0n)).rejects.toThrow(/below the live total/)
    await post(poster, tree.root, tree.sum, a.toBuyback)
    await wait(CHALLENGE + 5)
    const r = await claim(alice, alice.toString(), algo(8).microAlgo, tree.proof(alice.toString()))
    expect(r.return).toBe(algo(5).microAlgo)
    // Bob earned nothing new: his old total is still in the tree, so nothing to claim
    await expect(claim(bob, bob.toString(), algo(1).microAlgo, tree.proof(bob.toString()))).rejects.toThrow(/nothing to claim/)
  })

  it('hands the poster role on', async () => {
    await expect(d.rewards.send.setPoster({ sender: stranger, note: note(), args: { next: stranger.toString() } })).rejects.toThrow(/only the poster/)
    await expect(d.rewards.send.setGuardian({ sender: poster, note: note(), args: { next: poster.toString() } })).rejects.toThrow(/only the guardian/)
    await d.rewards.send.setPoster({ sender: poster, note: note(), args: { next: stranger.toString() } })
    await expect(post(poster, tree.root, tree.sum, 0n)).rejects.toThrow(/only the poster/)
    await d.rewards.send.setPoster({ sender: stranger, note: note(), args: { next: poster.toString() } })
  })

  it('sends what nobody is owed to the buyback when roots stop for 30 days', async () => {
    await algorand.send.payment({ sender: stranger, receiver: d.rewards.appAddress, amount: algo(2) })
    await expect(d.rewards.send.flush({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })).rejects.toThrow(/roots are still coming/)
    await wait(STALE + 5)
    const spare = (await d.rewards.send.unallocated({ sender: stranger, note: note(), args: [] })).return as bigint
    expect(spare).toBeGreaterThan(0n)
    const toBuyback = await balance(d.buyback.appAddress)
    await d.rewards.send.flush({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })
    expect(await balance(d.buyback.appAddress)).toBe(toBuyback + spare)
    // what traders are owed stays: nothing is owed now (all claimed), so unallocated is 0
    expect((await d.rewards.send.unallocated({ sender: stranger, note: note(), args: [] })).return).toBe(0n)
  })
})

/** A QwoopRewards of its own (same buyback), so each case starts from an empty app. */
async function freshRewards(funding: bigint): Promise<QwoopRewardsClient> {
  const r = (
    await algorand.client.getTypedAppFactory(QwoopRewardsFactory, { defaultSender: stranger }).send.create.createApplication({
      args: { buyback: d.buyback.appAddress.toString(), poster: poster.toString(), guardian: guardian.toString() },
      note: note(),
    })
  ).appClient
  await algorand.send.payment({ sender: stranger, receiver: r.appAddress, amount: microAlgo(100_000n + funding) })
  return r
}

const postOn = (r: QwoopRewardsClient, from: Signer, root: Uint8Array, total: bigint) =>
  r.send.postRoot({ sender: from, note: note(), args: { root, total, toBuyback: 0n, dataHash: hash('d') }, staticFee: microAlgo(2_000) })

const claimOn = (r: QwoopRewardsClient, account: string, total: bigint, proof: Uint8Array) =>
  r.send.claim({ sender: stranger, note: note(), args: { account, total, proof }, staticFee: microAlgo(2_000), populateAppCallResources: true })

const unallocatedOf = async (r: QwoopRewardsClient) => (await r.send.unallocated({ sender: stranger, note: note(), args: [] })).return as bigint

describe('a live root whose leaves add up to more than its total', () => {
  it('never pays out more than the total, so cancelling a waiting root cannot lock the app', async () => {
    const r = await freshRewards(algo(20).microAlgo)
    const carol = algorand.account.random().toString()
    const dave = algorand.account.random().toString()
    // a wrong list: 12 ALGO of leaves under a total of 6
    const bad = buildRewardTree(new Map([[carol, algo(6).microAlgo], [dave, algo(6).microAlgo]]))
    await postOn(r, poster, bad.root, algo(6).microAlgo)
    await wait(CHALLENGE + 5)

    // a second root waits (total 12): claims against the live root stay bounded by the live total
    await postOn(r, poster, bad.root, algo(12).microAlgo)
    await claimOn(r, carol, algo(6).microAlgo, bad.proof(carol))
    await expect(claimOn(r, dave, algo(6).microAlgo, bad.proof(dave))).rejects.toThrow(/claims above the live total/)
    expect(await r.state.global.claimedTotal()).toBe(algo(6).microAlgo)

    // cancelling the waiting root leaves nothing owed below zero: views, posts, claims and flush work
    await r.send.cancelRoot({ sender: guardian, note: note(), args: [] })
    expect(await unallocatedOf(r)).toBe(algo(14).microAlgo)
    await expect(claimOn(r, dave, algo(6).microAlgo, bad.proof(dave))).rejects.toThrow(/claims above the live total/)

    const good = buildRewardTree(new Map([[carol, algo(6).microAlgo], [dave, algo(6).microAlgo]]))
    await expect(postOn(r, poster, good.root, algo(5).microAlgo)).rejects.toThrow(/below the live total/)
    await postOn(r, poster, good.root, algo(12).microAlgo)
    await wait(CHALLENGE + 5)
    const daveBefore = await balance(dave)
    await claimOn(r, dave, algo(6).microAlgo, good.proof(dave))
    expect(await balance(dave)).toBe(daveBefore + algo(6).microAlgo - CLAIM_BOX_MBR)
    expect(await r.state.global.claimedTotal()).toBe(algo(12).microAlgo)
    expect(await unallocatedOf(r)).toBe(algo(8).microAlgo)

    await wait(STALE + 5)
    const toBuyback = await balance(d.buyback.appAddress)
    await r.send.flush({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })
    expect(await balance(d.buyback.appAddress)).toBe(toBuyback + algo(8).microAlgo)
    expect(await unallocatedOf(r)).toBe(0n)
  })
})

/**
 * A dropped keep-alive socket to algod (`fetch failed` caused by `other side closed`), seen in CI
 * after the seconds this test spends building its tree: the request never reached algod, so the
 * setup call is tried again (3 tries, 1.5 s apart). Any other error is thrown at once.
 */
async function retrySocket<T>(fn: () => Promise<T>): Promise<T> {
  const dropped = (e: unknown): boolean => {
    for (let x: unknown = e; x instanceof Error; x = (x as Error & { cause?: unknown }).cause) {
      if (/fetch failed|other side closed/i.test(x.message)) return true
    }
    return false
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (e) {
      if (attempt >= 3 || !dropped(e)) throw e
      await new Promise((resolve) => setTimeout(resolve, 1_500))
    }
  }
}

describe('a big tree', () => {
  it('pays a claim with a 12-node proof (4,096 traders): the claim tops up its own opcode budget', async () => {
    const r = await retrySocket(() => freshRewards(algo(3).microAlgo))
    const erin = algorand.account.random().toString()
    const totals = new Map<string, bigint>([[erin, algo(1).microAlgo]])
    while (totals.size < 4_096) totals.set(algosdk.generateAccount().addr.toString(), 1n)
    const big = buildRewardTree(totals)
    const proof = big.proof(erin)
    expect(proof.length / 32).toBe(12)
    await retrySocket(() => postOn(r, poster, big.root, big.sum))
    await retrySocket(() => wait(CHALLENGE + 5))
    const before = await retrySocket(() => balance(erin))
    // the op-up calls are inner transactions paid from the group's fee, as the API counts them
    await r.send.claim({ sender: stranger, note: note(), args: { account: erin, total: algo(1).microAlgo, proof }, staticFee: microAlgo(5_000), populateAppCallResources: true })
    expect(await balance(erin)).toBe(before + algo(1).microAlgo - CLAIM_BOX_MBR)
  })
})

describe('retiring a lost or leaked poster', () => {
  it('lets only the guardian retire the poster, for good; claims and the stale flush still work', async () => {
    const r = await freshRewards(algo(10).microAlgo)
    const carol = algorand.account.random().toString()
    const tree = buildRewardTree(new Map([[carol, algo(4).microAlgo]]))
    await postOn(r, poster, tree.root, algo(4).microAlgo)
    await wait(CHALLENGE + 5)

    // the leaked poster key posts a root that hands everything left to itself
    const evil = buildRewardTree(new Map([[poster.toString(), algo(10).microAlgo]]))
    await postOn(r, poster, evil.root, algo(10).microAlgo)

    await expect(r.send.retirePoster({ sender: stranger, note: note(), args: [] })).rejects.toThrow(/only the guardian/)
    await expect(r.send.retirePoster({ sender: poster, note: note(), args: [] })).rejects.toThrow(/only the guardian/)
    await r.send.retirePoster({ sender: guardian, note: note(), args: [] })
    expect(await r.state.global.poster()).toBe(algosdk.ALGORAND_ZERO_ADDRESS_STRING)
    await expect(r.send.retirePoster({ sender: guardian, note: note(), args: [] })).rejects.toThrow(/poster already retired/)
    await r.send.cancelRoot({ sender: guardian, note: note(), args: [] })

    // nobody posts again: not the old poster, not the guardian, and the role cannot be handed back
    await expect(postOn(r, poster, evil.root, algo(10).microAlgo)).rejects.toThrow(/poster retired/)
    await expect(postOn(r, guardian, evil.root, algo(10).microAlgo)).rejects.toThrow(/poster retired/)
    await expect(r.send.setPoster({ sender: poster, note: note(), args: { next: poster.toString() } })).rejects.toThrow(/only the poster/)

    // what the live root owes is still paid
    const carolBefore = await balance(carol)
    await claimOn(r, carol, algo(4).microAlgo, tree.proof(carol))
    expect(await balance(carol)).toBe(carolBefore + algo(4).microAlgo - CLAIM_BOX_MBR)

    // and once no root has gone live for 30 days, the rest goes to the buyback
    await expect(r.send.flush({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })).rejects.toThrow(/roots are still coming/)
    await wait(STALE + 5)
    const spare = await unallocatedOf(r)
    expect(spare).toBe(algo(6).microAlgo)
    const toBuyback = await balance(d.buyback.appAddress)
    await r.send.flush({ sender: stranger, note: note(), args: [], staticFee: microAlgo(2_000) })
    expect(await balance(d.buyback.appAddress)).toBe(toBuyback + spare)
  })
})
