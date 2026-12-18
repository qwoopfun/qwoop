import { PACT_MAINNET, bestSplit, pactLeg, pactSwapOut, tinymanLeg, tinymanSwapOut } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { maxUserFee, tinymanPool } from '../lib/guard'
import { routeText } from '../lib/market'
import { MIN_POOL_ALGO_MICRO, bestRouteOut, pactQuote, tinymanQuote, venueProblem } from '../lib/txGuard'

// routing v2 (a): one Terminal trade split across the token's Tinyman v2 pool and its Pact pool
const FACTORY = 3802288143n
const TINYMAN = 1002541853n
const BUYBACK = 3802287944n
const ASSET = 386195940n
const POOL = 3689981273n
const GH = Uint8Array.from(atob('wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='), (c) => c.charCodeAt(0))
const ALGO = 1_000_000n
const me = algosdk.generateAccount().addr.toString()
const sponsor = algosdk.generateAccount().addr.toString()
const sp = (fee: bigint) => ({ fee, flatFee: true, minFee: 1000n, firstValid: 1n, lastValid: 21n, genesisHash: GH, genesisID: 'mainnet-v1.0' })
const utf8 = (s: string) => new TextEncoder().encode(s)
const TM_ADDR = tinymanPool(TINYMAN, ASSET)
const FEE_TO = algosdk.getApplicationAddress(BUYBACK).toString()

// goETH on 18 Dec, same price on both: Tinyman 46,650 ALGO, Pact 11,158 ALGO, both at 0.36%
type Reserves = { algo: bigint; token: bigint; fee?: bigint }
const TM: Reserves = { algo: 46_650n * ALGO, token: 46_650n * 1_000n }
const PC: Reserves = { algo: 11_158n * ALGO, token: 11_158n * 1_000n }
const tmPool = (r: Reserves) => ({ reserveAlgo: r.algo, reserveAsset: r.token, feeBps: r.fee ?? 36n })
const pcPool = (r: Reserves) => ({ swapFeeBps: r.fee ?? 36n, managerFeeBps: 0n, reserveAlgo: r.algo, reserveAsset: r.token })

/** The Pact pool app as algod returns it. */
function pactApp(r: Reserves, asset = ASSET) {
  const u = (key: string, v: bigint) => ({ key: btoa(key), value: { type: 2, uint: Number(v) } })
  return {
    params: {
      creator: PACT_MAINNET.factoryAddress,
      'global-state': [
        u('factory', PACT_MAINNET.factory), u('vault', PACT_MAINNET.vault), u('bootstrapped', 1n), u('must_allowlist', 0n),
        u('asset_a', 0n), u('asset_b', asset), u('weight_a', 5000n), u('swap_fee_bps', r.fee ?? 36n), u('manager_fee_bps', 0n),
        u('reserve_a', r.algo), u('reserve_b', r.token),
      ],
    },
  }
}
/** The Tinyman pool's local state as algod returns it. */
function tinymanApp(r: Reserves) {
  const u = (key: string, v: bigint) => ({ key: btoa(key), value: { type: 2, uint: Number(v) } })
  return { 'app-local-state': { 'key-value': [u('asset_1_id', ASSET), u('asset_2_id', 0n), u('asset_1_reserves', r.token), u('asset_2_reserves', r.algo), u('total_fee_share', r.fee ?? 36n)] } }
}

const tSwap = (min: bigint, pool = TM_ADDR) =>
  algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: TINYMAN, onComplete: 0, appArgs: [utf8('swap'), utf8('fixed-input'), algosdk.bigIntToBytes(min, 8)], accounts: [pool], foreignAssets: [ASSET, 0n], note: utf8('qwoop/terminal'), suggestedParams: sp(20_000n) })
const pSwap = (min: bigint, app = POOL) =>
  algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: app, onComplete: 0, appArgs: [Uint8Array.from([0x03, 0x59, 0x42, 0xb0]), algosdk.bigIntToBytes(min, 8)], foreignAssets: [ASSET], foreignApps: [PACT_MAINNET.vault], note: utf8('qwoop/terminal'), suggestedParams: sp(0n) })
const pay = (to: string, amount: bigint, note?: string) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: to, amount, ...(note ? { note: utf8(note) } : {}), suggestedParams: sp(0n) })
const send = (to: string, amount: bigint) => algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver: to, assetIndex: ASSET, amount, suggestedParams: sp(0n) })
const carrier = () => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: sponsor, receiver: sponsor, amount: 0n, suggestedParams: sp(0n) })

/** The best split of `toPool` and each leg's minimum out at 2% slippage, as the API builds it. */
function plan(buy: boolean, toPool: bigint, tm = TM, pc = PC) {
  const r = bestSplit(tinymanLeg(tmPool(tm), buy), pactLeg(pcPool(pc), buy), toPool)
  if (r === null) throw new Error('no split for this test')
  return { tIn: r.aIn, pIn: r.bIn, tMin: (r.aOut * 98n) / 100n, pMin: (r.bOut * 98n) / 100n, out: r.out }
}

describe('checkBuilt: a Terminal trade split across Tinyman and Pact', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  /** checkBuilt on a mainnet build, algod answering the pools below; the group is valid for rounds 1-21, the round is 10. */
  async function run(method: 'marketBuy' | 'marketSell', txns: algosdk.Transaction[], req: Record<string, unknown>, o: { tm?: Reserves; pc?: unknown } = {}): Promise<string> {
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_QWOOP_NETWORK', 'mainnet')
    vi.stubEnv('NEXT_PUBLIC_QWOOP_FACTORY_APP_IDS', FACTORY.toString())
    vi.stubEnv('NEXT_PUBLIC_QWOOP_REWARDS_APP_ID', '3802288052')
    vi.stubEnv('NEXT_PUBLIC_QWOOP_BUYBACK_APP_ID', BUYBACK.toString())
    vi.stubEnv('NEXT_PUBLIC_QWOOP_TINYMAN_APP_ID', TINYMAN.toString())
    const pc = o.pc ?? pactApp(PC)
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url)
      if (u.endsWith('/v2/status')) return new Response(JSON.stringify({ 'last-round': 10 }), { status: 200 })
      if (/\/v2\/applications\/\d+$/.test(u)) return new Response(JSON.stringify(pc), { status: 200 })
      if (u.includes(`/v2/accounts/${TM_ADDR}/applications/${TINYMAN}`)) return new Response(JSON.stringify(tinymanApp(o.tm ?? TM)), { status: 200 })
      return new Response('{}', { status: 404 })
    })
    const { checkBuilt } = await import('../lib/txGuard')
    for (const t of txns) Reflect.deleteProperty(t, 'group')
    algosdk.assignGroupID(txns)
    const signIndexes = txns.map((_, i) => i).filter((i) => txns[i]!.sender.toString() === me)
    try {
      await checkBuilt(method, { assetId: ASSET.toString(), slippageBps: 200, ...req }, txns.map((t) => algosdk.encodeUnsignedTransaction(t)), signIndexes, me, ASSET)
      return 'passed'
    } catch (e) {
      return (e as Error).message
    }
  }

  const algoIn = 1_000n * ALGO
  const fee = algoIn / 100n
  const buy = plan(true, algoIn - fee)
  /** A split buy of 1,000 ALGO as the API builds it: opt-in, the Pact leg, the Tinyman leg, the 1% fee, the sponsor's carrier. */
  const buyGroup = (p = buy, extra: { tPool?: string; pApp?: bigint; feeAmt?: bigint } = {}) => [
    send(me, 0n),
    pay(PACT_MAINNET.vaultAddress, p.pIn),
    pSwap(p.pMin, extra.pApp),
    pay(extra.tPool ?? TM_ADDR, p.tIn),
    tSwap(p.tMin, extra.tPool),
    pay(FEE_TO, extra.feeAmt ?? fee, 'qwoop/terminal-fee'),
    carrier(),
  ]
  const buyReq = { algoIn: algoIn.toString() }

  it('accepts a valid split buy: both known pools, the inputs and the fee add up to what was typed', async () => {
    expect(buy.tIn).toBeGreaterThan(buy.pIn)
    expect(await run('marketBuy', buyGroup(), buyReq)).toBe('passed')
    // the guard does not depend on the order of the legs
    const tinymanFirst = [send(me, 0n), pay(TM_ADDR, buy.tIn), tSwap(buy.tMin), pay(PACT_MAINNET.vaultAddress, buy.pIn), pSwap(buy.pMin), pay(FEE_TO, fee, 'qwoop/terminal-fee'), carrier()]
    expect(await run('marketBuy', tinymanFirst, buyReq)).toBe('passed')
  })

  it('accepts a valid split sell, the fee on both legs together', async () => {
    const tokensIn = 1_000_000n
    const s = plan(false, tokensIn)
    const grossOut = s.out
    const txns = [send(PACT_MAINNET.vaultAddress, s.pIn), pSwap(s.pMin), send(TM_ADDR, s.tIn), tSwap(s.tMin), pay(FEE_TO, grossOut / 100n, 'qwoop/terminal-fee'), carrier()]
    expect(await run('marketSell', txns, { tokensIn: tokensIn.toString() })).toBe('passed')
    // and a fee above 1% of both legs' output is refused
    const greedy = [send(TM_ADDR, s.tIn), tSwap(s.tMin), send(PACT_MAINNET.vaultAddress, s.pIn), pSwap(s.pMin), pay(FEE_TO, (grossOut * 2n) / 100n, 'qwoop/terminal-fee'), carrier()]
    expect(await run('marketSell', greedy, { tokensIn: tokensIn.toString() })).toMatch(/above 1%/)
  })

  it('refuses a third leg', async () => {
    // the Tinyman leg cut in two: three swaps
    const half = buy.tIn / 2n
    const txns = [send(me, 0n), pay(TM_ADDR, half), tSwap(1n), pay(TM_ADDR, buy.tIn - half), tSwap(1n), pay(PACT_MAINNET.vaultAddress, buy.pIn), pSwap(buy.pMin), pay(FEE_TO, fee, 'qwoop/terminal-fee'), carrier()]
    // tSwap(1n) twice would be the same transaction: make the second one differ by its minimum
    txns[4] = tSwap(2n)
    expect(await run('marketBuy', txns, buyReq)).toMatch(/one swap on Tinyman and one on Pact/)
  })

  it("refuses a foreign pool: another token's Tinyman pool, or another token's Pact pool", async () => {
    const other = tinymanPool(TINYMAN, ASSET + 1n)
    const txns = buyGroup(buy, { tPool: other })
    expect(await run('marketBuy', txns, buyReq)).toMatch(/not the token's own Tinyman pool/)
    expect(await run('marketBuy', buyGroup(), buyReq, { pc: pactApp(PC, ASSET + 1n) })).toMatch(/Pact pool of another token/)
  })

  it('refuses a group whose legs and fee do not add up to what was typed', async () => {
    const more = { ...buy, tIn: buy.tIn + ALGO }
    expect(await run('marketBuy', buyGroup(more), buyReq)).toMatch(/would take 1001 ALGO, not the 1000/)
    // nor a fee that eats into the legs beyond 1%
    const less = { ...buy, tIn: buy.tIn - 5n * ALGO }
    expect(await run('marketBuy', buyGroup(less, { feeAmt: fee + 5n * ALGO }), buyReq)).toMatch(/above 1%/)
  })

  it('refuses a leg with a minimum out of 0 (written as 1), or far under its floor', async () => {
    expect(await run('marketBuy', buyGroup({ ...buy, pMin: 1n }), buyReq)).toMatch(/minimum you would get back/)
    expect(await run('marketBuy', buyGroup({ ...buy, tMin: buy.tMin / 2n }), buyReq)).toMatch(/minimum you would get back/)
  })

  it('refuses a split worse than the best single pool', async () => {
    // half and half into a deep Tinyman pool and a shallow Pact pool: far less than Tinyman alone
    const shallow: Reserves = { algo: 1_000n * ALGO, token: 1_000n * 1_000n }
    const toPool = algoIn - fee
    const tIn = toPool / 2n
    const pIn = toPool - tIn
    const tOut = tinymanSwapOut(tmPool(TM), true, tIn, 36n)
    const pOut = pactSwapOut(pcPool(shallow), true, pIn)
    expect(tOut + pOut).toBeLessThan(tinymanSwapOut(tmPool(TM), true, toPool, 36n))
    const bad = { tIn, pIn, tMin: (tOut * 98n) / 100n, pMin: (pOut * 98n) / 100n, out: tOut + pOut }
    expect(await run('marketBuy', buyGroup(bad), buyReq, { pc: pactApp(shallow) })).toMatch(/pays less than the best route/)
  })

  it('refuses a leg into a Pact pool under the 50 ALGO floor', async () => {
    const thin: Reserves = { algo: 40n * ALGO, token: 40n * 1_000n }
    const b = { ...buy, tIn: buy.tIn + buy.pIn - ALGO, pIn: ALGO }
    expect(await run('marketBuy', buyGroup(b), buyReq, { pc: pactApp(thin) })).toMatch(/less than 50 ALGO/)
  })

  it('still refuses two swaps when the group is not a split of the known pools (a Pact call alone twice)', async () => {
    // a small buy on a deep Pact pool, so the price checks pass and only the shape is wrong
    const small = 10n * ALGO
    const half = (small - small / 100n) / 2n
    const out = pactSwapOut(pcPool(TM), true, half)
    const txns = [send(me, 0n), pay(PACT_MAINNET.vaultAddress, half), pSwap((out * 98n) / 100n), pay(PACT_MAINNET.vaultAddress, small - small / 100n - half), pSwap((out * 97n) / 100n), pay(FEE_TO, small / 100n, 'qwoop/terminal-fee'), carrier()]
    expect(await run('marketBuy', txns, { algoIn: small.toString() }, { pc: pactApp(TM) })).toMatch(/exactly one swap/)
  })

  it('holds a single Pact trade to the best split too: refused when a split would pay clearly more', async () => {
    // all 990 ALGO into the shallower Pact pool, where a split (or Tinyman alone) pays more than 0.5% better
    const toPool = algoIn - fee
    const out = pactSwapOut(pcPool(PC), true, toPool)
    const txns = [send(me, 0n), pay(PACT_MAINNET.vaultAddress, toPool), pSwap((out * 98n) / 100n), pay(FEE_TO, fee, 'qwoop/terminal-fee'), carrier()]
    expect(await run('marketBuy', txns, buyReq)).toMatch(/pays less than the token's other pool/)
    // a small trade on equal pools: no split worth it, the single Pact trade passes as before
    const small = 10n * ALGO
    const smallOut = pactSwapOut(pcPool(TM), true, small - small / 100n)
    const ok = [send(me, 0n), pay(PACT_MAINNET.vaultAddress, small - small / 100n), pSwap((smallOut * 98n) / 100n), pay(FEE_TO, small / 100n, 'qwoop/terminal-fee'), carrier()]
    expect(await run('marketBuy', ok, { algoIn: small.toString() }, { pc: pactApp(TM) })).toBe('passed')
  })
})

describe('venueProblem: the whole route against the best route', () => {
  it('checks the floor and the price-impact cap on each leg', () => {
    const deep = tinymanQuote(tmPool(TM), true, 500n * ALGO)
    const thin = pactQuote({ app: POOL, asset: ASSET, ...pcPool({ algo: MIN_POOL_ALGO_MICRO - 1n, token: 49_000n }) }, true, ALGO)
    expect(venueProblem([deep, thin], null)).toMatch(/less than 50 ALGO/)
    const moved = pactQuote({ app: POOL, asset: ASSET, ...pcPool({ algo: 100n * ALGO, token: 100_000n }) }, true, 200n * ALGO)
    expect(venueProblem([deep, moved], null)).toMatch(/move the pool's price/)
  })
  it('compares the sum of the legs with the best route, at 99.5%', () => {
    const toPool = 990n * ALGO
    const best = bestRouteOut(tmPool(TM), { app: POOL, asset: ASSET, ...pcPool(PC) }, true, toPool)
    const p = plan(true, toPool)
    const legs = [tinymanQuote(tmPool(TM), true, p.tIn), pactQuote({ app: POOL, asset: ASSET, ...pcPool(PC) }, true, p.pIn)]
    expect(venueProblem(legs, best)).toBeNull()
    expect(venueProblem(legs, (best * 10_060n) / 10_000n)).toMatch(/split across the token's pools pays less/)
    // the best route is never below either pool alone
    expect(best).toBeGreaterThanOrEqual(tinymanQuote(tmPool(TM), true, toPool).out)
    expect(best).toBeGreaterThan(tinymanQuote(tmPool(TM), true, toPool).out)
  })
  it('never splits into a Tinyman pool under the floor when pricing the best route', () => {
    const thinTm = tmPool({ algo: 40n * ALGO, token: 40n * 1_000n })
    const pc = { app: POOL, asset: ASSET, ...pcPool(PC) }
    const x = 10n * ALGO
    const alone = [tinymanQuote(thinTm, true, x).out, pactQuote(pc, true, x).out].reduce((a, b) => (a > b ? a : b))
    expect(bestRouteOut(thinTm, pc, true, x)).toBe(alone)
  })
  it('gives a split trade room for the second swap’s inner transactions', () => {
    const one = maxUserFee({ kind: 'poolBuy', algoIn: 1n, minOutFloor: 1n }, 6, 2)
    const two = maxUserFee({ kind: 'poolBuy', algoIn: 1n, minOutFloor: 1n, split: { tinyman: { amountIn: 1n, minOutFloor: 1n }, pact: { amountIn: 1n, minOutFloor: 1n } } }, 6, 2)
    expect(two - one).toBe(2_000n)
  })
})

describe('routeText: the trade panel shows the route only for a split', () => {
  it('shows each pool’s share', () => {
    expect(routeText({ tinymanIn: '600000', pactIn: '400000' })).toBe('60% Tinyman · 40% Pact')
    expect(routeText({ tinymanIn: '2', pactIn: '1' })).toBe('67% Tinyman · 33% Pact')
  })
  it('shows nothing for a trade on one pool', () => {
    expect(routeText(undefined)).toBeNull()
    expect(routeText({ tinymanIn: '0', pactIn: '5' })).toBeNull()
  })
})
