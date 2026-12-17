import algosdk from 'algosdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as C from '@qwoop/curve'
import { thesisNote } from '@qwoop/market'
import { decodeCurve, decodeWindowShare, poolFromLocalState, tradeState } from '../lib/chain'
import { GroupRefused, type GuardOpts, type Intent, type KnownApps, MAX_LAUNCH_OVER_BUY, MAX_USER_FEE, checkGroup, minOutFloor, tinymanPool } from '../lib/guard'
import { checkSignIn } from '../lib/signInGuard'
import { intentFor } from '../lib/txGuard'

// the build's team account and factory, read when the modules load (Next.js inlines them at build time)
const TEAM_ADDR = vi.hoisted(() => {
  // a fixed, valid address (the public key 32 x 0x07), written out so it is known before any import
  const a = 'A4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DVZ36IB4'
  process.env.NEXT_PUBLIC_QWOOP_TEAM_ADDRESS = a
  process.env.NEXT_PUBLIC_QWOOP_FACTORY_APP_IDS = '1001'
  return a
})

const GH = new Uint8Array(32).fill(7)
const GH_B64 = btoa(String.fromCharCode(...GH))
const params = (fee = 0n): algosdk.SuggestedParams => ({ fee, flatFee: true, minFee: 1000n, firstValid: 1n, lastValid: 21n, genesisHash: GH, genesisID: 'test' })
const me = algosdk.generateAccount().addr.toString()
const thief = algosdk.generateAccount().addr.toString()
const sponsor = algosdk.generateAccount().addr.toString()
const apps: KnownApps = { factories: [1001n], rewards: 1002n, tinyman: 1003n, buyback: 1004n }
const factoryAddr = algosdk.getApplicationAddress(1001n).toString()
const buybackAddr = algosdk.getApplicationAddress(1004n).toString()
const ASSET = 7n
const pool = tinymanPool(1003n, ASSET)
const enc = (t: algosdk.Transaction) => algosdk.encodeUnsignedTransaction(t)
const u64 = (v: bigint) => algosdk.bigIntToBytes(v, 8)
const sel = (sig: string) => algosdk.ABIMethod.fromSignature(sig).getSelector()

const payTo = (receiver: string, amount: bigint, sender = me, fee = 0n) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender, receiver, amount, suggestedParams: params(fee) })
const appCall = (appIndex: bigint, appArgs: Uint8Array[], sender = me, accounts: string[] = [], foreignAssets: bigint[] = []) =>
  algosdk.makeApplicationCallTxnFromObject({ sender, appIndex, onComplete: algosdk.OnApplicationComplete.NoOpOC, appArgs, accounts, foreignAssets, suggestedParams: params() })
const buyCall = (launchId: bigint, minOut: bigint, sender = me) => appCall(1001n, [sel('buy(pay,uint64,uint64)uint64'), u64(launchId), u64(minOut)], sender)
const sellCall = (launchId: bigint, tokensIn: bigint, minOut: bigint, sender = me) => appCall(1001n, [sel('sell(uint64,uint64,uint64)uint64'), u64(launchId), u64(tokensIn), u64(minOut)], sender)
const swap = (minOut: bigint, sender = me) => appCall(1003n, [new TextEncoder().encode('swap'), new TextEncoder().encode('fixed-input'), u64(minOut)], sender, [pool], [ASSET, 0n])
const carrier = () => payTo(sponsor, 0n, sponsor, 4000n)

const group = (txns: algosdk.Transaction[]) => {
  algosdk.assignGroupID(txns)
  return txns.map(enc)
}
const run = (txns: algosdk.Transaction[], sign: number[], intent?: Intent, opts: Partial<GuardOpts> = {}, grouped = true) => {
  try {
    checkGroup(grouped ? group(txns) : txns.map(enc), sign, me, apps, true, ASSET, { genesisHash: GH_B64, ...(intent ? { intent } : {}), ...opts })
    return null
  } catch (e) {
    expect(e).toBeInstanceOf(GroupRefused)
    return (e as Error).message
  }
}

const curveBuy: Intent = { kind: 'curveBuy', factory: 1001n, launchId: 5n, algoIn: 10_000_000n, minOutFloor: 900_000n }

describe('the whole group', () => {
  it('lets the API shape through: payment, call, sponsor carrier, one group id', () => {
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n), carrier()], [0, 1], curveBuy)).toBeNull()
  })

  it('refuses transactions that are not bound into one group, or bound into another', () => {
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n)], [0, 1], curveBuy, {}, false)).toMatch(/not bound together/)
    const a = [payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n), payTo(thief, 1n, thief)]
    algosdk.assignGroupID(a)
    const shown = [a[0]!, a[1]!].map(enc) // the group id covers a third transaction the browser never saw
    expect(() => checkGroup(shown, [0, 1], me, apps, true, ASSET, { genesisHash: GH_B64, intent: curveBuy })).toThrow(/not bound together/)
    // a lone sell whose group id covers trades around it that the browser never saw
    const sellI: Intent = { kind: 'curveSell', factory: 1001n, launchId: 5n, tokensIn: 1_000n, minOutFloor: 500n }
    const hidden = [payTo(thief, 1n, thief), sellCall(5n, 1_000n, 600n), payTo(thief, 1n, thief)]
    algosdk.assignGroupID(hidden)
    expect(() => checkGroup([enc(hidden[1]!)], [0], me, apps, true, ASSET, { genesisHash: GH_B64, intent: sellI })).toThrow(/not bound together/)
    // a lone transaction with no group id, or with its own, still goes through
    expect(run([sellCall(5n, 1_000n, 600n)], [0], sellI, {}, false)).toBeNull()
    expect(run([sellCall(5n, 1_000n, 600n)], [0], sellI)).toBeNull()
  })

  it('refuses any transaction from another account than the sponsor carrier', () => {
    // the sandwich: the attacker trades before and after the user, inside the same group
    expect(run([buyCall(9n, 0n, thief), payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n), sellCall(9n, 1n, 0n, thief)], [1, 2], curveBuy)).toMatch(/not the fee sponsor/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n), payTo(thief, 5n, sponsor)], [0, 1], curveBuy)).toMatch(/not the fee sponsor/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n), carrier(), carrier()], [0, 1], curveBuy)).toMatch(/more than one fee carrier/)
  })

  it('caps the fee the user pays, and refuses another network', () => {
    expect(run([payTo(factoryAddr, 10_000_000n, me, 50_000_000n), buyCall(5n, 950_000n)], [0, 1], curveBuy)).toMatch(/network fee/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n)], [0, 1], curveBuy, { genesisHash: btoa(String.fromCharCode(...new Uint8Array(32))) })).toMatch(/another Algorand network/)
  })
})

describe('the group does what the button asked', () => {
  it('a curve buy: the amount typed (plus at most the box deposit), the launch on screen, a real minimum', () => {
    expect(run([payTo(factoryAddr, 10_021_700n), buyCall(5n, 950_000n)], [0, 1], curveBuy)).toBeNull()
    expect(run([payTo(factoryAddr, 500_000_000n), buyCall(5n, 950_000n)], [0, 1], curveBuy)).toMatch(/not the 10 you typed/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(6n, 950_000n)], [0, 1], curveBuy)).toMatch(/another launch/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 0n)], [0, 1], curveBuy)).toMatch(/far below the price/)
    expect(run([payTo(factoryAddr, 10_000_000n), sellCall(5n, 1n, 950_000n)], [0, 1], curveBuy)).toMatch(/not the buy/)
  })

  it('a curve sell: the tokens typed, a real minimum, no payment', () => {
    const i: Intent = { kind: 'curveSell', factory: 1001n, launchId: 5n, tokensIn: 1_000n, minOutFloor: 500n }
    expect(run([sellCall(5n, 1_000n, 600n)], [0], i)).toBeNull()
    expect(run([sellCall(5n, 999_999n, 600n)], [0], i)).toMatch(/different amount/)
    expect(run([sellCall(5n, 1_000n, 0n)], [0], i)).toMatch(/far below/)
    expect(run([payTo(factoryAddr, 1n), sellCall(5n, 1_000n, 600n)], [0, 1], i)).toMatch(/should not pay/)
  })

  it('a pool buy: exactly the ALGO typed, one swap, a real minimum', () => {
    const i: Intent = { kind: 'poolBuy', algoIn: 10_000_000n, minOutFloor: 1_000n }
    expect(run([payTo(pool, 9_950_000n), swap(1_100n), payTo(buybackAddr, 50_000n)], [0, 1, 2], i)).toBeNull()
    expect(run([payTo(pool, 999_950_000n), swap(1_100n), payTo(buybackAddr, 50_000n)], [0, 1, 2], i)).toMatch(/not the 10 you typed/)
    expect(run([payTo(pool, 9_950_000n), swap(0n), payTo(buybackAddr, 50_000n)], [0, 1, 2], i)).toMatch(/far below/)
    expect(run([payTo(pool, 4_950_000n), swap(1_100n), swap(1_100n), payTo(pool, 4_950_000n), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3, 4], i)).toMatch(/exactly one swap/)
    // with a referral share the ALGO typed is still the whole of it: pool + fee + share
    const ref1 = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: thief, amount: 10_000n, note: new TextEncoder().encode('qwoop/ref/1'), suggestedParams: params() })
    expect(run([payTo(pool, 9_950_000n), swap(1_100n), payTo(buybackAddr, 40_000n), ref1], [0, 1, 2, 3], i)).toBeNull()
    // the 1% cap is 1% of everything the buy takes: a 1% fee (the API's maximum) goes through, more does not
    expect(run([payTo(pool, 9_900_000n), swap(1_100n), payTo(buybackAddr, 100_000n)], [0, 1, 2], i)).toBeNull()
    expect(run([payTo(pool, 9_899_000n), swap(1_100n), payTo(buybackAddr, 101_000n)], [0, 1, 2], i)).toMatch(/above 1%/)
    // with the call author's share too: pool + fee + share is still the ALGO typed
    const callPay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: thief, amount: 15_000n, note: new TextEncoder().encode('qwoop/call/3f2a8c1e-5b7d-4e9f-a1c2-6d8e0f1a2b3c'), suggestedParams: params() })
    expect(run([payTo(pool, 9_900_000n), swap(1_100n), payTo(buybackAddr, 85_000n), callPay], [0, 1, 2, 3], i)).toBeNull()
  })

  it('a pool sell: exactly the tokens typed, only the Qwoop fee paid', () => {
    const i: Intent = { kind: 'poolSell', tokensIn: 1_000n, minOutFloor: 4_000_000n }
    const tokens = (amount: bigint) => algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver: pool, assetIndex: ASSET, amount, suggestedParams: params() })
    expect(run([tokens(1_000n), swap(4_100_000n), payTo(buybackAddr, 20_500n)], [0, 1, 2], i)).toBeNull()
    expect(run([tokens(5_000n), swap(4_100_000n), payTo(buybackAddr, 20_500n)], [0, 1, 2], i)).toMatch(/different amount of tokens/)
    expect(run([tokens(1_000n), swap(1n), payTo(buybackAddr, 0n)], [0, 1, 2], i)).toMatch(/far below/)
    // the referral shares, out of that fee, are the only other payments a sell may hold
    const ref = (level: number, amount: bigint) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: thief, amount, note: new TextEncoder().encode(`qwoop/ref/${level}`), suggestedParams: params() })
    expect(run([tokens(1_000n), swap(4_100_000n), payTo(buybackAddr, 16_400n), ref(1, 4_100n)], [0, 1, 2, 3], i)).toBeNull()
    expect(run([tokens(1_000n), swap(4_100_000n), payTo(buybackAddr, 20_500n), payTo(thief, 1n)], [0, 1, 2, 3], i)).not.toBeNull()
    // and the call author's share, out of the same fee
    const callPay = (amount: bigint) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: thief, amount, note: new TextEncoder().encode('qwoop/call/3f2a8c1e-5b7d-4e9f-a1c2-6d8e0f1a2b3c'), suggestedParams: params() })
    expect(run([tokens(1_000n), swap(4_100_000n), payTo(buybackAddr, 34_850n), callPay(6_150n)], [0, 1, 2, 3], i)).toBeNull()
    expect(run([tokens(1_000n), swap(4_100_000n), payTo(buybackAddr, 30_000n), callPay(11_000n)], [0, 1, 2, 3], i)).toMatch(/above its share/)
  })

  describe('a Pact trade (a token with no Tinyman pool)', () => {
    const PACT_POOL = 3001n
    const VAULT = 1005n
    const vaultAddr = algosdk.getApplicationAddress(VAULT).toString()
    const withPact: KnownApps = { ...apps, pact: { vault: VAULT, vaultAddress: vaultAddr } }
    const box = (id: bigint) => ({ appIndex: VAULT, name: u64(id) })
    const pactSwap = (minOut: bigint, o: { app?: bigint; assets?: bigint[]; apps?: bigint[]; args?: Uint8Array[] } = {}) =>
      algosdk.makeApplicationCallTxnFromObject({
        sender: me, appIndex: o.app ?? PACT_POOL, onComplete: algosdk.OnApplicationComplete.NoOpOC,
        appArgs: o.args ?? [new Uint8Array([0x03, 0x59, 0x42, 0xb0]), u64(minOut)],
        foreignAssets: o.assets ?? [ASSET], foreignApps: o.apps ?? [VAULT], boxes: [box(0n), box(ASSET)], suggestedParams: params(),
      })
    const runPact = (txns: algosdk.Transaction[], sign: number[], intent: Intent, pactPool: bigint | null = PACT_POOL) => {
      try {
        checkGroup(group(txns), sign, me, withPact, true, ASSET, { genesisHash: GH_B64, intent, ...(pactPool !== null ? { pactPool } : {}) })
        return null
      } catch (e) {
        expect(e).toBeInstanceOf(GroupRefused)
        return (e as Error).message
      }
    }
    const buy: Intent = { kind: 'poolBuy', algoIn: 10_000_000n, minOutFloor: 1_000n }
    const sell: Intent = { kind: 'poolSell', tokensIn: 1_000n, minOutFloor: 4_000_000n }
    const tokens = (to: string, amount = 1_000n) => algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver: to, assetIndex: ASSET, amount, suggestedParams: params() })

    it('lets the API shape through: deposit to the vault, the pool call, the Qwoop fee', () => {
      expect(runPact([payTo(vaultAddr, 9_950_000n), pactSwap(1_100n), payTo(buybackAddr, 50_000n), carrier()], [0, 1, 2], buy)).toBeNull()
      expect(runPact([tokens(vaultAddr), pactSwap(4_100_000n), payTo(buybackAddr, 20_500n)], [0, 1, 2], sell)).toBeNull()
    })
    it('refuses a pool the browser did not check', () => {
      expect(runPact([payTo(vaultAddr, 9_950_000n), pactSwap(1_100n), payTo(buybackAddr, 50_000n)], [0, 1, 2], buy, null)).toMatch(/not a Qwoop or Tinyman contract/)
      expect(runPact([payTo(vaultAddr, 9_950_000n), pactSwap(1_100n, { app: 3002n }), payTo(buybackAddr, 50_000n)], [0, 1, 2], buy)).not.toBeNull()
    })
    it('refuses a deposit anywhere but the vault, another token, another app', () => {
      expect(runPact([payTo(thief, 9_950_000n), pactSwap(1_100n), payTo(buybackAddr, 50_000n)], [0, 1, 2], buy)).toMatch(/not a Qwoop or Tinyman contract/)
      expect(runPact([tokens(thief), pactSwap(4_100_000n), payTo(buybackAddr, 20_500n)], [0, 1, 2], sell)).toMatch(/not a Qwoop or Tinyman contract/)
      expect(runPact([payTo(vaultAddr, 9_950_000n), pactSwap(1_100n, { assets: [ASSET, 99n] }), payTo(buybackAddr, 50_000n)], [0, 1, 2], buy)).toMatch(/different token/)
      expect(runPact([payTo(vaultAddr, 9_950_000n), pactSwap(1_100n, { apps: [VAULT, 1001n] }), payTo(buybackAddr, 50_000n)], [0, 1, 2], buy)).toMatch(/vault/)
    })
    it('holds the minimum, the amount and the 1% fee cap', () => {
      expect(runPact([payTo(vaultAddr, 9_950_000n), pactSwap(0n), payTo(buybackAddr, 50_000n)], [0, 1, 2], buy)).toMatch(/far below/)
      expect(runPact([payTo(vaultAddr, 19_950_000n), pactSwap(1_100n), payTo(buybackAddr, 50_000n)], [0, 1, 2], buy)).toMatch(/not the 10 you typed/)
      expect(runPact([payTo(vaultAddr, 9_899_000n), pactSwap(1_100n), payTo(buybackAddr, 101_000n)], [0, 1, 2], buy)).toMatch(/above 1%/)
      expect(runPact([payTo(vaultAddr, 9_950_000n), pactSwap(1_100n, { args: [new Uint8Array([1, 2, 3, 4]), u64(1_100n)] }), payTo(buybackAddr, 50_000n)], [0, 1, 2], buy)).not.toBeNull()
      expect(runPact([payTo(vaultAddr, 4_950_000n), pactSwap(1_100n), swap(1_100n), payTo(pool, 5_000_000n)], [0, 1, 2, 3], buy)).toMatch(/exactly one swap/)
    })
  })

  it('claims go only to the account itself and pay nothing', () => {
    const claim = (who: string) => appCall(1001n, [sel('claimTokens(uint64,address)uint64'), u64(5n), algosdk.decodeAddress(who).publicKey])
    const i: Intent = { kind: 'claimTokens', factory: 1001n, launchId: 5n }
    expect(run([claim(me)], [0], i)).toBeNull()
    expect(run([claim(thief)], [0], i)).toMatch(/another account/)
    const rewards = (who: string) => appCall(1002n, [sel('claim(address,uint64,byte[])uint64'), algosdk.decodeAddress(who).publicKey, u64(1n), new Uint8Array([0, 0])])
    expect(run([rewards(me)], [0], { kind: 'claimRewards' })).toBeNull()
    expect(run([rewards(thief)], [0], { kind: 'claimRewards' })).toMatch(/pays another account/)
  })

  // launch(pay, name, unitName, url, metadataHash, creatorBuy): the last argument is the creator's first buy;
  // the arguments are encoded the way the API's client encodes them (the method's own ABI types)
  const LAUNCH = algosdk.ABIMethod.fromSignature('launch(pay,string,string,string,byte[32],uint64)uint64')
  const META = { name: 'A', unitName: 'A', url: 'A', metadataHash: new Uint8Array(32) }
  type Meta = { name: string; unitName: string; url: string; metadataHash: Uint8Array }
  const launch = (buy: bigint, fee = 0n, m: Meta = META, note?: Uint8Array) =>
    algosdk.makeApplicationCallTxnFromObject({
      sender: me,
      appIndex: 1001n,
      onComplete: algosdk.OnApplicationComplete.NoOpOC,
      appArgs: [LAUNCH.getSelector(), ...[m.name, m.unitName, m.url, m.metadataHash, buy].map((v, i) => (LAUNCH.args[i + 1]!.type as algosdk.ABIType).encode(v))],
      suggestedParams: params(fee),
      ...(note ? { note } : {}),
    })
  // the factory's launchCost(0): the 10 ALGO fee, the ASA's 0.1 ALGO and the curve box's 0.0745 ALGO (no holder box)
  const BASE = 10_174_500n
  const CAP = C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)

  it('a launch costs at most the fee and the deposits above the first buy', () => {
    const i: Intent = { kind: 'launch', creatorBuy: 0n, ...META }
    expect(run([payTo(factoryAddr, BASE), launch(0n)], [0, 1], i)).toBeNull()
    expect(run([payTo(factoryAddr, 10_200_000n), launch(0n)], [0, 1], i)).toBeNull()
    expect(run([payTo(factoryAddr, 300_000_000n), launch(0n)], [0, 1], i)).toMatch(/more than the fee/)
    expect(run([payTo(factoryAddr, BASE), launch(5n)], [0, 1], i)).toMatch(/different first buy/)
    // no first buy typed, but the API built one
    expect(run([payTo(factoryAddr, BASE + CAP), launch(CAP)], [0, 1], i)).toMatch(/different first buy/)
  })

  it('a launch with a first buy pays the buy on top, and passes with the op-up fee it needs', () => {
    const i: Intent = { kind: 'launch', creatorBuy: CAP, ...META }
    // sponsored: the carrier pays; the user's own fee is 0
    expect(run([payTo(factoryAddr, BASE + CAP), launch(CAP), carrier()], [0, 1], i)).toBeNull()
    // the user pays: 3 minimum fees on the call (itself, the ASA creation, one op-up for the buy's quote)
    expect(run([payTo(factoryAddr, BASE + CAP), launch(CAP, 3_000n)], [0, 1], i)).toBeNull()
    // and with a Falcon account, 2 more per transaction it signs
    expect(run([payTo(factoryAddr, BASE + CAP, me, 2_000n), launch(CAP, 5_000n)], [0, 1], i)).toBeNull()
    // the smallest first buy works the same way
    expect(run([payTo(factoryAddr, BASE + C.MIN_WINDOW_DEPOSIT), launch(C.MIN_WINDOW_DEPOSIT, 3_000n)], [0, 1], { kind: 'launch', creatorBuy: C.MIN_WINDOW_DEPOSIT, ...META })).toBeNull()
    // the API cannot swap in another first buy, or take more than the buy plus the fee and the deposits
    expect(run([payTo(factoryAddr, BASE + CAP), launch(CAP - 1n)], [0, 1], i)).toMatch(/different first buy/)
    expect(run([payTo(factoryAddr, CAP + MAX_LAUNCH_OVER_BUY + 1n), launch(CAP)], [0, 1], i)).toMatch(/more than the fee/)
    // nor hide a fortune in the network fee
    expect(run([payTo(factoryAddr, BASE + CAP), launch(CAP, MAX_USER_FEE + 1n)], [0, 1], i)).toMatch(/network fee/)
  })

  // the body exactly as the launch form sends it (components/LaunchForm.tsx), and the group the API builds from it
  const IMAGE = 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
  const hashOf = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
  const formBody = async (o: { name?: string; thesis?: string; creatorBuy?: bigint } = {}) => ({
    name: o.name ?? 'Slow Neon Frog',
    unitName: 'FROG',
    url: IMAGE,
    metadataHash: btoa(String.fromCharCode(...(await hashOf(IMAGE)))),
    creatorBuy: (o.creatorBuy ?? 0n).toString(),
    falcon: false,
    ...(o.thesis ? { thesis: o.thesis } : {}),
  })
  const built = async (m: Partial<Meta> = {}, note?: Uint8Array, extra: algosdk.Transaction[] = []) => {
    const meta: Meta = { name: 'Slow Neon Frog', unitName: 'FROG', url: IMAGE, metadataHash: await hashOf(IMAGE), ...m }
    return [...extra, payTo(factoryAddr, BASE), launch(0n, 0n, meta, note), carrier()]
  }
  // a launch and a rebate claim name no token: the site passes no asset id for them
  const runNoAsset = (txns: algosdk.Transaction[], sign: number[], intent: Intent) => {
    try {
      checkGroup(group(txns), sign, me, apps, true, undefined, { genesisHash: GH_B64, intent })
      return null
    } catch (e) {
      expect(e).toBeInstanceOf(GroupRefused)
      return (e as Error).message
    }
  }
  const runBuilt = async (body: Record<string, unknown>, txns: algosdk.Transaction[], sign: number[]) => runNoAsset(txns, sign, await intentFor('launch', body, undefined, []))

  it("a launch names exactly the token the form sent: name, ticker, image link, image hash and About", async () => {
    // the honest launch, also with spaces around the name (the API trims it, so does the check)
    expect(await runBuilt(await formBody(), await built(), [0, 1])).toBeNull()
    expect(await runBuilt(await formBody({ name: '  Slow Neon Frog ' }), await built(), [0, 1])).toBeNull()
    const about = 'Frogs, slowly.'
    expect(await runBuilt(await formBody({ thesis: about }), await built({}, thesisNote('launch', about)), [0, 1])).toBeNull()
    // a hijacked API swaps something the ASA keeps forever
    expect(await runBuilt(await formBody(), await built({ unitName: 'QW00P' }), [0, 1])).toMatch(/different ticker/)
    expect(await runBuilt(await formBody(), await built({ name: 'Slow Neon Fr0g' }), [0, 1])).toMatch(/different name/)
    expect(await runBuilt(await formBody(), await built({ url: 'https://evil.example/x.png' }), [0, 1])).toMatch(/different image link/)
    expect(await runBuilt(await formBody(), await built({ metadataHash: new Uint8Array(32).fill(1) }), [0, 1])).toMatch(/different image hash/)
    // or the note
    expect(await runBuilt(await formBody({ thesis: about }), await built({}, thesisNote('launch', 'buy my other coin')), [0, 1])).toMatch(/different note/)
    expect(await runBuilt(await formBody(), await built({}, new TextEncoder().encode('qwoop/v1:j{"k":"launch","b":"x"}')), [0, 1])).toMatch(/different note/)
  })

  it('a launch and a rebate claim refuse an opt-in to any token', async () => {
    const optIn = (asset: bigint) => algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver: me, assetIndex: asset, amount: 0n, suggestedParams: params() })
    expect(await runBuilt(await formBody(), await built({}, undefined, [optIn(999n)]), [0, 1, 2])).toMatch(/add a token to your wallet/)
    const rewards = () => appCall(1002n, [sel('claim(address,uint64,byte[])uint64'), algosdk.decodeAddress(me).publicKey, u64(1n), new Uint8Array([0, 0])])
    expect(runNoAsset([optIn(999n), rewards()], [0, 1], { kind: 'claimRewards' })).toMatch(/add a token to your wallet/)
    expect(runNoAsset([rewards()], [0], { kind: 'claimRewards' })).toBeNull()
  })
})

describe('a rebate claim over both rewards apps (each factory pays its own)', () => {
  const both: KnownApps = { ...apps, rewardsV2: 1005n }
  const claimArgs = (to: string) => [sel('claim(address,uint64,byte[])uint64'), algosdk.decodeAddress(to).publicKey, u64(1n), new Uint8Array([0, 0])]
  const claim = (app: bigint, to = me) => appCall(app, claimArgs(to))
  const runWith = (known: KnownApps, txns: algosdk.Transaction[], sign: number[]) => {
    try {
      checkGroup(group(txns), sign, me, known, true, undefined, { genesisHash: GH_B64, intent: { kind: 'claimRewards' } })
      return null
    } catch (e) {
      expect(e).toBeInstanceOf(GroupRefused)
      return (e as Error).message
    }
  }

  it('lets one claim per app through, with or without the sponsor carrier', () => {
    expect(runWith(both, [claim(1002n), claim(1005n)], [0, 1])).toBeNull()
    expect(runWith(both, [claim(1002n), claim(1005n), carrier()], [0, 1])).toBeNull()
    expect(runWith(both, [claim(1005n)], [0])).toBeNull()
  })

  it('refuses the second app when the build does not know it', () => {
    expect(runWith(apps, [claim(1002n), claim(1005n)], [0, 1])).not.toBeNull()
  })

  it('refuses two claims from the same app, a claim that pays another account, or anything next to the claims', () => {
    expect(runWith(both, [claim(1002n), claim(1002n)], [0, 1])).toMatch(/same app/)
    expect(runWith(both, [claim(1002n), claim(1005n, thief)], [0, 1])).toMatch(/pays another account/)
    expect(runWith(both, [claim(1002n), claim(1005n), payTo(thief, 1n)], [0, 1, 2])).not.toBeNull()
    expect(runWith(both, [claim(1002n), claim(1005n), payTo(algosdk.getApplicationAddress(1005n).toString(), 1n)], [0, 1, 2])).toMatch(/should not pay anything/)
    expect(runWith(both, [claim(1002n), buyCall(5n, 1n)], [0, 1])).toMatch(/not the rebate claim/)
    expect(runWith(both, [claim(1002n), swap(1n)], [0, 1])).not.toBeNull()
    expect(runWith(both, [claim(1002n), appCall(1005n, [sel('flush()uint64')])], [0, 1])).toMatch(/not the rebate claim/)
  })
})

describe('a Window deposit is checked on chain', () => {
  const OTHER = algosdk.generateAccount().addr.toString()
  // the curve box (CurveData: asset at 0, creator at 8) and the ASA's parameters, as a public node serves them
  const box = (asset: bigint, creator: string) => {
    const v = new Uint8Array(171)
    v.set(u64(asset), 0)
    v.set(algosdk.decodeAddress(creator).publicKey, 8)
    return btoa(String.fromCharCode(...v))
  }
  const node = (asset: bigint, creator: string, unitName: string, name: string) =>
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/box?name=')) return new Response(JSON.stringify({ name: '', value: box(asset, creator) }))
      if (url.includes(`/v2/assets/${asset}`)) return new Response(JSON.stringify({ index: Number(asset), params: { 'unit-name': unitName, name } }))
      return new Response('{}', { status: 404 })
    })
  afterEach(() => vi.unstubAllGlobals())
  const body = { factoryAppId: '1001', launchId: '5', amount: '50000000' }
  const refused = async (asset: bigint) => {
    try {
      await intentFor('deposit', body, asset, [])
      return null
    } catch (e) {
      expect(e).toBeInstanceOf(GroupRefused)
      return (e as Error).message
    }
  }

  it('refuses a deposit into a launch of another token than the page shows', async () => {
    node(ASSET, OTHER, 'FROG', 'Frog')
    expect(await refused(ASSET + 1n)).toMatch(/another token than the one on screen/)
    expect(await refused(ASSET)).toBeNull()
  })

  it('takes deposits into a QWOOP only when the team launched it, until the $QWOOP id is set', async () => {
    node(ASSET, OTHER, 'QWOOP', 'Qwoop')
    expect(await refused(ASSET)).toMatch(/not the official \$QWOOP/)
    node(ASSET, OTHER, 'QW00P', 'Frog')
    expect(await refused(ASSET)).toMatch(/not the official \$QWOOP/)
    node(ASSET, TEAM_ADDR, 'QWOOP', 'Qwoop')
    expect(await refused(ASSET)).toBeNull()
    expect(await intentFor('deposit', body, ASSET, [])).toEqual({ kind: 'deposit', factory: 1001n, launchId: 5n, amount: 50_000_000n })
  })
})

describe('the numbers the browser reads from the chain', () => {
  it('the floor keeps the slippage plus a 3% margin, and never goes to 0', () => {
    expect(minOutFloor(1_000_000n, 100)).toBe(960_000n)
    expect(minOutFloor(1_000_000n, 200)).toBe(950_000n)
    expect(minOutFloor(0n, 100)).toBe(1n)
  })

  it('prices a closed, unsettled Window as the curve after its deposits settle, so the floor is never 1', () => {
    const fresh = { realAlgo: 0n, tokenReserve: C.DEFAULT_PARAMS.supply }
    const base = { layout: '1.1' as const, asset: ASSET, creator: me, settled: false, windowTokens: 0n, settledAt: null, windowReleased: null, ...fresh, completed: false, graduated: false }
    // no deposits: settling changes nothing
    expect(tradeState({ ...base, windowDeposits: 0n })).toEqual(fresh)
    // 5,000 ALGO deposited: the first trade meets the curve after that buy
    const deposits = 5_000_000_000n
    const after = C.settleWindow(C.DEFAULT_PARAMS, C.DEFAULT_FEES, fresh, deposits).next
    expect(tradeState({ ...base, windowDeposits: deposits })).toEqual(after)
    const buy = C.quoteBuy(C.DEFAULT_PARAMS, C.DEFAULT_FEES, tradeState({ ...base, windowDeposits: deposits }), 1_000_000_000n).tokensOut
    expect(buy).toBeLessThan(C.quoteBuy(C.DEFAULT_PARAMS, C.DEFAULT_FEES, fresh, 1_000_000_000n).tokensOut)
    expect(minOutFloor(buy, 100)).toBeGreaterThan(1n)
    // a settled curve is read as it is
    expect(tradeState({ ...base, settled: true, realAlgo: 123n, tokenReserve: 456n, windowDeposits: deposits })).toEqual({ realAlgo: 123n, tokenReserve: 456n })
  })

  it("settles the Window on the curve the creator's first buy left, never on the fresh curve", () => {
    const P = C.DEFAULT_PARAMS
    const F = C.DEFAULT_FEES
    const first = C.quoteCreatorBuy(P, F, C.windowWalletCap(P, F))
    const left = first.next
    const base = { layout: '1.1' as const, asset: ASSET, creator: me, settled: false, windowTokens: 0n, settledAt: null, windowReleased: null, ...left, completed: false, graduated: false }
    // no deposits: the curve is where the first buy left it
    expect(tradeState({ ...base, windowDeposits: 0n })).toEqual(left)
    const deposits = 5_000_000_000n
    const settle = C.settleWindow(P, F, left, deposits)
    expect(tradeState({ ...base, windowDeposits: deposits })).toEqual(settle.next)
    // the Window pays more per token than the creator did, and less than if it had settled on the fresh curve
    expect(settle.algoSpent * first.tokensOut).toBeGreaterThan(first.algoSpent * settle.tokensOut)
    expect(settle.tokensOut).toBeLessThan(C.settleWindow(P, F, C.initialState(P), deposits).tokensOut)
    // the creator never gets more than 2% of the supply
    expect(first.tokensOut * 10_000n).toBeLessThanOrEqual(P.supply * C.WINDOW_WALLET_SHARE_BPS)
    expect(() => C.quoteCreatorBuy(P, F, C.windowWalletCap(P, F) + 1n)).toThrow(C.CurveError)
    expect(() => C.quoteCreatorBuy(P, F, C.MIN_WINDOW_DEPOSIT - 1n)).toThrow(C.CurveError)
  })

  it('decodes a curve box and a Tinyman pool state', () => {
    const v = new Uint8Array(171)
    v.set(u64(ASSET), 0)
    v[48] = 0x80
    v.set(u64(123n), 49)
    v.set(u64(456n), 57)
    v[170] = 0x80
    v.set(u64(9n), 97)
    const v1 = { layout: '1.1', asset: ASSET, creator: algosdk.encodeAddress(new Uint8Array(32)), settled: true, realAlgo: 123n, tokenReserve: 456n, windowDeposits: 0n, windowTokens: 9n, completed: false, graduated: true, settledAt: null, windowReleased: null }
    expect(decodeCurve(v)).toEqual(v1)
    expect(decodeCurve(v, '1.1')).toEqual(v1)
    expect(() => decodeCurve(new Uint8Array(170))).toThrow()
    // qwoop-factory/2: the same 171 bytes, then settledAt and windowReleased
    const w = new Uint8Array(187)
    w.set(v, 0)
    w.set(u64(1_800_000_000n), 171)
    w.set(u64(77n), 179)
    expect(decodeCurve(w)).toEqual({ ...v1, layout: '2', settledAt: 1_800_000_000n, windowReleased: 77n })
    // a known version must have its own size: a 1.1 box is never read as a v2 one, nor the reverse
    expect(() => decodeCurve(v, '2')).toThrow(/expected 187/)
    expect(() => decodeCurve(w, '1.1')).toThrow(/expected 171/)
    // the share box of qwoop-factory/2: deposit, released, opened
    const s = new Uint8Array(17)
    s.set(u64(5_000_000n), 0)
    s.set(u64(10n), 8)
    s[16] = 0x80
    expect(decodeWindowShare(s)).toEqual({ deposit: 5_000_000n, released: 10n, opened: true })
    expect(() => decodeWindowShare(new Uint8Array(8))).toThrow()
    const k = (s: string) => btoa(s)
    const kv = [
      { key: k('asset_1_id'), value: { uint: 7 } },
      { key: k('asset_2_id'), value: { uint: 0 } },
      { key: k('asset_1_reserves'), value: { uint: 1000 } },
      { key: k('asset_2_reserves'), value: { uint: 2000 } },
      { key: k('total_fee_share'), value: { uint: 30 } },
    ]
    expect(poolFromLocalState(kv, ASSET)).toEqual({ reserveAsset: 1000n, reserveAlgo: 2000n, feeBps: 30n })
    expect(() => poolFromLocalState(kv, 8n)).toThrow()
  })
})

describe('the sign-in request', () => {
  const NONCE = 'abcdefghijklmnopqrstuvwx'
  const note = (nonce: string, who = me, domain = 'qwoop.fun') => new TextEncoder().encode(`${domain} sign-in\naddress: ${who}\nnonce: ${nonce}\nThis transaction pays nothing and is never sent.`)
  const signIn = (o: Partial<{ receiver: string; amount: bigint; fee: bigint; close: string; rekey: string; nonce: string; note: Uint8Array; lease: Uint8Array }> = {}) =>
    enc(
      algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: me,
        receiver: o.receiver ?? me,
        amount: o.amount ?? 0n,
        note: o.note ?? note(o.nonce ?? NONCE),
        suggestedParams: { ...params(o.fee ?? 0n), genesisHash: algosdk.base64ToBytes('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=') },
        ...(o.close ? { closeRemainderTo: o.close } : {}),
        ...(o.rekey ? { rekeyTo: o.rekey } : {}),
        ...(o.lease ? { lease: o.lease } : {}),
      }),
    )
  const check = (blob: Uint8Array, network = 'testnet', nonce = NONCE, domain = 'qwoop.fun') => () => checkSignIn(blob, me, nonce, network, domain)
  it('passes the honest request and refuses a payment, a close-out, a rekey or a fee hidden in it', () => {
    expect(check(signIn())).not.toThrow()
    expect(check(signIn({ receiver: thief, amount: 5_000_000n }))).toThrow(/refused/)
    expect(check(signIn({ close: thief }))).toThrow(/refused/)
    expect(check(signIn({ rekey: thief }))).toThrow(/refused/)
    expect(check(signIn({ fee: 1000n }))).toThrow(/refused/)
    expect(check(signIn({ nonce: 'other' }))).toThrow(/unexpected note/)
    expect(check(signIn(), 'mainnet')).toThrow(/another Algorand network/)
  })

  // Neon 17 Dec #6: the whole note, byte for byte, for this site's domain; no lease
  it("refuses another site's sign-in, or any text around the expected lines", () => {
    // a sign-in for another domain, with this account and nonce
    expect(check(signIn({ note: note(NONCE, me, 'evil.example') }))).toThrow(/unexpected note/)
    // any statement before the expected lines
    const prefixed = new TextEncoder().encode(`I owe evil.example 1000 ALGO\nqwoop.fun sign-in\naddress: ${me}\nnonce: ${NONCE}\nThis transaction pays nothing and is never sent.`)
    expect(check(signIn({ note: prefixed }))).toThrow(/unexpected note/)
    // a BOM, which a text decode drops
    const bom = Uint8Array.from([0xef, 0xbb, 0xbf, ...note(NONCE)])
    expect(check(signIn({ note: bom }))).toThrow(/unexpected note/)
    // the page on www signs in to the bare domain; any other page refuses the API's domain
    expect(check(signIn(), 'testnet', NONCE, 'qwoop.fun')).not.toThrow()
    expect(check(signIn(), 'testnet', NONCE, 'qwoop-web.vercel.app')).toThrow(/unexpected note/)
    expect(check(signIn(), 'testnet', NONCE, '')).toThrow(/unexpected note/)
  })

  it("refuses a nonce that is not in the API's format, and a lease", () => {
    const odd = `${NONCE}\nmore`
    expect(check(signIn({ note: note(odd) }), 'testnet', odd)).toThrow(/unexpected note/)
    expect(check(signIn({ lease: new Uint8Array(32).fill(1) }))).toThrow(/refused/)
  })
})
