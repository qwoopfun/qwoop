/**
 * Routing v2 (a), checked against MAINNET as it is now, read-only: nothing is signed or sent.
 *
 * For tokens with both a Tinyman v2 pool and a Pact pool, buy and sell, at sizes where the API splits:
 *   1. live pool state from a public algod (Nodely, free), the split chosen by splitVenue;
 *   2. the group built the way poolSwap builds it (addSplitLegs, the one Terminal fee payment), pass 1
 *      simulated as the API does (unnamed resources allowed) to read each leg's output, then pass 2
 *      with each leg's minimum out (legMinimums) and the references filled by populateAppCallResources;
 *   3. that exact group simulated with allowUnnamedResources OFF and empty signatures, from a real
 *      funded mainnet account used only as the simulated sender;
 *   4. the browser's guard (checkBuilt: checkGroup, venueProblem, the per-leg floors) on the same bytes,
 *      with its own reads of the chain.
 * Run: cd apps/api && npx vitest run --config test-sim/vitest.config.ts
 */
import { AlgorandClient, microAlgo, populateAppCallResources } from '@algorandfoundation/algokit-utils'
import { PACT_MAINNET, type PactPool, decodeTinymanPoolState, pactPoolOf, poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { abiReturnU64 } from '../src/algod.js'
import { SIM_FEE } from '../src/sponsor.js'
import { treasuryOf } from '../src/stats.js'
import { SPLIT_EXTRA_FEE_MICRO, type TinymanNow, addSplitLegs, bestVenue, legMinimums, splitVenue, tinymanLegClean } from '../src/routes/tx.js'

const ALGOD = 'https://mainnet-api.4160.nodely.dev'
const INDEXER = 'https://mainnet-idx.4160.nodely.dev'
const TINYMAN = 1002541853n
const FACTORY = 3802288143n
const REWARDS = 3802288052n
const BUYBACK = 3802287944n
const FEE_BPS = 100n
const SLIPPAGE_BPS = 200n
const ALGO = 1_000_000n
const utf8 = (s: string) => new TextEncoder().encode(s)

/** Tokens with both pools and their Pact pool apps. */
const TOKENS = [
  { name: 'COOP', asset: 796425061n, pact: 3685157200n },
  { name: 'ALPHA', asset: 2726252423n, pact: 3689981855n },
  { name: 'goETH', asset: 386195940n, pact: 3689981273n },
  { name: 'FOLKS', asset: 3203964481n, pact: 3670850526n },
]
const SIZES = [1_000n * ALGO, 5_000n * ALGO]

const algod = new algosdk.Algodv2('', ALGOD, '')
const algorand = AlgorandClient.fromClients({ algod })
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const get = async (url: string): Promise<any> => {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url)
    if (r.ok) return r.json()
    await new Promise((res) => setTimeout(res, 800 * (i + 1)))
  }
  throw new Error(`GET ${url} failed`)
}

async function tinymanNow(asset: bigint): Promise<TinymanNow> {
  const pool = algorand.account.logicsig(poolProgram(TINYMAN, asset)).addr.toString()
  const ls = await algod.accountApplicationInformation(pool, TINYMAN).do()
  const s = decodeTinymanPoolState(ls.appLocalState?.keyValue)
  return { pool, algo: s.reserveAlgo ?? 0n, token: s.reserveAsset ?? 0n, feeBps: s.feeBps ?? 30n }
}
async function pactNow(app: bigint): Promise<PactPool> {
  const p = (await algod.getApplicationByID(app).do()).params!
  const state = (p.globalState ?? []).map((kv) => ({ key: Buffer.from(kv.key).toString(), ...(kv.value.type === 2 ? { uint: BigInt(kv.value.uint) } : {}) }))
  const r = pactPoolOf(app, p.creator.toString(), state)
  if (!('pool' in r)) throw new Error(`pact ${app}: ${r.reason}`)
  return r.pool
}
/** A plain key account (sig-type "sig", not rekeyed) with at least `algo` spendable, holding `minTokens` of `asset` when given. */
async function sender(o: { algo: bigint; asset?: bigint; minTokens?: bigint; skip: Set<string> }): Promise<string> {
  const list: string[] =
    o.asset !== undefined
      ? ((await get(`${INDEXER}/v2/assets/${o.asset}/balances?currency-greater-than=${o.minTokens}&limit=100`)).balances as { address: string; 'is-frozen'?: boolean }[]).filter((b) => !b['is-frozen']).map((b) => b.address)
      : ((await get(`${INDEXER}/v2/accounts?currency-greater-than=${o.algo + 10n * ALGO}&limit=60&exclude=all`)).accounts as { address: string; 'auth-addr'?: string }[]).filter((a) => a['auth-addr'] === undefined).map((a) => a.address)
  for (const addr of list) {
    if (o.skip.has(addr)) continue
    const ix = (await get(`${INDEXER}/v2/accounts/${addr}?exclude=all`)).account as { 'sig-type'?: string; 'auth-addr'?: string }
    if (ix['auth-addr'] !== undefined || ix['sig-type'] !== 'sig') continue
    const a = await algod.accountInformation(addr).do()
    if (a.authAddr !== undefined) continue
    if (a.amount - a.minBalance < o.algo) continue
    return addr
  }
  throw new Error('no suitable sender found')
}

/** What a Tinyman swap pays out: its first inner transaction (as the API's swapOutput). */
function tinymanOutOf(r: algosdk.modelsv2.PendingTransactionResponse): bigint | null {
  for (const i of r.innerTxns ?? []) {
    const t = i.txn.txn
    if (t.payment) return t.payment.amount
    if (t.assetTransfer) return t.assetTransfer.amount
  }
  return null
}
const innerCount = (r: algosdk.modelsv2.PendingTransactionResponse): number => (r.innerTxns ?? []).reduce((n, i) => n + 1 + innerCount(i), 0)

async function simulate(txns: algosdk.Transaction[], unnamed: boolean) {
  for (const t of txns) Reflect.deleteProperty(t, 'group')
  if (txns.length > 1) algosdk.assignGroupID(txns)
  const req = new algosdk.modelsv2.SimulateRequest({
    txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: txns.map((t) => new algosdk.SignedTransaction({ txn: t })) })],
    allowEmptySignatures: true,
    allowUnnamedResources: unnamed,
  })
  const g = (await algod.simulateTransactions(req).do()).txnGroups[0]!
  return { failure: g.failureMessage ?? null, results: g.txnResults.map((x) => x.txnResult) }
}

type Row = Record<string, string | number | boolean>
const rows: Row[] = []
afterAll(() => {
  // eslint-disable-next-line no-console
  console.table(rows)
})

describe('routing v2 split on mainnet (simulate only)', async () => {
  const buyback = await algod.getApplicationByID(BUYBACK).do()
  const treasury = treasuryOf(buyback)!
  const minFee = BigInt((await algod.getTransactionParams().do()).minFee)

  for (const tok of TOKENS) {
    for (const side of ['buy', 'sell'] as const) {
      for (const size of SIZES) {
        it(`${tok.name} ${side} ~${size / ALGO} ALGO`, async () => {
          const buy = side === 'buy'
          const tm = await tinymanNow(tok.asset)
          const pact = await pactNow(tok.pact)
          // a sell of about `size` ALGO of tokens at Tinyman's price
          const amountIn = buy ? size : (size * tm.token) / tm.algo
          const toPool = buy ? amountIn - (amountIn * FEE_BPS) / 10_000n : amountIn
          const split = splitVenue(tm, [pact], buy, toPool, SPLIT_EXTRA_FEE_MICRO)
          const row: Row = { token: tok.name, side, size: Number(size / ALGO), tmFee: Number(tm.feeBps), pactFee: Number(pact.swapFeeBps) }
          rows.push(row)
          if (split === null) {
            row.result = 'no split chosen'
            return
          }
          const single = bestVenue(tm, [pact], PACT_MAINNET.vaultAddress, buy, toPool).out
          row.tinymanPct = Number((split.tinymanIn * 100n) / toPool)
          row.gainBps = Number(((split.out - single) * 10_000n) / single)
          const skip = new Set([tm.pool, PACT_MAINNET.vaultAddress, algosdk.getApplicationAddress(tok.pact).toString()])
          const me = buy ? await sender({ algo: amountIn + 5n * ALGO, skip }) : await sender({ algo: ALGO, asset: tok.asset, minTokens: amountIn, skip })
          const optedIn = await algod.accountAssetInformation(me, tok.asset).do().then(() => true, () => false)
          const needsOptIn = buy && !optedIn
          const buyFee = buy ? (amountIn * FEE_BPS) / 10_000n : 0n

          // the group as poolSwap builds it: [opt-in,] both legs, the one Terminal fee payment (to the treasury, as live)
          const compose = async (o: { legMins: readonly bigint[]; mainFee: bigint; sellOut: bigint | null }) => {
            const params = await algod.getTransactionParams().do()
            algorand.setSuggestedParamsCache(params, new Date(Date.now() + 1_000))
            const g = algorand.newGroup()
            const fee = (v: bigint) => ({ staticFee: microAlgo(v), validityWindow: 20n })
            if (needsOptIn) g.addAssetOptIn({ sender: me, assetId: tok.asset, ...fee(0n) })
            addSplitLegs(g, { sender: me, asset: tok.asset, buy, tinymanApp: TINYMAN, pact: PACT_MAINNET, split, legMins: o.legMins, note: utf8('qwoop/terminal'), mainFee: o.mainFee })
            const terminalFee = buy ? buyFee : ((o.sellOut ?? 0n) * FEE_BPS) / 10_000n
            g.addPayment({ sender: me, receiver: treasury, amount: microAlgo(terminalFee), note: utf8('qwoop/terminal-fee'), ...fee(0n) })
            return (await g.buildTransactions()).transactions
          }
          const mainIdx = needsOptIn ? 2 : 1
          const tIdx = mainIdx + 2

          // pass 1, as the API: minimums 0, unnamed resources allowed, to read each leg's output
          const p1 = await simulate(await compose({ legMins: [0n, 0n], mainFee: SIM_FEE, sellOut: null }), true)
          expect(p1.failure, `pass 1: ${p1.failure}`).toBeNull()
          const legOuts = [tinymanOutOf(p1.results[tIdx]!), abiReturnU64(p1.results[mainIdx]!)]
          const out = legOuts[0]! + legOuts[1]!
          const legMins = legMinimums(legOuts, out, SLIPPAGE_BPS, undefined)
          const inner = p1.results.reduce((s, r) => s + innerCount(r), 0)
          const outer = p1.results.length
          const mainFee = minFee * BigInt(outer + inner + 1)

          // pass 2: the real group, references filled in by populateAppCallResources (the API's own call)
          const built = await compose({ legMins, mainFee, sellOut: out })
          const atc = new algosdk.AtomicTransactionComposer()
          const empty = algosdk.makeEmptyTransactionSigner()
          for (const t of built) {
            Reflect.deleteProperty(t, 'group')
            atc.addTransaction({ txn: t, signer: empty })
          }
          const txns = (await populateAppCallResources(atc, algod)).buildGroup().map((t) => t.txn)
          const clean = tinymanLegClean(txns[tIdx]!, tm.pool, tok.asset)
          row.groupSize = txns.length
          row.tinymanLegClean = clean
          row.pactRefs = `acc ${txns[mainIdx]!.applicationCall!.accounts.length} asa ${txns[mainIdx]!.applicationCall!.foreignAssets.length} app ${txns[mainIdx]!.applicationCall!.foreignApps.length} box ${txns[mainIdx]!.applicationCall!.boxes.length}`

          // the exact group, simulated strictly: every resource named, empty signatures
          const p2 = await simulate(
            txns.map((t) => algosdk.decodeUnsignedTransaction(algosdk.encodeUnsignedTransaction(t))),
            false,
          )
          row.simulate = p2.failure === null ? 'ok' : `FAIL ${p2.failure.slice(0, 120)}`
          const tOut = tinymanOutOf(p2.results[tIdx]!)
          const pOut = abiReturnU64(p2.results[mainIdx]!)
          row.outVsQuoteBps = tOut !== null && pOut !== null ? Number(((tOut + pOut - split.out) * 10_000n) / split.out) : 'n/a'
          row.legsAboveMin = tOut !== null && pOut !== null && tOut >= legMins[0]! && pOut >= legMins[1]!

          // the browser's guard on the very same bytes, with its own chain reads
          vi.resetModules()
          vi.stubEnv('NEXT_PUBLIC_QWOOP_NETWORK', 'mainnet')
          vi.stubEnv('NEXT_PUBLIC_QWOOP_FACTORY_APP_IDS', FACTORY.toString())
          vi.stubEnv('NEXT_PUBLIC_QWOOP_REWARDS_APP_ID', REWARDS.toString())
          vi.stubEnv('NEXT_PUBLIC_QWOOP_BUYBACK_APP_ID', BUYBACK.toString())
          vi.stubEnv('NEXT_PUBLIC_QWOOP_TINYMAN_APP_ID', TINYMAN.toString())
          vi.stubEnv('NEXT_PUBLIC_QWOOP_TREASURY_ADDRESS', treasury)
          const { checkBuilt } = await import('../../web/lib/txGuard.js')
          const req = { assetId: tok.asset.toString(), ...(buy ? { algoIn: amountIn.toString() } : { tokensIn: amountIn.toString() }), slippageBps: Number(SLIPPAGE_BPS), expectOut: split.out.toString() }
          const blobs = txns.map((t) => algosdk.encodeUnsignedTransaction(t))
          try {
            await checkBuilt(buy ? 'marketBuy' : 'marketSell', req, blobs, txns.map((_, i) => i), me, tok.asset)
            row.guard = 'passed'
          } catch (e) {
            row.guard = `REFUSED ${(e as Error).message.slice(0, 100)}`
          }
          // the same group with the Tinyman leg's minimum dropped to 1 (a server gone bad) must be refused
          const badBuilt = await compose({ legMins: [1n, legMins[1]!], mainFee, sellOut: out })
          const badAtc = new algosdk.AtomicTransactionComposer()
          for (const t of badBuilt) {
            Reflect.deleteProperty(t, 'group')
            badAtc.addTransaction({ txn: t, signer: empty })
          }
          const bad = (await populateAppCallResources(badAtc, algod)).buildGroup().map((t) => t.txn)
          row.guardOnLowMin = await checkBuilt(buy ? 'marketBuy' : 'marketSell', req, bad.map((t) => algosdk.encodeUnsignedTransaction(t)), bad.map((_, i) => i), me, tok.asset).then(
            () => 'ACCEPTED',
            () => 'refused',
          )
          vi.unstubAllEnvs()
          row.result = row.simulate === 'ok' && row.guard === 'passed' && row.guardOnLowMin === 'refused' && clean ? 'PASS' : 'FAIL'
          expect(clean, 'the Tinyman leg got references the guard refuses').toBe(true)
          expect(p2.failure, `strict simulate: ${p2.failure}`).toBeNull()
          expect(row.guard).toBe('passed')
          expect(row.guardOnLowMin).toBe('refused')
        })
      }
    }
  }
})
