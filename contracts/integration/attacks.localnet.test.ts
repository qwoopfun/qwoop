import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import * as C from '@qwoop/curve'
import { buildRewardTree } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Deployment, type Signer, deployQwoop, deployTinymanLocal, poke, setToken } from '../deploy/deploy'
import { POOL_BOOTSTRAP_FUNDING, isqrt, poolProgram, u64, utf8 } from './helpers'

/**
 * Attacks on a real chain (AlgoKit LocalNet), against the contracts of this branch: factory 1.1 with
 * the creator's first buy at launch, the buyback, the rewards, the BurnVault, and the
 * original Tinyman v2 bytecode. Everything is deployed by deploy/deploy.ts, the mainnet code path.
 *
 * Each test runs one attack and asserts that it FAILS (green = blocked). For money attacks it also
 * asserts that no app ends with less "free ALGO minus what it owes" than before:
 *   factory  = balance - min balance - liabilities
 *   rewards  = balance - min balance - (live or pending total - claimed)
 *   buyback  = balance - min balance (except where a poke legitimately spends)
 *   vault    = balance - min balance
 * At the end the outcome of every attack is printed (blocked / succeeded / inconclusive).
 *
 * Run: npm run test:localnet -w @qwoop/contracts -- attacks
 */

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod

const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const CAP = C.windowWalletCap(P, F)
const MIN = C.MIN_WINDOW_DEPOSIT
const SUPPLY = P.supply
const MAX_SHARE = (SUPPLY * C.WINDOW_WALLET_SHARE_BPS) / 10_000n
const WHALE_BUY = algo(45_000).microAlgo
const U64_MAX = 2n ** 64n - 1n
const EXIT_DELAY = Number(C.EXIT_DELAY_SECONDS)
const CHALLENGE = 172_800
const REWARDS_BOX_MBR = 2_500n + 400n * 41n

let dispenser: Signer
let deployer: Signer
let treasury: Signer
let poster: Signer
let guardian: Signer
let tinyman: { appId: bigint; appAddress: algosdk.Address }
let d: Deployment
let boxMbr: bigint

// ------------------------------------------------------------ outcomes

type Outcome = 'blocked' | 'succeeded' | 'inconclusive'
const outcomes: { name: string; outcome: Outcome; detail: string }[] = []
const record = (name: string, outcome: Outcome, detail: string) => outcomes.push({ name, outcome, detail })

/** The attack must be refused with `re`; the refusal (or the success) is recorded. */
async function refused(name: string, attempt: Promise<unknown>, re: RegExp): Promise<void> {
  let err: unknown
  try {
    await attempt
  } catch (e) {
    err = e
  }
  if (err === undefined) {
    record(name, 'succeeded', 'the call went through')
    throw new Error(`ATTACK SUCCEEDED: ${name}`)
  }
  const msg = err instanceof Error ? err.message : String(err)
  const m = msg.match(re)
  const at = m?.index ?? 0
  const ctx = msg.slice(Math.max(0, at - 70), at + 70).replace(/\s+/g, ' ')
  record(name, m ? 'blocked' : 'inconclusive', m ? (m[0].length < 9 ? `${m[0]} [...${ctx}...]` : m[0]) : `refused, but not as expected: ${msg.slice(0, 300)}`)
  expect(msg).toMatch(re)
}

// ------------------------------------------------------------ chain helpers

let n = 0
const note = (tag = 'atk') => `${tag} ${n++} ${Date.now()}`

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount), note: note('fund') })
  return a
}

async function nextRound(): Promise<void> {
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note('tick') })
}

const round = async () => (await algod.status().do()).lastRound
const latest = async () => {
  const s = await algod.status().do()
  return BigInt((await algod.block(s.lastRound).do()).block.header.timestamp)
}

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
const balance = async (a: string | algosdk.Address) => (await info(a)).balance.microAlgo
const free = async (a: string | algosdk.Address) => {
  const i = await info(a)
  return i.balance.microAlgo - i.minBalance.microAlgo
}
const minBalance = async (a: string | algosdk.Address) => (await info(a)).minBalance.microAlgo
const asaBalance = async (a: string | algosdk.Address, asset: bigint) => {
  try {
    return (await algorand.asset.getAccountInformation(a, asset)).balance
  } catch {
    return -1n // not opted in
  }
}

// ------------------------------------------------------------ the books

type Books = { factory: bigint; rewards: bigint; buyback: bigint; vault: bigint }

async function books(): Promise<Books> {
  const owed = (await d.factory.state.global.liabilities()) ?? 0n
  const g = await d.rewards.state.global.getAll()
  const top = (g.pendingAt ?? 0n) !== 0n ? (g.pendingTotal ?? 0n) : (g.liveTotal ?? 0n)
  const claimed = g.claimedTotal ?? 0n
  const committed = top > claimed ? top - claimed : 0n
  return {
    factory: (await free(d.factory.appAddress)) - owed,
    rewards: (await free(d.rewards.appAddress)) - committed,
    buyback: await free(d.buyback.appAddress),
    vault: await free(d.burnVault.appAddress),
  }
}

/** No app is worse off than `before`: free ALGO minus what it owes never goes down. */
async function expectBooksHeld(before: Books, opts: { buybackMaySpend?: boolean } = {}): Promise<Books> {
  const after = await books()
  expect(after.factory, 'factory: free ALGO minus liabilities').toBeGreaterThanOrEqual(before.factory)
  expect(after.factory, 'factory solvent').toBeGreaterThanOrEqual(0n)
  expect(after.rewards, 'rewards: free ALGO minus what roots promised').toBeGreaterThanOrEqual(before.rewards)
  expect(after.rewards, 'rewards solvent').toBeGreaterThanOrEqual(0n)
  expect(after.vault, 'BurnVault: free ALGO').toBeGreaterThanOrEqual(before.vault)
  if (!opts.buybackMaySpend) expect(after.buyback, 'buyback: free ALGO').toBeGreaterThanOrEqual(before.buyback)
  return after
}

// ------------------------------------------------------------ factory helpers

type PayExtra = { receiver?: string | algosdk.Address; rekeyTo?: string | algosdk.Address; closeRemainderTo?: string | algosdk.Address; fee?: bigint }
const pay = (from: Signer, amount: bigint, extra: PayExtra = {}) =>
  algorand.createTransaction.payment({
    sender: from,
    receiver: extra.receiver ?? d.factory.appAddress,
    amount: microAlgo(amount),
    note: note('pay'),
    ...(extra.rekeyTo !== undefined ? { rekeyTo: extra.rekeyTo } : {}),
    ...(extra.closeRemainderTo !== undefined ? { closeRemainderTo: extra.closeRemainderTo } : {}),
    ...(extra.fee !== undefined ? { staticFee: microAlgo(extra.fee) } : {}),
  })

const launchCost = async (creatorBuy: bigint) => (await d.factory.send.launchCost({ args: { creatorBuy } })).return!
const curveOf = async (launchId: bigint) => (await d.factory.send.getCurve({ args: { launchId } })).return!
const stateOf = async (launchId: bigint): Promise<C.CurveState> => {
  const c = await curveOf(launchId)
  return { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }
}
const balanceOf = async (launchId: bigint, holder: string | algosdk.Address) =>
  (await d.factory.send.balanceOf({ args: { launchId, holder: holder.toString() } })).return!
const depositOf = async (launchId: bigint, holder: string | algosdk.Address) =>
  (await d.factory.send.depositOf({ args: { launchId, holder: holder.toString() } })).return!

const launchArgs = (creator: Signer, creatorBuy: bigint, amount: bigint, o: { name?: string; unit?: string; url?: string } = {}) => ({
  pay: pay(creator, amount),
  name: o.name ?? 'Attack',
  unitName: o.unit ?? 'ATK',
  url: o.url ?? '',
  metadataHash: new Uint8Array(32),
  creatorBuy,
})

async function launch(creator: Signer, creatorBuy: bigint, o: { name?: string; unit?: string; url?: string } = {}) {
  const launchId = (await d.factory.state.global.launches()) ?? 0n
  const cost = await launchCost(creatorBuy)
  const r = await d.factory.send.launch({
    sender: creator,
    args: launchArgs(creator, creatorBuy, cost, o),
    coverAppCallInnerTransactionFees: true,
    maxFee: microAlgo(10_000),
    note: note('launch'),
  })
  return { launchId, asset: r.return! }
}

const deposit = (who: Signer, launchId: bigint, amount: bigint) =>
  d.factory.send.deposit({ sender: who, args: { pay: pay(who, amount), launchId }, note: note('dep'), coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) })
const buy = (who: Signer, launchId: bigint, algoIn: bigint, minTokensOut = 0n) =>
  d.factory.send.buy({ sender: who, args: { pay: pay(who, algoIn), launchId, minTokensOut }, note: note('buy'), coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) })
const sell = (who: Signer, launchId: bigint, tokensIn: bigint, minAlgoOut = 0n) =>
  d.factory.send.sell({ sender: who, args: { launchId, tokensIn, minAlgoOut }, note: note('sell'), coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) })
const claimWindow = (who: Signer, launchId: bigint, holder: string | algosdk.Address) =>
  d.factory.send.claimWindow({ sender: who, args: { launchId, holder: holder.toString() }, note: note('cw'), coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) })
const claimTokens = (who: Signer, launchId: bigint, holder: string | algosdk.Address) =>
  d.factory.send.claimTokens({ sender: who, args: { launchId, holder: holder.toString() }, note: note('ct'), coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) })

async function closeWindow(launchId: bigint): Promise<void> {
  while ((await d.factory.send.windowOpen({ args: { launchId } })).return) await nextRound()
}

/** A token launched with the creator's first buy, filled through the window and a whale: complete, not graduated. */
async function completedToken(o: { creatorBuy?: bigint; depositors?: number; name?: string } = {}) {
  const creator = await funded(CAP + algo(60).microAlgo)
  const t = await launch(creator, o.creatorBuy ?? CAP, { name: o.name ?? 'Filled' })
  const depositors: Signer[] = []
  for (let i = 0; i < (o.depositors ?? 2); i++) depositors.push(await funded(CAP + algo(5).microAlgo))
  for (const x of depositors) await deposit(x, t.launchId, CAP + boxMbr)
  await closeWindow(t.launchId)
  const whale = await funded(WHALE_BUY + algo(100).microAlgo)
  await buy(whale, t.launchId, WHALE_BUY + boxMbr)
  expect((await curveOf(t.launchId)).completed).toBe(true)
  return { ...t, creator, depositors, whale }
}

const poolOf = (asset: bigint) => algorand.account.logicsig(poolProgram(tinyman.appId, asset))
async function poolLocal(asset: bigint) {
  const pool = poolOf(asset)
  let l: Record<string, unknown> = {}
  try {
    l = (await algorand.app.getLocalState(tinyman.appId, pool)) as Record<string, unknown>
  } catch {
    l = {}
  }
  return (k: string) => ((l[k] as { value?: bigint } | undefined)?.value ?? 0n) as bigint
}
async function isBootstrapped(asset: bigint): Promise<boolean> {
  return algod
    .accountApplicationInformation(poolOf(asset).toString(), tinyman.appId)
    .do()
    .then(() => true)
    .catch(() => false)
}

/** The keeper's graduation group: bootstrap the pool unless someone did, then graduate. */
async function graduateToken(keeper: Signer, launchId: bigint, asset: bigint, o: { payDelta?: bigint; staticFee?: bigint } = {}) {
  const pool = poolOf(asset)
  const cost = (await d.factory.send.graduationCost({ sender: keeper, args: { launchId } })).return!
  const bootstrapped = await isBootstrapped(asset)
  const group = algorand.newGroup()
  if (bootstrapped) {
    group.addAppCallMethodCall(await d.factory.params.holderBoxMbr({ sender: keeper, args: [], note: note('gv') }))
  } else {
    group
      .addPayment({ sender: keeper, receiver: pool, amount: microAlgo(POOL_BOOTSTRAP_FUNDING), note: note('boot') })
      .addAppCall({
        sender: pool,
        appId: tinyman.appId,
        onComplete: algosdk.OnApplicationComplete.OptInOC,
        args: [utf8('bootstrap')],
        assetReferences: [asset, 0n],
        rekeyTo: tinyman.appAddress,
        staticFee: microAlgo(0),
      })
  }
  group.addAppCallMethodCall(
    await d.factory.params.graduate({
      sender: keeper,
      args: { pay: pay(keeper, cost + (o.payDelta ?? 0n)), launchId, pool: pool.toString() },
      staticFee: microAlgo(o.staticFee ?? (bootstrapped ? 30_000n : 40_000n)),
      note: note('grad'),
    }),
  )
  return group.send({ populateAppCallResources: true })
}

/** An app that forwards one call to Applications[1] (to call a contract "from an app"). */
const PROXY = [
  '#pragma version 10',
  'txn ApplicationID',
  'bz done',
  'itxn_begin',
  'int appl',
  'itxn_field TypeEnum',
  'txn Applications 1',
  'itxn_field ApplicationID',
  'txn ApplicationArgs 0',
  'itxn_field ApplicationArgs',
  'txn NumAppArgs',
  'int 1',
  '>',
  'bz send',
  'txn ApplicationArgs 1',
  'itxn_field ApplicationArgs',
  'send:',
  'int 0',
  'itxn_field Fee',
  'itxn_submit',
  'done:',
  'int 1',
].join('\n')
const selector = (sig: string) => algosdk.ABIMethod.fromSignature(sig).getSelector()

// ------------------------------------------------------------ setup

beforeAll(async () => {
  try {
    await algod.status().do()
  } catch {
    throw new Error('LocalNet is not running: start it with `algokit localnet start` (Docker Desktop on Hyper-V, no WSL).')
  }
  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(500).microAlgo)
  treasury = await funded(algo(1).microAlgo)
  poster = await funded(algo(10).microAlgo)
  guardian = await funded(algo(10).microAlgo)
  tinyman = await deployTinymanLocal(algorand, deployer)
  d = await deployQwoop(algorand, {
    deployer,
    treasury: treasury.toString(),
    treasuryBps: 2_000n,
    tinyman: tinyman.appId,
    nfdRegistry: 0n,
    rewardsPoster: poster.toString(),
    rewardsGuardian: guardian.toString(),
  })
  boxMbr = (await d.factory.send.holderBoxMbr()).return!
  expect(CAP).toBe(329_828_901n)
  expect((await d.factory.send.version()).return).toBe('qwoop-factory/1.1')
}, 180_000)

afterAll(async () => {
  await algod.setBlockOffsetTimestamp(0).do()
  console.info('\nattack outcomes:')
  for (const o of outcomes) console.info(`  [${o.outcome}] ${o.name} :: ${o.detail}`)
  const bad = outcomes.filter((o) => o.outcome !== 'blocked')
  console.info(`  ${outcomes.length} attacks, ${outcomes.length - bad.length} blocked, ${bad.length} not blocked as expected`)
})

// ------------------------------------------------------------ (1) the launch

describe('(1) launch: the first buy cap and the payment', () => {
  it('refuses a first buy of CAP+1, 2^64-1 or below the minimum, and nothing moves', async () => {
    const creator = await funded(CAP + algo(40).microAlgo)
    const base = await launchCost(0n)
    const launches = await d.factory.state.global.launches()
    const before = await books()
    const creatorBefore = await balance(creator)
    const go = (creatorBuy: bigint, amount: bigint) =>
      d.factory.send.launch({ sender: creator, args: launchArgs(creator, creatorBuy, amount, { name: 'Cap' }), staticFee: microAlgo(3_000), note: note() })

    await refused('launch creatorBuy = CAP+1 (paid in full)', go(CAP + 1n, base + CAP + 1n), /creator buy cap/)
    await refused('launch creatorBuy = 2^64-1 (paying the base cost)', go(U64_MAX, base), /creator buy cap/)
    await refused('launch creatorBuy = 2^64-1 (paying base + CAP)', go(U64_MAX, base + CAP), /creator buy cap/)
    await refused('launch creatorBuy = MIN-1', go(MIN - 1n, base + MIN - 1n), /buy below minimum/)
    await refused('launch creatorBuy = 1 microAlgo', go(1n, base + 1n), /buy below minimum/)
    // the view itself cannot be pushed to wrap around
    await expect(d.factory.send.launchCost({ args: { creatorBuy: U64_MAX } })).rejects.toThrow()

    expect(await d.factory.state.global.launches()).toBe(launches)
    expect(await balance(creator)).toBe(creatorBefore)
    await expectBooksHeld(before)
  })

  it('refuses a payment of the wrong amount, receiver or sender, and one with rekeyTo or closeRemainderTo', async () => {
    const creator = await funded(CAP + algo(40).microAlgo)
    const accomplice = await funded(CAP + algo(40).microAlgo)
    const cost = await launchCost(CAP)
    const before = await books()
    const creatorBefore = await info(creator)
    const go = (payTxn: Promise<algosdk.Transaction>, appFee = 3_000n) =>
      d.factory.send.launch({
        sender: creator,
        args: { pay: payTxn, name: 'Pay', unitName: 'PAY', url: '', metadataHash: new Uint8Array(32), creatorBuy: CAP },
        staticFee: microAlgo(appFee),
        note: note(),
      })

    await refused('launch paying launchCost - 1', go(pay(creator, cost - 1n)), /wrong launch payment/)
    await refused('launch paying launchCost + 1', go(pay(creator, cost + 1n)), /wrong launch payment/)
    await refused('launch paying the buyback instead of the factory', go(pay(creator, cost, { receiver: d.buyback.appAddress })), /payment must go to the factory/)
    await refused('launch paying an accomplice instead of the factory', go(pay(creator, cost, { receiver: accomplice })), /payment must go to the factory/)
    await refused('launch paid by another account', go(pay(accomplice, cost)), /payment must come from the caller/)
    await refused('launch payment with rekeyTo', go(pay(creator, cost, { rekeyTo: accomplice })), /no rekey/)
    await refused('launch payment with closeRemainderTo an accomplice', go(pay(creator, cost, { closeRemainderTo: accomplice, fee: 4_000n }), 0n), /no close/)
    await refused('launch payment with closeRemainderTo the factory', go(pay(creator, cost, { closeRemainderTo: d.factory.appAddress, fee: 4_000n }), 0n), /no close/)

    // the creator still controls its account, with all its ALGO
    const creatorAfter = await info(creator)
    expect(creatorAfter.balance.microAlgo).toBe(creatorBefore.balance.microAlgo)
    expect(creatorAfter.authAddr).toBeUndefined()
    await expectBooksHeld(before)
  })

  it('takes a first buy at the cap exactly as packages/curve says: at most 2%, locked in the curve box, books exact', async () => {
    const creator = await funded(CAP + algo(40).microAlgo)
    const before = await books()
    const t = await launch(creator, CAP)
    const q = C.quoteCreatorBuy(P, F, CAP)
    const c = await curveOf(t.launchId)
    expect(c.creatorLocked).toBe(q.tokensOut)
    expect(c.creatorLocked).toBeLessThanOrEqual(MAX_SHARE)
    expect([c.realAlgo, c.tokenReserve, c.creatorFees, c.liquidityFund]).toEqual([q.next.realAlgo, q.next.tokenReserve, q.fee.creator, q.fee.liquidity])
    expect(q.refund).toBe(0n)
    // no box for the creator: the tokens are counted in the curve box, and none left the factory
    expect(await balanceOf(t.launchId, creator)).toBe(0n)
    expect(await asaBalance(d.factory.appAddress, t.asset)).toBe(SUPPLY)
    // the payment covered the launch fee, the two minimum balances and the buy, to the microAlgo
    const after = await books()
    expect(after.factory).toBe(before.factory)
  })
})

// ------------------------------------------------------------ (2) the creator in the Window

describe('(2) the creator cannot deposit in the Window', () => {
  it('directly, with a payment from another account, or for another account\'s payment', async () => {
    const creator = await funded(2n * CAP + algo(60).microAlgo)
    const accomplice = await funded(CAP + algo(60).microAlgo)
    const t = await launch(creator, CAP)
    const before = await books()
    const amount = algo(1).microAlgo + boxMbr

    await refused('creator deposits in its own Window', deposit(creator, t.launchId, amount), /the creator buys at launch/)
    await refused('creator deposits at the cap after a capped first buy', deposit(creator, t.launchId, CAP + boxMbr), /the creator buys at launch/)
    await refused(
      'creator calls deposit, the accomplice pays',
      d.factory.send.deposit({ sender: creator, args: { pay: pay(accomplice, amount), launchId: t.launchId }, staticFee: microAlgo(3_000), note: note() }),
      /payment must come from the caller/,
    )
    await refused(
      'accomplice calls deposit with the creator\'s payment',
      d.factory.send.deposit({ sender: accomplice, args: { pay: pay(creator, amount), launchId: t.launchId }, staticFee: microAlgo(3_000), note: note() }),
      /payment must come from the caller/,
    )
    // a group: the creator's payment first, the accomplice's call after, then the creator's call
    await refused(
      'group: creator pays, accomplice deposits, creator deposits',
      d.factory
        .newGroup()
        .deposit({ sender: accomplice, args: { pay: pay(creator, amount), launchId: t.launchId }, staticFee: microAlgo(3_000), note: note() })
        .deposit({ sender: creator, args: { pay: pay(creator, amount), launchId: t.launchId }, staticFee: microAlgo(3_000), note: note() })
        .send({ populateAppCallResources: true }),
      /payment must come from the caller|the creator buys at launch/,
    )
    expect(await depositOf(t.launchId, creator)).toBe(0n)
    expect((await curveOf(t.launchId)).windowDeposits).toBe(0n)
    await expectBooksHeld(before)
  })

  it('through a rekeyed account: the sender is still the creator', async () => {
    const creator = await funded(CAP + algo(60).microAlgo)
    const accomplice = await funded(algo(5).microAlgo)
    const t = await launch(creator, CAP)
    await algorand.account.rekeyAccount(creator, accomplice, { note: note('rekey') })
    const asCreator = algorand.account.rekeyed(creator, accomplice as unknown as Parameters<typeof algorand.account.rekeyed>[1])
    const before = await books()
    await refused(
      'rekeyed creator (signed by another key) deposits',
      d.factory.send.deposit({ sender: asCreator, signer: asCreator.signer, args: { pay: pay(asCreator, algo(1).microAlgo + boxMbr), launchId: t.launchId }, staticFee: microAlgo(3_000), note: note() }),
      /the creator buys at launch/,
    )
    expect(await depositOf(t.launchId, creator)).toBe(0n)
    await expectBooksHeld(before)
  })

  it('even after a launch with no first buy, and its first-buy tokens never reach claimWindow', async () => {
    const creator = await funded(CAP + algo(60).microAlgo)
    const bare = await launch(creator, 0n, { name: 'Bare' })
    await refused('creator deposits after a launch with no first buy', deposit(creator, bare.launchId, algo(1).microAlgo + boxMbr), /the creator buys at launch/)

    const t = await launch(creator, CAP, { name: 'Locked' })
    await closeWindow(t.launchId)
    const stranger = await funded(algo(2).microAlgo)
    await refused('claimWindow for the creator (first buy is not a deposit)', claimWindow(stranger, t.launchId, creator), /no deposit/)
    await refused('creator claims its own Window share', claimWindow(creator, t.launchId, creator), /no deposit/)
    expect((await curveOf(t.launchId)).creatorLocked).toBe(C.quoteCreatorBuy(P, F, CAP).tokensOut)
    // by design, not enforceable on chain: a second wallet the creator funds is just another wallet
    record('creator deposits through a second wallet it funded (sybil)', 'inconclusive', 'not enforceable on chain: the contract checks the address only; by design (per-address cap)')
  })
})

// ------------------------------------------------------------ (3) the Window, in order

describe('(3) the Window: deposit after the close, settle twice, claim twice, claim for another', () => {
  let launchId: bigint
  let creator: Signer
  let alice: Signer
  let bob: Signer
  let attacker: Signer

  beforeAll(async () => {
    creator = await funded(CAP + algo(60).microAlgo)
    alice = await funded(CAP + algo(10).microAlgo)
    bob = await funded(algo(20).microAlgo)
    attacker = await funded(algo(50).microAlgo)
    launchId = (await launch(creator, CAP, { name: 'Window' })).launchId
    await deposit(alice, launchId, CAP + boxMbr)
    await deposit(bob, launchId, algo(2).microAlgo + boxMbr)
  }, 120_000)

  it('refuses settle, claim, buy, sell and an over-cap or dust deposit while the Window is open', async () => {
    const before = await books()
    await refused('settleWindow while open', d.factory.send.settleWindow({ sender: attacker, args: { launchId }, staticFee: microAlgo(3_000), note: note() }), /window open/)
    await refused('claimWindow while open', claimWindow(attacker, launchId, alice), /window open/)
    await refused('buy while the Window is open', buy(attacker, launchId, algo(1).microAlgo + boxMbr), /window open/)
    await refused('sell while the Window is open', sell(alice, launchId, 1n), /window open/)
    await refused('deposit over the wallet cap', deposit(alice, launchId, MIN), /window wallet cap/)
    await refused('first deposit that only covers the box', deposit(attacker, launchId, boxMbr), /payment must cover the deposit box/)
    await refused('first deposit of MIN-1 after the box', deposit(attacker, launchId, boxMbr + MIN - 1n), /deposit below minimum/)
    await expectBooksHeld(before)
  })

  it('refuses a deposit after the Window closed and before anyone settles', async () => {
    await closeWindow(launchId)
    expect((await curveOf(launchId)).settled).toBe(false)
    const before = await books()
    await refused('deposit after the close, before settle (new depositor)', deposit(attacker, launchId, algo(1).microAlgo + boxMbr), /window closed/)
    await refused('deposit after the close, before settle (existing depositor)', deposit(bob, launchId, MIN), /window closed/)
    await expectBooksHeld(before)
  })

  it('settles once, on the curve the first buy left', async () => {
    const before = await books()
    await d.factory.send.settleWindow({ sender: attacker, args: { launchId }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000), note: note() })
    const c = await curveOf(launchId)
    const s = C.settleWindow(P, F, C.quoteCreatorBuy(P, F, CAP).next, CAP + algo(2).microAlgo)
    expect([c.windowTokens, c.windowRefund, c.realAlgo, c.tokenReserve]).toEqual([s.tokensOut, s.refund, s.next.realAlgo, s.next.tokenReserve])
    await refused('settleWindow twice', d.factory.send.settleWindow({ sender: attacker, args: { launchId }, staticFee: microAlgo(3_000), note: note() }), /already settled/)
    await expectBooksHeld(before)
  })

  it('claims once; a claim sent for someone else pays only them', async () => {
    const before = await books()
    const attackerBefore = await balance(attacker)
    const aliceBefore = await balance(alice)
    const share = C.windowShare(C.settleWindow(P, F, C.quoteCreatorBuy(P, F, CAP).next, CAP + algo(2).microAlgo), CAP + algo(2).microAlgo, CAP)
    const r = await claimWindow(attacker, launchId, alice)
    expect(r.return).toBe(share.tokens)
    expect(await balanceOf(launchId, alice)).toBe(share.tokens)
    expect(await balanceOf(launchId, attacker)).toBe(0n)
    // the attacker paid the fee and got nothing; alice got her refund share (none here) and kept her box MBR in the factory
    const fee = attackerBefore - (await balance(attacker))
    expect(fee).toBeGreaterThan(0n)
    expect(fee).toBeLessThanOrEqual(20_000n)
    expect(await balance(alice)).toBe(aliceBefore + share.refund)

    await refused('claimWindow twice for the same holder', claimWindow(attacker, launchId, alice), /no deposit/)
    await refused('claimWindow for an address that never deposited', claimWindow(attacker, launchId, attacker), /no deposit/)
    await refused('claimWindow for the creator', claimWindow(attacker, launchId, creator), /no deposit/)
    await expectBooksHeld(before)
  })
})

// ------------------------------------------------------------ (4) selling, and the exit

describe('(4) selling: more than held, the creator\'s locked tokens, claimTokens before graduation, and the 30-day exit', () => {
  let launchId: bigint
  let asset: bigint
  let creator: Signer
  let alice: Signer
  let bob: Signer
  let attacker: Signer
  let whale: Signer
  let locked: bigint

  beforeAll(async () => {
    creator = await funded(CAP + algo(60).microAlgo)
    alice = await funded(CAP + algo(10).microAlgo)
    bob = await funded(algo(20).microAlgo)
    attacker = await funded(algo(50).microAlgo)
    const t = await launch(creator, CAP, { name: 'Sell' })
    launchId = t.launchId
    asset = t.asset
    await deposit(alice, launchId, CAP + boxMbr)
    await deposit(bob, launchId, algo(3).microAlgo + boxMbr)
    await closeWindow(launchId)
    await claimWindow(alice, launchId, alice)
    locked = (await curveOf(launchId)).creatorLocked
    expect(locked).toBe(C.quoteCreatorBuy(P, F, CAP).tokensOut)
  }, 120_000)

  it('refuses to sell more than held, without a balance, or zero', async () => {
    const before = await books()
    const held = await balanceOf(launchId, alice)
    await refused('sell balance + 1', sell(alice, launchId, held + 1n), /insufficient balance/)
    await refused('sell 2^64-1 tokens', sell(alice, launchId, U64_MAX), /insufficient balance/)
    await refused('sell with no balance box', sell(attacker, launchId, 1n), /no balance/)
    await refused('sell zero tokens', sell(alice, launchId, 0n), /zero amount/)
    await expectBooksHeld(before)
  })

  it('keeps the creator\'s first buy locked before graduation: no sell, no claim', async () => {
    const before = await books()
    await refused('creator sells its locked first buy (no box)', sell(creator, launchId, locked), /no balance/)
    await refused('creator sells 1 locked token (no box)', sell(creator, launchId, 1n), /no balance/)
    // with a box of its own (a buy after the Window), still only the box
    await buy(creator, launchId, algo(1).microAlgo + boxMbr)
    const own = await balanceOf(launchId, creator)
    await refused('creator sells box + 1', sell(creator, launchId, own + 1n), /insufficient balance/)
    await refused('creator sells box + locked', sell(creator, launchId, own + locked), /insufficient balance/)
    await sell(creator, launchId, own) // its own bought tokens are free to go
    expect((await curveOf(launchId)).creatorLocked).toBe(locked)
    expect(await balanceOf(launchId, creator)).toBe(0n)
    await algorand.send.assetOptIn({ sender: creator, assetId: asset, note: note() })
    await refused('claimTokens for the creator before graduation', claimTokens(creator, launchId, creator), /not graduated/)
    await refused('claimTokens for a holder before graduation', claimTokens(attacker, launchId, alice), /not graduated/)
    await expectBooksHeld(before)
  })

  it('once complete, before the exit: nobody sells, not even the creator, and nobody buys', async () => {
    whale = await funded(WHALE_BUY + algo(100).microAlgo)
    await buy(whale, launchId, WHALE_BUY + boxMbr)
    const c = await curveOf(launchId)
    expect(c.completed).toBe(true)
    expect((await d.factory.send.exitOpensAt({ args: { launchId } })).return).toBe(c.completedAt + C.EXIT_DELAY_SECONDS)
    const before = await books()
    await refused('sell on a complete curve before the exit', sell(alice, launchId, 1_000_000n), /curve complete/)
    await refused('creator sells locked on a complete curve before the exit', sell(creator, launchId, 1_000_000n), /curve complete/)
    await refused('buy on a complete curve', buy(attacker, launchId, algo(1).microAlgo + boxMbr), /curve complete/)
    await expectBooksHeld(before)
  })

  it('at the exit only the creator reaches the locked tokens, never more; graduation after it still pays every token', async () => {
    await jump(EXIT_DELAY + 5)
    const before = await books()
    await refused('stranger sells at the exit with no box (the creator\'s locked tokens are not theirs)', sell(attacker, launchId, 1n), /no balance/)
    await refused('creator sells locked + 1 at the exit', sell(creator, launchId, locked + 1n), /insufficient balance/)
    await refused('buy at the exit', buy(attacker, launchId, algo(1).microAlgo + boxMbr), /curve complete/)

    // the creator takes half of the locked tokens out at the curve price, alice half of hers
    const half = locked / 2n
    const s0 = await stateOf(launchId)
    const q = C.quoteSell(P, F, s0, half, { exitOpen: true })
    expect((await sell(creator, launchId, half)).return).toBe(q.algoOut)
    expect((await curveOf(launchId)).creatorLocked).toBe(locked - half)
    const aliceHeld = await balanceOf(launchId, alice)
    await sell(alice, launchId, aliceHeld / 2n)
    await expectBooksHeld(before)

    // graduation still works after exit sells, at the curve price of what is left
    const keeper = await funded(algo(20).microAlgo)
    const c = await curveOf(launchId)
    const split = C.graduationSplit(P, { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }, c.liquidityFund, { afterExit: true })
    await graduateToken(keeper, launchId, asset)
    const num = await poolLocal(asset)
    expect([num('asset_1_reserves'), num('asset_2_reserves')]).toEqual([split.poolTokens, split.poolAlgo])

    // every holder claims; the creator gets exactly what is left of the first buy, once
    const r = await claimTokens(attacker, launchId, creator)
    expect(r.return).toBe(locked - half)
    await refused('creator claims its unlocked tokens twice', claimTokens(creator, launchId, creator), /nothing to claim/)
    let claimed = await asaBalance(creator, asset)
    for (const h of [alice, bob, whale]) {
      await algorand.send.assetOptIn({ sender: h, assetId: asset, note: note() })
      await claimTokens(attacker, launchId, h)
      claimed += await asaBalance(h, asset)
    }
    const inPool = await asaBalance(poolOf(asset), asset)
    const burned = (await d.burnVault.send.burned({ args: { asset } })).return!
    const dust = await asaBalance(d.factory.appAddress, asset)
    expect(claimed + inPool + burned + dust).toBe(SUPPLY)
    expect(dust).toBeLessThanOrEqual(4n)
    await expectBooksHeld(before)
  }, 300_000)
})

// ------------------------------------------------------------ (5) fee rounding

describe('(5) fee rounding: one group of minimal buys and sells', () => {
  it('15 tiny round trips in one group earn nothing, and the curve matches packages/curve to the unit', async () => {
    const creator = await funded(CAP + algo(40).microAlgo)
    const t = await launch(creator, CAP, { name: 'Dust' })
    await closeWindow(t.launchId)
    const attacker = await funded(algo(100).microAlgo)
    await buy(attacker, t.launchId, algo(1).microAlgo + boxMbr) // settles the empty Window, makes the box
    let s = await stateOf(t.launchId)
    let held = await balanceOf(t.launchId, attacker)
    const before = await books()
    const algoBefore = await balance(attacker)

    const g = d.factory.newGroup()
    let paid = 0n
    let got = 0n
    for (const amount of [2n, 3n, 101n, 199n, 201n]) {
      const q = C.quoteBuy(P, F, s, amount)
      s = q.next
      held += q.tokensOut
      paid += amount
      g.buy({ sender: attacker, args: { pay: pay(attacker, amount), launchId: t.launchId, minTokensOut: q.tokensOut }, note: note('rb'), maxFee: microAlgo(10_000) })
      // sell what was just bought, or the least amount (doubling) the curve still pays for
      let tokens = q.tokensOut
      let sq: C.SellQuote | undefined
      while (sq === undefined) {
        try {
          sq = C.quoteSell(P, F, s, tokens)
        } catch {
          tokens *= 2n
        }
      }
      s = sq.next
      held -= tokens
      got += sq.algoOut
      g.sell({ sender: attacker, args: { launchId: t.launchId, tokensIn: tokens, minAlgoOut: sq.algoOut }, note: note('rs'), maxFee: microAlgo(10_000) })
    }
    const res = await g.send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
    expect(res.transactions.length).toBe(15)
    const fees = res.transactions.reduce((a, x) => a + x.fee, 0n)
    const algoAfter = await balance(attacker)
    expect(algoAfter - algoBefore).toBe(got - paid - fees)
    record('5 minimal round trips (2,3,101,199,201 microAlgo) in one 15-txn group', got < paid ? 'blocked' : 'succeeded', `paid ${paid}, got back ${got} (before ${fees} in fees)`)
    expect(got).toBeLessThan(paid)
    const c = await stateOf(t.launchId)
    expect(c).toEqual(s)
    expect(await balanceOf(t.launchId, attacker)).toBe(held)
    const after = await expectBooksHeld(before)
    expect(after.factory).toBe(before.factory)
  })

  it('16 minimal buys in one group and one sell of all of it: never more ALGO out than in', async () => {
    const creator = await funded(CAP + algo(40).microAlgo)
    const t = await launch(creator, 0n, { name: 'Dust16' })
    await closeWindow(t.launchId)
    const attacker = await funded(algo(100).microAlgo)
    await buy(attacker, t.launchId, algo(1).microAlgo + boxMbr)
    const start = await balanceOf(t.launchId, attacker)
    let s = await stateOf(t.launchId)
    const before = await books()
    const g = d.factory.newGroup()
    let bought = 0n
    for (let i = 0; i < 8; i++) {
      const q = C.quoteBuy(P, F, s, 2n)
      s = q.next
      bought += q.tokensOut
      g.buy({ sender: attacker, args: { pay: pay(attacker, 2n), launchId: t.launchId, minTokensOut: q.tokensOut }, note: note('b16'), maxFee: microAlgo(10_000) })
    }
    await g.send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
    expect(await balanceOf(t.launchId, attacker)).toBe(start + bought)
    const sq = C.quoteSell(P, F, s, bought)
    const out = (await sell(attacker, t.launchId, bought)).return!
    expect(out).toBe(sq.algoOut)
    record('8 buys of 2 microAlgo in one 16-txn group, then one sell', out < 16n ? 'blocked' : 'succeeded', `paid 16, got back ${out}`)
    expect(out).toBeLessThan(16n)
    const after = await expectBooksHeld(before)
    expect(after.factory).toBe(before.factory)
  })

  it('sell everything (box deleted, MBR back) and buy again in the same group: the box MBR closes exactly', async () => {
    const creator = await funded(CAP + algo(40).microAlgo)
    const t = await launch(creator, MIN, { name: 'Mbr' })
    await closeWindow(t.launchId)
    const attacker = await funded(algo(100).microAlgo)
    await buy(attacker, t.launchId, algo(2).microAlgo + boxMbr)
    const held = await balanceOf(t.launchId, attacker)
    const before = await books()
    const minBefore = await minBalance(d.factory.appAddress)
    await d.factory
      .newGroup()
      .sell({ sender: attacker, args: { launchId: t.launchId, tokensIn: held, minAlgoOut: 0n }, note: note('sa'), maxFee: microAlgo(10_000) })
      .buy({ sender: attacker, args: { pay: pay(attacker, 1_000n + boxMbr), launchId: t.launchId, minTokensOut: 0n }, note: note('ba'), maxFee: microAlgo(10_000) })
      .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
    expect(await minBalance(d.factory.appAddress)).toBe(minBefore)
    const after = await expectBooksHeld(before)
    expect(after.factory).toBe(before.factory)
  })
})

// ------------------------------------------------------------ (11) MBR griefing

describe('(11) MBR griefing with many dust holder boxes', () => {
  it('every box is paid by its holder, the factory never goes under its minimum balance, and every MBR comes back', async () => {
    const creator = await funded(algo(20).microAlgo)
    const depositors: Signer[] = []
    for (let i = 0; i < 12; i++) depositors.push(await funded(algo(1).microAlgo))
    const t = await launch(creator, MIN, { name: 'Boxes' })
    const before = await books()
    const mb0 = await minBalance(d.factory.appAddress)
    // 12 deposits in two groups of 6 (the Window is 10 rounds)
    for (const six of [depositors.slice(0, 6), depositors.slice(6)]) {
      const g = d.factory.newGroup()
      for (const x of six) g.deposit({ sender: x, args: { pay: pay(x, MIN + boxMbr), launchId: t.launchId }, maxFee: microAlgo(10_000), note: note('dg') })
      await g.send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
    }
    expect(await minBalance(d.factory.appAddress)).toBe(mb0 + 12n * boxMbr)
    expect((await books()).factory).toBe(before.factory)

    const griefer = await funded(algo(1).microAlgo)
    await refused('deposit that pays only the box (factory would fund the deposit)', deposit(griefer, t.launchId, boxMbr), /payment must cover the deposit box/)
    await closeWindow(t.launchId)
    await refused('buy paying only the box', buy(griefer, t.launchId, boxMbr), /payment must cover the balance box/)
    await refused('buy paying the box + 1 microAlgo', buy(griefer, t.launchId, boxMbr + 1n), /amount too small to cover fees/)

    // a third party claims for everyone: each deposit box becomes the balance box, MBR unchanged
    for (const x of depositors) await claimWindow(griefer, t.launchId, x)
    expect(await minBalance(d.factory.appAddress)).toBe(mb0 + 12n * boxMbr)

    const buyers: Signer[] = []
    for (let i = 0; i < 12; i++) buyers.push(await funded(algo(1).microAlgo))
    for (const x of buyers) await buy(x, t.launchId, 1_000n + boxMbr)
    expect(await minBalance(d.factory.appAddress)).toBe(mb0 + 24n * boxMbr)
    expect((await books()).factory).toBe(before.factory)

    // everybody leaves: every box is deleted and its MBR goes back to its holder
    for (const x of [...depositors, ...buyers]) {
      const held = await balanceOf(t.launchId, x)
      const b0 = await balance(x)
      const r = await sell(x, t.launchId, held)
      const fee = r.transactions.reduce((a, y) => a + y.fee, 0n)
      expect(await balance(x)).toBe(b0 + r.return! + boxMbr - fee)
    }
    expect(await minBalance(d.factory.appAddress)).toBe(mb0)
    const after = await expectBooksHeld(before)
    expect(after.factory).toBe(before.factory)
    record('24 dust boxes: who pays and can the factory go under its MBR', 'blocked', 'each holder paid its own box MBR (22,100 microAlgo) and got it back; factory MBR back to baseline, free-minus-owed unchanged')
  }, 300_000)
})

// ------------------------------------------------------------ (12) opcode budget of the launch

describe('(12) opcode budget: longest name and url, first buy at the cap', () => {
  it('fails cleanly with 2 min fees, works with 3, and the strings cannot be longer', async () => {
    const creator = await funded(3n * CAP + algo(60).microAlgo)
    const name = 'Q'.repeat(32)
    const unit = 'QQQQQQQQ'
    const url = `https://${'u'.repeat(88)}`
    expect(url.length).toBe(96)
    const cost = await launchCost(CAP)

    const sim = await d.factory
      .newGroup()
      .launch({ sender: creator, args: launchArgs(creator, CAP, cost, { name, unit, url }), extraFee: microAlgo(50_000) })
      .simulate({ extraOpcodeBudget: 100_000, allowUnnamedResources: true, skipSignatures: true })
    const used = Number(sim.simulateResponse.txnGroups[0].appBudgetConsumed ?? 0)
    console.info(`launch, 32-byte name, 96-byte url, first buy at the cap: ${used} opcodes (1,400 = app call + one op-up)`)
    expect(used).toBeLessThanOrEqual(1_400)

    const launches = await d.factory.state.global.launches()
    const before = await books()
    await refused(
      'launch with max-length strings and a capped first buy, 2 min fees',
      d.factory.send.launch({ sender: creator, args: launchArgs(creator, CAP, cost, { name, unit, url }), staticFee: microAlgo(2_000), note: note() }),
      /fee|budget/i,
    )
    expect(await d.factory.state.global.launches()).toBe(launches)
    await expectBooksHeld(before)

    await refused('launch with a 33-byte name', d.factory.send.launch({ sender: creator, args: launchArgs(creator, CAP, cost, { name: `${name}Q`, unit, url }), staticFee: microAlgo(3_000), note: note() }), /name|too long|big/i)
    await refused('launch with a 97-byte url', d.factory.send.launch({ sender: creator, args: launchArgs(creator, CAP, cost, { name, unit, url: `${url}u` }), staticFee: microAlgo(3_000), note: note() }), /url|too long|big/i)
    await refused('launch with a 9-byte unit name', d.factory.send.launch({ sender: creator, args: launchArgs(creator, CAP, cost, { name, unit: `${unit}Q`, url }), staticFee: microAlgo(3_000), note: note() }), /unit|too long|big/i)

    // 3 min fees are enough, whatever the strings
    const ok = await d.factory.send.launch({ sender: creator, args: launchArgs(creator, CAP, cost, { name, unit, url }), staticFee: microAlgo(3_000), note: note() })
    expect(ok.return).toBeGreaterThan(0n)
    const minSim = await d.factory
      .newGroup()
      .launch({ sender: creator, args: launchArgs(creator, MIN, cost - CAP + MIN, { name, unit, url }), extraFee: microAlgo(50_000) })
      .simulate({ extraOpcodeBudget: 100_000, allowUnnamedResources: true, skipSignatures: true })
    console.info(`launch, max-length strings, first buy at the minimum: ${minSim.simulateResponse.txnGroups[0].appBudgetConsumed} opcodes`)
    record('launch budget, max-length strings, first buy at CAP', 'blocked', `${used} opcodes used; 2 min fees refused, 3 min fees accepted; longer strings refused by the AVM`)
  })
})

// ------------------------------------------------------------ (7) graduation griefing

describe('(7) graduation griefing', () => {
  it('pool bootstrapped early, BurnVault opted in early, a refused skewed first deposit, donations, stray ALGO: graduation still pairs at the curve price', async () => {
    const t = await completedToken({ name: 'Grief' })
    const attacker = await funded(algo(2_000).microAlgo)
    const pool = poolOf(t.asset)

    // 1. the BurnVault, opted in by the attacker
    await d.burnVault.send.optIn({
      sender: attacker,
      args: { mbrPayment: algorand.createTransaction.payment({ sender: attacker, receiver: d.burnVault.appAddress, amount: microAlgo(100_000), note: note() }), asset: t.asset },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(5_000),
      note: note(),
    })
    // 2. the pool, bootstrapped by the attacker
    await algorand
      .newGroup()
      .addPayment({ sender: attacker, receiver: pool, amount: microAlgo(POOL_BOOTSTRAP_FUNDING), note: note() })
      .addAppCall({ sender: pool, appId: tinyman.appId, onComplete: algosdk.OnApplicationComplete.OptInOC, args: [utf8('bootstrap')], assetReferences: [t.asset, 0n], rekeyTo: tinyman.appAddress, staticFee: microAlgo(0) })
      .addPayment({ sender: attacker, receiver: attacker, amount: microAlgo(0), extraFee: microAlgo(6_000), note: note() })
      .send()
    let num = await poolLocal(t.asset)
    const lp = num('pool_token_asset_id')
    expect(lp).toBeGreaterThan(0n)
    await algorand.send.assetOptIn({ sender: attacker, assetId: t.asset, note: note() })
    await algorand.send.assetOptIn({ sender: attacker, assetId: lp, note: note() })
    const before = await books()

    // 3. a skewed first deposit: nobody holds the token before graduation, so 0 of it and 1,000 ALGO
    await refused(
      'add_initial_liquidity with 0 tokens and 1,000 ALGO (skewed pool before graduation)',
      algorand
        .newGroup()
        .addAssetTransfer({ sender: attacker, receiver: pool, assetId: t.asset, amount: 0n, note: note() })
        .addPayment({ sender: attacker, receiver: pool, amount: algo(1_000), note: note() })
        .addAppCall({ sender: attacker, appId: tinyman.appId, args: [utf8('add_initial_liquidity')], accountReferences: [pool], assetReferences: [lp], extraFee: microAlgo(1_000), note: note() })
        .send(),
      /logic eval error|assert/i,
    )
    await refused(
      'single-sided add_liquidity of ALGO into the empty pool',
      algorand
        .newGroup()
        .addPayment({ sender: attacker, receiver: pool, amount: algo(1_000), note: note() })
        .addAppCall({ sender: attacker, appId: tinyman.appId, args: [utf8('add_liquidity'), utf8('single'), u64(0n)], accountReferences: [pool], assetReferences: [lp, t.asset], extraFee: microAlgo(3_000), note: note() })
        .send(),
      /logic eval error|assert/i,
    )
    num = await poolLocal(t.asset)
    expect(num('issued_pool_tokens')).toBe(0n)

    // 4. donations: ALGO straight to the pool and to the factory; ASAs nobody opted into
    await algorand.send.payment({ sender: attacker, receiver: pool, amount: algo(5), note: note() })
    await algorand.send.payment({ sender: attacker, receiver: d.factory.appAddress, amount: algo(3), note: note() })
    const junk = (await algorand.send.assetCreate({ sender: attacker, total: 1_000n, unitName: 'JNK', note: note() })).assetId
    await refused('send a junk ASA to the factory', algorand.send.assetTransfer({ sender: attacker, receiver: d.factory.appAddress, assetId: junk, amount: 1n, note: note() }), /opted in|not opted|missing from|asset/i)
    await refused('send a junk ASA to the pool', algorand.send.assetTransfer({ sender: attacker, receiver: pool, assetId: junk, amount: 1n, note: note() }), /opted in|not opted|missing from|asset/i)

    // 5. underpaid, and fee-starved, graduations
    const keeper = await funded(algo(20).microAlgo)
    expect((await d.factory.send.graduationCost({ args: { launchId: t.launchId } })).return).toBe(100_000n) // only the LP opt-in left
    await refused('graduate paying 1 microAlgo less than the LP opt-in', graduateToken(keeper, t.launchId, t.asset, { payDelta: -1n }), /wrong graduation payment/)
    await refused('graduate with fees for the outer calls only (inner fees from the factory?)', graduateToken(keeper, t.launchId, t.asset, { staticFee: 1_000n }), /fee/i)

    // 6. the keeper graduates anyway, at the curve's price; the donations change nothing
    const c = await curveOf(t.launchId)
    const split = C.graduationSplit(P, { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }, c.liquidityFund)
    await graduateToken(keeper, t.launchId, t.asset)
    num = await poolLocal(t.asset)
    expect([num('asset_1_reserves'), num('asset_2_reserves'), num('issued_pool_tokens')]).toEqual([split.poolTokens, split.poolAlgo, isqrt(split.poolTokens * split.poolAlgo)])
    const x = P.virtualAlgo + c.realAlgo
    const gap = split.poolAlgo * c.tokenReserve - split.poolTokens * x
    expect(gap >= 0n && gap < x).toBe(true)
    expect((await d.burnVault.send.burned({ args: { asset: t.asset } })).return).toBe(split.lockedTokens)
    const after = await expectBooksHeld(before)
    expect(after.factory - before.factory).toBe(algo(3).microAlgo)
    record('graduation after pool pre-bootstrap, vault pre-opt-in, donations', 'blocked', 'graduated at the curve price; reserves exactly the split; stray 3 ALGO only adds to the factory surplus')

    // the surplus leaves only for QwoopRewards
    const rewardsBefore = await balance(d.rewards.appAddress)
    const swept = (await d.factory.send.sweepSurplus({ sender: attacker, args: [], staticFee: microAlgo(2_000), note: note() })).return!
    expect(swept).toBe(after.factory)
    expect(await balance(d.rewards.appAddress)).toBe(rewardsBefore + swept)
  }, 300_000)
})

// ------------------------------------------------------------ (8) the buyback

describe('(8) the buyback: wrapped pokes, set-token', () => {
  let qwoop: { launchId: bigint; asset: bigint }
  let launchedAt: bigint
  let caller: Signer
  let stranger: Signer
  let proxy: bigint

  const waitPoke = async () => {
    const last = (await d.buyback.state.global.lastPoke()) ?? 0n
    while ((await round()) < last + 300n) await nextRound()
  }
  type G = ReturnType<typeof algorand.newGroup>
  const pokeAround = async (before: (g: G) => unknown, after: (g: G) => unknown) => {
    const g = algorand.newGroup()
    await before(g)
    g.addAppCallMethodCall(await d.buyback.params.spendable({ sender: caller, args: [], maxFee: microAlgo(2_000), note: note() }))
    g.addAppCallMethodCall(await d.buyback.params.poke({ sender: caller, args: [], maxFee: microAlgo(50_000), note: note() }))
    await after(g)
    return g.send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
  }

  beforeAll(async () => {
    caller = await funded(algo(100).microAlgo)
    stranger = await funded(algo(10).microAlgo)
    proxy = (await algorand.send.appCreate({ sender: stranger, approvalProgram: PROXY, clearStateProgram: '#pragma version 10\nint 1', note: note() })).appId
    await algorand.send.payment({ sender: dispenser, receiver: algosdk.getApplicationAddress(proxy), amount: algo(1), note: note() })
    // the budget and the wait between pokes come before the launch: the Window is 10 rounds, and
    // waitPoke ticks rounds (up to 300 after the buyback's creation), which would close it first
    await algorand.send.payment({ sender: dispenser, receiver: d.buyback.appAddress, amount: algo(50), note: note() })
    await waitPoke()
    // $QWOOP, launched by the team (the deployer) with the first buy at the cap, as planned for 10:00
    qwoop = await launch(deployer, CAP, { name: 'Qwoop', unit: 'QWOOP', url: 'https://qwoop.fun/t/qwoop.json' })
    launchedAt = await round()
  }, 300_000)

  it('set-token: only the creator, only once', async () => {
    await refused('setToken from a non-creator', setToken(d.buyback, stranger, qwoop.launchId), /creator only/)
    await setToken(d.buyback, deployer, qwoop.launchId)
    expect(await d.buyback.state.global.asset()).toBe(qwoop.asset)
    await refused('setToken twice (same launch)', setToken(d.buyback, deployer, qwoop.launchId), /token already set/)
    await refused('setToken twice (another launch)', setToken(d.buyback, deployer, qwoop.launchId - 1n), /token already set/)
  })

  it('poke: not in the Window, not from an app, not next to another app, not without fees, not too soon', async () => {
    const before = await books()
    // the attempt must land inside the Window, or the test proves nothing (and would read as an attack that worked)
    expect((await round()) - launchedAt, 'rounds since the $QWOOP launch: the Window (10 rounds) closed before the attempt').toBeLessThan(8n)
    await refused('poke during the $QWOOP Window', poke(d.buyback, caller), /window open/)
    await closeWindow(qwoop.launchId)
    await refused(
      'poke called from another app (proxy)',
      algorand.send.appCall({ sender: caller, appId: proxy, args: [selector('poke()void')], appReferences: [d.buyback.appId], extraFee: microAlgo(5_000), note: note(), populateAppCallResources: true }),
      /call it directly/,
    )
    await refused(
      'poke with another app call in front (factory view)',
      pokeAround(async (g) => g.addAppCallMethodCall(await d.factory.params.curveBoxMbr({ sender: caller, args: [], maxFee: microAlgo(2_000), note: note() })), () => {}),
      /no other app call in the group/,
    )
    await refused(
      'poke followed by a factory buy in the same group',
      pokeAround(() => {}, async (g) => g.addAppCallMethodCall(await d.factory.params.buy({ sender: caller, args: { pay: pay(caller, algo(10).microAlgo + boxMbr), launchId: qwoop.launchId, minTokensOut: 0n }, maxFee: microAlgo(20_000), note: note() }))),
      /no other app call in the group/,
    )
    await refused(
      'poke paying only the outer fees (inner fees from the buyback?)',
      d.buyback.newGroup().spendable({ sender: caller, args: [], staticFee: microAlgo(1_000), note: note() }).poke({ sender: caller, args: [], staticFee: microAlgo(1_000), note: note() }).send({ populateAppCallResources: true }),
      /fee/i,
    )
    await expectBooksHeld(before)

    // the real poke: the treasury gets its 20%, the buyback buys on the curve, the caller gets 0.02 ALGO
    const treasuryBefore = await balance(treasury)
    const callerBefore = await balance(caller)
    await poke(d.buyback, caller)
    expect(await balance(treasury)).toBeGreaterThan(treasuryBefore)
    expect(await balanceOf(qwoop.launchId, d.buyback.appAddress)).toBeGreaterThan(0n)
    const callerNet = (await balance(caller)) - callerBefore
    expect(callerNet).toBeLessThanOrEqual(20_000n) // the reward covers the fees, never more
    await refused('poke again right away', poke(d.buyback, caller), /too soon/)
    const after = await expectBooksHeld(before, { buybackMaySpend: true })
    expect(after.factory).toBe(before.factory)
  }, 300_000)

  it('after graduation: a Tinyman swap before or after the poke is refused; the team claims its first buy once', async () => {
    const whale = await funded(WHALE_BUY + algo(100).microAlgo)
    await buy(whale, qwoop.launchId, WHALE_BUY + boxMbr)
    const keeper = await funded(algo(20).microAlgo)
    await graduateToken(keeper, qwoop.launchId, qwoop.asset)
    expect((await curveOf(qwoop.launchId)).graduated).toBe(true)
    await algorand.send.assetOptIn({ sender: caller, assetId: qwoop.asset, note: note() })
    await waitPoke()
    const pool = poolOf(qwoop.asset)
    const swap = (g: ReturnType<typeof algorand.newGroup>, tag: string) =>
      g
        .addPayment({ sender: caller, receiver: pool, amount: algo(5), note: note(tag) })
        .addAppCall({ sender: caller, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [pool], assetReferences: [qwoop.asset, 0n], maxFee: microAlgo(3_000), note: note(tag) })
    const before = await books()
    await refused('Tinyman swap, then poke, in one group', pokeAround((g) => swap(g, 'pre'), () => {}), /no other app call in the group/)
    await refused('poke, then Tinyman swap, in one group', pokeAround(() => {}, (g) => swap(g, 'post')), /no other app call in the group/)
    await refused('Tinyman swap, poke, swap back (sandwich in one group)', pokeAround((g) => swap(g, 'a'), (g) => swap(g, 'b')), /no other app call in the group/)
    await refused(
      'harvest called from another app (proxy)',
      algorand.send.appCall({ sender: caller, appId: proxy, args: [selector('harvest(uint64)uint64'), u64(qwoop.launchId)], appReferences: [d.factory.appId], extraFee: microAlgo(5_000), note: note(), populateAppCallResources: true }),
      /call it directly/,
    )
    await expectBooksHeld(before)

    await poke(d.buyback, caller)
    expect(await balanceOf(qwoop.launchId, d.buyback.appAddress)).toBe(0n)
    expect(await asaBalance(d.buyback.appAddress, qwoop.asset)).toBe(0n)
    expect((await d.burnVault.send.burned({ args: { asset: qwoop.asset } })).return).toBeGreaterThan(0n)

    await algorand.send.assetOptIn({ sender: deployer, assetId: qwoop.asset, note: note() })
    expect((await claimTokens(stranger, qwoop.launchId, deployer)).return).toBe(C.quoteCreatorBuy(P, F, CAP).tokensOut)
    await refused('team claims its first buy twice', claimTokens(deployer, qwoop.launchId, deployer), /nothing to claim/)
    await expectBooksHeld(before, { buybackMaySpend: true })
  }, 300_000)
})

// ------------------------------------------------------------ (6) inner fees

describe('(6) fee pooling: no call makes an app pay its inner fees', () => {
  it('payouts, sells, attest, opt-ins and the surplus sweep with only the outer fee are refused, and no app balance moves', async () => {
    const creator = await funded(CAP + algo(40).microAlgo)
    const t = await launch(creator, CAP, { name: 'Fees' })
    await closeWindow(t.launchId)
    const attacker = await funded(algo(100).microAlgo)
    await buy(attacker, t.launchId, algo(5).microAlgo + boxMbr)
    await algorand.send.payment({ sender: attacker, receiver: d.factory.appAddress, amount: algo(1), note: note() }) // a surplus to sweep
    const apps = [d.factory.appAddress, d.buyback.appAddress, d.rewards.appAddress, d.burnVault.appAddress]
    const raw = async () => Promise.all(apps.map((a) => balance(a)))
    const rawBefore = await raw()
    const before = await books()
    const outer = { staticFee: microAlgo(1_000) }

    await refused('claimCreatorFees with the outer fee only', d.factory.send.claimCreatorFees({ sender: attacker, args: { launchId: t.launchId }, ...outer, note: note() }), /fee/i)
    await refused('sweepPlatformFees with the outer fee only', d.factory.send.sweepPlatformFees({ sender: attacker, args: [], ...outer, note: note() }), /fee/i)
    await refused('sweepSurplus with the outer fee only', d.factory.send.sweepSurplus({ sender: attacker, args: [], ...outer, note: note() }), /fee/i)
    await refused('sell with the outer fee only', d.factory.send.sell({ sender: attacker, args: { launchId: t.launchId, tokensIn: (await balanceOf(t.launchId, attacker)) / 2n, minAlgoOut: 0n }, ...outer, note: note() }), /fee/i)
    await refused('attest with the outer fee only', d.factory.send.attest({ sender: creator, args: { launchId: t.launchId, text: 'x' }, ...outer, note: note() }), /fee/i)
    await refused(
      'BurnVault.optIn with the outer fee only',
      d.burnVault.send.optIn({ sender: attacker, args: { mbrPayment: algorand.createTransaction.payment({ sender: attacker, receiver: d.burnVault.appAddress, amount: microAlgo(100_000), note: note() }), asset: t.asset }, ...outer, note: note() }),
      /fee/i,
    )
    await refused(
      'claimCreatorFees with fee 0, another transaction paying exactly the outer fees',
      algorand
        .newGroup()
        .addPayment({ sender: attacker, receiver: attacker, amount: microAlgo(0), staticFee: microAlgo(2_000), note: note() })
        .addAppCallMethodCall(await d.factory.params.claimCreatorFees({ sender: attacker, args: { launchId: t.launchId }, staticFee: microAlgo(0), note: note() }))
        .send({ populateAppCallResources: true }),
      /fee/i,
    )
    expect(await raw()).toEqual(rawBefore)
    expect(await asaBalance(d.burnVault.appAddress, t.asset)).toBe(-1n)
    await expectBooksHeld(before)
  })
})

// ------------------------------------------------------------ (9) rewards

describe('(9) rewards: forged leaves and proofs, double claims, claims for others', () => {
  let alice: Signer
  let bob: Signer
  let tiny: Signer
  let stranger: Signer
  let tree: ReturnType<typeof buildRewardTree>
  const claim = (from: Signer, account: string, total: bigint, proof: Uint8Array, fee = 2_000n) =>
    d.rewards.send.claim({ sender: from, args: { account, total, proof }, staticFee: microAlgo(fee), populateAppCallResources: true, note: note('rc') })

  it('is funded by the factory surplus only, and only the poster posts within what it holds', async () => {
    alice = await funded(algo(1).microAlgo)
    bob = await funded(algo(1).microAlgo)
    tiny = await funded(algo(1).microAlgo)
    stranger = await funded(algo(50).microAlgo)
    await algorand.send.payment({ sender: stranger, receiver: d.factory.appAddress, amount: algo(20), note: note() })
    await d.factory.send.sweepSurplus({ sender: stranger, args: [], staticFee: microAlgo(2_000), note: note() })
    const unallocated = (await d.rewards.send.unallocated({ args: [] })).return!
    expect(unallocated).toBeGreaterThanOrEqual(algo(20).microAlgo)

    tree = buildRewardTree(new Map([[alice.toString(), algo(3).microAlgo], [bob.toString(), algo(1).microAlgo], [tiny.toString(), 10_000n]]))
    const post = (from: Signer, total: bigint) =>
      d.rewards.send.postRoot({ sender: from, args: { root: tree.root, total, toBuyback: 0n, dataHash: new Uint8Array(32) }, staticFee: microAlgo(2_000), note: note() })
    const beforePost = await books()
    await refused('postRoot by a stranger', post(stranger, tree.sum), /only the poster/)
    await refused('postRoot allocating more than the app holds', post(poster, unallocated + 1n), /more than this app holds/)
    await expectBooksHeld(beforePost)
    await post(poster, tree.sum)
    const before = await books()
    expect(before.rewards).toBe(beforePost.rewards - tree.sum) // the post commits exactly the tree's sum
    await refused('cancelRoot by a stranger', d.rewards.send.cancelRoot({ sender: stranger, args: [], note: note() }), /only the guardian or the poster/)
    await refused('claim before the root is live (48 h challenge)', claim(stranger, alice.toString(), algo(3).microAlgo, tree.proof(alice.toString())), /not in the live root/)
    await refused('activate before the challenge is over', d.rewards.send.activate({ sender: stranger, args: [], note: note() }), /nothing to activate/)
    await refused('flush while a root waits', d.rewards.send.flush({ sender: stranger, args: [], staticFee: microAlgo(2_000), note: note() }), /a root is waiting|roots are still coming/)
    await jump(CHALLENGE + 5)
    await expectBooksHeld(before)
  })

  it('refuses a forged total, forged, truncated or borrowed proofs, bad proof lengths, and a fee-starved claim', async () => {
    const before = await books()
    const proofA = tree.proof(alice.toString())
    await refused('claim alice with total 4 ALGO (forged leaf)', claim(stranger, alice.toString(), algo(4).microAlgo, proofA), /not in the live root/)
    await refused('claim with random siblings (forged proof)', claim(stranger, alice.toString(), algo(3).microAlgo, crypto.getRandomValues(new Uint8Array(proofA.length))), /not in the live root/)
    await refused('claim with a truncated proof (an inner node as leaf)', claim(stranger, alice.toString(), algo(3).microAlgo, proofA.subarray(0, proofA.length - 32)), /not in the live root/)
    await refused('claim bob\'s leaf for the stranger', claim(stranger, stranger.toString(), algo(1).microAlgo, tree.proof(bob.toString())), /not in the live root/)
    await refused('claim alice\'s amount to bob with alice\'s proof', claim(stranger, bob.toString(), algo(3).microAlgo, proofA), /not in the live root/)
    await refused('claim with a 33-byte proof', claim(stranger, alice.toString(), algo(3).microAlgo, new Uint8Array(33)), /bad proof length/)
    await refused('claim with a 25-node proof', claim(stranger, alice.toString(), algo(3).microAlgo, new Uint8Array(25 * 32), 30_000n), /bad proof length/)
    await refused('claim with the outer fee only (payout fee from the app?)', claim(stranger, alice.toString(), algo(3).microAlgo, proofA, 1_000n), /fee/i)
    await expectBooksHeld(before)
  })

  it('pays once, only to the leaf\'s account, whoever sends it; a first claim must cover its box', async () => {
    const before = await books()
    const aliceBefore = await balance(alice)
    const strangerBefore = await balance(stranger)
    await claim(stranger, alice.toString(), algo(3).microAlgo, tree.proof(alice.toString()))
    expect(await balance(alice)).toBe(aliceBefore + algo(3).microAlgo - REWARDS_BOX_MBR)
    expect(strangerBefore - (await balance(stranger))).toBe(2_000n)
    await refused('claim alice twice (sent by the stranger)', claim(stranger, alice.toString(), algo(3).microAlgo, tree.proof(alice.toString())), /nothing to claim/)
    await refused('claim alice twice (sent by alice)', claim(alice, alice.toString(), algo(3).microAlgo, tree.proof(alice.toString())), /nothing to claim/)
    await refused('first claim smaller than its claim box', claim(stranger, tiny.toString(), 10_000n, tree.proof(tiny.toString())), /first claim must cover the claim box/)
    await expectBooksHeld(before)
  })
})
