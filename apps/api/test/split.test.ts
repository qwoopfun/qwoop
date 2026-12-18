import { AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import { PACT_MAINNET, PACT_SWAP_SELECTOR, type PactPool, pactSwapOut, tinymanSwapOut } from '@qwoop/market'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { MAX_PRICE_IMPACT_BPS, MIN_POOL_ALGO_MICRO, SPLIT_EXTRA_FEE_MICRO, type TinymanNow, addSplitLegs, bestVenue, legMinimums, splitVenue, tinymanLegClean } from '../src/routes/tx.js'

const ALGO = 1_000_000n
const ASSET = 386195940n
// goETH on 18 Dec: both pools at 0.36%, the same price
const tinyman: TinymanNow = { pool: algosdk.generateAccount().addr.toString(), algo: 46_650n * ALGO, token: 46_650n * 1_000n, feeBps: 36n }
const pact = (app: bigint, algo: bigint, token: bigint, swapFeeBps = 36n): PactPool => ({ app, asset: ASSET, swapFeeBps, managerFeeBps: 0n, reserveAlgo: algo, reserveAsset: token })
const goEthPact = pact(3_689_981_273n, 11_158n * ALGO, 11_158n * 1_000n)
const tmOut = (x: bigint, buy = true) => tinymanSwapOut({ reserveAlgo: tinyman.algo, reserveAsset: tinyman.token }, buy, x, tinyman.feeBps)

describe('splitVenue: when a Terminal trade goes to Tinyman and Pact together', () => {
  it('splits 1,000 ALGO of goETH, mostly to Tinyman, and pays more than the best single pool', () => {
    const toPool = 990n * ALGO
    const s = splitVenue(tinyman, [goEthPact], true, toPool, SPLIT_EXTRA_FEE_MICRO)
    expect(s).not.toBeNull()
    expect(s!.tinymanIn + s!.pactIn).toBe(toPool)
    expect(s!.tinymanIn).toBeGreaterThan(s!.pactIn)
    expect(s!.tinymanOut).toBe(tmOut(s!.tinymanIn))
    expect(s!.pactOut).toBe(pactSwapOut(goEthPact, true, s!.pactIn))
    const single = bestVenue(tinyman, [goEthPact], PACT_MAINNET.vaultAddress, true, toPool).out
    expect(s!.out).toBeGreaterThan(single)
  })

  it('stays on one pool for a small trade, a thin pool, no Pact pool or no Tinyman pool', () => {
    expect(splitVenue(tinyman, [goEthPact], true, 10n * ALGO, SPLIT_EXTRA_FEE_MICRO)).toBeNull()
    expect(splitVenue(tinyman, [pact(1n, MIN_POOL_ALGO_MICRO - 1n, 49_000n)], true, 990n * ALGO, SPLIT_EXTRA_FEE_MICRO)).toBeNull()
    expect(splitVenue({ ...tinyman, algo: MIN_POOL_ALGO_MICRO - 1n, token: 49_000n }, [goEthPact], true, 990n * ALGO, SPLIT_EXTRA_FEE_MICRO)).toBeNull()
    expect(splitVenue(tinyman, [], true, 990n * ALGO, SPLIT_EXTRA_FEE_MICRO)).toBeNull()
    expect(splitVenue(null, [goEthPact], true, 990n * ALGO, SPLIT_EXTRA_FEE_MICRO)).toBeNull()
  })

  it('does not split when the gain is under the extra network fee', () => {
    const s = splitVenue(tinyman, [goEthPact], true, 990n * ALGO, SPLIT_EXTRA_FEE_MICRO)!
    // the gain in tokens, priced in ALGO at Tinyman's price, plus a little: too dear to split
    const gainMicro = ((s.out - bestVenue(tinyman, [goEthPact], PACT_MAINNET.vaultAddress, true, 990n * ALGO).out) * tinyman.algo) / tinyman.token
    expect(splitVenue(tinyman, [goEthPact], true, 990n * ALGO, gainMicro + 10_000n)).toBeNull()
  })

  it('takes the Pact pool that pays the most as the second leg', () => {
    const worse = pact(7n, 11_158n * ALGO, 9_000n * 1_000n)
    const s = splitVenue(tinyman, [worse, goEthPact], true, 990n * ALGO, SPLIT_EXTRA_FEE_MICRO)
    expect(s?.pact.app).toBe(goEthPact.app)
  })

  it('splits sells too, on the tokens sent', () => {
    const tokens = 1_000_000n // ~1,000 ALGO of goETH
    const s = splitVenue(tinyman, [goEthPact], false, tokens, SPLIT_EXTRA_FEE_MICRO)
    expect(s).not.toBeNull()
    expect(s!.tinymanIn + s!.pactIn).toBe(tokens)
    expect(s!.out).toBeGreaterThan(bestVenue(tinyman, [goEthPact], PACT_MAINNET.vaultAddress, false, tokens).out)
  })

  it('never returns a split worse than the best single pool, nor a leg past the price-impact cap (sweep)', () => {
    let seed = 12_345n
    const rnd = (max: bigint) => {
      seed = (seed * 6_364_136_223_846_793_005n + 1_442_695_040_888_963_407n) % 2n ** 64n
      return seed % max
    }
    let splits = 0
    for (let k = 0; k < 300; k++) {
      const tm: TinymanNow = { pool: tinyman.pool, algo: 50n * ALGO + rnd(500_000n * ALGO), token: 1n + rnd(10n ** 13n), feeBps: 1n + rnd(100n) }
      const pc = pact(9n, 50n * ALGO + rnd(500_000n * ALGO), 1n + rnd(10n ** 13n), rnd(101n))
      const buy = rnd(2n) === 0n
      const toPool = 1n + rnd(buy ? tm.algo : tm.token)
      const s = splitVenue(tm, [pc], buy, toPool, SPLIT_EXTRA_FEE_MICRO)
      if (s === null) continue
      splits++
      const single = [tinymanSwapOut({ reserveAlgo: tm.algo, reserveAsset: tm.token }, buy, toPool, tm.feeBps), pactSwapOut(pc, buy, toPool)].reduce((a, b) => (a > b ? a : b))
      expect(s.out).toBeGreaterThan(single)
      expect(s.tinymanIn + s.pactIn).toBe(toPool)
      const impact = (rIn: bigint, rOut: bigint, x: bigint, out: bigint) => ((x * rOut - out * rIn) * 10_000n) / (x * rOut)
      expect(impact(buy ? tm.algo : tm.token, buy ? tm.token : tm.algo, s.tinymanIn, s.tinymanOut)).toBeLessThanOrEqual(MAX_PRICE_IMPACT_BPS)
      expect(impact(buy ? pc.reserveAlgo : pc.reserveAsset, buy ? pc.reserveAsset : pc.reserveAlgo, s.pactIn, s.pactOut)).toBeLessThanOrEqual(MAX_PRICE_IMPACT_BPS)
    }
    // the sweep does reach splits (random prices differ a lot, so most trades stay on one pool)
    expect(splits).toBeGreaterThan(5)
  })
})

describe('legMinimums: one minimum out per leg', () => {
  it('takes the slippage off each leg', () => {
    expect(legMinimums([1_000n, 500n], 1_500n, 100n, undefined)).toEqual([990n, 495n])
  })
  it("shares a client's own minimum in proportion to the legs, rounded up, so the legs cover it", () => {
    const mins = legMinimums([700n, 301n], 1_001n, 100n, 900n)
    expect(mins[0]! + mins[1]!).toBeGreaterThanOrEqual(900n)
    expect(mins).toEqual([630n, 271n])
  })
  it('gives 0 to a leg with no output (the build refuses it)', () => {
    expect(legMinimums([null, 5n], null, 100n, undefined)).toEqual([0n, 4n])
    expect(legMinimums([0n, 5n], 5n, 100n, undefined)[0]).toBe(0n)
  })
})

describe('addSplitLegs: the group of a split trade', () => {
  const sender = algosdk.generateAccount().addr.toString()
  const sponsor = algosdk.generateAccount().addr.toString()
  const treasury = algosdk.generateAccount().addr.toString()
  const TINYMAN_APP = 1_002_541_853n
  const params = { fee: 0n, minFee: 1_000n, firstValid: 100n, lastValid: 1_100n, genesisHash: new Uint8Array(32).fill(7), genesisID: 'mainnet-v1.0', flatFee: true }
  const client = () => {
    const a = AlgorandClient.fromClients({ algod: new algosdk.Algodv2('', 'http://127.0.0.1', 1) })
    a.setSuggestedParamsCache(params as never, new Date(Date.now() + 60_000))
    return a
  }
  const split = { tinyman: { pool: tinyman.pool }, pact: { app: goEthPact.app }, tinymanIn: 800n * ALGO, pactIn: 190n * ALGO }

  async function build(buy: boolean) {
    const g = client().newGroup()
    const fee = (v: bigint) => ({ staticFee: microAlgo(v), validityWindow: 20n })
    const utf8 = (x: string) => new TextEncoder().encode(x)
    // the worst case of a Terminal trade: opt-in, both legs, fee, treasury share, 3 referrers, a call author, the carrier
    if (buy) g.addAssetOptIn({ sender, assetId: ASSET, ...fee(0n) })
    addSplitLegs(g, { sender, asset: ASSET, buy, tinymanApp: TINYMAN_APP, pact: PACT_MAINNET, split, legMins: [123n, 45n], note: utf8('qwoop/terminal'), mainFee: 17_000n })
    g.addPayment({ sender, receiver: treasury, amount: microAlgo(10n * ALGO), note: utf8('qwoop/terminal-fee'), ...fee(0n) })
    g.addPayment({ sender, receiver: sponsor, amount: microAlgo(1n), note: utf8('qwoop/terminal-fee'), ...fee(0n) })
    for (const lvl of [1, 2, 3]) g.addPayment({ sender, receiver: algosdk.generateAccount().addr.toString(), amount: microAlgo(1n), note: utf8(`qwoop/ref/${lvl}`), ...fee(0n) })
    g.addPayment({ sender, receiver: algosdk.generateAccount().addr.toString(), amount: microAlgo(1n), note: utf8('qwoop/call/00000000-0000-0000-0000-000000000000'), ...fee(0n) })
    g.addPayment({ sender: sponsor, receiver: sponsor, amount: microAlgo(0), ...fee(5_000n) })
    return (await g.buildTransactions()).transactions
  }

  it('puts each deposit right before its swap, with its own minimum out, and stays within 16 transactions', async () => {
    const txns = await build(true)
    expect(txns.length).toBe(12)
    expect(txns.length).toBeLessThanOrEqual(16)
    // the Pact leg first (shared references land on its call), then the Tinyman leg
    const [optIn, pPay, pCall, tPay, tCall] = txns
    expect(optIn!.type).toBe('axfer')
    expect(tPay!.payment!.receiver.toString()).toBe(tinyman.pool)
    expect(tPay!.payment!.amount).toBe(800n * ALGO)
    expect(tCall!.applicationCall!.appIndex).toBe(TINYMAN_APP)
    expect(new TextDecoder().decode(tCall!.applicationCall!.appArgs[1])).toBe('fixed-input')
    expect(algosdk.bytesToBigInt(tCall!.applicationCall!.appArgs[2]!)).toBe(123n)
    expect(tCall!.applicationCall!.accounts.map(String)).toEqual([tinyman.pool])
    expect(tCall!.fee).toBe(0n)
    expect(pPay!.payment!.receiver.toString()).toBe(PACT_MAINNET.vaultAddress)
    expect(pPay!.payment!.amount).toBe(190n * ALGO)
    expect(pCall!.applicationCall!.appIndex).toBe(goEthPact.app)
    expect([...pCall!.applicationCall!.appArgs[0]!]).toEqual([...PACT_SWAP_SELECTOR])
    expect(algosdk.bytesToBigInt(pCall!.applicationCall!.appArgs[1]!)).toBe(45n)
    expect(pCall!.applicationCall!.foreignApps).toEqual([PACT_MAINNET.vault])
    // the first leg's swap carries the group's fee
    expect(pCall!.fee).toBe(17_000n)
    // one Terminal fee payment, as on one pool
    expect(txns.filter((t) => t.payment?.receiver.toString() === treasury).length).toBe(1)
  })

  it('sends the tokens of a sell into each pool, and writes a minimum of 0 as 1 (first pass)', async () => {
    const g = client().newGroup()
    addSplitLegs(g, { sender, asset: ASSET, buy: false, tinymanApp: TINYMAN_APP, pact: PACT_MAINNET, split, legMins: [0n, 0n], note: new Uint8Array(), mainFee: 0n })
    const txns = (await g.buildTransactions()).transactions
    expect(txns.map((t) => t.type)).toEqual(['axfer', 'appl', 'axfer', 'appl'])
    expect(txns[0]!.assetTransfer!.receiver.toString()).toBe(PACT_MAINNET.vaultAddress)
    expect(txns[0]!.assetTransfer!.amount).toBe(190n * ALGO)
    expect(txns[2]!.assetTransfer!.receiver.toString()).toBe(tinyman.pool)
    expect(txns[2]!.assetTransfer!.amount).toBe(800n * ALGO)
    expect(algosdk.bytesToBigInt(txns[1]!.applicationCall!.appArgs[1]!)).toBe(1n)
    expect(algosdk.bytesToBigInt(txns[3]!.applicationCall!.appArgs[2]!)).toBe(1n)
    expect(tinymanLegClean(txns[3]!, tinyman.pool, ASSET)).toBe(true)
  })

  it('tinymanLegClean: refuses a Tinyman call that got another account, token, app or box', async () => {
    const make = (extra: { accounts?: string[]; assets?: bigint[]; apps?: bigint[]; boxes?: { appIndex: bigint; name: Uint8Array }[] }) =>
      algosdk.makeApplicationCallTxnFromObject({
        sender, appIndex: TINYMAN_APP, onComplete: 0, appArgs: [], accounts: [tinyman.pool, ...(extra.accounts ?? [])], foreignAssets: [ASSET, 0n, ...(extra.assets ?? [])],
        foreignApps: extra.apps ?? [], boxes: extra.boxes ?? [], suggestedParams: { ...params, fee: 0n },
      })
    expect(tinymanLegClean(make({}), tinyman.pool, ASSET)).toBe(true)
    expect(tinymanLegClean(make({ accounts: [sponsor] }), tinyman.pool, ASSET)).toBe(false)
    expect(tinymanLegClean(make({ assets: [ASSET + 1n] }), tinyman.pool, ASSET)).toBe(false)
    expect(tinymanLegClean(make({ apps: [PACT_MAINNET.vault] }), tinyman.pool, ASSET)).toBe(false)
    expect(tinymanLegClean(make({ boxes: [{ appIndex: PACT_MAINNET.vault, name: new Uint8Array(8) }] }), tinyman.pool, ASSET)).toBe(false)
  })
})
