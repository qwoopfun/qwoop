import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import * as C from '@qwoop/curve'
import * as M from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { QwoopFactoryV2Client, QwoopFactoryV2Composer } from '../clients/QwoopFactoryV2Client'
import { type Deployment, type Signer, deployFactoryV2, deployQwoop, deployTinymanLocal } from '../deploy/deploy'
import { POOL_BOOTSTRAP_FUNDING, eventLogs, poolProgram, u64, utf8 } from './helpers'

/**
 * QwoopFactoryV2 (`qwoop-factory/2`, vested window shares) on a real chain (AlgoKit LocalNet), next
 * to a live 1.1 deployment (same buyback, rewards, BurnVault, and the original Tinyman v2 bytecode),
 * as it would run on mainnet. Block timestamps drive the vesting; the tests move the clock with
 * algod's dev-mode offset.
 *
 * Checked on chain: 25% at the settlement, the rest linear over 48 h (C.windowVested on the real
 * block timestamps); sells and repeated ASA claims never take more than unlocked; claims by
 * strangers, claims racing the graduation in one group, two claims in one group; the 30-day exit;
 * the factory's real ASA holding always covers the unreleased shares; the deposit box and its MBR;
 * the money invariant (free ALGO minus liabilities never drops); and that the 1.1 client still
 * trades on the 1.1 factory on the same chain.
 *
 * Run: npm run test:localnet -w @qwoop/contracts -- vesting
 */

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod

const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const CAP = C.windowWalletCap(P, F)
const VEST = Number(C.WINDOW_VEST_SECONDS)
const EXIT = Number(C.EXIT_DELAY_SECONDS)
const WHALE_BUY = algo(45_000).microAlgo
const sig = (name: M.FactoryEventName) => M.eventSignature(name)

let dispenser: Signer
let deployer: Signer
let tinyman: { appId: bigint; appAddress: algosdk.Address }
let live: Deployment
let v2: QwoopFactoryV2Client
let boxMbr: bigint
let depositMbr: bigint

let k = 0
const note = (tag: string) => `${tag} ${k++} ${Date.now()}`

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount), note: note('fund') })
  return a
}
async function nextRound(): Promise<void> {
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note('tick') })
}
const blockTime = async (r: bigint) => BigInt((await algod.block(r).do()).block.header.timestamp)
const latest = async () => blockTime((await algod.status().do()).lastRound)
/** Moves the block clock forward (dev mode adds the offset to the next block only). */
async function jump(seconds: number): Promise<void> {
  const before = await latest()
  await algod.setBlockOffsetTimestamp(seconds).do()
  try {
    await nextRound()
  } finally {
    await algod.setBlockOffsetTimestamp(0).do()
  }
  expect(await latest()).toBeGreaterThanOrEqual(before + BigInt(seconds))
}

const info = (a: string | algosdk.Address) => algorand.account.getInformation(a)
const asaBalance = async (a: string | algosdk.Address, asset: bigint) => {
  try {
    return (await algorand.asset.getAccountInformation(a, asset)).balance
  } catch {
    return -1n
  }
}
/** Free ALGO minus what the factory owes: never drops on any call (fees come from the callers). */
async function factoryBooks(f: { appAddress: algosdk.Address; state: { global: { liabilities(): Promise<bigint | undefined> } } }) {
  const i = await info(f.appAddress)
  return i.balance.microAlgo - i.minBalance.microAlgo - ((await f.state.global.liabilities()) ?? 0n)
}

/** ALGO the inner payments of a confirmed call sent to `to`. */
function paidTo(conf: algosdk.modelsv2.PendingTransactionResponse, to: algosdk.Address): bigint {
  let sum = 0n
  for (const i of conf.innerTxns ?? []) {
    const t = i.txn.txn
    if (t.type === algosdk.TransactionType.pay && t.payment!.receiver.toString() === to.toString()) sum += t.payment!.amount
  }
  return sum
}

const pay = (from: Signer, amount: bigint, to: algosdk.Address) =>
  algorand.createTransaction.payment({ sender: from, receiver: to, amount: microAlgo(amount), note: note('pay') })
const call = { coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) } as const

const curveOf = async (launchId: bigint) => (await v2.send.getCurve({ args: { launchId } })).return!
const vestingOf = async (launchId: bigint, holder: string | algosdk.Address) =>
  (await v2.send.vestingOf({ args: { launchId, holder: holder.toString() } })).return!
const balanceOf = async (launchId: bigint, holder: string | algosdk.Address) =>
  (await v2.send.balanceOf({ args: { launchId, holder: holder.toString() } })).return!

async function launch(creator: Signer, creatorBuy: bigint) {
  const launchId = (await v2.state.global.launches()) ?? 0n
  const cost = (await v2.send.launchCost({ args: { creatorBuy } })).return!
  const r = await v2.send.launch({
    sender: creator,
    args: { pay: pay(creator, cost, v2.appAddress), name: 'Vested', unitName: 'VST', url: '', metadataHash: new Uint8Array(32), creatorBuy },
    ...call,
    note: note('launch'),
  })
  return { launchId, asset: r.return! }
}
const deposit = (who: Signer, launchId: bigint, amount: bigint) =>
  v2.send.deposit({ sender: who, args: { pay: pay(who, amount, v2.appAddress), launchId }, ...call, note: note('dep') })
const buy = (who: Signer, launchId: bigint, algoIn: bigint) =>
  v2.send.buy({ sender: who, args: { pay: pay(who, algoIn, v2.appAddress), launchId, minTokensOut: 0n }, ...call, note: note('buy') })
const sell = (who: Signer, launchId: bigint, tokensIn: bigint) =>
  v2.send.sell({ sender: who, args: { launchId, tokensIn, minAlgoOut: 0n }, ...call, note: note('sell') })
const claimWindow = (who: Signer, launchId: bigint, holder: string | algosdk.Address) =>
  v2.send.claimWindow({ sender: who, args: { launchId, holder: holder.toString() }, ...call, note: note('cw') })
const claimTokens = (who: Signer, launchId: bigint, holder: string | algosdk.Address) =>
  v2.send.claimTokens({ sender: who, args: { launchId, holder: holder.toString() }, ...call, note: note('ct') })
async function optIn(who: Signer, asset: bigint) {
  await algorand.send.assetOptIn({ sender: who, assetId: asset, note: note('optin') })
}
async function closeWindow(launchId: bigint): Promise<void> {
  while ((await v2.send.windowOpen({ args: { launchId } })).return) await nextRound()
}
const boxExists = (name: Uint8Array) =>
  algod
    .getApplicationBoxByName(v2.appId, name)
    .do()
    .then(() => true)
    .catch(() => false)
const depositBox = (launchId: bigint, holder: algosdk.Address) => new Uint8Array([...utf8('d'), ...u64(launchId), ...holder.publicKey])

const poolOf = (asset: bigint) => algorand.account.logicsig(poolProgram(tinyman.appId, asset))

/** The keeper's graduation group (bootstrap + graduate), optionally followed by more calls in the same group. */
async function graduateGroup(keeper: Signer, launchId: bigint, asset: bigint, // eslint-disable-next-line @typescript-eslint/no-explicit-any
  after?: (g: QwoopFactoryV2Composer<any>) => Promise<void>) {
  const pool = poolOf(asset)
  const cost = (await v2.send.graduationCost({ sender: keeper, args: { launchId } })).return!
  const group = v2
    .newGroup()
    .addTransaction(await algorand.createTransaction.payment({ sender: keeper, receiver: pool, amount: microAlgo(POOL_BOOTSTRAP_FUNDING), note: note('boot') }))
    .addTransaction(
      await algorand.createTransaction.appCall({
        sender: pool,
        appId: tinyman.appId,
        onComplete: algosdk.OnApplicationComplete.OptInOC,
        args: [utf8('bootstrap')],
        assetReferences: [asset, 0n],
        rekeyTo: tinyman.appAddress,
        staticFee: microAlgo(0),
      }),
      pool.signer,
    )
    .graduate({ sender: keeper, args: { pay: pay(keeper, cost, v2.appAddress), launchId, pool: pool.toString() }, staticFee: microAlgo(40_000), note: note('grad') })
  if (after) await after(group)
  return group.send({ populateAppCallResources: true })
}

/**
 * The token invariant, on the chain itself: the factory's real ASA holding covers the curve's
 * reserve, the creator's locked tokens, every balance and every window token not released yet.
 */
async function expectTokensCovered(launchId: bigint, asset: bigint, holders: algosdk.Address[]) {
  const c = await curveOf(launchId)
  let owed = c.tokenReserve + c.creatorLocked
  for (const h of holders) {
    const v = await vestingOf(launchId, h)
    owed += v.share - v.released + (await balanceOf(launchId, h))
    expect(v.released).toBeLessThanOrEqual(v.vested)
    expect(v.vested).toBeLessThanOrEqual(v.share)
  }
  expect(c.windowReleased).toBeLessThanOrEqual(c.windowTokens)
  expect(await asaBalance(v2.appAddress, asset)).toBeGreaterThanOrEqual(owed)
}

const budgets = new Map<string, number>()
async function measure(label: string, group: { simulate(o: object): Promise<{ simulateResponse: algosdk.modelsv2.SimulateResponse }> }) {
  const r = await group.simulate({ extraOpcodeBudget: 100_000, allowUnnamedResources: true, skipSignatures: true })
  budgets.set(label, Math.max(budgets.get(label) ?? 0, Number(r.simulateResponse.txnGroups[0].appBudgetConsumed ?? 0)))
}

beforeAll(async () => {
  try {
    await algod.status().do()
  } catch {
    throw new Error('LocalNet is not running: start it with `algokit localnet start` (Docker Desktop on Hyper-V, no WSL).')
  }
  await algod.setBlockOffsetTimestamp(0).do()
  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(500).microAlgo)
  const treasury = await funded(algo(1).microAlgo)
  tinyman = await deployTinymanLocal(algorand, deployer)
  live = await deployQwoop(algorand, { deployer, treasury: treasury.toString(), treasuryBps: 2_000n, tinyman: tinyman.appId, nfdRegistry: 0n })
  v2 = await deployFactoryV2(algorand, { deployer, tinyman: tinyman.appId, nfdRegistry: 0n, nodeOperator: treasury.toString() }, live)
  boxMbr = (await v2.send.holderBoxMbr()).return!
  depositMbr = (await v2.send.depositBoxMbr()).return!
  expect(depositMbr).toBe(2_500n + 400n * 58n)
}, 300_000)

afterAll(async () => {
  await algod.setBlockOffsetTimestamp(0).do()
  console.info('opcode budget per v2 call (700 per app call in the group):')
  for (const [l, v] of budgets) console.info(`  ${l}: ${v}`)
})

describe('two factory versions on one chain', () => {
  it('names the versions, and the 1.1 client still launches, deposits, settles and trades on 1.1', async () => {
    expect((await v2.send.version()).return).toBe('qwoop-factory/2')
    expect((await live.factory.send.version()).return).toBe('qwoop-factory/1.1')
    const f = live.factory
    const creator = await funded(algo(20).microAlgo)
    const launchId = (await f.state.global.launches()) ?? 0n
    const cost = (await f.send.launchCost({ args: { creatorBuy: 0n } })).return!
    await f.send.launch({
      sender: creator,
      args: { pay: pay(creator, cost, f.appAddress), name: 'Old', unitName: 'OLD', url: '', metadataHash: new Uint8Array(32), creatorBuy: 0n },
      ...call,
    })
    const a = await funded(algo(20).microAlgo)
    const v1Box = (await f.send.holderBoxMbr()).return!
    await f.send.deposit({ sender: a, args: { pay: pay(a, 10_000_000n + v1Box, f.appAddress), launchId }, ...call })
    while ((await f.send.windowOpen({ args: { launchId } })).return) await nextRound()
    // 1.1 semantics: the whole share lands in the balance at once and can be sold at once
    await f.send.claimWindow({ sender: a, args: { launchId, holder: a.toString() }, ...call })
    const share = (await f.send.balanceOf({ args: { launchId, holder: a.toString() } })).return!
    expect(share).toBeGreaterThan(0n)
    await f.send.sell({ sender: a, args: { launchId, tokensIn: share, minAlgoOut: 0n }, ...call })
    expect((await f.send.balanceOf({ args: { launchId, holder: a.toString() } })).return).toBe(0n)
  })
})

describe('vesting on LocalNet', () => {
  it('runs a launch end to end: settle, sells at 0 h and 24 h, graduation, claims at several times, exactly the share', async () => {
    const creator = await funded(CAP + algo(30).microAlgo)
    const t = await launch(creator, CAP)
    const [a, b, c] = [await funded(CAP + algo(5).microAlgo), await funded(CAP + algo(5).microAlgo), await funded(algo(15).microAlgo)]
    await deposit(a, t.launchId, CAP + depositMbr)
    await deposit(b, t.launchId, CAP + depositMbr)
    await deposit(c, t.launchId, 10_000_000n + depositMbr)
    await closeWindow(t.launchId)
    const before = await factoryBooks(v2)

    // the creator cannot have a window share; a stranger has nothing to open
    const stranger = await funded(algo(5).microAlgo)
    await expect(claimWindow(stranger, t.launchId, stranger)).rejects.toThrow(/no deposit/)

    const settled = await v2.send.settleWindow({ sender: stranger, args: { launchId: t.launchId }, ...call, note: note('settle') })
    const settledAt = await blockTime(settled.confirmation.confirmedRound!)
    const curve = await curveOf(t.launchId)
    expect(curve.settledAt).toBe(settledAt)
    const total = CAP * 2n + 10_000_000n
    const q = C.settleWindow(P, F, C.quoteCreatorBuy(P, F, CAP).next, total)
    const shareA = C.windowShare(q, total, CAP).tokens
    const shareC = C.windowShare(q, total, 10_000_000n).tokens
    expect((await vestingOf(t.launchId, a)).share).toBe(shareA)
    await expectTokensCovered(t.launchId, t.asset, [a, b, c])

    // a sells all that unlocked at the first block after the settlement, and nothing more
    await measure('sell (opens the share, window part)', v2.newGroup().sell({ sender: a, args: { launchId: t.launchId, tokensIn: 1_000_000_000n, minAlgoOut: 0n }, staticFee: microAlgo(50_000) }))
    await expect(sell(a, t.launchId, shareA)).rejects.toThrow(/insufficient balance/)
    const sold0 = C.windowVested(shareA, settledAt, settledAt)
    const s1 = await sell(a, t.launchId, sold0)
    const s1Time = await blockTime(s1.confirmation.confirmedRound!)
    expect(eventLogs(s1.confirmation.logs, sig('WindowUnlocked'))).toHaveLength(1)
    expect(eventLogs(s1.confirmation.logs, sig('WindowClaimed'))).toHaveLength(1)
    let releasedA = C.windowVested(shareA, settledAt, settledAt)
    expect((await vestingOf(t.launchId, a)).released).toBe(releasedA)
    await expect(sell(a, t.launchId, C.windowVested(shareA, settledAt, s1Time + 100n) - releasedA + 1n)).rejects.toThrow(/insufficient balance|no balance/)
    await expectTokensCovered(t.launchId, t.asset, [a, b, c])

    // 24 h later: about half of the rest
    await jump(VEST / 2)
    const v24 = await vestingOf(t.launchId, a)
    const now24 = await latest()
    expect(v24.vested).toBe(C.windowVested(shareA, settledAt, now24))
    expect(v24.available).toBe(v24.vested - releasedA)
    await sell(a, t.launchId, v24.available)
    const soldA = sold0 + v24.available
    releasedA = v24.vested
    await expectTokensCovered(t.launchId, t.asset, [a, b, c])
    expect(await factoryBooks(v2)).toBeGreaterThanOrEqual(before)

    // a whale completes the curve; graduation, then claims
    const whale = await funded(WHALE_BUY + algo(100).microAlgo)
    await buy(whale, t.launchId, WHALE_BUY + boxMbr)
    expect((await curveOf(t.launchId)).completed).toBe(true)
    await expect(claimTokens(a, t.launchId, a)).rejects.toThrow(/not graduated/)
    const keeper = await funded(algo(10).microAlgo)
    await graduateGroup(keeper, t.launchId, t.asset)
    expect((await curveOf(t.launchId)).graduated).toBe(true)
    await expectTokensCovered(t.launchId, t.asset, [a, b, c])

    for (const w of [a, b, c, stranger, creator]) await optIn(w, t.asset)
    // a stranger has nothing; claims for someone else pay only that someone
    await expect(claimTokens(stranger, t.launchId, stranger)).rejects.toThrow(/nothing to claim/)
    await measure('claimTokens (opens the share, releases)', v2.newGroup().claimTokens({ sender: stranger, args: { launchId: t.launchId, holder: b.toString() }, staticFee: microAlgo(50_000) }))
    const r1 = await claimTokens(stranger, t.launchId, b)
    const tb1 = await blockTime(r1.confirmation.confirmedRound!)
    const shareB = (await vestingOf(t.launchId, b)).share
    expect(shareB).toBe(shareA)
    expect(r1.return).toBe(C.windowVested(shareB, settledAt, tb1))
    expect(await asaBalance(b, t.asset)).toBe(r1.return)
    expect(await asaBalance(stranger, t.asset)).toBe(0n)
    const ev = eventLogs(r1.confirmation.logs, sig('TokensClaimedVested'))
    expect(ev).toHaveLength(1)
    expect(ev[0].readBigUInt64BE(8 + 32 + 8)).toBe(shareB - r1.return!) // vesting

    // the dev-mode clock has not moved since a's last sell (it stays at the jumped time until the
    // wall clock catches up): nothing new unlocked, so a has nothing to claim yet
    await expect(claimTokens(a, t.launchId, a)).rejects.toThrow(/nothing to claim/)
    await jump(600)
    // a's next claim: what unlocked since its last sell; the creator gets the first buy in full
    const r2 = await claimTokens(a, t.launchId, a)
    expect(r2.return).toBe(C.windowVested(shareA, settledAt, await blockTime(r2.confirmation.confirmedRound!)) - releasedA)
    releasedA += r2.return!
    expect((await claimTokens(creator, t.launchId, creator)).return).toBe(C.quoteCreatorBuy(P, F, CAP).tokensOut)
    await expectTokensCovered(t.launchId, t.asset, [a, b, c])

    // two claims in one group, 10 minutes after b's first: the first would send what unlocked, the
    // second finds nothing new, and the whole group fails
    await jump(600)
    await expect(
      v2
        .newGroup()
        .claimTokens({ sender: b, args: { launchId: t.launchId, holder: b.toString() }, ...call, note: note('g1') })
        .claimTokens({ sender: b, args: { launchId: t.launchId, holder: b.toString() }, ...call, note: note('g2') })
        .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true }),
    ).rejects.toThrow(/nothing to claim/)
    const r3 = await claimTokens(b, t.launchId, b)
    expect(r1.return! + r3.return!).toBe(C.windowVested(shareB, settledAt, await blockTime(r3.confirmation.confirmedRound!)))

    // 48 h after the settlement: the rest of every share, the deposit boxes and their MBR come back
    await jump(VEST / 2 + 10)
    for (const [w, share] of [
      [a, shareA],
      [b, shareB],
      [c, shareC],
    ] as const) {
      const r = await claimTokens(stranger, t.launchId, w)
      // every token of the share has left: as the ASA, or (for a) sold on the curve before graduation
      expect(await asaBalance(w, t.asset)).toBe(share - (w === a ? soldA : 0n))
      expect(await boxExists(depositBox(t.launchId, w))).toBe(false)
      // the refund (none here) and the deposit box MBR come back to the holder, not to the caller
      expect(paidTo(r.confirmation, w)).toBe(depositMbr)
      expect(paidTo(r.confirmation, stranger)).toBe(0n)
      await expect(claimTokens(stranger, t.launchId, w)).rejects.toThrow(/nothing to claim/)
      expect(r.return).toBeGreaterThan(0n)
    }
    const end = await curveOf(t.launchId)
    expect(end.windowReleased).toBe(shareA + shareB + shareC)
    expect(end.windowClaimed).toBe(end.windowDeposits)
    await expectTokensCovered(t.launchId, t.asset, [a, b, c])
  })

  it('a graduation and a claim in the same group: the claim gets only what unlocked since the settlement', async () => {
    const creator = await funded(algo(20).microAlgo)
    const t = await launch(creator, 0n)
    const a = await funded(CAP + algo(5).microAlgo)
    await deposit(a, t.launchId, CAP + depositMbr)
    await closeWindow(t.launchId)
    const s = await v2.send.settleWindow({ sender: a, args: { launchId: t.launchId }, ...call })
    const settledAt = await blockTime(s.confirmation.confirmedRound!)
    const whale = await funded(WHALE_BUY + algo(100).microAlgo)
    await buy(whale, t.launchId, WHALE_BUY + boxMbr)
    await optIn(a, t.asset)
    // a claim before the graduation in the same group is refused with the whole group
    const keeper = await funded(algo(10).microAlgo)
    await expect(
      (async () => {
        const g = v2.newGroup().claimTokens({ sender: a, args: { launchId: t.launchId, holder: a.toString() }, ...call, note: note('early') })
        await g.send({ populateAppCallResources: true })
      })(),
    ).rejects.toThrow(/not graduated/)
    const r = await graduateGroup(keeper, t.launchId, t.asset, async (g) => {
      g.claimTokens({ sender: a, args: { launchId: t.launchId, holder: a.toString() }, staticFee: microAlgo(5_000), note: note('race') })
    })
    const when = await blockTime(r.confirmations.at(-1)!.confirmedRound!)
    const share = (await vestingOf(t.launchId, a)).share
    expect(r.returns.at(-1)).toBe(C.windowVested(share, settledAt, when))
    expect(await asaBalance(a, t.asset)).toBe(C.windowVested(share, settledAt, when))
    expect(await asaBalance(a, t.asset)).toBeLessThan((share * 26n) / 100n)
    await expectTokensCovered(t.launchId, t.asset, [a])
  })

  it('the 30-day exit: a complete curve that never graduates lets depositors sell their (by then whole) share', async () => {
    const creator = await funded(CAP + algo(30).microAlgo)
    const t = await launch(creator, CAP)
    const a = await funded(CAP + algo(5).microAlgo)
    await deposit(a, t.launchId, CAP + depositMbr)
    await closeWindow(t.launchId)
    const whale = await funded(WHALE_BUY + algo(100).microAlgo)
    // the whale's buy settles the window and completes the curve in the same call
    await buy(whale, t.launchId, WHALE_BUY + boxMbr)
    const c = await curveOf(t.launchId)
    expect(c.completed).toBe(true)
    expect(c.completedAt).toBeGreaterThanOrEqual(c.settledAt)
    await expect(sell(a, t.launchId, 1n)).rejects.toThrow(/curve complete/)
    await jump(EXIT + 5)
    const v = await vestingOf(t.launchId, a)
    expect(v.vested).toBe(v.share)
    const before = await factoryBooks(v2)
    const r = await sell(a, t.launchId, v.share)
    expect(await boxExists(depositBox(t.launchId, a))).toBe(false)
    // the sale proceeds plus the deposit box MBR, in one payment to a
    expect(paidTo(r.confirmation, a)).toBe(r.return! + depositMbr)
    expect(await factoryBooks(v2)).toBeGreaterThanOrEqual(before)
    // the creator's locked first buy may leave the same way
    const locked = (await curveOf(t.launchId)).creatorLocked
    await sell(creator, t.launchId, locked)
    expect((await curveOf(t.launchId)).creatorLocked).toBe(0n)
    await expectTokensCovered(t.launchId, t.asset, [a])
  })
})
