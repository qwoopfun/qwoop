/**
 * Role combinations on a LocalNet (AlgoKit, localhost), scanned by the same code the library ships.
 *
 * Each case creates an ASA with a set of roles (a wallet, a rekeyed account, an application that can
 * be updated, one that cannot, nothing), sends what a real token would (an opt-in, a transfer, a
 * signature from the rekeyed account), then scans it through algod and the indexer and checks the
 * levels the methodology promises. Nothing here touches testnet or mainnet.
 *
 *     npx tsx packages/asa-risk/scripts/localnet-roles.ts
 */
import algosdk from 'algosdk'
import { createRestReader } from '../src/readers/rest.js'
import type { Fact, RiskReport } from '../src/report.js'
import { scan } from '../src/scan.js'

const TOKEN = 'a'.repeat(64) // AlgoKit LocalNet's well-known development token, not a secret
const ALGOD = 'http://localhost:4001'
const INDEXER = 'http://localhost:8980'
const algod = new algosdk.Algodv2(TOKEN, 'http://localhost', 4001)
const kmd = new algosdk.Kmd(TOKEN, 'http://localhost', 4002)

const genesis = (await algod.versionsCheck().do()).genesisId
if (genesis !== 'dockernet-v1') throw new Error(`refusing to run on ${genesis}: LocalNet only`)

async function funded(): Promise<algosdk.Account> {
  const { wallets } = await kmd.listWallets()
  const w = wallets.find((x: { name: string }) => x.name === 'unencrypted-default-wallet')
  const { wallet_handle_token: h } = await kmd.initWalletHandle(w.id, '')
  const { addresses } = await kmd.listKeys(h)
  const info = await Promise.all(addresses.map((a: string) => algod.accountInformation(a).do()))
  const rich = addresses[info.reduce((best, x, i) => (x.amount > info[best]!.amount ? i : best), 0)]
  const { private_key } = await kmd.exportKey(h, '', rich)
  return { addr: algosdk.Address.fromString(rich), sk: new Uint8Array(private_key) }
}

async function send(txn: algosdk.Transaction, sk: Uint8Array) {
  const { txid } = await algod.sendRawTransaction(txn.signTxn(sk)).do()
  return algosdk.waitForConfirmation(algod, txid, 10)
}
const sp = () => algod.getTransactionParams().do()
const compile = async (src: string) => new Uint8Array(Buffer.from((await algod.compile(src).do()).result, 'base64'))

const boss = await funded()
async function wallet(algo = 2_000_000): Promise<algosdk.Account> {
  const a = algosdk.generateAccount()
  await send(algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: boss.addr, receiver: a.addr, amount: algo, suggestedParams: await sp() }), boss.sk)
  return a
}

/**
 * An application whose account signs, as a real one does: a NoOp call with an address as its first
 * argument makes it send that address a 0-ALGO inner payment from that address (its own account, or
 * one rekeyed to it). `updatable` installs `int 1` for update and delete; otherwise both are rejected.
 */
async function app(updatable: boolean, o: { by?: algosdk.Account; silent?: boolean } = {}): Promise<{ id: bigint; addr: string }> {
  const approval = await compile(`#pragma version 10
txn OnCompletion
int NoOp
==
bz other
txn NumAppArgs
bz done
itxn_begin
int pay
itxn_field TypeEnum
txna ApplicationArgs 0
itxn_field Sender
txna ApplicationArgs 0
itxn_field Receiver
int 0
itxn_field Amount
int 0
itxn_field Fee
itxn_submit
done:
int 1
return
other:
${updatable ? 'int 1' : 'txn OnCompletion\nint UpdateApplication\n==\ntxn OnCompletion\nint DeleteApplication\n==\n||\n!'}
return
`)
  const clear = await compile('#pragma version 10\nint 1\n')
  const r = await send(
    algosdk.makeApplicationCreateTxnFromObject({ sender: (o.by ?? boss).addr, approvalProgram: approval, clearProgram: clear, numGlobalByteSlices: 0, numGlobalInts: 0, numLocalByteSlices: 0, numLocalInts: 0, onComplete: algosdk.OnApplicationComplete.NoOpOC, suggestedParams: await sp() }),
    (o.by ?? boss).sk,
  )
  const id = r.applicationIndex!
  const addr = algosdk.getApplicationAddress(id).toString()
  await send(algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: boss.addr, receiver: addr, amount: 1_000_000, suggestedParams: await sp() }), boss.sk)
  // silent: never signs, so nothing on chain links its address back to it but its creator
  if (!o.silent) await act(id, addr)
  return { id, addr }
}

/** The application signs once for `from` (its own address or an account rekeyed to it). */
async function act(appId: bigint, from: string) {
  const params = { ...(await sp()), flatFee: true, fee: 2000n }
  await send(
    algosdk.makeApplicationNoOpTxnFromObject({ sender: boss.addr, appIndex: appId, appArgs: [algosdk.decodeAddress(from).publicKey], accounts: [from], suggestedParams: params }),
    boss.sk,
  )
}

/** A wallet rekeyed to another key, which then signs one payment for it (so the signer can be read). */
async function rekeyed(): Promise<{ acct: algosdk.Account; signer: algosdk.Account }> {
  const acct = await wallet()
  const signer = await wallet()
  await send(algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: acct.addr, receiver: acct.addr, amount: 0, rekeyTo: signer.addr, suggestedParams: await sp() }), acct.sk)
  await send(algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: acct.addr, receiver: acct.addr, amount: 0, suggestedParams: await sp() }), signer.sk)
  return { acct, signer }
}

/** A wallet rekeyed to an application's address, which then signs for it once through that application. */
async function rekeyedToApp(updatable: boolean): Promise<string> {
  const acct = await wallet()
  const a = await app(updatable)
  await send(algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: acct.addr, receiver: acct.addr, amount: 0, rekeyTo: a.addr, suggestedParams: await sp() }), acct.sk)
  await act(a.id, acct.addr.toString())
  return acct.addr.toString()
}

interface Roles {
  manager?: string
  reserve?: string
  freeze?: string
  clawback?: string
  defaultFrozen?: boolean
}
type Level = 'info' | 'notice' | 'attention'
interface Case {
  name: string
  roles: () => Promise<Roles>
  /** Expected levels; a fact left out is not checked. */
  expect: Partial<Record<'clawback' | 'freeze' | 'defaultFrozen' | 'manager' | 'roleAccounts', Level>>
  /** The creator keeps every unit and the manager destroys the asset before the scan. */
  destroy?: boolean
  /** After creation: empty manager, freeze and clawback (an acfg with no role at all would destroy the asset, so the reserve stays). */
  emptyAfter?: boolean
}

let creator: algosdk.Account
async function create(c: Case): Promise<bigint> {
  creator = await wallet(5_000_000)
  const r = await c.roles()
  const res = await send(
    algosdk.makeAssetCreateTxnWithSuggestedParamsFromObject({
      sender: creator.addr,
      total: 1_000_000_000n,
      decimals: 6,
      defaultFrozen: r.defaultFrozen ?? false,
      assetName: `Roles ${c.name.slice(0, 20)}`,
      unitName: 'ROLES',
      manager: r.manager,
      reserve: r.reserve,
      freeze: r.freeze,
      clawback: r.clawback,
      suggestedParams: await sp(),
    }),
    creator.sk,
  )
  const id = res.assetIndex!
  // a holder, so the token is in circulation
  const holder = await wallet()
  await send(algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: holder.addr, receiver: holder.addr, assetIndex: id, amount: 0, suggestedParams: await sp() }), holder.sk)
  if (c.destroy) {
    await send(algosdk.makeAssetDestroyTxnWithSuggestedParamsFromObject({ sender: creator.addr, assetIndex: id, suggestedParams: await sp() }), creator.sk)
    return id
  }
  if (!r.defaultFrozen) await send(algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: creator.addr, receiver: holder.addr, assetIndex: id, amount: 100_000_000n, suggestedParams: await sp() }), creator.sk)
  if (c.emptyAfter) {
    await send(algosdk.makeAssetConfigTxnWithSuggestedParamsFromObject({ sender: creator.addr, assetIndex: id, reserve: r.reserve, strictEmptyAddressChecking: false, suggestedParams: await sp() }), creator.sk)
  }
  return id
}

const me = () => creator.addr.toString()
const CASES: Case[] = [
  { name: 'no roles', roles: async () => ({}), expect: { clawback: 'info', freeze: 'info', manager: 'info', defaultFrozen: 'info' } },
  { name: 'every role on the creator wallet', roles: async () => ({ manager: me(), reserve: me(), freeze: me(), clawback: me() }), expect: { clawback: 'attention', freeze: 'attention' } },
  { name: 'roles emptied after launch', roles: async () => ({ manager: me(), reserve: me(), freeze: me(), clawback: me() }), emptyAfter: true, expect: { clawback: 'info', freeze: 'info', manager: 'info' } },
  { name: 'clawback only, on a wallet', roles: async () => ({ clawback: me() }), expect: { clawback: 'attention', freeze: 'info' } },
  { name: 'freeze only, on a wallet', roles: async () => ({ freeze: me() }), expect: { freeze: 'attention', clawback: 'info' } },
  { name: 'default frozen with a freeze', roles: async () => ({ freeze: me(), defaultFrozen: true }), expect: { defaultFrozen: 'notice', freeze: 'attention' } },
  { name: 'default frozen, no freeze', roles: async () => ({ defaultFrozen: true }), expect: { defaultFrozen: 'attention' } },
  {
    name: 'clawback on a rekeyed wallet',
    roles: async () => ({ clawback: (await rekeyed()).acct.addr.toString() }),
    expect: { clawback: 'attention' },
  },
  { name: 'clawback rekeyed to an updatable app', roles: async () => ({ clawback: await rekeyedToApp(true) }), expect: { clawback: 'attention', roleAccounts: 'attention' } },
  { name: 'clawback on an updatable app', roles: async () => ({ clawback: (await app(true)).addr }), expect: { clawback: 'attention', roleAccounts: 'attention' } },
  { name: 'clawback on an immutable app', roles: async () => ({ clawback: (await app(false)).addr }), expect: { clawback: 'attention', roleAccounts: 'info' } },
  { name: 'clawback rekeyed to an immutable app', roles: async () => ({ clawback: await rekeyedToApp(false) }), expect: { clawback: 'attention', roleAccounts: 'info' } },
  // the manager fact weighs what the role can reach; who holds it (an application someone can change) is roleAccounts' notice
  { name: 'manager on an updatable app, no freeze/clawback', roles: async () => ({ manager: (await app(true)).addr }), expect: { manager: 'info', roleAccounts: 'notice', clawback: 'info', freeze: 'info' } },
  { name: 'manager on an immutable app, no freeze/clawback', roles: async () => ({ manager: (await app(false)).addr }), expect: { manager: 'info', roleAccounts: 'info' } },
  // an application that never signed: found among the applications the token's creator made
  { name: 'clawback on a creator updatable app, never signed', roles: async () => ({ clawback: (await app(true, { by: creator, silent: true })).addr }), expect: { clawback: 'attention', roleAccounts: 'attention' } },
  { name: 'manager on a creator updatable app, never signed', roles: async () => ({ manager: (await app(true, { by: creator, silent: true })).addr }), expect: { manager: 'info', roleAccounts: 'notice' } },
  { name: 'clawback on a creator immutable app, never signed', roles: async () => ({ clawback: (await app(false, { by: creator, silent: true })).addr }), expect: { clawback: 'attention', roleAccounts: 'info' } },
  { name: 'destroyed by its manager, the creator holding all', roles: async () => ({ manager: me() }), destroy: true, expect: {} },
]

const fact = (r: RiskReport, code: string) => r.facts.find((f) => f.code === code) as Fact
async function indexerAt(round: bigint) {
  for (let i = 0; i < 60; i++) {
    const h = (await (await fetch(`${INDEXER}/health`)).json()) as { round: number }
    if (BigInt(h.round) >= round) return
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error('the LocalNet indexer did not catch up')
}

let bad = 0
for (const c of CASES) {
  const id = await create(c)
  await indexerAt(BigInt((await algod.status().do()).lastRound))
  const reader = createRestReader({ algod: ALGOD, indexer: INDEXER, token: TOKEN, maxCalls: 25, maxMs: 30_000 })
  const r = await scan(reader, id.toString())
  const seen = Object.fromEntries(['clawback', 'freeze', 'defaultFrozen', 'manager', 'roleAccounts'].map((k) => [k, fact(r, k)?.status === 'ok' ? fact(r, k).level : fact(r, k)?.status]))
  const wrong = Object.entries(c.expect).filter(([k, v]) => seen[k] !== v)
  // a destroyed asset stops after level 1, its roles gone
  if (c.destroy && (r.assetState !== 'destroyed' || r.facts.some((f) => ['supply', 'top10', 'liquidity'].includes(f.code) && f.status !== 'not_applicable'))) wrong.push(['assetState', r.assetState as Level])
  if (wrong.length) bad++
  console.log(`${wrong.length ? 'BAD' : 'ok '} ${c.name.padEnd(48)} ${JSON.stringify(seen)}${wrong.length ? `  expected ${JSON.stringify(c.expect)}` : ''}`)
  if (process.env.VERBOSE) console.log(JSON.stringify(fact(r, 'roleAccounts').value, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)))
}
if (bad) {
  console.error(`${bad} case(s) disagree with the methodology`)
  process.exit(1)
}
