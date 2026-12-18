import algosdk from 'algosdk'
import { readFileSync, writeFileSync } from 'node:fs'
import { decodeTinymanPoolState, poolProgram } from '@qwoop/market'

/**
 * Treasury liquidity (POL) for the $QWOOP / ALGO Tinyman v2 pool, mainnet (owner decision, 18 Dec):
 * the treasury adds ALGO plus the matching $QWOOP from its own stock at the pool's current ratio,
 * then locks the LP tokens it receives in our Locker v2 for 12 months. Builds UNSIGNED groups and
 * runs algod `simulate` only: this script never signs and never sends anything. The treasury (a
 * Pera Quantum / Falcon account) signs the written files at the local signing desk (/ops/sign).
 *
 *   npx tsx deploy/pol-cli.ts <command> [options]      (from contracts/; or npm run pol -- <command>)
 *
 *   plan [--algo 1000]                         live balances, pool reserves, the amounts, what stays
 *   build-add [--algo 1000] [--slippage-bps 50] --out add.json
 *                                              [LP opt-in,] axfer $QWOOP -> pool, pay ALGO -> pool,
 *                                              Tinyman add_liquidity("flexible", min LP); simulated
 *      -> the treasury signs and sends it at /ops/sign
 *   build-lock [--months 12] [--amount <LP base units>] --out lock.json
 *                                              [pay optInCost, locker.optIn(LP),] axfer LP -> locker,
 *                                              pay lockBoxMbr, locker.lock(unlockAt); simulated
 *      -> the treasury signs and sends it at /ops/sign (right after the add landed)
 *   dryrun [--algo 1000] [--slippage-bps 50] [--months 12]
 *                                              the add and the lock in ONE simulated group, with the
 *                                              LP amount the add returns: proves the lock against the
 *                                              state after the add; nothing written
 *
 * Every group is valid for VALIDITY rounds (~47 min) from the round it was built at: build it right
 * before signing; an expired file is refused by the desk and by the network, just build it again.
 *
 * Funds: the only places this script sends anything are the Tinyman pool of $QWOOP (ALGO and
 * $QWOOP, in add_liquidity) and the Locker v2 app (the LP tokens and its exact MBR payments).
 * verifyGroup refuses any other receiver, any other app, any other asset, any rekey or close-out.
 * After simulate, every inner transaction is checked: the add may only pay the treasury (its LP),
 * the lock may only opt the locker into the LP (0-amount, to itself).
 *
 * Falcon: each transaction the treasury signs costs 2 extra min fees to verify. In a group Pera
 * cannot raise fees itself (it would break the group id), so FALCON_SURCHARGE x (treasury-signed
 * txns) is pre-paid on the group's last app call (fee pooling), as in valar-cli. Simulate with
 * empty signatures does not charge it, so the fee math is printed and written explicitly.
 */

// ---------------------------------------------------------------- constants (mainnet)
const ALGOD = 'https://mainnet-api.4160.nodely.dev'
const MAINNET_GENESIS = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='
const TREASURY = 'RIVA7IW4GABEUIL67JV6HUOZGE72GGUJVNBVFQ2DXRKDLFVLXFZ5ZA5TYQ'
const QWOOP = 3802719869n
const LP = 3802723409n
const TINYMAN = 1002541853n
const POOL = 'DV4OZVL7Z66YF2BOMPOGD5LOC5XI5A7ZIPZZUZWB7KHVOQCJ2K2BFGYY4I'
const LOCKER_APP = 3816383772n
const LOCKER = 'FXCLUVDGKEQMTEEHGPAAFEUXYQL2E2SQHYYQNRMKUP4SS4EQJDG5EUMUWM'
/** The floor the treasury keeps after the add, plus a margin for Valar and fees (owner decision, 18 Dec). */
const TREASURY_FLOOR = 2_000_000_000n
const MARGIN = 25_000_000n
/** The largest add this script builds: the signing desk's cap for a POL add is 1,050 ALGO, fees included. */
const MAX_ALGO = 1_040_000_000n
const FALCON_SURCHARGE = 2_000n
const VALIDITY = 1_000n // rounds (~47 min): rebuild right before signing
const MIN_FEE = 1_000n
const BLOCK_S = 2.8
const MAX_LOCK_SECONDS = 315_532_800n
const ASSET_OPT_IN_MBR = 100_000n
const TINYMAN_ADDR = algosdk.getApplicationAddress(TINYMAN).toString()
/** #pragma version 6; pushint 1: the program of Tinyman's budget-raising inner app. */
const isBudgetStub = (p: Uint8Array) => algosdk.bytesToHex(p) === '068101'

const M = {
  optIn: algosdk.ABIMethod.fromSignature('optIn(pay,uint64)void'),
  lock: algosdk.ABIMethod.fromSignature('lock(axfer,pay,uint64)uint64'),
  lockBoxMbr: algosdk.ABIMethod.fromSignature('lockBoxMbr()uint64'),
  optInCost: algosdk.ABIMethod.fromSignature('optInCost()uint64'),
}

const algod = new algosdk.Algodv2('', ALGOD, '')
const signer = algosdk.makeEmptyTransactionSigner()
const utf8 = (s: string) => new TextEncoder().encode(s)
const NOTE_ADD = utf8('qwoop/treasury-pol-add')
const NOTE_LOCK = utf8('qwoop/treasury-pol-lock')

// ---------------------------------------------------------------- helpers
const algo = (micro: bigint) => `${(Number(micro) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })} ALGO`
const units = (base: bigint, unit: string) => `${(Number(base) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })} ${unit}`
const qw = (b: bigint) => units(b, '$QWOOP')
const lp = (b: bigint) => units(b, 'LP')
const pct = (num: bigint, den: bigint) => (den === 0n ? '0' : ((Number(num) / Number(den)) * 100).toFixed(4))
const hours = (rounds: bigint) => ((Number(rounds) * BLOCK_S) / 3600).toFixed(1)
const iso = (s: bigint) => new Date(Number(s) * 1000).toISOString().replace('.000Z', 'Z')

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}
function need(name: string): string {
  const v = arg(name)
  if (!v) throw new Error(`missing ${name}`)
  return v
}
function algoArg(): bigint {
  const v = arg('--algo') ?? '1000'
  if (!/^\d+(\.\d{1,6})?$/.test(v)) throw new Error(`--algo ${v}: a number of ALGO, up to 6 decimals`)
  const [w, f = ''] = v.split('.')
  const micro = BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, '0'))
  if (micro <= 0n) throw new Error('--algo must be above 0')
  if (micro > MAX_ALGO) throw new Error(`--algo ${v} is above the ${algo(MAX_ALGO)} this script builds (the desk's POL cap is 1,050 ALGO, fees included)`)
  return micro
}
function slippageArg(): bigint {
  const v = BigInt(arg('--slippage-bps') ?? '50')
  if (v < 0n || v > 300n) throw new Error('--slippage-bps must be 0..300')
  return v
}
function monthsArg(): number {
  const v = Number(arg('--months') ?? '12')
  if (!Number.isInteger(v) || v < 1 || v > 120) throw new Error('--months must be a whole number 1..120')
  return v
}

/** The pool address must be the Tinyman v2 logicsig of ($QWOOP, ALGO): never trust a constant alone. */
function checkConstants() {
  const pool = new algosdk.LogicSigAccount(poolProgram(TINYMAN, QWOOP)).address().toString()
  if (pool !== POOL) throw new Error(`the Tinyman pool of $QWOOP is ${pool}, not ${POOL}`)
  if (algosdk.getApplicationAddress(LOCKER_APP).toString() !== LOCKER) throw new Error('the Locker v2 address does not match its app id')
  // the selectors this script uses are the deployed locker's (its ARC-56 spec in this repo)
  const spec = JSON.parse(readFileSync(new URL('../smart_contracts/artifacts/qwoop_locker/QwoopLocker.arc56.json', import.meta.url), 'utf8')) as {
    methods: algosdk.ABIMethodParams[]
  }
  for (const m of [M.optIn, M.lock, M.lockBoxMbr, M.optInCost]) {
    const s = spec.methods.find((x) => x.name === m.name)
    if (!s || algosdk.bytesToHex(new algosdk.ABIMethod(s).getSelector()) !== algosdk.bytesToHex(m.getSelector())) throw new Error(`locker method ${m.name}: selector differs from the ARC-56 spec`)
  }
}

type SP = algosdk.SuggestedParams & { firstValid: bigint; lastValid: bigint }
async function params(): Promise<SP> {
  const sp = await algod.getTransactionParams().do()
  if (algosdk.bytesToBase64(sp.genesisHash ?? new Uint8Array()) !== MAINNET_GENESIS) throw new Error(`${ALGOD} is not mainnet`)
  const firstValid = BigInt(sp.firstValid)
  return { ...sp, flatFee: true, fee: MIN_FEE, firstValid, lastValid: firstValid + VALIDITY }
}
const withFee = (sp: SP, fee: bigint): SP => ({ ...sp, flatFee: true, fee })

async function holding(addr: string, asset: bigint): Promise<bigint | null> {
  try {
    const h = await algod.accountAssetInformation(addr, asset).do()
    if (h.assetHolding?.isFrozen) throw new Error(`${addr} holding of ${asset} is frozen`)
    return h.assetHolding?.amount ?? 0n
  } catch (e) {
    if (e instanceof Error && /frozen/.test(e.message)) throw e
    if ((e as { response?: { status?: number } }).response?.status === 404 || /not found|no asset found|does not exist/i.test(String(e))) return null
    throw e
  }
}

async function chainTime(): Promise<{ round: bigint; ts: bigint }> {
  const st = await algod.status().do()
  const b = await algod.block(st.lastRound).headerOnly(true).do()
  return { round: st.lastRound, ts: BigInt(b.block.header.timestamp) }
}

async function readPool() {
  const ls = await algod.accountApplicationInformation(POOL, TINYMAN).do()
  const s = decodeTinymanPoolState(ls.appLocalState?.keyValue)
  if (s.reserveAsset === undefined || s.reserveAlgo === undefined || s.issued === undefined) throw new Error('pool local state is incomplete')
  if (s.reserveAsset === 0n || s.reserveAlgo === 0n || s.issued === 0n) throw new Error('pool is empty')
  // the pool's own LP id and assets, from its local state (asset_1_id, asset_2_id, pool_token_asset_id)
  const kv = new Map<string, bigint>()
  for (const x of ls.appLocalState?.keyValue ?? []) kv.set(Buffer.from(x.key).toString('latin1'), BigInt(x.value.uint ?? 0))
  if (kv.get('asset_1_id') !== QWOOP || kv.get('asset_2_id') !== 0n) throw new Error('pool is not ($QWOOP, ALGO)')
  if (kv.get('pool_token_asset_id') !== LP) throw new Error(`pool LP is ${kv.get('pool_token_asset_id')}, not ${LP}`)
  return { reserveAsset: s.reserveAsset, reserveAlgo: s.reserveAlgo, issued: s.issued, feeBps: s.feeBps ?? 30n }
}
type Pool = Awaited<ReturnType<typeof readPool>>

async function treasury() {
  const a = await algod.accountInformation(TREASURY).exclude('all').do()
  if (a.authAddr !== undefined) throw new Error(`the treasury is rekeyed to ${a.authAddr}: stop`)
  const [qwoop, lpHeld] = await Promise.all([holding(TREASURY, QWOOP), holding(TREASURY, LP)])
  if (qwoop === null) throw new Error('the treasury does not hold $QWOOP')
  return { algo: a.amount, minBalance: a.minBalance, qwoop, lp: lpHeld }
}

/**
 * The amounts of an add of `algoIn` at the pool's ratio. $QWOOP is rounded down, so the ALGO side is
 * in excess by less than one $QWOOP base unit's worth: the flexible add swaps that dust inside the
 * pool (nothing is left over, nothing comes back). Expected LP is the proportional share; the
 * minimum is that less the slippage.
 */
function amounts(pool: Pool, algoIn: bigint, slipBps: bigint) {
  const qwoopIn = (algoIn * pool.reserveAsset) / pool.reserveAlgo
  if (qwoopIn === 0n) throw new Error('nothing to add')
  const byAsset = (qwoopIn * pool.issued) / pool.reserveAsset
  const byAlgo = (algoIn * pool.issued) / pool.reserveAlgo
  const expectedLp = byAsset < byAlgo ? byAsset : byAlgo
  const minLp = (expectedLp * (10_000n - slipBps)) / 10_000n
  return { algoIn, qwoopIn, expectedLp, minLp: minLp > 0n ? minLp : 1n }
}

// ---------------------------------------------------------------- group safety + simulate
type Kind = 'add' | 'lock' | 'dryrun'

/** Every txn: sender treasury, mainnet, no rekey/close; only the pool, the locker, Tinyman and the two assets. */
function verifyGroup(txns: algosdk.Transaction[], kind: Kind) {
  if (txns.length > 16) throw new Error('group longer than 16')
  const allowAdd = kind === 'add' || kind === 'dryrun'
  const allowLock = kind === 'lock' || kind === 'dryrun'
  for (const [i, t] of txns.entries()) {
    const where = `txn ${i}`
    if (t.sender.toString() !== TREASURY) throw new Error(`${where}: sender ${t.sender} is not the treasury`)
    if (algosdk.bytesToBase64(t.genesisHash ?? new Uint8Array()) !== MAINNET_GENESIS) throw new Error(`${where}: not mainnet`)
    if (t.rekeyTo !== undefined) throw new Error(`${where}: has a rekey`)
    if (t.payment) {
      if (t.payment.closeRemainderTo !== undefined) throw new Error(`${where}: has a close-out`)
      const to = t.payment.receiver.toString()
      if (!((allowAdd && to === POOL) || (allowLock && to === LOCKER))) throw new Error(`${where}: pays ${to}`)
    } else if (t.assetTransfer) {
      const x = t.assetTransfer
      if (x.closeRemainderTo !== undefined) throw new Error(`${where}: closes an asset holding`)
      if (x.assetSender !== undefined) throw new Error(`${where}: a clawback transfer`)
      const to = x.receiver.toString()
      const optInLp = x.assetIndex === LP && to === TREASURY && x.amount === 0n
      const qwoopToPool = allowAdd && x.assetIndex === QWOOP && to === POOL
      const lpToLocker = allowLock && x.assetIndex === LP && to === LOCKER
      if (!(optInLp || qwoopToPool || lpToLocker)) throw new Error(`${where}: moves asset ${x.assetIndex} to ${to}`)
    } else if (t.applicationCall) {
      const a = t.applicationCall
      if (a.onComplete !== algosdk.OnApplicationComplete.NoOpOC) throw new Error(`${where}: not a NoOp call`)
      if (!((allowAdd && a.appIndex === TINYMAN) || (allowLock && a.appIndex === LOCKER_APP))) throw new Error(`${where}: calls app ${a.appIndex}`)
    } else {
      throw new Error(`${where}: unexpected type ${t.type}`)
    }
  }
}

function feeSummary(txns: algosdk.Transaction[]) {
  const total = txns.reduce((s, t) => s + t.fee, 0n)
  const surcharge = FALCON_SURCHARGE * BigInt(txns.length)
  return { total, surcharge, base: total - surcharge }
}

type Inner = algosdk.modelsv2.PendingTransactionResponse
function walkInner(r: Inner, out: Inner[] = []): Inner[] {
  for (const it of r.innerTxns ?? []) {
    out.push(it)
    walkInner(it, out)
  }
  return out
}

async function simulate(txns: algosdk.Transaction[]) {
  const stxns = txns.map((txn) => new algosdk.SignedTransaction({ txn }))
  const req = new algosdk.modelsv2.SimulateRequest({
    txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: stxns })],
    allowEmptySignatures: true,
    allowUnnamedResources: false,
  })
  const res = await algod.simulateTransactions(req).do()
  const grp = res.txnGroups[0]
  const ok = !grp.failureMessage
  console.log(`\nsimulate (round ${res.lastRound}, empty signatures, unnamed resources OFF): ${ok ? 'PASS' : 'FAIL'}`)
  if (!ok) console.log(`  failed at ${JSON.stringify(grp.failedAt?.map(Number))}: ${grp.failureMessage}`)
  if (grp.appBudgetConsumed !== undefined) console.log(`  app budget consumed: ${grp.appBudgetConsumed} / added ${grp.appBudgetAdded}`)
  return { ok, grp, round: res.lastRound }
}

/**
 * The inner transactions of a simulated group, checked: from Tinyman, only the pool paying the
 * treasury (its LP; a flexible add pays nothing else); from the locker, only its 0-amount opt-in to
 * itself. Returns the LP the treasury receives.
 */
function checkInner(grp: algosdk.modelsv2.SimulateTransactionGroupResult): bigint {
  let lpOut = 0n
  for (const [i, r] of grp.txnResults.entries()) {
    for (const it of walkInner(r.txnResult)) {
      const t = it.txn.txn
      const from = t.sender.toString()
      if (t.payment) throw new Error(`simulate: txn ${i} has an inner payment of ${algo(t.payment.amount)} from ${from} to ${t.payment.receiver}: refused`)
      if (t.assetTransfer) {
        const x = t.assetTransfer
        const to = x.receiver.toString()
        if (x.closeRemainderTo !== undefined) throw new Error(`simulate: txn ${i} has an inner asset close-out: refused`)
        if (from === POOL && to === TREASURY && x.assetIndex === LP) {
          lpOut += x.amount
          continue
        }
        if (from === LOCKER && to === LOCKER && x.amount === 0n && x.assetIndex === LP) continue
        throw new Error(`simulate: txn ${i} has an inner transfer of ${x.amount} of asset ${x.assetIndex} from ${from} to ${to}: refused`)
      }
      // Tinyman v2 raises its opcode budget with an inner create-and-delete of a "pushint 1" app
      // (sender: the Tinyman app's address): no funds move, nothing stays
      const ac = t.applicationCall
      if (ac && from === TINYMAN_ADDR && ac.appIndex === 0n && ac.onComplete === algosdk.OnApplicationComplete.DeleteApplicationOC && isBudgetStub(ac.approvalProgram) && isBudgetStub(ac.clearProgram)) continue
      throw new Error(`simulate: txn ${i} has an unexpected inner ${t.type} (${algosdk.encodeJSON(t)}): refused`)
    }
  }
  return lpOut
}

function describe(t: algosdk.Transaction, what: string): string {
  const label = (a: string) => (a === POOL ? 'Tinyman pool $QWOOP' : a === LOCKER ? 'Locker v2' : a === TREASURY ? 'treasury (self)' : a)
  if (t.payment) return `pay ${algo(t.payment.amount)} -> ${label(t.payment.receiver.toString())} | ${what} | fee ${t.fee}`
  if (t.assetTransfer) {
    const x = t.assetTransfer
    const amt = x.assetIndex === QWOOP ? qw(x.amount) : x.assetIndex === LP ? lp(x.amount) : `${x.amount} of ${x.assetIndex}`
    return `axfer ${amt} -> ${label(x.receiver.toString())} | ${what} | fee ${t.fee}`
  }
  if (t.applicationCall) {
    const a = t.applicationCall
    const app = a.appIndex === TINYMAN ? 'Tinyman v2' : a.appIndex === LOCKER_APP ? 'Locker v2' : `app ${a.appIndex}`
    return `call ${app}.${what} | fee ${t.fee} | assets [${a.foreignAssets.join(',')}] accounts [${a.accounts.map((x) => label(x.toString())).join(',')}] boxes ${a.boxes.length}`
  }
  return t.type
}

function writeGroup(out: string, purpose: string, txns: algosdk.Transaction[], summary: string[], round: bigint, extra: Record<string, unknown>) {
  const f = feeSummary(txns)
  const outflow = txns.reduce((s, t) => s + (t.payment ? t.payment.amount : 0n), 0n)
  const doc = {
    network: 'mainnet',
    purpose,
    createdRound: round.toString(),
    firstValid: txns[0].firstValid.toString(),
    lastValid: txns[0].lastValid.toString(),
    validityRounds: VALIDITY.toString(),
    group: Buffer.from(txns[0].group ?? new Uint8Array()).toString('base64'),
    signer: TREASURY,
    txns: txns.map((t) => Buffer.from(algosdk.encodeUnsignedTransaction(t)).toString('base64')),
    summary,
    falconSurcharge: f.surcharge.toString(),
    treasuryFeesTotal: f.total.toString(),
    treasuryPaymentsTotal: outflow.toString(),
    treasuryOutflowTotal: (outflow + f.total).toString(),
    ...extra,
  }
  writeFileSync(out, JSON.stringify(doc, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2))
  console.log(`\nwrote ${out} (unsigned, valid rounds ${doc.firstValid}-${doc.lastValid}, ~${hours(VALIDITY)} h: rebuild right before signing)`)
}

// ---------------------------------------------------------------- composers
/** The add: [LP opt-in if missing,] axfer $QWOOP -> pool, pay ALGO -> pool, add_liquidity(flexible, minLp). */
function composeAdd(atc: algosdk.AtomicTransactionComposer, sp: SP, a: ReturnType<typeof amounts>, optInLp: boolean, nTreasuryTxns: bigint): string[] {
  const what: string[] = []
  if (optInLp) {
    atc.addTransaction({ txn: algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: TREASURY, receiver: TREASURY, assetIndex: LP, amount: 0n, suggestedParams: withFee(sp, MIN_FEE), note: NOTE_ADD }), signer })
    what.push('LP opt-in (0 to itself)')
  }
  // Tinyman v2 reads the two transfers right before the call: Gtxn[-2] asset 1 ($QWOOP), Gtxn[-1] asset 2 (ALGO)
  atc.addTransaction({ txn: algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: TREASURY, receiver: POOL, assetIndex: QWOOP, amount: a.qwoopIn, suggestedParams: withFee(sp, MIN_FEE), note: NOTE_ADD }), signer })
  what.push('$QWOOP into the pool')
  atc.addTransaction({ txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: TREASURY, receiver: POOL, amount: a.algoIn, suggestedParams: withFee(sp, MIN_FEE), note: NOTE_ADD }), signer })
  what.push('ALGO into the pool')
  // the call: 3 x min fee as Tinyman's SDK for a flexible add (its inner LP transfer and the internal swap of the dust), + Falcon
  atc.addTransaction({
    txn: algosdk.makeApplicationNoOpTxnFromObject({
      sender: TREASURY,
      appIndex: TINYMAN,
      appArgs: [utf8('add_liquidity'), utf8('flexible'), algosdk.bigIntToBytes(a.minLp, 8)],
      accounts: [POOL],
      foreignAssets: [LP],
      suggestedParams: withFee(sp, 3n * MIN_FEE + FALCON_SURCHARGE * nTreasuryTxns),
      note: NOTE_ADD,
    }),
    signer,
  })
  what.push(`add_liquidity("flexible", min ${lp(a.minLp)})`)
  return what
}

async function lockerCosts() {
  // the locker's own readonly answers (a simulation; nothing is sent)
  const sp = await params()
  const atc = new algosdk.AtomicTransactionComposer()
  atc.addMethodCall({ appID: LOCKER_APP, method: M.lockBoxMbr, sender: TREASURY, signer, suggestedParams: withFee(sp, MIN_FEE), methodArgs: [] })
  atc.addMethodCall({ appID: LOCKER_APP, method: M.optInCost, sender: TREASURY, signer, suggestedParams: withFee(sp, MIN_FEE), methodArgs: [] })
  const r = await atc.simulate(algod, new algosdk.modelsv2.SimulateRequest({ txnGroups: [], allowEmptySignatures: true, allowUnnamedResources: true }))
  const [box, optIn] = r.methodResults.map((x) => x.returnValue)
  if (typeof box !== 'bigint' || typeof optIn !== 'bigint') throw new Error('the locker returned no costs')
  return { lockBoxMbr: box, optInCost: optIn }
}

async function lockerState() {
  const app = await algod.getApplicationByID(LOCKER_APP).do()
  let n = 0n
  for (const kv of app.params?.globalState ?? []) if (Buffer.from(kv.key).toString() === 'n') n = BigInt(kv.value.uint)
  let optedIn = true
  try {
    await algod.getApplicationBoxByName(LOCKER_APP, totalBox(LP)).do()
  } catch (e) {
    if ((e as { response?: { status?: number } }).response?.status === 404 || /not found|box not found/i.test(String(e))) optedIn = false
    else throw e
  }
  return { nextId: n, optedIn }
}
const lockBox = (id: bigint) => new Uint8Array([0x6c, ...algosdk.bigIntToBytes(id, 8)])
const totalBox = (asset: bigint) => new Uint8Array([0x74, ...algosdk.bigIntToBytes(asset, 8)])

/** 12 calendar months (or `months`) after the chain's clock, in UTC. */
function unlockAfter(ts: bigint, months: number): bigint {
  const d = new Date(Number(ts) * 1000)
  d.setUTCMonth(d.getUTCMonth() + months)
  const at = BigInt(Math.floor(d.getTime() / 1000))
  if (at > ts + MAX_LOCK_SECONDS - 3_600n) throw new Error('unlock time beyond the locker cap')
  return at
}

/** The lock: [pay optInCost, optIn(LP),] axfer LP -> locker, pay lockBoxMbr, lock(unlockAt). */
function composeLock(
  atc: algosdk.AtomicTransactionComposer,
  sp: SP,
  o: { amount: bigint; unlockAt: bigint; costs: { lockBoxMbr: bigint; optInCost: bigint }; optIn: boolean; nextId: bigint; nTreasuryTxns: bigint },
): string[] {
  const what: string[] = []
  if (o.optIn) {
    const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: TREASURY, receiver: LOCKER, amount: o.costs.optInCost, suggestedParams: withFee(sp, MIN_FEE), note: NOTE_LOCK })
    // optIn sends one inner transaction (the locker's own opt-in, fee 0): 2 x min fee on the call
    atc.addMethodCall({
      appID: LOCKER_APP, method: M.optIn, sender: TREASURY, signer, suggestedParams: withFee(sp, 2n * MIN_FEE), note: NOTE_LOCK,
      methodArgs: [{ txn: pay, signer }, LP], appForeignAssets: [Number(LP)], boxes: [{ appIndex: 0, name: totalBox(LP) }],
    })
    what.push('pay optInCost -> Locker v2 (LP holding + its total box, stays there)', 'locker.optIn(LP)')
  }
  const axfer = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: TREASURY, receiver: LOCKER, assetIndex: LP, amount: o.amount, suggestedParams: withFee(sp, MIN_FEE), note: NOTE_LOCK })
  const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: TREASURY, receiver: LOCKER, amount: o.costs.lockBoxMbr, suggestedParams: withFee(sp, MIN_FEE), note: NOTE_LOCK })
  // the lock id is the counter when it lands: name the next 3 boxes too, so a lock sent meanwhile does not break the group
  const boxes = [0n, 1n, 2n, 3n].map((k) => ({ appIndex: 0, name: lockBox(o.nextId + k) }))
  atc.addMethodCall({
    appID: LOCKER_APP, method: M.lock, sender: TREASURY, signer, suggestedParams: withFee(sp, MIN_FEE + FALCON_SURCHARGE * o.nTreasuryTxns), note: NOTE_LOCK,
    methodArgs: [{ txn: axfer, signer }, { txn: pay, signer }, o.unlockAt], appForeignAssets: [Number(LP)], boxes: [...boxes, { appIndex: 0, name: totalBox(LP) }],
  })
  what.push('LP into the locker', 'pay lockBoxMbr -> Locker v2 (back to the treasury on withdraw)', `locker.lock(unlockAt ${o.unlockAt} = ${iso(o.unlockAt)})`)
  return what
}

function build(atc: algosdk.AtomicTransactionComposer, what: string[], kind: Kind) {
  const txns = atc.buildGroup().map((x) => x.txn)
  verifyGroup(txns, kind)
  return { txns, summary: txns.map((t, i) => `${i}: ${describe(t, what[i] ?? '?')}`) }
}

// ---------------------------------------------------------------- commands
async function plan() {
  checkConstants()
  const algoIn = algoArg()
  const slip = slippageArg()
  const [t, pool, ls, { round, ts }] = await Promise.all([treasury(), readPool(), lockerState(), chainTime()])
  const a = amounts(pool, algoIn, slip)
  const optInLp = t.lp === null
  const nAdd = BigInt(optInLp ? 4 : 3)
  const addFees = (nAdd - 1n) * MIN_FEE + 3n * MIN_FEE + FALCON_SURCHARGE * nAdd
  const price = Number(pool.reserveAsset) / Number(pool.reserveAlgo)
  console.log(`round ${round} (${iso(ts)})`)
  console.log(`\nTinyman v2 pool $QWOOP/ALGO ${POOL}`)
  console.log(`  reserves ${qw(pool.reserveAsset)} + ${algo(pool.reserveAlgo)}; ${price.toFixed(2)} $QWOOP per ALGO; LP issued ${lp(pool.issued)}; fee ${pool.feeBps} bps`)
  console.log(`\nTreasury ${TREASURY}`)
  console.log(`  ${algo(t.algo)} (min balance ${algo(t.minBalance)}), ${qw(t.qwoop)}, LP ${t.lp === null ? 'not opted in (opt-in goes into the add)' : lp(t.lp)}`)
  console.log(`\nAdd: ${algo(a.algoIn)} + ${qw(a.qwoopIn)} (the pool's ratio, $QWOOP rounded down)`)
  console.log(`  expected LP ${lp(a.expectedLp)}, minimum ${lp(a.minLp)} (slippage ${slip} bps)`)
  console.log(`  treasury's share of the pool after: ${pct(a.expectedLp, pool.issued + a.expectedLp)}%`)
  console.log(`  fees ${algo(addFees)} (incl. Falcon surcharge ${algo(FALCON_SURCHARGE * nAdd)}); LP opt-in locks ${optInLp ? algo(ASSET_OPT_IN_MBR) : '0'} of min balance`)
  const algoAfter = t.algo - a.algoIn - addFees
  const qwoopAfter = t.qwoop - a.qwoopIn
  console.log(`\nStays in the treasury: ${algo(algoAfter)} (spendable ${algo(algoAfter - t.minBalance - (optInLp ? ASSET_OPT_IN_MBR : 0n))}), ${qw(qwoopAfter)} (${pct(qwoopAfter, t.qwoop)}% of its $QWOOP)`)
  const costs = await lockerCosts()
  const nLock = BigInt(ls.optedIn ? 3 : 5)
  const lockFees = (ls.optedIn ? 3n : 5n + 1n) * MIN_FEE + FALCON_SURCHARGE * nLock
  const lockPays = costs.lockBoxMbr + (ls.optedIn ? 0n : costs.optInCost)
  const unlockAt = unlockAfter(ts, monthsArg())
  console.log(`\nLock (after the add lands): Locker v2 ${LOCKER_APP}, next lock id ${ls.nextId}, locker opted into LP: ${ls.optedIn ? 'yes' : 'no (optIn goes into the lock group)'}`)
  console.log(`  payments ${algo(lockPays)} (lockBoxMbr ${algo(costs.lockBoxMbr)}, back on withdraw${ls.optedIn ? '' : `; optInCost ${algo(costs.optInCost)}, stays in the locker`}) + fees ${algo(lockFees)}`)
  console.log(`  unlock at ${unlockAt} = ${iso(unlockAt)} (~round ${round + BigInt(Math.round(Number(unlockAt - ts) / BLOCK_S))} at ${BLOCK_S} s/round)`)
  const finalAlgo = algoAfter - lockPays - lockFees
  console.log(`\nAfter both: treasury ${algo(finalAlgo)}; floor ${algo(TREASURY_FLOOR)} + margin ${algo(MARGIN)}`)
  if (finalAlgo - MARGIN < TREASURY_FLOOR) throw new Error(`REFUSED: the treasury would keep ${algo(finalAlgo)}, below ${algo(TREASURY_FLOOR)} + ${algo(MARGIN)} margin`)
  if (qwoopAfter < 0n) throw new Error('REFUSED: not enough $QWOOP in the treasury')
  console.log('checks: all ok')
}

async function addPrep() {
  checkConstants()
  const algoIn = algoArg()
  const slip = slippageArg()
  const [sp, t, pool] = await Promise.all([params(), treasury(), readPool()])
  const a = amounts(pool, algoIn, slip)
  const optInLp = t.lp === null
  const nAdd = BigInt(optInLp ? 4 : 3)
  if (a.qwoopIn > t.qwoop) throw new Error(`REFUSED: the add needs ${qw(a.qwoopIn)}, the treasury holds ${qw(t.qwoop)}`)
  const fees = (nAdd - 1n) * MIN_FEE + 3n * MIN_FEE + FALCON_SURCHARGE * nAdd
  const after = t.algo - a.algoIn - fees - (optInLp ? ASSET_OPT_IN_MBR : 0n)
  if (after - MARGIN < TREASURY_FLOOR) throw new Error(`REFUSED: the treasury would keep ${algo(after)}, below ${algo(TREASURY_FLOOR)} + ${algo(MARGIN)} margin`)
  return { sp, t, pool, a, optInLp, nAdd, slip }
}

async function buildAdd() {
  const out = need('--out')
  const { sp, t, pool, a, optInLp, nAdd, slip } = await addPrep()
  const atc = new algosdk.AtomicTransactionComposer()
  const what = composeAdd(atc, sp, a, optInLp, nAdd)
  const b = build(atc, what, 'add')
  console.log(`POL add at round ${sp.firstValid}: pool ${qw(pool.reserveAsset)} + ${algo(pool.reserveAlgo)}, LP issued ${lp(pool.issued)}`)
  b.summary.forEach((l) => console.log('  ' + l))
  const f = feeSummary(b.txns)
  console.log(`fees: ${algo(f.total)} total = base ${algo(f.base)} + Falcon surcharge ${algo(f.surcharge)} (${nAdd} x ${FALCON_SURCHARGE}, on add_liquidity)`)
  const sim = await simulate(b.txns)
  if (!sim.ok) throw new Error('simulate failed: not written')
  const lpOut = checkInner(sim.grp)
  if (lpOut < a.minLp) throw new Error(`simulate: LP out ${lp(lpOut)} below the minimum ${lp(a.minLp)}: not written`)
  console.log(`  LP to the treasury: ${lp(lpOut)} (expected ${lp(a.expectedLp)}, minimum ${lp(a.minLp)}); no other inner transfer`)
  console.log(`  treasury's share of the pool after: ${pct(lpOut, pool.issued + lpOut)}%`)
  console.log(`  leftover / refund: none (a flexible add puts both sides in; the rounding dust, < 1 $QWOOP base unit of ALGO, is swapped inside the pool)`)
  const algoAfter = t.algo - a.algoIn - f.total
  console.log(`  stays in the treasury: ${algo(algoAfter)}, ${qw(t.qwoop - a.qwoopIn)}`)
  writeGroup(out, `Treasury POL: add ${algo(a.algoIn)} + ${qw(a.qwoopIn)} to the Tinyman v2 $QWOOP pool (min ${lp(a.minLp)})`, b.txns, b.summary, sp.firstValid, {
    kind: 'pol-add', pool: POOL, tinymanApp: TINYMAN.toString(), lpAsset: LP.toString(),
    algoIn: a.algoIn.toString(), qwoopIn: a.qwoopIn.toString(), expectedLp: a.expectedLp.toString(), minLp: a.minLp.toString(),
    simulatedLp: lpOut.toString(), slippageBps: slip.toString(),
    poolBefore: { reserveAsset: pool.reserveAsset.toString(), reserveAlgo: pool.reserveAlgo.toString(), issued: pool.issued.toString() },
  })
}

async function buildLock() {
  checkConstants()
  const out = need('--out')
  const months = monthsArg()
  const [sp, t, ls, costs, { round, ts }] = await Promise.all([params(), treasury(), lockerState(), lockerCosts(), chainTime()])
  const held = t.lp ?? 0n
  const amount = arg('--amount') !== undefined ? BigInt(need('--amount')) : held
  if (amount <= 0n) throw new Error('REFUSED: the treasury holds no LP yet. Send the add first (or preview with: dryrun)')
  if (amount > held) throw new Error(`REFUSED: --amount ${lp(amount)} is above the treasury's ${lp(held)}`)
  const unlockAt = unlockAfter(ts, months)
  const n = BigInt(ls.optedIn ? 3 : 5)
  const atc = new algosdk.AtomicTransactionComposer()
  const what = composeLock(atc, sp, { amount, unlockAt, costs, optIn: !ls.optedIn, nextId: ls.nextId, nTreasuryTxns: n })
  const b = build(atc, what, 'lock')
  console.log(`LP lock at round ${sp.firstValid}: ${lp(amount)} of the treasury's ${lp(held)}, ${months} months, next lock id ${ls.nextId}`)
  b.summary.forEach((l) => console.log('  ' + l))
  const f = feeSummary(b.txns)
  console.log(`fees: ${algo(f.total)} total = base ${algo(f.base)} + Falcon surcharge ${algo(f.surcharge)} (${n} x ${FALCON_SURCHARGE}, on lock)`)
  const sim = await simulate(b.txns)
  if (!sim.ok) throw new Error('simulate failed: not written')
  checkInner(sim.grp)
  const lockId = lockReturn(sim.grp)
  console.log(`  lock id ${lockId ?? '?'} (in this simulation; the real one is the counter when it lands)`)
  console.log(`  unlock at ${unlockAt} = ${iso(unlockAt)} (~round ${round + BigInt(Math.round(Number(unlockAt - ts) / BLOCK_S))}); only the treasury can withdraw, and only after that`)
  writeGroup(out, `Treasury POL: lock ${lp(amount)} in Locker v2 until ${iso(unlockAt)} (${months} months)`, b.txns, b.summary, sp.firstValid, {
    kind: 'pol-lock', locker: LOCKER_APP.toString(), lpAsset: LP.toString(), amount: amount.toString(), unlockAt: unlockAt.toString(), unlockAtIso: iso(unlockAt),
    simulatedLockId: lockId?.toString(),
  })
}

function lockReturn(grp: algosdk.modelsv2.SimulateTransactionGroupResult): bigint | undefined {
  const r = grp.txnResults[grp.txnResults.length - 1].txnResult
  const log = r.logs?.[r.logs.length - 1]
  return log && algosdk.bytesToHex(log.subarray(0, 4)) === '151f7c75' ? algosdk.bytesToBigInt(log.subarray(4, 12)) : undefined
}

/** The add and the lock in ONE simulated group: the lock of exactly the LP the add returns, on the state after the add. */
async function dryrun() {
  const { sp, pool, a, optInLp, slip } = await addPrep()
  const months = monthsArg()
  const [ls, costs, { round, ts }] = await Promise.all([lockerState(), lockerCosts(), chainTime()])
  // pass 1: the add alone, for the LP it returns at this round
  const atc1 = new algosdk.AtomicTransactionComposer()
  composeAdd(atc1, sp, a, optInLp, BigInt(optInLp ? 4 : 3))
  const s1 = await simulate(build(atc1, [], 'add').txns)
  if (!s1.ok) throw new Error('the add fails on its own')
  const lpOut = checkInner(s1.grp)
  // pass 2: add + lock of lpOut
  const nAdd = BigInt(optInLp ? 4 : 3)
  const nLock = BigInt(ls.optedIn ? 3 : 5)
  const unlockAt = unlockAfter(ts, months)
  const atc = new algosdk.AtomicTransactionComposer()
  const w1 = composeAdd(atc, sp, a, optInLp, nAdd)
  const w2 = composeLock(atc, sp, { amount: lpOut, unlockAt, costs, optIn: !ls.optedIn, nextId: ls.nextId, nTreasuryTxns: nLock })
  const b = build(atc, [...w1, ...w2], 'dryrun')
  console.log(`\ndry run at round ${round}: add ${algo(a.algoIn)} + ${qw(a.qwoopIn)} (min ${lp(a.minLp)}, slippage ${slip} bps), then lock ${lp(lpOut)} until ${iso(unlockAt)}`)
  b.summary.forEach((l) => console.log('  ' + l))
  const sim = await simulate(b.txns)
  if (!sim.ok) throw new Error('dry run FAILED')
  const lp2 = checkInner(sim.grp)
  console.log(`  LP to the treasury ${lp(lp2)}, all of it locked; lock id ${lockReturn(sim.grp) ?? '?'} (simulated); pool share ${pct(lp2, pool.issued + lp2)}%`)
  console.log('\nresult: PASS: add -> lock works end to end on today\'s mainnet state (build-add, then build-lock after the add lands)')
  // optional: the lock part alone, as its own group, to check it at the desk before the add exists
  // (sent before the add it fails on chain: the treasury holds no LP; build-lock writes the real one)
  const preview = arg('--lock-preview-out')
  if (preview !== undefined) {
    const lockTxns = b.txns.slice(w1.length).map((t) => {
      const m = t.toEncodingData()
      m.delete('grp')
      return algosdk.Transaction.fromEncodingData(m)
    })
    algosdk.assignGroupID(lockTxns)
    verifyGroup(lockTxns, 'lock')
    writeGroup(preview, `PREVIEW ONLY (dryrun, not for signing): lock ${lp(lpOut)} in Locker v2 until ${iso(unlockAt)}; use build-lock after the add`, lockTxns, b.summary.slice(w1.length).map((s, i) => s.replace(/^\d+:/, `${i}:`)), sp.firstValid, {
      kind: 'pol-lock-preview', locker: LOCKER_APP.toString(), lpAsset: LP.toString(), amount: lpOut.toString(), unlockAt: unlockAt.toString(), unlockAtIso: iso(unlockAt),
    })
  }
}

const commands: Record<string, () => Promise<void>> = { plan, 'build-add': buildAdd, 'build-lock': buildLock, dryrun }
const cmd = commands[process.argv[2] ?? '']
if (!cmd) {
  console.error(`usage: tsx deploy/pol-cli.ts <${Object.keys(commands).join('|')}> [--algo 1000] [--slippage-bps 50] [--months 12] [--amount n] [--out file]`)
  process.exit(1)
}
cmd().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
