/**
 * Ground truth for the TEAL cases in test/fixtures/programs.json, on a LocalNet (AlgoKit, localhost).
 *
 * Each case is installed as the approval program of a fresh app (created permissive, then updated to
 * the case), then an UpdateApplication and a DeleteApplication call from the creator and from a
 * stranger are simulated. A `false` verdict must fail for both, a `true` verdict must pass for the
 * stranger; `null` is printed for reading. Nothing here touches testnet or mainnet.
 *
 *     npx tsx packages/asa-risk/scripts/localnet-verdicts.ts
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import algosdk from 'algosdk'

const TOKEN = 'a'.repeat(64) // AlgoKit LocalNet's well-known development token, not a secret
const algod = new algosdk.Algodv2(TOKEN, 'http://localhost', 4001)
const kmd = new algosdk.Kmd(TOKEN, 'http://localhost', 4002)

const genesis = (await algod.versionsCheck().do()).genesisId
if (genesis !== 'dockernet-v1') throw new Error(`refusing to run on ${genesis}: LocalNet only`)

interface Fixture {
  name: string
  teal?: string
  approval: string
  expect: { updatable: boolean | null; deletable: boolean | null }
}
const fixtures: Fixture[] = JSON.parse(readFileSync(fileURLToPath(new URL('../test/fixtures/programs.json', import.meta.url)), 'utf8')).programs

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

const compile = async (src: string) => new Uint8Array(Buffer.from((await algod.compile(src).do()).result, 'base64'))
const PERMISSIVE = await compile('#pragma version 10\nint 1\n')
// a note keeps a simulated call from being the very transaction that installed the program
const SIM = new TextEncoder().encode('asa-risk verdict check')

async function simulate(txn: algosdk.Transaction): Promise<string | undefined> {
  const r = await algod
    .simulateTransactions(
      new algosdk.modelsv2.SimulateRequest({
        txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: [new algosdk.SignedTransaction({ txn })] })],
        allowEmptySignatures: true,
      }),
    )
    .do()
  const msg = r.txnGroups[0]!.failureMessage
  if (msg && process.env.VERBOSE) console.log('   ', msg.slice(0, 200))
  return msg
}

const creator = await funded()
const stranger = algosdk.generateAccount()
let sp = await algod.getTransactionParams().do()
await send(algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: creator.addr, receiver: stranger.addr, amount: 10_000_000, suggestedParams: sp }), creator.sk)

let bad = 0
for (const f of fixtures.filter((x) => x.teal)) {
  sp = await algod.getTransactionParams().do()
  const created = await send(
    algosdk.makeApplicationCreateTxnFromObject({ sender: creator.addr, approvalProgram: PERMISSIVE, clearProgram: PERMISSIVE, numGlobalByteSlices: 1, numGlobalInts: 1, numLocalByteSlices: 0, numLocalInts: 0, onComplete: algosdk.OnApplicationComplete.NoOpOC, suggestedParams: sp }),
    creator.sk,
  )
  const appIndex = created.applicationIndex!
  const approval = new Uint8Array(Buffer.from(f.approval, 'base64'))
  // the clear program must have the approval program's version
  const clear = await compile(`#pragma version ${approval[0]}\nint 1\n`)
  await send(algosdk.makeApplicationUpdateTxnFromObject({ sender: creator.addr, appIndex, approvalProgram: approval, clearProgram: clear, suggestedParams: sp }), creator.sk)

  const tries = async (oc: 'update' | 'delete', who: algosdk.Account) =>
    (await simulate(
      oc === 'update'
        ? algosdk.makeApplicationUpdateTxnFromObject({ sender: who.addr, appIndex, approvalProgram: approval, clearProgram: clear, suggestedParams: sp, note: SIM })
        : algosdk.makeApplicationDeleteTxnFromObject({ sender: who.addr, appIndex, suggestedParams: sp, note: SIM }),
    )) === undefined
  const seen = {
    update: { creator: await tries('update', creator), stranger: await tries('update', stranger) },
    delete: { creator: await tries('delete', creator), stranger: await tries('delete', stranger) },
  }
  const check = (v: boolean | null, s: { creator: boolean; stranger: boolean }) => (v === false ? !s.creator && !s.stranger : v === true ? s.stranger : true)
  const ok = check(f.expect.updatable, seen.update) && check(f.expect.deletable, seen.delete)
  if (!ok) bad++
  console.log(`${ok ? 'ok ' : 'BAD'} ${f.name.padEnd(28)} verdict u=${f.expect.updatable} d=${f.expect.deletable}  chain u=${JSON.stringify(seen.update)} d=${JSON.stringify(seen.delete)}`)
}
if (bad) {
  console.error(`${bad} case(s) disagree with the chain`)
  process.exit(1)
}
