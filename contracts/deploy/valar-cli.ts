import algosdk from 'algosdk'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'

/**
 * Valar delegation for the QwoopFactory's app account (mainnet). Builds UNSIGNED groups and runs
 * algod `simulate` only: this script never signs and never sends anything. The treasury (a Pera
 * Quantum / Falcon account) signs the written groups in Pera, after the owner's OK.
 *
 *   npx tsx deploy/valar-cli.ts <command> [options]      (from contracts/)
 *
 * Order:
 *   1. plan                               live state, what group A pays, factory balance vs stake_max
 *   2. pretest                            simulate [pay 2 ALGO, factory.goOnline(dummy keys), eligibility probe]
 *      dryrun                             simulate the whole flow in one group: A + the runner's keys_submit
 *                                         (dummy keys, simulated only) + B; nothing written
 *   3. build-a --out a.json               user_create (if needed) + gas + contract_create; simulated
 *      -> the treasury signs and sends group A
 *   4. keys --del-app <id>                wait until the runner submitted the keys (~321 rounds, ~15 min)
 *   5. build-b --del-app <id> --out b.json  [pay 2 ALGO, factory.goOnline(keys), keys_confirm]; simulated,
 *      refused if anything is off; must land before the confirm deadline (~24 h after group A)
 *      -> the treasury signs and sends group B
 *   `keys` prints the next step for every state.
 *   Recovery / exit: recover --del-app <id> --out r.json [--user-delete]
 *      builds the report call the current state needs, as the Valar UI does (keys_not_submitted if the
 *      runner never sent keys, keys_not_confirmed if we missed the confirm window, contract_expired,
 *      or contract_withdraw for a LIVE contract) + contract_delete (+ user_delete); simulated.
 *      For a LIVE contract: offline --out o.json first (factory.goOffline), wait >= 320 rounds, then recover.
 *   (withdraw / delete build the single calls, for a contract already in the matching state.)
 *
 * Users' funds: the factory pays nothing here. goOnline takes the keyreg fee only out of the
 * treasury's payment in the same group (checkPayment + checkExit in the contract), and this script
 * checks every transaction it builds: sender = treasury, no rekey, no close-out, payments only to
 * the Noticeboard or the factory, app calls only to the Noticeboard or the factory.
 *
 * Falcon: each transaction the treasury signs costs 2 extra min fees to verify. In a group Pera
 * cannot raise fees itself (it would break the group id), so FALCON_SURCHARGE x (treasury-signed
 * txns) is pre-paid on one app call of the group (fee pooling). Simulate with empty signatures does
 * not charge it, so the fee math is printed and written explicitly.
 */

// ---------------------------------------------------------------- constants (mainnet)
const ALGOD = 'https://mainnet-api.4160.nodely.dev'
const NOTICEBOARD = 2713948864n
const FACTORY_APP = 3802288143n
const FACTORY = 'JDZGAZL644WP7MPSE3377YPFRSHKFTLOZF66KVHBCNFQE7NB4BV4AQCIW4'
const TREASURY = 'RIVA7IW4GABEUIL67JV6HUOZGE72GGUJVNBVFQ2DXRKDLFVLXFZ5ZA5TYQ'
const AD = 3685932134n // solarstake.algo, 5 ALGO / 30 days flat
const ROUNDS_DURATION = 3_702_857n // 120 days at 2.8 s, the platform maximum
const STAKE_MAX = 250_000_000_000n // 250,000 ALGO requested; the ad adds its gratis buffer
const TC_SHA256 = '09f2ea6a4af76a9770125165865fd03d831df6b94850ac07fe657a827ef37cf9'
const GO_ONLINE_FEE = 2_000_000n // the network's incentive-eligibility fee, paid by the treasury
const FALCON_SURCHARGE = 2_000n
const VALIDITY = 1_000n // rounds (~47 min): rebuild right before signing
const MIN_FEE = 1_000n
const BLOCK_S = 2.8

// Valar UI constants (valar-user-interface/src/constants/smart-contracts.ts)
const MBR_USER_BOX = 2_500n + 400n * (32n + (4n + 8n + 2n * 32n + 8n * 110n + 8n)) // 400,900
const MBR_VALIDATOR_AD_DELEGATOR_CONTRACT_INCREASE = 100_000n + 100_000n + 992_000n // 1,192,000
const BOX_SIZE_PER_REF = 1024
const BOX_TEMPLATE_D = new Uint8Array([0x64]) // 'd'
const ROLE_DEL = new TextEncoder().encode('del_')

const DC_STATE: Record<string, string> = {
  '01': 'CREATED', '02': 'SET', '03': 'READY (waiting for keys)', '04': 'SUBMITTED (keys in, confirm pending)', '05': 'LIVE',
  '10': 'ENDED_NOT_SUBMITTED', '11': 'ENDED_NOT_CONFIRMED', '12': 'ENDED_LIMITS', '13': 'ENDED_WITHDREW',
  '14': 'ENDED_EXPIRED', '15': 'ENDED_SUSPENDED', '16': 'ENDED_CANNOT_PAY',
}
const AD_STATE: Record<string, string> = { '01': 'CREATED', '02': 'TEMPLATE_LOAD', '03': 'TEMPLATE_LOADED', '04': 'SET', '05': 'READY', '06': 'NOT_READY', '07': 'NOT_LIVE' }

const M = {
  userCreate: algosdk.ABIMethod.fromSignature('user_create(byte[4],pay)void'),
  gas: algosdk.ABIMethod.fromSignature('gas()void'),
  contractCreate: algosdk.ABIMethod.fromSignature(
    'contract_create(address,uint64,uint64,address,application,uint64,uint64,byte[32],address,pay,txn)uint64',
  ),
  keysConfirm: algosdk.ABIMethod.fromSignature('keys_confirm(application,uint64,address,application,uint64)void'),
  contractWithdraw: algosdk.ABIMethod.fromSignature('contract_withdraw(application,uint64,address,application,uint64)void'),
  contractDelete: algosdk.ABIMethod.fromSignature('contract_delete(application,uint64,address,application,uint64)(uint64,uint64)'),
  goOnline: algosdk.ABIMethod.fromSignature('goOnline(pay,byte[32],byte[32],byte[64],uint64,uint64,uint64)void'),
  goOffline: algosdk.ABIMethod.fromSignature('goOffline()void'),
}

const algod = new algosdk.Algodv2('', ALGOD, '')
const NB_ADDR = algosdk.getApplicationAddress(NOTICEBOARD).toString()
const signer = algosdk.makeEmptyTransactionSigner()

// ---------------------------------------------------------------- helpers
const algo = (micro: bigint) => `${(Number(micro) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })} ALGO`
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const u64 = (b: Uint8Array, o: number) => Buffer.from(b).readBigUInt64BE(o)
const addrAt = (b: Uint8Array, o: number) => algosdk.encodeAddress(b.subarray(o, o + 32))
const days = (rounds: bigint) => ((Number(rounds) * BLOCK_S) / 86400).toFixed(2)
const hours = (rounds: bigint) => ((Number(rounds) * BLOCK_S) / 3600).toFixed(1)

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}
function need(name: string): string {
  const v = arg(name)
  if (!v) throw new Error(`missing ${name}`)
  return v
}

async function globals(appId: bigint): Promise<Map<string, Uint8Array | bigint>> {
  const app = await algod.getApplicationByID(appId).do()
  const m = new Map<string, Uint8Array | bigint>()
  for (const kv of app.params?.globalState ?? []) {
    m.set(Buffer.from(kv.key).toString('latin1'), kv.value.type === 1 ? kv.value.bytes : kv.value.uint)
  }
  return m
}
const gb = (g: Map<string, Uint8Array | bigint>, k: string): Uint8Array => {
  const v = g.get(k)
  if (!(v instanceof Uint8Array)) throw new Error(`global ${k} missing or not bytes`)
  return v
}
const gu = (g: Map<string, Uint8Array | bigint>, k: string): bigint => {
  const v = g.get(k)
  if (typeof v !== 'bigint') throw new Error(`global ${k} missing or not uint`)
  return v
}

async function box(appId: bigint, name: Uint8Array): Promise<Uint8Array | null> {
  try {
    return (await algod.getApplicationBoxByName(appId, name).do()).value
  } catch {
    return null
  }
}

/** UserInfo box on the Noticeboard: role(4) dll(8) prev(32) next(32) app_ids(110x8) cnt(8). */
function userApps(b: Uint8Array): bigint[] {
  const ids: bigint[] = []
  for (let i = 0; i < 110; i++) ids.push(u64(b, 76 + i * 8))
  return ids
}

async function account(addr: string) {
  return algod.accountInformation(addr).exclude('all').do()
}

type SP = algosdk.SuggestedParams & { firstValid: bigint; lastValid: bigint }
async function params(): Promise<SP> {
  const sp = await algod.getTransactionParams().do()
  const firstValid = BigInt(sp.firstValid)
  return { ...sp, flatFee: true, fee: MIN_FEE, firstValid, lastValid: firstValid + VALIDITY }
}
const withFee = (sp: SP, fee: bigint): SP => ({ ...sp, flatFee: true, fee })

// ---------------------------------------------------------------- live state
async function readAd() {
  const g = await globals(AD)
  const T = gb(g, 'T'), P = gb(g, 'P'), S = gb(g, 'S'), G = gb(g, 'G'), W = gb(g, 'W')
  return {
    state: hex(gb(g, 'state')),
    owner: addrAt(gb(g, 'val_owner'), 0),
    manager: addrAt(gb(g, 'val_manager'), 0),
    tc: hex(gb(g, 'tc_sha256')),
    roundsSetup: u64(T, 0), roundsConfirm: u64(T, 8), durMin: u64(T, 16), durMax: u64(T, 24), roundMaxEnd: u64(T, 32),
    commission: u64(P, 0), feeRoundMin: u64(P, 8), feeRoundVar: u64(P, 16), feeSetup: u64(P, 24), feeAsset: u64(P, 32),
    stakeMax: u64(S, 0), stakeGratis: u64(S, 8),
    gating: [u64(G, 0), u64(G, 16)],
    warnMax: u64(W, 0), roundsWarning: u64(W, 8),
    cntDel: gu(g, 'cnt_del'), cntDelMax: gu(g, 'cnt_del_max'),
  }
}
type Ad = Awaited<ReturnType<typeof readAd>>

/** Exactly as ValidatorAd.contract_create computes it. */
function pricing(ad: Ad) {
  const feeRoundVar = (ad.feeRoundVar * (STAKE_MAX / 1_000_000n)) / 1_000_000n
  const feeRound = ad.feeRoundMin > feeRoundVar ? ad.feeRoundMin : feeRoundVar
  const feeOperational = (feeRound * ROUNDS_DURATION) / 1000n
  const withGratis = STAKE_MAX + (STAKE_MAX * ad.stakeGratis) / 1_000_000n
  const stakeMaxGiven = withGratis < ad.stakeMax ? withGratis : ad.stakeMax
  return { feeRound, feeOperational, feeTotal: ad.feeSetup + feeOperational, stakeMaxGiven }
}

async function readNoticeboard() {
  const g = await globals(NOTICEBOARD)
  const fees = gb(g, 'noticeboard_fees')
  const dllDel = gb(g, 'dll__del')
  return {
    state: hex(gb(g, 'state')),
    tc: hex(gb(g, 'tc_sha256')),
    commissionMin: u64(fees, 0), delUserReg: u64(fees, 16), delContractCreation: u64(fees, 32),
    dllDelLast: addrAt(dllDel, 40),
    dllDelCount: u64(dllDel, 0),
  }
}

async function factoryState() {
  const g = await globals(FACTORY_APP)
  const acct = await account(FACTORY)
  return {
    nodeOperator: addrAt(gb(g, 'o'), 0),
    liabilities: gu(g, 'l'),
    balance: acct.amount,
    minBalance: acct.minBalance,
    status: acct.status,
    eligible: acct.incentiveEligible ?? false,
    voteLast: acct.participation?.voteLastValid,
  }
}

function checkCommon(nb: Awaited<ReturnType<typeof readNoticeboard>>, ad: Ad, fac: Awaited<ReturnType<typeof factoryState>>, round: bigint): string[] {
  const problems: string[] = []
  if (nb.state !== '02') problems.push(`Noticeboard state ${nb.state}, not SET (02)`)
  if (nb.tc !== TC_SHA256) problems.push(`Noticeboard T&C hash changed: ${nb.tc} (expected ${TC_SHA256}); Lucian must read the new terms`)
  if (ad.tc !== nb.tc) problems.push(`the ad accepted T&C ${ad.tc}, the platform's are ${nb.tc}: contract_create would fail`)
  if (ad.state !== '05') problems.push(`ad state ${AD_STATE[ad.state] ?? ad.state}, not READY`)
  if (ad.cntDel >= ad.cntDelMax) problems.push(`ad is full: ${ad.cntDel}/${ad.cntDelMax}`)
  if (ad.feeAsset !== 0n) problems.push(`ad charges in ASA ${ad.feeAsset}, not ALGO`)
  if (ad.gating.some((a) => a !== 0n)) problems.push(`ad has gating ASAs ${ad.gating.join(',')}`)
  if (ROUNDS_DURATION < ad.durMin || ROUNDS_DURATION > ad.durMax) problems.push(`duration ${ROUNDS_DURATION} outside the ad's ${ad.durMin}-${ad.durMax}`)
  if (round + ROUNDS_DURATION > ad.roundMaxEnd) problems.push(`contract would end after the ad's round_max_end ${ad.roundMaxEnd}`)
  if (STAKE_MAX > ad.stakeMax) problems.push(`stake_max ${STAKE_MAX} above the ad's ${ad.stakeMax}`)
  if (fac.nodeOperator !== TREASURY) problems.push(`factory nodeOperator is ${fac.nodeOperator}, not the treasury`)
  if (fac.balance > pricing(ad).stakeMaxGiven) problems.push(`factory balance ${algo(fac.balance)} above the stake_max it would get`)
  return problems
}

// ---------------------------------------------------------------- group safety + simulate
type Built = { txns: algosdk.Transaction[]; summary: string[] }

/** Every txn: sender treasury, no rekey/close, payments only to NB or factory, calls only to NB or factory. */
function verifyGroup(txns: algosdk.Transaction[], allowAppCreateProbe = false) {
  for (const [i, t] of txns.entries()) {
    const where = `txn ${i}`
    if (t.sender.toString() !== TREASURY) throw new Error(`${where}: sender ${t.sender} is not the treasury`)
    if (t.rekeyTo !== undefined) throw new Error(`${where}: has a rekey`)
    if (t.payment) {
      if (t.payment.closeRemainderTo !== undefined) throw new Error(`${where}: has a close-out`)
      const to = t.payment.receiver.toString()
      if (to !== NB_ADDR && to !== FACTORY) throw new Error(`${where}: pays ${to}, not the Noticeboard or the factory`)
    } else if (t.applicationCall) {
      const id = t.applicationCall.appIndex
      if (id === 0n && allowAppCreateProbe) continue
      if (id !== NOTICEBOARD && id !== FACTORY_APP) throw new Error(`${where}: calls app ${id}`)
      if (t.applicationCall.onComplete !== algosdk.OnApplicationComplete.NoOpOC) throw new Error(`${where}: not a NoOp call`)
    } else {
      throw new Error(`${where}: unexpected type ${t.type}`)
    }
  }
  if (txns.length > 16) throw new Error('group longer than 16')
}

function feeSummary(txns: algosdk.Transaction[]) {
  const total = txns.reduce((s, t) => s + t.fee, 0n)
  const surcharge = FALCON_SURCHARGE * BigInt(txns.length)
  return { total, surcharge, base: total - surcharge }
}

type InnerNode = { txn: algosdk.modelsv2.PendingTransactionResponse; depth: number }
function walkInner(r: algosdk.modelsv2.PendingTransactionResponse, depth = 1, out: InnerNode[] = []): InnerNode[] {
  for (const it of r.innerTxns ?? []) {
    out.push({ txn: it, depth })
    walkInner(it, depth + 1, out)
  }
  return out
}

async function simulate(txns: algosdk.Transaction[], round?: bigint) {
  const stxns = txns.map((txn) => new algosdk.SignedTransaction({ txn }))
  const req = new algosdk.modelsv2.SimulateRequest({
    txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: stxns })],
    allowEmptySignatures: true,
    allowUnnamedResources: false,
    round,
  })
  const res = await algod.simulateTransactions(req).do()
  const grp = res.txnGroups[0]
  const ok = !grp.failureMessage
  console.log(`\nsimulate (round ${res.lastRound}, empty signatures, unnamed resources OFF): ${ok ? 'PASS' : 'FAIL'}`)
  if (!ok) {
    console.log(`  failed at ${JSON.stringify(grp.failedAt?.map(Number))}: ${grp.failureMessage}`)
  }
  if (grp.unnamedResourcesAccessed) console.log('  unnamed resources accessed:', JSON.stringify(grp.unnamedResourcesAccessed.toEncodingData?.() ?? grp.unnamedResourcesAccessed))
  if (grp.appBudgetConsumed !== undefined) console.log(`  app budget consumed: ${grp.appBudgetConsumed} / added ${grp.appBudgetAdded}`)
  return { ok, grp }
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

function describe(t: algosdk.Transaction, method?: string): string {
  if (t.payment) return `pay ${algo(t.payment.amount)} ${t.sender.toString().slice(0, 6)}… -> ${t.payment.receiver.toString() === NB_ADDR ? 'Noticeboard' : t.payment.receiver.toString() === FACTORY ? 'factory' : t.payment.receiver.toString()} | fee ${t.fee}`
  if (t.applicationCall) {
    const a = t.applicationCall
    const app = a.appIndex === NOTICEBOARD ? 'Noticeboard' : a.appIndex === FACTORY_APP ? 'factory' : a.appIndex === 0n ? 'app create (probe)' : `app ${a.appIndex}`
    return `call ${app}.${method ?? '?'} | fee ${t.fee} | apps [${a.foreignApps.join(',')}] accounts [${a.accounts.map((x) => x.toString().slice(0, 6)).join(',')}] boxes ${a.boxes.length}`
  }
  return t.type
}

function build(atc: algosdk.AtomicTransactionComposer, methods: (string | undefined)[], probe = false): Built {
  const txns = atc.buildGroup().map((x) => x.txn)
  verifyGroup(txns, probe)
  return { txns, summary: txns.map((t, i) => `${i}: ${describe(t, methods[i])}`) }
}

/** Group A's calls, added to `atc` (shared by build-a and dryrun). */
async function composeA(atc: algosdk.AtomicTransactionComposer, sp: SP) {
  const round = sp.firstValid
  const [nb, ad, fac] = await Promise.all([readNoticeboard(), readAd(), factoryState()])
  const problems = checkCommon(nb, ad, fac, round)
  if (problems.length) throw new Error(`refused:\n- ${problems.join('\n- ')}`)
  const p = pricing(ad)
  const tPk = algosdk.decodeAddress(TREASURY).publicKey
  const tBox = await box(NOTICEBOARD, tPk)
  const userCreate = tBox === null
  const delAppIdx = userCreate ? 0n : BigInt(userApps(tBox!).findIndex((x) => x === 0n))
  if (delAppIdx < 0n) throw new Error('treasury user box is full')
  const valAppIdx = await valIdx(ad.owner, AD)
  const template = await box(AD, BOX_TEMPLATE_D)
  if (!template) throw new Error('delegator template box not found on the ad')
  const nTemplateRefs = Math.ceil(template.length / BOX_SIZE_PER_REF)
  const nTxns = BigInt((userCreate ? 2 : 0) + 4)
  const methods: string[] = []
  if (userCreate) {
    const payUser = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: TREASURY, receiver: NB_ADDR, amount: MBR_USER_BOX + nb.delUserReg, suggestedParams: withFee(sp, MIN_FEE),
    })
    atc.addMethodCall({
      appID: NOTICEBOARD, method: M.userCreate, sender: TREASURY, signer, suggestedParams: withFee(sp, MIN_FEE),
      methodArgs: [ROLE_DEL, { txn: payUser, signer }],
      boxes: [{ appIndex: 0, name: tPk }, { appIndex: 0, name: algosdk.decodeAddress(nb.dllDelLast).publicKey }],
    })
    methods.push('pay (user box MBR)', 'user_create')
  }
  atc.addMethodCall({
    appID: NOTICEBOARD, method: M.gas, sender: TREASURY, signer, suggestedParams: withFee(sp, MIN_FEE), methodArgs: [],
    boxes: Array.from({ length: nTemplateRefs }, () => ({ appIndex: Number(AD), name: BOX_TEMPLATE_D })),
    appForeignApps: [Number(AD)],
  })
  methods.push('gas')
  const mbrTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: TREASURY, receiver: NB_ADDR, amount: MBR_VALIDATOR_AD_DELEGATOR_CONTRACT_INCREASE + nb.delContractCreation, suggestedParams: withFee(sp, MIN_FEE),
  })
  const feeTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: TREASURY, receiver: NB_ADDR, amount: p.feeTotal, suggestedParams: withFee(sp, MIN_FEE),
  })
  const partnerZero = algosdk.ALGORAND_ZERO_ADDRESS_STRING
  // contract_create: 10 (11 with user_create) x min fee as the Valar UI, + the Falcon surcharge for every treasury txn
  const contractCreateFee = (userCreate ? 11n : 10n) * MIN_FEE + FALCON_SURCHARGE * nTxns
  atc.addMethodCall({
    appID: NOTICEBOARD, method: M.contractCreate, sender: TREASURY, signer, suggestedParams: withFee(sp, contractCreateFee),
    methodArgs: [FACTORY, ROUNDS_DURATION, STAKE_MAX, ad.owner, AD, valAppIdx, delAppIdx, Buffer.from(TC_SHA256, 'hex'), partnerZero, { txn: mbrTxn, signer }, { txn: feeTxn, signer }],
    boxes: [
      { appIndex: 0, name: tPk },
      { appIndex: 0, name: algosdk.decodeAddress(ad.owner).publicKey },
      { appIndex: 0, name: new Uint8Array([...new TextEncoder().encode('partner_'), ...algosdk.decodeAddress(partnerZero).publicKey]) },
    ],
    appAccounts: [FACTORY],
  })
  methods.push('pay (contract MBR)', 'pay (setup + operational fee)', 'contract_create')
  return { methods, ad, p, userCreate, delAppIdx, valAppIdx, nTxns, templateBytes: template.length, nTemplateRefs }
}

type Keys = { vote: Uint8Array; sel: Uint8Array; sp: Uint8Array; first: bigint; last: bigint; dilution: bigint }

/** Group B's calls, added to `atc` (shared by build-b and dryrun). */
function composeB(atc: algosdk.AtomicTransactionComposer, sp: SP, delApp: bigint, delAppIdx: bigint, owner: string, adApp: bigint, valAppIdx: bigint, k: Keys) {
  const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: TREASURY, receiver: FACTORY, amount: GO_ONLINE_FEE, suggestedParams: withFee(sp, MIN_FEE) })
  // goOnline: the inner keyreg pays its own explicit 2 ALGO fee out of the factory, refilled by `pay`; the outer fee covers only itself
  atc.addMethodCall({
    appID: FACTORY_APP, method: M.goOnline, sender: TREASURY, signer, suggestedParams: withFee(sp, MIN_FEE),
    methodArgs: [{ txn: pay, signer }, k.vote, k.sel, k.sp, k.first, k.last, k.dilution],
  })
  // keys_confirm: Noticeboard -> ValidatorAd -> DelegatorContract (2 inner) as the Valar UI (3 x min fee), + Falcon x3
  atc.addMethodCall({
    appID: NOTICEBOARD, method: M.keysConfirm, sender: TREASURY, signer, suggestedParams: withFee(sp, 3n * MIN_FEE + 3n * FALCON_SURCHARGE),
    methodArgs: [delApp, delAppIdx, owner, adApp, valAppIdx],
    boxes: [{ appIndex: 0, name: algosdk.decodeAddress(owner).publicKey }, { appIndex: 0, name: algosdk.decodeAddress(TREASURY).publicKey }],
    appAccounts: [FACTORY],
  })
  return ['pay (goOnline fee)', 'goOnline', 'keys_confirm']
}

// ---------------------------------------------------------------- commands
async function plan() {
  const round = (await algod.status().do()).lastRound
  const [nb, ad, fac, treas] = await Promise.all([readNoticeboard(), readAd(), factoryState(), account(TREASURY)])
  const tBox = await box(NOTICEBOARD, algosdk.decodeAddress(TREASURY).publicKey)
  const p = pricing(ad)
  const userCreate = tBox === null
  console.log(`round ${round}`)
  console.log(`\nNoticeboard ${NOTICEBOARD}: state ${nb.state === '02' ? 'SET' : nb.state}, T&C ${nb.tc}${nb.tc === TC_SHA256 ? ' (as read by Lucian)' : ' CHANGED'}`)
  console.log(`  fees: del_user_reg ${algo(nb.delUserReg)}, del_contract_creation ${algo(nb.delContractCreation)}, platform commission ${Number(nb.commissionMin) / 1e4}% (out of the runner's pay)`)
  console.log(`\nAd ${AD} (solarstake.algo): ${AD_STATE[ad.state] ?? ad.state}, slots ${ad.cntDel}/${ad.cntDelMax}, owner ${ad.owner}, manager ${ad.manager}`)
  console.log(`  price: setup ${algo(ad.feeSetup)}, fee_round_min ${ad.feeRoundMin}, fee_round_var ${ad.feeRoundVar} (milli-uALGO/round), asset ${ad.feeAsset === 0n ? 'ALGO' : ad.feeAsset}`)
  console.log(`  windows: keys within ${ad.roundsSetup} rounds (~${(Number(ad.roundsSetup) * BLOCK_S / 60).toFixed(0)} min), confirm within ${ad.roundsSetup + ad.roundsConfirm} rounds of the start (~${hours(ad.roundsSetup + ad.roundsConfirm)} h)`)
  console.log(`  duration ${ad.durMin}-${ad.durMax} rounds; ad ends at round ${ad.roundMaxEnd} (~${days(ad.roundMaxEnd - round)} days); warnings ${ad.warnMax} every >=${ad.roundsWarning} rounds; gating ${ad.gating.every((x) => x === 0n) ? 'none' : ad.gating.join(',')}`)
  console.log(`\nFactory ${FACTORY_APP} (${FACTORY}): ${algo(fac.balance)}, ${fac.status}, eligible ${fac.eligible}, nodeOperator ${fac.nodeOperator === TREASURY ? 'treasury' : fac.nodeOperator}`)
  console.log(`  min balance ${algo(fac.minBalance)}, liabilities ${algo(fac.liabilities)}`)
  console.log(`Treasury ${TREASURY}: ${algo(treas.amount)} (min ${algo(treas.minBalance)}), auth ${treas.authAddr?.toString() ?? 'none'}, Valar user: ${userCreate ? 'no (user_create goes into group A)' : 'yes'}`)
  console.log(`\nContract: ${ROUNDS_DURATION} rounds (~${days(ROUNDS_DURATION)} days), stake_max requested ${algo(STAKE_MAX)}, given ${algo(p.stakeMaxGiven)} (gratis ${Number(ad.stakeGratis) / 1e4}%)`)
  console.log(`  factory balance ${algo(fac.balance)} = ${((Number(fac.balance) / Number(p.stakeMaxGiven)) * 100).toFixed(1)}% of stake_max ${fac.balance <= p.stakeMaxGiven ? '(ok)' : '(ABOVE: contract_pay would fail)'}`)
  console.log(`  fee_round ${p.feeRound} milli-uALGO/round -> operational ${algo(p.feeOperational)} for the whole duration (~${algo((p.feeRound * 925_714n) / 1000n)} per 30 days)`)

  const nTxns = (userCreate ? 2n : 0n) + 4n
  const contractCreateFee = (userCreate ? 11n : 10n) * MIN_FEE + FALCON_SURCHARGE * nTxns
  const fees = (nTxns - 1n) * MIN_FEE + contractCreateFee
  console.log(`\nGroup A (${nTxns} txns, all signed by the treasury):`)
  let i = 0
  if (userCreate) {
    console.log(`  ${i++}. pay ${algo(MBR_USER_BOX + nb.delUserReg)} -> Noticeboard   user box MBR ${algo(MBR_USER_BOX)} + registration ${algo(nb.delUserReg)}   (MBR back on user_delete)`)
    console.log(`  ${i++}. user_create("del_")`)
  }
  console.log(`  ${i++}. gas()   (box references for the delegator template)`)
  console.log(`  ${i++}. pay ${algo(MBR_VALIDATOR_AD_DELEGATOR_CONTRACT_INCREASE + nb.delContractCreation)} -> Noticeboard   contract MBR (back on contract_delete)`)
  console.log(`  ${i++}. pay ${algo(p.feeTotal)} -> Noticeboard   setup ${algo(ad.feeSetup)} + operational ${algo(p.feeOperational)} (unused part back on contract_withdraw)`)
  console.log(`  ${i++}. contract_create(beneficiary = factory, ${ROUNDS_DURATION} rounds, stake_max ${algo(STAKE_MAX)}, ad ${AD})`)
  const pays = (userCreate ? MBR_USER_BOX + nb.delUserReg : 0n) + MBR_VALIDATOR_AD_DELEGATOR_CONTRACT_INCREASE + nb.delContractCreation + p.feeTotal
  console.log(`  payments ${algo(pays)} + fees ${algo(fees)} (incl. Falcon surcharge ${algo(FALCON_SURCHARGE * nTxns)}) = ${algo(pays + fees)} out of the treasury`)
  console.log(`  of which refundable deposits ${algo((userCreate ? MBR_USER_BOX : 0n) + MBR_VALIDATOR_AD_DELEGATOR_CONTRACT_INCREASE)}`)
  console.log(`Group B later: pay ${algo(GO_ONLINE_FEE)} -> factory (goOnline fee, network), goOnline, keys_confirm; fees ${algo(5n * MIN_FEE + 3n * FALCON_SURCHARGE)}`)
  const problems = checkCommon(nb, ad, fac, round)
  console.log(problems.length ? `\nPROBLEMS:\n- ${problems.join('\n- ')}` : '\nchecks: all ok')
}

async function pretest() {
  const fac = await factoryState()
  const sp = await params()
  const round = sp.firstValid
  if (fac.nodeOperator !== TREASURY) throw new Error('factory nodeOperator is not the treasury')
  const voteFirst = round
  const voteLast = round + 3_000_000n
  const dilution = 1733n // ~sqrt(range), as goal suggests
  const keys = { vote: new Uint8Array(randomBytes(32)), sel: new Uint8Array(randomBytes(32)), sp: new Uint8Array(randomBytes(64)) }
  // probe: an app-create call (simulated only) that asserts the factory's AcctIncentiveEligible flag
  // #pragma version 11; txna Accounts 1; acct_params_get AcctIncentiveEligible; assert; assert; pushint 1
  const probeApproval = new Uint8Array([0x0b, 0x36, 0x1c, 0x01, 0x73, 0x0c, 0x44, 0x44, 0x81, 0x01])
  const probeClear = new Uint8Array([0x0b, 0x81, 0x01])
  const probe = () =>
    algosdk.makeApplicationCreateTxnFromObject({
      sender: TREASURY,
      suggestedParams: withFee(sp, MIN_FEE),
      onComplete: algosdk.OnApplicationComplete.NoOpOC,
      approvalProgram: probeApproval,
      clearProgram: probeClear,
      numGlobalByteSlices: 0, numGlobalInts: 0, numLocalByteSlices: 0, numLocalInts: 0,
      accounts: [FACTORY],
    })

  console.log(`pretest at round ${round}: factory ${algo(fac.balance)} ${fac.status}, eligible ${fac.eligible}`)
  console.log('\n[1] control: the eligibility probe alone (the factory is not eligible today, so it must FAIL)')
  const control = await simulate(algosdk.assignGroupID([probe()]))

  console.log('\n[2] [pay 2 ALGO treasury -> factory, factory.goOnline(dummy keys), probe]: must PASS')
  const atc = new algosdk.AtomicTransactionComposer()
  const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: TREASURY, receiver: FACTORY, amount: GO_ONLINE_FEE, suggestedParams: withFee(sp, MIN_FEE) })
  atc.addMethodCall({
    appID: FACTORY_APP, method: M.goOnline, sender: TREASURY, signer, suggestedParams: withFee(sp, MIN_FEE),
    methodArgs: [{ txn: pay, signer }, keys.vote, keys.sel, keys.sp, voteFirst, voteLast, dilution],
  })
  atc.addTransaction({ txn: probe(), signer })
  const b = build(atc, ['pay', 'goOnline', 'probe'], true)
  b.summary.forEach((l) => console.log('  ' + l))
  const sim = await simulate(b.txns)
  if (sim.ok) {
    const inner = walkInner(sim.grp.txnResults[1].txnResult)
    for (const { txn } of inner) {
      const t = txn.txn.txn
      console.log(`  inner: ${t.type} from ${t.sender.toString().slice(0, 6)}… fee ${t.fee}${t.keyreg ? ` voteFirst ${t.keyreg.voteFirst} voteLast ${t.keyreg.voteLast} dilution ${t.keyreg.voteKeyDilution}` : ''}`)
    }
  }
  console.log(`\nresult: control ${control.ok ? 'PASSED (unexpected: probe does not discriminate)' : 'failed as expected'}; goOnline group ${sim.ok ? 'PASS: checkPayment/checkExit accept it and the factory becomes incentive-eligible' : 'FAIL'}`)
}

/** contract_create's return (ARC-4 log) from a simulate result. */
function createdDelApp(r: algosdk.modelsv2.PendingTransactionResponse): bigint | undefined {
  const log = r.logs?.[r.logs.length - 1]
  return log && hex(log.subarray(0, 4)) === '151f7c75' ? u64(log, 4) : undefined
}

async function buildA() {
  const out = need('--out')
  const sp = await params()
  const round = sp.firstValid
  const atc = new algosdk.AtomicTransactionComposer()
  const a = await composeA(atc, sp)
  const b = build(atc, a.methods)
  console.log(`group A at round ${round}: user_create ${a.userCreate ? 'included' : 'skipped (already a Valar user)'}, val_app_idx ${a.valAppIdx}, del_app_idx ${a.delAppIdx}, template ${a.templateBytes} bytes -> ${a.nTemplateRefs} box refs`)
  b.summary.forEach((l) => console.log('  ' + l))
  const f = feeSummary(b.txns)
  console.log(`fees: ${algo(f.total)} total = base ${algo(f.base)} + Falcon surcharge ${algo(f.surcharge)} (${a.nTxns} x ${FALCON_SURCHARGE}, on contract_create)`)
  const sim = await simulate(b.txns)
  if (!sim.ok) throw new Error('simulate failed: group A not written')
  const r = sim.grp.txnResults[b.txns.length - 1].txnResult
  const delAppId = createdDelApp(r)
  const created = walkInner(r).filter((x) => x.txn.applicationIndex !== undefined && x.txn.applicationIndex > 0n)
  console.log(`  contract_create returned delegator app id ${delAppId ?? '?'} (in this simulation; the real id is assigned when it lands)`)
  console.log(`  apps created inside: ${created.map((x) => x.txn.applicationIndex).join(', ')}; inner txns ${walkInner(r).length}`)
  writeGroup(out, 'Valar group A: register the treasury as delegator (if needed) and create the delegation contract with the factory as beneficiary', b.txns, b.summary, round, {
    ad: AD.toString(), roundsDuration: ROUNDS_DURATION.toString(), stakeMaxRequested: STAKE_MAX.toString(), stakeMaxGiven: a.p.stakeMaxGiven.toString(),
    feeSetup: a.ad.feeSetup.toString(), feeOperational: a.p.feeOperational.toString(), simulatedDelegatorAppId: delAppId?.toString(),
  })
}

/**
 * The whole flow in ONE simulated group, nothing written: group A, the runner's keys_submit (sent by
 * the ad manager, dummy keys, empty signature: simulate only), then group B. Proves on today's
 * mainnet state that keys_confirm accepts the factory made eligible by goOnline in the same group.
 */
async function dryrun() {
  const status = await algod.status().do()
  const at = status.lastRound // simulate "after round at": the group runs in round at + 1
  const sp = await params()
  // pass 1: group A alone, to learn the delegator app id it creates at this round
  const atc1 = new algosdk.AtomicTransactionComposer()
  await composeA(atc1, sp)
  const a1 = atc1.buildGroup().map((x) => x.txn)
  const s1 = await simulate(a1, at)
  if (!s1.ok) throw new Error('group A fails on its own')
  const delApp = createdDelApp(s1.grp.txnResults[a1.length - 1].txnResult)
  if (!delApp) throw new Error('no delegator app id in the simulation')
  const roundStart = at + 1n
  const k: Keys = {
    vote: new Uint8Array(randomBytes(32)), sel: new Uint8Array(randomBytes(32)), sp: new Uint8Array(randomBytes(64)),
    first: roundStart, last: roundStart + ROUNDS_DURATION, dilution: 1925n,
  }
  // pass 2: A + keys_submit + B
  const atc = new algosdk.AtomicTransactionComposer()
  const a = await composeA(atc, sp)
  const ad = a.ad
  const adMgr = ad.manager
  atc.addMethodCall({
    appID: NOTICEBOARD, sender: adMgr, signer, suggestedParams: withFee(sp, 7n * MIN_FEE),
    method: algosdk.ABIMethod.fromSignature('keys_submit(address,application,uint64,address,application,uint64,(uint64,uint64,uint64,byte[32],byte[32],byte[64],address))void'),
    methodArgs: [TREASURY, delApp, a.delAppIdx, ad.owner, AD, a.valAppIdx, [k.first, k.last, k.dilution, k.vote, k.sel, k.sp, FACTORY]],
    boxes: [{ appIndex: 0, name: algosdk.decodeAddress(ad.owner).publicKey }, { appIndex: 0, name: algosdk.decodeAddress(TREASURY).publicKey }],
    appAccounts: [algosdk.ALGORAND_ZERO_ADDRESS_STRING, TREASURY],
  })
  const mB = composeB(atc, sp, delApp, a.delAppIdx, ad.owner, AD, a.valAppIdx, k)
  const txns = atc.buildGroup().map((x) => x.txn)
  const methods = [...a.methods, 'keys_submit (RUNNER, simulated only)', ...mB]
  txns.forEach((t, i) => console.log(`  ${i}: ${describe(t, methods[i])}`))
  // the treasury's own txns must pass the usual checks; the runner's txn is only in this simulation
  verifyGroup(txns.filter((t) => t.sender.toString() === TREASURY))
  console.log(`dry run at round ${at + 1n}: delegator app ${delApp} (simulated), keys for rounds ${k.first}-${k.last}`)
  const sim = await simulate(txns, at)
  if (sim.ok) {
    const kr = walkInner(sim.grp.txnResults[txns.length - 2].txnResult).map((x) => x.txn.txn.txn).find((t) => t.keyreg)
    console.log(`  inner keyreg: ${kr?.sender.toString() === FACTORY ? 'factory' : kr?.sender.toString()}, fee ${kr?.fee}`)
  }
  console.log(`\nresult: ${sim.ok ? 'PASS: create -> keys_submit -> goOnline -> keys_confirm works end to end for the factory as beneficiary' : 'FAIL'}`)
}

async function readDel(delApp: bigint) {
  const g = await globals(delApp)
  const G = gb(g, 'G'), B = gb(g, 'B')
  return {
    state: hex(gb(g, 'state')),
    manager: addrAt(gb(g, 'del_manager'), 0),
    beneficiary: addrAt(gb(g, 'del_beneficiary'), 0),
    adApp: gu(g, 'validator_ad_app_id'),
    nbApp: gu(g, 'noticeboard_app_id'),
    roundStart: gu(g, 'round_start'), roundEnd: gu(g, 'round_end'),
    voteKey: g.has('vote_key') ? gb(g, 'vote_key') : new Uint8Array(32),
    selKey: g.has('sel_key') ? gb(g, 'sel_key') : new Uint8Array(32),
    spKey: g.has('state_proof_key') ? gb(g, 'state_proof_key') : new Uint8Array(64),
    dilution: g.has('vote_key_dilution') ? gu(g, 'vote_key_dilution') : 0n,
    feeRound: u64(G, 8), feeSetup: u64(G, 16), roundsSetup: u64(G, 80), roundsConfirm: u64(G, 88),
    stakeMax: u64(B, 0),
  }
}
const isZero = (b: Uint8Array) => b.every((x) => x === 0)

async function keys() {
  const delApp = BigInt(need('--del-app'))
  const round = (await algod.status().do()).lastRound
  const d = await readDel(delApp)
  const deadline = d.roundStart + d.roundsSetup + d.roundsConfirm
  const submitted = !isZero(d.voteKey) && !isZero(d.selKey)
  console.log(`delegator contract ${delApp} at round ${round}: ${DC_STATE[d.state] ?? d.state}`)
  console.log(`  manager ${d.manager}${d.manager === TREASURY ? ' (treasury)' : ''}, beneficiary ${d.beneficiary}${d.beneficiary === FACTORY ? ' (factory)' : ' (NOT the factory)'}`)
  console.log(`  ad ${d.adApp}, noticeboard ${d.nbApp}, stake_max ${algo(d.stakeMax)}, fee_round ${d.feeRound}`)
  console.log(`  rounds ${d.roundStart}-${d.roundEnd} (~${days(d.roundEnd - d.roundStart)} days)`)
  console.log(`  keys submitted: ${submitted ? 'yes' : 'no'}${round > d.roundStart + d.roundsSetup && !submitted ? ' (LATE: the setup window passed; keys_not_submitted refunds us)' : ''}`)
  if (submitted) {
    console.log(`    vote ${Buffer.from(d.voteKey).toString('base64')}`)
    console.log(`    selection ${Buffer.from(d.selKey).toString('base64')}`)
    console.log(`    state proof ${Buffer.from(d.spKey).toString('base64')}`)
    console.log(`    dilution ${d.dilution}`)
  }
  const left = deadline - round
  console.log(`  confirm deadline round ${deadline}: ${left >= 0n ? `${left} rounds left (~${hours(left)} h)` : 'PASSED'}`)
  const cur = currentState(d, round)
  if (cur.code !== d.state) console.log(`  current state (not yet reported on chain): ${DC_STATE[cur.code]}`)
  console.log(`\nNEXT: ${cur.next}`)
}

/**
 * The state the contract is really in at `round`, as the Valar UI computes it (queries/delegator-contracts.ts):
 * a window that passed is an ENDED state nobody reported yet. Plus the next step for us.
 */
function currentState(d: Awaited<ReturnType<typeof readDel>>, round: bigint): { code: string; next: string } {
  const setupEnd = d.roundStart + d.roundsSetup
  const confirmEnd = setupEnd + d.roundsConfirm
  const id = `--del-app <id>`
  switch (d.state) {
    case '03':
      return round >= setupEnd
        ? { code: '10', next: `the runner never submitted the keys: run recover ${id} (keys_not_submitted refunds setup + operational fee, then contract_delete returns the MBR)` }
        : { code: '03', next: `waiting for the runner's keys (${setupEnd - round} rounds left, ~${(Number(setupEnd - round) * BLOCK_S / 60).toFixed(0)} min); run keys again. If the window passes, run recover` }
    case '04':
      return round >= confirmEnd
        ? { code: '11', next: `the confirm window passed: run recover ${id} (keys_not_confirmed refunds the operational fee; the setup fee is the runner's)` }
        : { code: '04', next: `keys are in: run build-b ${id} --out b.json NOW and have the treasury sign it (${confirmEnd - round} rounds left, ~${hours(confirmEnd - round)} h)` }
    case '05':
      return round >= d.roundEnd
        ? { code: '14', next: `the contract expired: run recover ${id} (contract_expired + contract_delete); renew first if staking should go on` }
        : { code: '05', next: `LIVE until round ${d.roundEnd} (~${days(d.roundEnd - round)} days). To stop early: offline --out o.json, wait >= 320 rounds, then recover ${id}` }
    default:
      return Number.parseInt(d.state, 16) >= 0x10
        ? { code: d.state, next: `ended: run recover ${id} (contract_delete returns what is left and the MBR)` }
        : { code: d.state, next: 'unexpected state: do nothing, check the contract by hand' }
  }
}

/**
 * Recovery / exit, as the Valar UI's contractDelete (+ contractWithdraw): the report call the
 * contract's current state needs (keys_not_submitted, keys_not_confirmed, contract_expired, or
 * contract_withdraw for a LIVE one), then contract_delete, then user_delete with --user-delete when
 * it was the treasury's only contract. One group, simulated, written only if it passes.
 */
async function recover() {
  const delApp = BigInt(need('--del-app'))
  const out = need('--out')
  const withUserDelete = process.argv.includes('--user-delete')
  const sp = await params()
  const round = sp.firstValid
  const d = await readDel(delApp)
  if (d.nbApp !== NOTICEBOARD) throw new Error(`contract belongs to noticeboard ${d.nbApp}`)
  if (d.manager !== TREASURY) throw new Error(`manager ${d.manager} is not the treasury`)
  const cur = currentState(d, round)
  const owner = addrAt(gb(await globals(d.adApp), 'val_owner'), 0)
  const di = await delIdx(delApp)
  const vi = await valIdx(owner, d.adApp)
  const partner = addrAt(gb(await globals(delApp), 'G'), 32)
  const boxes = [{ appIndex: 0, name: algosdk.decodeAddress(owner).publicKey }, { appIndex: 0, name: algosdk.decodeAddress(TREASURY).publicKey }]
  const reportArgs = [TREASURY, delApp, di, owner, d.adApp, vi]
  const atc = new algosdk.AtomicTransactionComposer()
  const methods: string[] = []
  const sig = (name: string) => algosdk.ABIMethod.fromSignature(`${name}(address,application,uint64,address,application,uint64)void`)

  let report: { name: string; fee: bigint } | null = null
  if (d.state === '03' && cur.code === '10') report = { name: 'keys_not_submitted', fee: 6n }
  else if (d.state === '04' && cur.code === '11') report = { name: 'keys_not_confirmed', fee: 6n }
  else if (d.state === '05' && cur.code === '14') report = { name: 'contract_expired', fee: 7n }
  else if (d.state === '05') {
    // LIVE, not expired: a graceful withdraw, but only once the factory no longer votes with these keys
    const fac = await algod.accountInformation(FACTORY).exclude('all').do()
    const votesWithThese = fac.status === 'Online' && fac.participation !== undefined && hex(fac.participation.voteParticipationKey) === hex(d.voteKey)
    if (votesWithThese) throw new Error('the factory is still online with this contract\'s keys: run offline first, wait >= 320 rounds, then recover')
  } else if (Number.parseInt(d.state, 16) < 0x10) {
    throw new Error(`nothing to recover yet: ${cur.next}`)
  }

  const nTxns = BigInt((report || d.state === '05' ? 1 : 0) + 1 + (withUserDelete ? 1 : 0))
  if (report) {
    atc.addMethodCall({
      appID: NOTICEBOARD, method: sig(report.name), sender: TREASURY, signer, suggestedParams: withFee(sp, report.fee * MIN_FEE),
      methodArgs: reportArgs, boxes, appAccounts: [TREASURY, partner],
    })
    methods.push(report.name)
  } else if (d.state === '05') {
    atc.addMethodCall({
      appID: NOTICEBOARD, method: M.contractWithdraw, sender: TREASURY, signer, suggestedParams: withFee(sp, 6n * MIN_FEE),
      methodArgs: [delApp, di, owner, d.adApp, vi], boxes, appAccounts: [partner],
    })
    methods.push('contract_withdraw')
  }
  // contract_delete: 6 x min fee as the Valar UI; it carries the Falcon surcharge for the whole group
  atc.addMethodCall({
    appID: NOTICEBOARD, method: M.contractDelete, sender: TREASURY, signer, suggestedParams: withFee(sp, 6n * MIN_FEE + FALCON_SURCHARGE * nTxns),
    methodArgs: [delApp, di, owner, d.adApp, vi], boxes,
  })
  methods.push('contract_delete')
  if (withUserDelete) {
    const tBox = await box(NOTICEBOARD, algosdk.decodeAddress(TREASURY).publicKey)
    if (!tBox) throw new Error('treasury is not a Valar user')
    const others = userApps(tBox).filter((x) => x !== 0n && x !== delApp)
    if (others.length) throw new Error(`--user-delete refused: the treasury still has contracts ${others.join(', ')}`)
    const prev = addrAt(tBox, 12), next = addrAt(tBox, 44)
    const uBoxes = [{ appIndex: 0, name: algosdk.decodeAddress(TREASURY).publicKey }]
    for (const a of [prev, next]) if (a !== algosdk.ALGORAND_ZERO_ADDRESS_STRING) uBoxes.push({ appIndex: 0, name: algosdk.decodeAddress(a).publicKey })
    atc.addMethodCall({ appID: NOTICEBOARD, method: algosdk.ABIMethod.fromSignature('user_delete()void'), sender: TREASURY, signer, suggestedParams: withFee(sp, 2n * MIN_FEE), methodArgs: [], boxes: uBoxes })
    methods.push('user_delete')
  }
  const b = build(atc, methods)
  console.log(`recover ${delApp} at round ${round}: on chain ${DC_STATE[d.state] ?? d.state}, current ${DC_STATE[cur.code] ?? cur.code}`)
  b.summary.forEach((l) => console.log('  ' + l))
  const f = feeSummary(b.txns)
  console.log(`fees: ${algo(f.total)} total = base ${algo(f.base)} + Falcon surcharge ${algo(f.surcharge)} (on contract_delete)`)
  const sim = await simulate(b.txns)
  if (!sim.ok) throw new Error('simulate failed: not written')
  const delIdxInGroup = methods.indexOf('contract_delete')
  const r = sim.grp.txnResults[delIdxInGroup].txnResult
  const log = r.logs?.[r.logs.length - 1]
  const back = log && hex(log.subarray(0, 4)) === '151f7c75' ? u64(log, 4) : undefined
  const toTreasury = (res: algosdk.modelsv2.PendingTransactionResponse) =>
    walkInner(res).map((x) => x.txn.txn.txn).filter((t) => t.payment && t.payment.receiver.toString() === TREASURY).reduce((s, t) => s + t.payment!.amount, 0n)
  const refunded = sim.grp.txnResults.reduce((s, x) => s + toTreasury(x.txnResult), 0n)
  console.log(`  contract_delete returns remaining ${back !== undefined ? algo(back) : '?'}; all payments back to the treasury in this group: ${algo(refunded)}`)
  writeGroup(out, `Valar recovery for ${delApp}: ${methods.join(' + ')}`, b.txns, b.summary, round, { delApp: delApp.toString(), simulatedRefundToTreasury: refunded.toString() })
}

async function delIdx(delApp: bigint): Promise<bigint> {
  const b = await box(NOTICEBOARD, algosdk.decodeAddress(TREASURY).publicKey)
  if (!b) throw new Error('treasury is not a Valar user')
  const i = userApps(b).findIndex((x) => x === delApp)
  if (i < 0) throw new Error(`delegator app ${delApp} not in the treasury's list`)
  return BigInt(i)
}
async function valIdx(owner: string, adApp: bigint): Promise<bigint> {
  const b = await box(NOTICEBOARD, algosdk.decodeAddress(owner).publicKey)
  if (!b) throw new Error('owner box not found')
  const i = userApps(b).findIndex((x) => x === adApp)
  if (i < 0) throw new Error('ad not in owner list')
  return BigInt(i)
}

async function buildB() {
  const delApp = BigInt(need('--del-app'))
  const out = need('--out')
  const sp = await params()
  const round = sp.firstValid
  const [d, fac] = await Promise.all([readDel(delApp), factoryState()])
  const adG = await globals(d.adApp)
  const owner = addrAt(gb(adG, 'val_owner'), 0)
  const deadline = d.roundStart + d.roundsSetup + d.roundsConfirm
  const problems: string[] = []
  if (d.nbApp !== NOTICEBOARD) problems.push(`contract belongs to noticeboard ${d.nbApp}`)
  if (d.adApp !== AD) problems.push(`contract is on ad ${d.adApp}, expected ${AD}`)
  if (d.state !== '04') problems.push(`state ${DC_STATE[d.state] ?? d.state}, not SUBMITTED`)
  if (d.manager !== TREASURY) problems.push(`manager ${d.manager} is not the treasury`)
  if (d.beneficiary !== FACTORY) problems.push(`beneficiary ${d.beneficiary} is not the factory (the keys were made for it)`)
  if (isZero(d.voteKey) || isZero(d.selKey) || isZero(d.spKey)) problems.push('keys missing')
  if (d.dilution === 0n) problems.push('dilution 0')
  if (!(d.roundEnd > round)) problems.push(`vote range ends at ${d.roundEnd}, already past`)
  if (d.roundStart > round + 1n) problems.push(`vote range starts at ${d.roundStart}, in the future`)
  if (d.roundEnd - d.roundStart > 16_777_215n) problems.push('vote range longer than the protocol allows')
  if (round + VALIDITY > deadline) problems.push(`confirm deadline ${deadline} falls inside the validity window: ${deadline - round} rounds left`)
  if (fac.balance > d.stakeMax) problems.push(`factory balance ${algo(fac.balance)} above stake_max ${algo(d.stakeMax)}`)
  if (fac.nodeOperator !== TREASURY) problems.push('factory nodeOperator is not the treasury')
  if (problems.length) throw new Error(`refused:\n- ${problems.join('\n- ')}`)

  const di = await delIdx(delApp)
  const vi = await valIdx(owner, d.adApp)
  const atc = new algosdk.AtomicTransactionComposer()
  const methods = composeB(atc, sp, delApp, di, owner, d.adApp, vi, {
    vote: d.voteKey, sel: d.selKey, sp: d.spKey, first: d.roundStart, last: d.roundEnd, dilution: d.dilution,
  })
  const b = build(atc, methods)
  if (b.txns[0].payment?.amount !== GO_ONLINE_FEE) throw new Error('payment is not exactly 2,000,000 uALGO')
  console.log(`group B at round ${round}: del_app_idx ${di}, val_app_idx ${vi}, deadline ${deadline} (${deadline - round} rounds, ~${hours(deadline - round)} h)`)
  b.summary.forEach((l) => console.log('  ' + l))
  const f = feeSummary(b.txns)
  console.log(`fees: ${algo(f.total)} total = base ${algo(f.base)} + Falcon surcharge ${algo(f.surcharge)} (on keys_confirm)`)
  const sim = await simulate(b.txns)
  if (!sim.ok) throw new Error('simulate failed: group B not written')
  const inner = walkInner(sim.grp.txnResults[1].txnResult).map((x) => x.txn.txn.txn)
  const kr = inner.find((t) => t.keyreg)
  if (!kr || kr.fee !== GO_ONLINE_FEE || kr.sender.toString() !== FACTORY) throw new Error('simulate: the inner keyreg is not the factory paying exactly 2 ALGO')
  if (hex(kr.keyreg!.voteKey!) !== hex(d.voteKey) || kr.keyreg!.voteFirst !== d.roundStart || kr.keyreg!.voteLast !== d.roundEnd) throw new Error('simulate: inner keyreg keys differ')
  console.log(`  inner keyreg: factory, fee ${kr.fee}, rounds ${kr.keyreg!.voteFirst}-${kr.keyreg!.voteLast}, keys match the contract`)
  writeGroup(out, `Valar group B: factory goOnline with the runner's keys + keys_confirm for delegator contract ${delApp}`, b.txns, b.summary, round, {
    delApp: delApp.toString(), confirmDeadline: deadline.toString(),
  })
}

async function offline() {
  const out = need('--out')
  const sp = await params()
  const atc = new algosdk.AtomicTransactionComposer()
  // outer fee covers the inner keyreg (fee 0) by pooling, + Falcon surcharge
  atc.addMethodCall({ appID: FACTORY_APP, method: M.goOffline, sender: TREASURY, signer, suggestedParams: withFee(sp, 2n * MIN_FEE + FALCON_SURCHARGE), methodArgs: [] })
  const b = build(atc, ['goOffline'])
  b.summary.forEach((l) => console.log('  ' + l))
  console.log('note: a lone transaction; Pera may add its own Falcon surcharge on top (it is already included here)')
  const sim = await simulate(b.txns)
  if (!sim.ok) throw new Error('simulate failed: not written')
  writeGroup(out, 'factory goOffline (before contract_withdraw; wait >= 320 rounds after it lands)', b.txns, b.summary, sp.firstValid, {})
}

async function exitCall(kind: 'withdraw' | 'delete') {
  const delApp = BigInt(need('--del-app'))
  const out = need('--out')
  const sp = await params()
  const d = await readDel(delApp)
  if (d.manager !== TREASURY) throw new Error('not managed by the treasury')
  const owner = addrAt(gb(await globals(d.adApp), 'val_owner'), 0)
  const di = await delIdx(delApp)
  const vi = await valIdx(owner, d.adApp)
  const atc = new algosdk.AtomicTransactionComposer()
  const boxes = [{ appIndex: 0, name: algosdk.decodeAddress(TREASURY).publicKey }, { appIndex: 0, name: algosdk.decodeAddress(owner).publicKey }]
  atc.addMethodCall({
    appID: NOTICEBOARD, method: kind === 'withdraw' ? M.contractWithdraw : M.contractDelete, sender: TREASURY, signer,
    suggestedParams: withFee(sp, 6n * MIN_FEE + FALCON_SURCHARGE), methodArgs: [delApp, di, owner, d.adApp, vi], boxes,
    appAccounts: kind === 'withdraw' ? [algosdk.ALGORAND_ZERO_ADDRESS_STRING] : [],
  })
  const b = build(atc, [kind === 'withdraw' ? 'contract_withdraw' : 'contract_delete'])
  console.log(`contract ${delApp}: ${DC_STATE[d.state] ?? d.state}`)
  b.summary.forEach((l) => console.log('  ' + l))
  const sim = await simulate(b.txns)
  if (!sim.ok) throw new Error('simulate failed: not written')
  writeGroup(out, `Valar contract_${kind} for ${delApp}`, b.txns, b.summary, sp.firstValid, { delApp: delApp.toString() })
}

const commands: Record<string, () => Promise<void>> = {
  plan, pretest, dryrun, 'build-a': buildA, keys, 'build-b': buildB, offline,
  withdraw: () => exitCall('withdraw'), delete: () => exitCall('delete'), recover,
}
const cmd = commands[process.argv[2] ?? '']
if (!cmd) {
  console.error(`usage: tsx deploy/valar-cli.ts <${Object.keys(commands).join('|')}> [--out file] [--del-app id]`)
  process.exit(1)
}
cmd().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
