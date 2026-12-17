import algosdk from 'algosdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as C from '@qwoop/curve'
import { thesisNote } from '@qwoop/market'
import { poolFromLocalState } from '../lib/chain'
import {
  GroupRefused,
  type GuardOpts,
  type Intent,
  type KnownApps,
  MAX_USER_FEE,
  MAX_VALIDITY_ROUNDS,
  checkGroup,
  checkValidity,
  maxUserFee,
  minOutFloor,
  tinymanPool,
} from '../lib/guard'
import { intentFor } from '../lib/txGuard'

// The findings of the Neon review of 16 Dec (review notes of 16 Dec, "Partea a doua"): G1-G7.

const GH = new Uint8Array(32).fill(7)
const GH_B64 = btoa(String.fromCharCode(...GH))
const sp = (fee = 0n, firstValid = 100n, lastValid = 120n): algosdk.SuggestedParams => ({ fee, flatFee: true, minFee: 1000n, firstValid, lastValid, genesisHash: GH, genesisID: 'test' })
const me = algosdk.generateAccount().addr.toString()
const thief = algosdk.generateAccount().addr.toString()
const sponsor = algosdk.generateAccount().addr.toString()
const apps: KnownApps = { factories: [1001n], rewards: 1002n, tinyman: 1003n, buyback: 1004n }
const factoryAddr = algosdk.getApplicationAddress(1001n).toString()
const rewardsAddr = algosdk.getApplicationAddress(1002n).toString()
const tinymanAddr = algosdk.getApplicationAddress(1003n).toString()
const buybackAddr = algosdk.getApplicationAddress(1004n).toString()
const ASSET = 7n
const pool = tinymanPool(1003n, ASSET)
const utf8 = (s: string) => new TextEncoder().encode(s)
const u64 = (v: bigint) => algosdk.bigIntToBytes(v, 8)
const sel = (sig: string) => algosdk.ABIMethod.fromSignature(sig).getSelector()
const ROUND = 110n

type Extra = { fee?: bigint; note?: Uint8Array; lease?: Uint8Array; firstValid?: bigint; lastValid?: bigint }
const params = (o: Extra) => sp(o.fee ?? 0n, o.firstValid, o.lastValid)
const payTo = (receiver: string, amount: bigint, o: Extra & { sender?: string } = {}) =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: o.sender ?? me, receiver, amount, suggestedParams: params(o), ...(o.note ? { note: o.note } : {}), ...(o.lease ? { lease: o.lease } : {}) })
const appCall = (appIndex: bigint, appArgs: Uint8Array[], o: Extra & { accounts?: string[]; assets?: bigint[] } = {}) =>
  algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex, onComplete: algosdk.OnApplicationComplete.NoOpOC, appArgs, accounts: o.accounts ?? [], foreignAssets: o.assets ?? [], suggestedParams: params(o), ...(o.note ? { note: o.note } : {}) })
const tokens = (receiver: string, amount: bigint, asset = ASSET, o: Extra = {}) =>
  algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver, assetIndex: asset, amount, suggestedParams: params(o), ...(o.note ? { note: o.note } : {}) })
const optIn = (asset = ASSET) => tokens(me, 0n, asset)
const buyCall = (o: Extra = {}) => appCall(1001n, [sel('buy(pay,uint64,uint64)uint64'), u64(5n), u64(950_000n)], o)
const sellCall = (o: Extra = {}) => appCall(1001n, [sel('sell(uint64,uint64,uint64)uint64'), u64(5n), u64(1_000n), u64(600n)], o)
const swap = (minOut = 1_100n, o: Extra & { args?: Uint8Array[] } = {}) => appCall(1003n, o.args ?? [utf8('swap'), utf8('fixed-input'), u64(minOut)], { ...o, accounts: [pool], assets: [ASSET, 0n] })
const carrier = (note?: Uint8Array) => payTo(sponsor, 0n, { sender: sponsor, fee: 4000n, ...(note ? { note } : {}) })

/** `asset`: the token the site passes (null: none, as for a launch). */
const run = (txns: algosdk.Transaction[], sign: number[], intent?: Intent, opts: Partial<GuardOpts> = {}, asset: bigint | null = ASSET) => {
  const assetId = asset ?? undefined
  algosdk.assignGroupID(txns)
  try {
    checkGroup(txns.map((t) => algosdk.encodeUnsignedTransaction(t)), sign, me, apps, true, assetId, { genesisHash: GH_B64, round: ROUND, ...(intent ? { intent } : {}), ...opts })
    return null
  } catch (e) {
    expect(e).toBeInstanceOf(GroupRefused)
    return (e as Error).message
  }
}

const curveBuy: Intent = { kind: 'curveBuy', factory: 1001n, launchId: 5n, algoIn: 10_000_000n, minOutFloor: 900_000n }
const curveSell: Intent = { kind: 'curveSell', factory: 1001n, launchId: 5n, tokensIn: 1_000n, minOutFloor: 500n }
const poolBuy: Intent = { kind: 'poolBuy', algoIn: 10_000_000n, minOutFloor: 1_000n }
const poolSell: Intent = { kind: 'poolSell', tokensIn: 1_000n, minOutFloor: 4_000_000n }

describe('G1: a short validity window that starts now, and no lease', () => {
  it("passes the API's 20-round window around the round the browser read", () => {
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(), carrier()], [0, 1], curveBuy)).toBeNull()
    // the API's node a few rounds ahead of the public one
    expect(run([payTo(factoryAddr, 10_000_000n, { firstValid: ROUND + 5n, lastValid: ROUND + 25n }), buyCall({ firstValid: ROUND + 5n, lastValid: ROUND + 25n })], [0, 1], curveBuy)).toBeNull()
  })

  it('refuses a window wider than the API builds, or empty', () => {
    expect(run([payTo(factoryAddr, 10_000_000n, { lastValid: 100n + MAX_VALIDITY_ROUNDS + 1n }), buyCall()], [0, 1], curveBuy)).toMatch(/valid for longer/)
    expect(run([payTo(factoryAddr, 10_000_000n, { firstValid: 100n, lastValid: 1_100n }), buyCall({ firstValid: 100n, lastValid: 1_100n })], [0, 1], curveBuy)).toMatch(/valid for longer/)
    expect(run([payTo(factoryAddr, 10_000_000n, { firstValid: 120n, lastValid: 120n }), buyCall()], [0, 1], curveBuy)).toMatch(/valid for longer/)
  })

  it('refuses a group that only becomes valid later, or is already over', () => {
    // held back by a compromised API, to be sent when the price suits it
    expect(run([payTo(factoryAddr, 10_000_000n, { firstValid: ROUND + 6n, lastValid: ROUND + 26n }), buyCall()], [0, 1], curveBuy)).toMatch(/only becomes valid later/)
    expect(run([payTo(factoryAddr, 10_000_000n, { firstValid: 80n, lastValid: 100n }), buyCall()], [0, 1], curveBuy)).toMatch(/already expired/)
    // the sponsor's carrier too: the whole group lands only while every transaction is valid
    const late = payTo(sponsor, 0n, { sender: sponsor, fee: 4000n, firstValid: ROUND + 50n, lastValid: ROUND + 60n })
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(), late], [0, 1], curveBuy)).toMatch(/only becomes valid later/)
  })

  it('refuses a lease', () => {
    expect(run([payTo(factoryAddr, 10_000_000n, { lease: new Uint8Array(32).fill(9) }), buyCall()], [0, 1], curveBuy)).toMatch(/lease/)
  })

  it('without a round (LocalNet) checks only the width and the lease', () => {
    const t = (o: Extra) => payTo(me, 0n, o)
    expect(() => checkValidity([t({ firstValid: 5_000n, lastValid: 5_020n })], undefined)).not.toThrow()
    expect(() => checkValidity([t({ firstValid: 5_000n, lastValid: 5_021n })], undefined)).toThrow(/valid for longer/)
    expect(() => checkValidity([t({ firstValid: 5_000n, lastValid: 5_020n })], 1_000n)).toThrow(/later/)
  })
})

describe('G2: a pool trade has exactly one input, into the swap, right before it', () => {
  it('lets the API shape through, with an opt-in and the fee shares', () => {
    const ref1 = payTo(thief, 10_000n, { note: utf8('qwoop/ref/1') })
    expect(run([optIn(), payTo(pool, 9_950_000n), swap(), payTo(buybackAddr, 40_000n, { note: utf8('qwoop/terminal-fee') }), ref1], [0, 1, 2, 3, 4], poolBuy)).toBeNull()
  })

  it('refuses part of the ALGO sent to another known contract, even when the total is the amount typed', () => {
    expect(run([payTo(pool, 8_950_000n), swap(), payTo(factoryAddr, 1_000_000n), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3], poolBuy)).toMatch(/something other than the pool/)
    expect(run([payTo(pool, 8_950_000n), swap(), payTo(rewardsAddr, 1_000_000n), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3], poolBuy)).toMatch(/something other than the pool/)
    expect(run([payTo(pool, 8_950_000n), swap(), payTo(tinymanAddr, 1_000_000n), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3], poolBuy)).toMatch(/something other than the pool/)
    // a second payment into the pool, after the swap: the pool keeps it as a donation
    expect(run([payTo(pool, 8_950_000n), swap(), payTo(pool, 1_000_000n), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3], poolBuy)).toMatch(/something other than the pool/)
  })

  it('refuses an input that is not right before the swap', () => {
    expect(run([payTo(pool, 9_950_000n), optIn(), swap(), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3], poolBuy)).toMatch(/does not go into the pool right before/)
    expect(run([swap(), payTo(pool, 9_950_000n), payTo(buybackAddr, 50_000n)], [0, 1, 2], poolBuy)).toMatch(/does not go into the pool right before/)
  })

  it('a sell: the tokens typed, into the pool, right before the swap', () => {
    expect(run([tokens(pool, 1_000n), swap(4_100_000n), payTo(buybackAddr, 20_500n)], [0, 1, 2], poolSell)).toBeNull()
    expect(run([tokens(pool, 1_000n), payTo(buybackAddr, 20_500n), swap(4_100_000n)], [0, 1, 2], poolSell)).toMatch(/do not go into the pool right before/)
    expect(run([tokens(pool, 1_000n), swap(4_100_000n), payTo(factoryAddr, 1n)], [0, 1, 2], poolSell)).toMatch(/only the Qwoop fee/)
  })

  it('on Pact, the input goes to the vault right before the pool call', () => {
    const PACT_POOL = 3001n
    const VAULT = 1005n
    const vaultAddr = algosdk.getApplicationAddress(VAULT).toString()
    const withPact: KnownApps = { ...apps, pact: { vault: VAULT, vaultAddress: vaultAddr } }
    const pactSwap = () =>
      algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: PACT_POOL, onComplete: 0, appArgs: [new Uint8Array([0x03, 0x59, 0x42, 0xb0]), u64(1_100n)], foreignAssets: [ASSET], foreignApps: [VAULT], suggestedParams: sp() })
    const runPact = (txns: algosdk.Transaction[], sign: number[]) => {
      algosdk.assignGroupID(txns)
      try {
        checkGroup(txns.map((t) => algosdk.encodeUnsignedTransaction(t)), sign, me, withPact, true, ASSET, { genesisHash: GH_B64, round: ROUND, intent: poolBuy, pactPool: PACT_POOL })
        return null
      } catch (e) {
        return (e as Error).message
      }
    }
    expect(runPact([payTo(vaultAddr, 9_950_000n), pactSwap(), payTo(buybackAddr, 50_000n)], [0, 1, 2])).toBeNull()
    expect(runPact([payTo(vaultAddr, 8_950_000n), pactSwap(), payTo(vaultAddr, 1_000_000n), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3])).toMatch(/something other than the pool/)
    expect(runPact([payTo(vaultAddr, 8_950_000n), pactSwap(), payTo(tinymanAddr, 1_000_000n), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3])).toMatch(/something other than the pool/)
  })
})

/** A public node that serves `box` for any curve box, `status` for /v2/status and a FROG token's parameters. */
function node(o: { box?: Uint8Array; status?: number }) {
  vi.stubGlobal('fetch', async (url: string) => {
    const u = String(url)
    if (o.box && u.includes('/box?name=')) return new Response(JSON.stringify({ name: '', value: btoa(String.fromCharCode(...o.box)) }))
    if (o.status !== undefined && u.endsWith('/v2/status')) return new Response(JSON.stringify({ 'last-round': o.status }))
    if (u.includes(`/v2/assets/${ASSET}`)) return new Response(JSON.stringify({ index: Number(ASSET), params: { 'unit-name': 'FROG', name: 'Frog' } }))
    return new Response('{}', { status: 404 })
  })
}
/** A qwoop-factory/1.1 curve box: the token, settled, its ALGO and token reserves. */
function curveBox(s: { realAlgo: bigint; tokenReserve: bigint }, asset = ASSET): Uint8Array {
  const v = new Uint8Array(171)
  v.set(u64(asset), 0)
  v.set(algosdk.decodeAddress(thief).publicKey, 8)
  v[48] = 0x80
  v.set(u64(s.realAlgo), 49)
  v.set(u64(s.tokenReserve), 57)
  return v
}
const refusal = async (p: Promise<unknown>) => {
  try {
    await p
    return null
  } catch (e) {
    expect(e).toBeInstanceOf(GroupRefused)
    return (e as Error).message
  }
}

describe('G3: a curve trade the curve math refuses is refused, never signed with a floor of 1', () => {
  afterEach(() => vi.unstubAllGlobals())
  const launch = { factoryAppId: '1001', launchId: '5' }

  it('refuses a sell of more than was ever bought, and a buy of a complete curve', async () => {
    node({ box: curveBox({ realAlgo: 0n, tokenReserve: C.DEFAULT_PARAMS.supply }) })
    expect(await refusal(intentFor('sell', { ...launch, tokensIn: '1000' }, ASSET, []))).toMatch(/does not fit the launch/)
    node({ box: curveBox({ realAlgo: 1n, tokenReserve: 0n }) })
    expect(await refusal(intentFor('buy', { ...launch, algoIn: '10000000' }, ASSET, []))).toMatch(/does not fit the launch|could not be priced/)
  })

  it('still prices an honest buy from the curve', async () => {
    node({ box: curveBox({ realAlgo: 0n, tokenReserve: C.DEFAULT_PARAMS.supply }) })
    const i = await intentFor('buy', { ...launch, algoIn: '10000000' }, ASSET, [])
    expect(i.kind).toBe('curveBuy')
    expect(i.kind === 'curveBuy' && i.minOutFloor > 1n).toBe(true)
  })
})

describe('G5: a bootstrapped Tinyman pool with no liquidity reads as empty, not unreadable', () => {
  it('a missing reserve key is 0 once the pair is right', () => {
    const k = (s: string, v: number) => ({ key: btoa(s), value: { uint: v } })
    expect(poolFromLocalState([k('asset_1_id', 7), k('asset_2_id', 0)], ASSET)).toEqual({ reserveAsset: 0n, reserveAlgo: 0n, feeBps: 30n })
    expect(poolFromLocalState([k('asset_1_id', 7), k('asset_2_reserves', 5)], ASSET)).toEqual({ reserveAsset: 0n, reserveAlgo: 5n, feeBps: 30n })
    // the wrong pair is still refused
    expect(() => poolFromLocalState([k('asset_1_id', 8)], ASSET)).toThrow(/not the \(token, ALGO\) pool/)
    expect(() => poolFromLocalState([k('asset_1_id', 7), k('asset_2_id', 31566704)], ASSET)).toThrow(/not the \(token, ALGO\) pool/)
  })
})

describe('G6: opt-ins only where a token comes in, and only to it', () => {
  const claimTokens = () => appCall(1001n, [sel('claimTokens(uint64,address)uint64'), u64(5n), algosdk.decodeAddress(me).publicKey])
  const claimWindow = () => appCall(1001n, [sel('claimWindow(uint64,address)uint64'), u64(5n), algosdk.decodeAddress(me).publicKey])
  const claimFees = () => appCall(1001n, [sel('claimCreatorFees(uint64)uint64'), u64(5n)])
  const deposit = () => appCall(1001n, [sel('deposit(pay,uint64)uint64'), u64(5n)])
  const k = { factory: 1001n, launchId: 5n }

  it('refuses any opt-in on an action that brings no token', () => {
    const add = /add a token to your wallet/
    expect(run([optIn(), payTo(factoryAddr, 10_000_000n), deposit()], [0, 1, 2], { kind: 'deposit', ...k, amount: 10_000_000n })).toMatch(add)
    expect(run([optIn(), payTo(factoryAddr, 10_000_000n), buyCall()], [0, 1, 2], curveBuy)).toMatch(add)
    expect(run([optIn(), sellCall()], [0, 1], curveSell)).toMatch(add)
    expect(run([optIn(), claimWindow()], [0, 1], { kind: 'claimWindow', ...k })).toMatch(add)
    expect(run([optIn(), claimFees()], [0, 1], { kind: 'claimCreatorFees', ...k })).toMatch(add)
    expect(run([optIn(), tokens(pool, 1_000n), swap(4_100_000n), payTo(buybackAddr, 20_500n)], [0, 1, 2, 3], poolSell)).toMatch(add)
  })

  it('a token claim: one opt-in, to the token on screen, which the site must know', () => {
    const i: Intent = { kind: 'claimTokens', ...k }
    expect(run([claimTokens()], [0], i)).toBeNull()
    expect(run([optIn(), claimTokens()], [0, 1], i)).toBeNull()
    expect(run([optIn(), optIn(), claimTokens()], [0, 1, 2], i)).not.toBeNull()
    expect(run([optIn(999n), claimTokens()], [0, 1], i)).not.toBeNull()
    expect(run([optIn(999n), claimTokens()], [0, 1], i, {}, null)).toMatch(/does not know which token/)
    expect(run([claimTokens()], [0], i, {}, null)).toMatch(/does not know which token/)
  })

  it('a pool buy: at most one opt-in, to the token bought', () => {
    expect(run([optIn(), payTo(pool, 9_950_000n), swap(), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3], poolBuy)).toBeNull()
    expect(run([optIn(), optIn(), payTo(pool, 9_950_000n), swap(), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3, 4], poolBuy)).toMatch(/add a token/)
  })
})

describe('G7: notes, slippage, argument counts and fees', () => {
  afterEach(() => vi.unstubAllGlobals())
  const thesis = thesisNote('buy', 'frogs, slowly')

  it('the main call carries exactly the thesis typed, or nothing', () => {
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall({ note: thesis })], [0, 1], { ...curveBuy, note: thesis })).toBeNull()
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall({ note: thesis })], [0, 1], curveBuy)).toMatch(/different note than the one you wrote/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall({ note: thesisNote('buy', 'buy my other coin') })], [0, 1], { ...curveBuy, note: thesis })).toMatch(/different note/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall()], [0, 1], { ...curveBuy, note: thesis })).toMatch(/different note/)
  })

  it('no note anywhere else: the payment, an opt-in, the sponsor carrier', () => {
    expect(run([payTo(factoryAddr, 10_000_000n, { note: thesis }), buyCall()], [0, 1], curveBuy)).toMatch(/note you did not write/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(), carrier(thesis)], [0, 1], curveBuy)).toMatch(/note you did not write/)
    const n = utf8('qwoop/swap')
    expect(run([tokens(me, 0n, ASSET, { note: thesis }), payTo(pool, 9_950_000n), swap(1_100n, { note: n }), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3], { ...poolBuy, note: n })).toMatch(/note you did not write/)
  })

  it("a pool trade: the swap note the API writes, the fee's own note, the shares' own notes", () => {
    const n = utf8('qwoop/terminal')
    const fee = (note: string) => payTo(buybackAddr, 40_000n, { note: utf8(note) })
    // a fresh transaction per group: assignGroupID writes the group id into it
    const ref1 = () => payTo(thief, 10_000n, { note: utf8('qwoop/ref/1') })
    expect(run([payTo(pool, 9_950_000n), swap(1_100n, { note: n }), fee('qwoop/terminal-fee'), ref1()], [0, 1, 2, 3], { ...poolBuy, note: n })).toBeNull()
    expect(run([payTo(pool, 9_950_000n), swap(1_100n, { note: utf8('qwoop/swap') }), fee('qwoop/terminal-fee'), ref1()], [0, 1, 2, 3], { ...poolBuy, note: n })).toMatch(/different note/)
    expect(run([payTo(pool, 9_950_000n), swap(1_100n, { note: n }), fee('qwoop/v1:j{"k":"buy","b":"x"}'), ref1()], [0, 1, 2, 3], { ...poolBuy, note: n })).toMatch(/note you did not write/)
    expect(run([payTo(pool, 9_950_000n, { note: thesis }), swap(1_100n, { note: n }), fee('qwoop/terminal-fee'), ref1()], [0, 1, 2, 3], { ...poolBuy, note: n })).toMatch(/note you did not write/)
  })

  it('intentFor writes the note the API writes', async () => {
    node({ box: curveBox({ realAlgo: 0n, tokenReserve: C.DEFAULT_PARAMS.supply }) })
    const launch = { factoryAppId: '1001', launchId: '5' }
    const buy = await intentFor('buy', { ...launch, algoIn: '10000000', thesis: 'frogs, slowly' }, ASSET, [])
    expect(buy.kind === 'curveBuy' && buy.note).toEqual(thesis)
    const blank = await intentFor('buy', { ...launch, algoIn: '10000000', thesis: '  ' }, ASSET, [])
    expect('note' in blank).toBe(false)
    const dep = await intentFor('deposit', { ...launch, amount: '50000000', thesis: 'early' }, ASSET, [])
    expect(dep.kind === 'deposit' && dep.note).toEqual(thesisNote('window', 'early'))
  })

  it('a slippage that is not a number is refused, never a crash', async () => {
    node({ box: curveBox({ realAlgo: 0n, tokenReserve: C.DEFAULT_PARAMS.supply }) })
    expect(await refusal(intentFor('buy', { factoryAppId: '1001', launchId: '5', algoIn: '10000000', slippageBps: Number.NaN }, ASSET, []))).toMatch(/slippage/)
    expect(await refusal(intentFor('buy', { factoryAppId: '1001', launchId: '5', algoIn: '10000000', slippageBps: Number.POSITIVE_INFINITY }, ASSET, []))).toMatch(/slippage/)
    expect(minOutFloor(1_000_000n, Number.NaN)).toBe(970_000n)
  })

  it('exact argument counts: a Tinyman swap has 3, each factory method its own', () => {
    expect(run([payTo(pool, 9_950_000n), swap(1_100n, { args: [utf8('swap'), utf8('fixed-input'), u64(1_100n), utf8('x')] }), payTo(buybackAddr, 50_000n)], [0, 1, 2], poolBuy)).not.toBeNull()
    const longBuy = appCall(1001n, [sel('buy(pay,uint64,uint64)uint64'), u64(5n), u64(950_000n), u64(1n)])
    expect(run([payTo(factoryAddr, 10_000_000n), longBuy], [0, 1], curveBuy)).toMatch(/not the buy/)
    const longClaim = appCall(1002n, [sel('claim(address,uint64,byte[])uint64'), algosdk.decodeAddress(me).publicKey, u64(1n), new Uint8Array([0, 0]), u64(1n)])
    expect(run([longClaim], [0], { kind: 'claimRewards' }, {}, null)).toMatch(/not the rebate claim/)
  })

  it('a fee cap per action, wide enough for what the API asks (Falcon included)', () => {
    // a curve buy, 2 signed: the API's fee is 1 per transaction + inner + 1, +2 per signed with Falcon
    expect(maxUserFee(curveBuy, 2, 1)).toBe(15_000n)
    expect(run([payTo(factoryAddr, 10_000_000n, { fee: 2_000n }), buyCall({ fee: 7_000n })], [0, 1], curveBuy)).toBeNull()
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall({ fee: 15_001n })], [0, 1], curveBuy)).toMatch(/more than this action costs/)
    // a Terminal buy with every share and an opt-in, signed by a Falcon account: 9 signed, 1 inner
    const falconBuy = 1_000n * (9n + 1n + 1n + 2n * 9n)
    expect(falconBuy).toBeLessThanOrEqual(maxUserFee(poolBuy, 9, 1))
    // two rebate claims each pay out and may need op-ups
    expect(maxUserFee({ kind: 'claimRewards' }, 2, 2)).toBe(1_000n * (6n + 1n + 10n))
    // never above the global cap
    expect(maxUserFee({ kind: 'claimRewards' }, 16, 16)).toBe(MAX_USER_FEE)
  })
})
