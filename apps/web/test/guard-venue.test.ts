import { PACT_MAINNET } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeExact } from '../lib/exactTxn'
import { type KnownApps, checkGroup, tinymanPool } from '../lib/guard'
import { checkLockerGroup } from '../lib/lockerGuard'
import { checkSignIn } from '../lib/signInGuard'
import { MAX_PRICE_IMPACT_BPS, MIN_POOL_ALGO_MICRO, impactBps, pactQuote, tinymanQuote, venueProblem } from '../lib/txGuard'

// mainnet ids (contracts/deploy/deployments/mainnet.json), so the Pact rules apply as on the live site
const FACTORY = 3802288143n
const TINYMAN = 1002541853n
const ASSET = 31566704n
const GH_B64 = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='
const GH = Uint8Array.from(atob(GH_B64), (c) => c.charCodeAt(0))
const me = algosdk.generateAccount().addr.toString()
const sponsor = algosdk.generateAccount().addr.toString()
const sp = (fee: bigint) => ({ fee, flatFee: true, minFee: 1000n, firstValid: 1n, lastValid: 21n, genesisHash: GH, genesisID: 'mainnet-v1.0' })

describe('venueProblem: the Terminal pool must be deep, not moved too far, and as good as the other venue', () => {
  const deep = { reserveAlgo: 10_000_000_000n, reserveAsset: 10_000_000_000n, feeBps: 30n }
  it('refuses a pool under the ALGO floor', () => {
    const q = tinymanQuote({ ...deep, reserveAlgo: MIN_POOL_ALGO_MICRO - 1n }, true, 1_000_000n)
    expect(venueProblem(q, null)).toMatch(/less than 50 ALGO/)
  })
  it('refuses a trade that moves the price past the cap', () => {
    // 20 000 ALGO into 10 000: two thirds of the price
    const q = tinymanQuote(deep, true, 20_000_000_000n)
    expect(q.impactBps).toBeGreaterThan(MAX_PRICE_IMPACT_BPS)
    expect(venueProblem(q, null)).toMatch(/move the pool's price/)
  })
  it('lets a large honest trade on a small pool through (100 ALGO into 300)', () => {
    const q = tinymanQuote({ reserveAlgo: 300_000_000n, reserveAsset: 300_000_000n, feeBps: 30n }, true, 100_000_000n)
    expect(venueProblem(q, null)).toBeNull()
  })
  it('refuses the chosen venue when the other pays more than 0.5% better', () => {
    const chosen = tinymanQuote({ ...deep, reserveAsset: 9_000_000_000n }, true, 1_000_000n)
    const other = tinymanQuote(deep, true, 1_000_000n)
    expect(venueProblem(chosen, other)).toMatch(/pays less/)
    expect(venueProblem(other, chosen)).toBeNull()
  })
  it('measures impact without the fee in the price', () => {
    expect(impactBps(100n, 1_000n, 1_000n, 0n)).toBe(10_000n)
    expect(impactBps(1n, 1_000_000n, 1_000_000n, 1n)).toBe(0n)
  })
})

/** The Pact pool state an attacker could deploy through Pact's factory, as algod returns it. */
function pactApp(reserveAlgo: bigint, reserveAsset: bigint) {
  const u = (key: string, v: bigint) => ({ key: btoa(key), value: { type: 2, uint: Number(v) } })
  return {
    params: {
      creator: PACT_MAINNET.factoryAddress,
      'global-state': [
        u('factory', PACT_MAINNET.factory), u('vault', PACT_MAINNET.vault), u('bootstrapped', 1n), u('must_allowlist', 0n),
        u('asset_a', 0n), u('asset_b', ASSET), u('weight_a', 5000n), u('swap_fee_bps', 30n), u('manager_fee_bps', 0n),
        u('reserve_a', reserveAlgo), u('reserve_b', reserveAsset),
      ],
    },
  }
}
/** A Tinyman v2 pool's local state, as algod returns it. */
function tinymanApp(reserveAlgo: bigint, reserveAsset: bigint) {
  const u = (key: string, v: bigint) => ({ key: btoa(key), value: { type: 2, uint: Number(v) } })
  return { 'app-local-state': { 'key-value': [u('asset_1_id', ASSET), u('asset_2_id', 0n), u('asset_1_reserves', reserveAsset), u('asset_2_reserves', reserveAlgo), u('total_fee_share', 30n)] } }
}

describe('checkBuilt: a Terminal buy through a Pact pool someone made', () => {
  const POOL = 4_000_000_001n
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.resetModules()
  })
  /**
   * checkBuilt on a mainnet build, with algod answering `pact` for the pool, `tm` (or 404) for the
   * token's Tinyman pool and `round` (or 404) as its last round. The group is valid for rounds 1-21.
   */
  async function run(pact: unknown, tm: unknown | null, algoIn = 1_000_000_000n, minOut = 1n, round: number | null = 10): Promise<string> {
    // the build's ids are read when the modules load: load them again under these
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_QWOOP_NETWORK', 'mainnet')
    vi.stubEnv('NEXT_PUBLIC_QWOOP_FACTORY_APP_IDS', FACTORY.toString())
    vi.stubEnv('NEXT_PUBLIC_QWOOP_REWARDS_APP_ID', '3802288052')
    vi.stubEnv('NEXT_PUBLIC_QWOOP_BUYBACK_APP_ID', '3802287944')
    vi.stubEnv('NEXT_PUBLIC_QWOOP_TINYMAN_APP_ID', TINYMAN.toString())
    const tmAddr = tinymanPool(TINYMAN, ASSET)
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url)
      if (u.endsWith('/v2/status')) return round === null ? new Response('{}', { status: 404 }) : new Response(JSON.stringify({ 'last-round': round }), { status: 200 })
      if (u.endsWith(`/v2/applications/${POOL}`)) return new Response(JSON.stringify(pact), { status: 200 })
      if (u.includes(`/v2/accounts/${tmAddr}/applications/${TINYMAN}`)) return tm === null ? new Response('{}', { status: 404 }) : new Response(JSON.stringify(tm), { status: 200 })
      return new Response('{}', { status: 404 })
    })
    const { checkBuilt } = await import('../lib/txGuard')
    const txns = [
      algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: PACT_MAINNET.vaultAddress, amount: algoIn, suggestedParams: sp(0n) }),
      algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: POOL, onComplete: 0, appArgs: [Uint8Array.from([0x03, 0x59, 0x42, 0xb0]), algosdk.bigIntToBytes(minOut, 8)], foreignAssets: [ASSET], foreignApps: [PACT_MAINNET.vault], note: new TextEncoder().encode('qwoop/terminal'), suggestedParams: sp(0n) }),
      algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: sponsor, receiver: sponsor, amount: 0n, suggestedParams: sp(5000n) }),
    ]
    algosdk.assignGroupID(txns)
    try {
      await checkBuilt('marketBuy', { assetId: ASSET.toString(), algoIn: algoIn.toString(), slippageBps: 200 }, txns.map((t) => algosdk.encodeUnsignedTransaction(t)), [0, 1], me, ASSET)
      return 'passed'
    } catch (e) {
      return (e as Error).message
    }
  }

  it("refuses the audit's bypass: 1000 ALGO into a pool of 1 ALGO and 1 token unit, minOut 1", async () => {
    expect(await run(pactApp(1_000_000n, 1n), null)).toMatch(/less than 50 ALGO/)
  })
  it('refuses a deep Pact pool when the Tinyman pool pays more', async () => {
    expect(await run(pactApp(10_000_000_000n, 1_000_000_000n), tinymanApp(10_000_000_000n, 2_000_000_000n), 1_000_000n, 90_000n)).toMatch(/pays less/)
  })
  it('passes a deep Pact pool with no Tinyman pool, and refuses there a minimum below the floor', async () => {
    // 1 ALGO in, 0.99 to the pool: ~98 700 out; the floor is that less 2% slippage and 3%
    expect(await run(pactApp(10_000_000_000n, 1_000_000_000n), null, 1_000_000n, 94_000n)).toBe('passed')
    expect(await run(pactApp(10_000_000_000n, 1_000_000_000n), null, 1_000_000n, 1n)).toMatch(/minimum you would get back/)
  })
  it('passes a Pact trade when the Tinyman pool is bootstrapped but holds nothing (no reserve keys)', async () => {
    const empty = { 'app-local-state': { 'key-value': [{ key: btoa('asset_1_id'), value: { type: 2, uint: Number(ASSET) } }, { key: btoa('total_fee_share'), value: { type: 2, uint: 30 } }] } }
    expect(await run(pactApp(10_000_000_000n, 1_000_000_000n), empty, 1_000_000n, 94_000n)).toBe('passed')
  })
  it("checks the group's validity window against the round it reads itself, and refuses when it cannot read one", async () => {
    const deep = pactApp(10_000_000_000n, 1_000_000_000n)
    expect(await run(deep, null, 1_000_000n, 94_000n, 25)).toMatch(/already expired/)
    expect(await run(deep, null, 1_000_000n, 94_000n, 0)).toMatch(/current round could not be read/)
    expect(await run(deep, null, 1_000_000n, 94_000n, null)).toMatch(/current round could not be read/)
  })
  it('quotes Pact and Tinyman the same way for the same reserves and fee', () => {
    const r = { reserveAlgo: 10_000_000_000n, reserveAsset: 1_000_000_000n }
    expect(pactQuote({ app: 1n, asset: ASSET, swapFeeBps: 30n, managerFeeBps: 0n, ...r }, true, 1_000_000n).out).toBe(tinymanQuote({ ...r, feeBps: 30n }, true, 1_000_000n).out)
  })
})

/** The same transaction's bytes with a second "rcv" key put first: algosdk keeps the last one, a wallet might keep the first. */
function withDuplicateReceiver(t: algosdk.Transaction, other: string): Uint8Array {
  const raw = algosdk.encodeUnsignedTransaction(t)
  const n = raw[0]! & 0x0f
  const dup = Uint8Array.from([0xa3, ...new TextEncoder().encode('rcv'), 0xc4, 32, ...algosdk.decodeAddress(other).publicKey])
  return Uint8Array.from([0x80 | (n + 1), ...dup, ...raw.subarray(1)])
}

describe('exact bytes: what the guard reads is what the wallet signs', () => {
  const thief = algosdk.generateAccount().addr.toString()
  const apps: KnownApps = { factories: [FACTORY, FACTORY + 1n], rewards: null, tinyman: TINYMAN, buyback: 3802287944n }
  it('decodeExact takes the API bytes and refuses a duplicate key', () => {
    const t = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: me, amount: 0n, suggestedParams: sp(1000n) })
    expect(decodeExact(algosdk.encodeUnsignedTransaction(t))).not.toBeNull()
    const dup = withDuplicateReceiver(t, thief)
    // algosdk alone reads it, with the last receiver
    expect(algosdk.decodeUnsignedTransaction(dup).payment!.receiver.toString()).toBe(me)
    expect(decodeExact(dup)).toBeNull()
  })
  it('checkGroup, checkLockerGroup and checkSignIn refuse such bytes', () => {
    const claim = algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: FACTORY + 1n, onComplete: 0, appArgs: [new Uint8Array(4)], suggestedParams: sp(1000n) })
    const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: me, amount: 0n, suggestedParams: sp(1000n) })
    expect(() => checkGroup([withDuplicateReceiver(pay, thief)], [0], me, apps, true, undefined, { genesisHash: GH_B64 })).toThrow(/standard way/)
    expect(() => checkGroup([algosdk.encodeUnsignedTransaction(claim)], [0], me, apps, true, undefined, { genesisHash: GH_B64 })).not.toThrow(/standard way/)
    expect(() => checkLockerGroup([withDuplicateReceiver(pay, thief)], [0], me, { kind: 'withdrawLock', lockId: 1n, asset: ASSET }, { locker: 5n, genesisHash: GH_B64 })).toThrow(/standard way/)
    const signIn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: me, amount: 0n, note: new TextEncoder().encode('x'), suggestedParams: sp(0n) })
    expect(() => checkSignIn(withDuplicateReceiver(signIn, thief), me, 'x', 'mainnet')).toThrow(/not a transaction the site can read/)
  })
})

describe('access lists and old factories', () => {
  const apps: KnownApps = { factories: [FACTORY, FACTORY + 1n], rewards: null, tinyman: TINYMAN, buyback: 3802287944n }
  it('refuses an app call that carries an access list', () => {
    const t = algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: FACTORY + 1n, onComplete: 0, appArgs: [new Uint8Array(4)], access: [{ appIndex: 4242n }], suggestedParams: sp(1000n) })
    expect(() => checkGroup([algosdk.encodeUnsignedTransaction(t)], [0], me, apps, true, undefined, { genesisHash: GH_B64 })).toThrow(/access list/)
  })
  it('refuses a launch on a factory that is not the newest', () => {
    const ABI_STRING = algosdk.ABIType.from('string')
    const sel = algosdk.ABIMethod.fromSignature('launch(pay,string,string,string,byte[32],uint64)uint64').getSelector()
    const hash = new Uint8Array(32).fill(1)
    const launchOn = (factory: bigint) => {
      const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: algosdk.getApplicationAddress(factory), amount: 10_200_000n, suggestedParams: sp(0n) })
      const call = algosdk.makeApplicationCallTxnFromObject({
        sender: me, appIndex: factory, onComplete: 0,
        appArgs: [sel, ABI_STRING.encode('Name'), ABI_STRING.encode('TICK'), ABI_STRING.encode('ipfs://x'), hash, algosdk.bigIntToBytes(0n, 8)],
        suggestedParams: sp(3000n),
      })
      algosdk.assignGroupID([pay, call])
      return [pay, call].map((t) => algosdk.encodeUnsignedTransaction(t))
    }
    const intent = { kind: 'launch' as const, creatorBuy: 0n, name: 'Name', unitName: 'TICK', url: 'ipfs://x', metadataHash: hash }
    expect(() => checkGroup(launchOn(FACTORY), [0, 1], me, apps, true, undefined, { genesisHash: GH_B64, intent })).toThrow(/older Qwoop factory/)
    expect(() => checkGroup(launchOn(FACTORY + 1n), [0, 1], me, apps, true, undefined, { genesisHash: GH_B64, intent })).not.toThrow()
  })
})

