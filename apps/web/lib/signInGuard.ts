import algosdk from 'algosdk'
import { NETWORK } from './api'
import { decodeExact } from './exactTxn'
import { GENESIS } from './nodes'

const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))

/**
 * The sign-in transaction is checked here before the wallet sees it, like every trade (lib/guard.ts):
 * a compromised API must not be able to slip a real payment, a close-out or a rekey into a "sign in"
 * prompt. It must be a 0 ALGO payment from the account to itself, fee 0 (so no block takes it),
 * alone, on this site's network, with the nonce note.
 */
export function checkSignIn(blob: Uint8Array, me: string, nonce: string, network: string = NETWORK): void {
  // exact bytes: a wallet must not read the sign-in another way than this check did
  const t = decodeExact(blob)
  if (t === null) throw new Error('The sign-in request is not a transaction the site can read. Nothing was signed.')
  const p = t.payment
  const ok =
    t.type === algosdk.TransactionType.pay &&
    p !== undefined &&
    t.sender.toString() === me &&
    p.receiver.toString() === me &&
    p.amount === 0n &&
    t.fee === 0n &&
    p.closeRemainderTo === undefined &&
    t.rekeyTo === undefined &&
    t.group === undefined
  if (!ok) throw new Error('The sign-in request was not a free 0 ALGO note to yourself, so the site refused it. Nothing was signed.')
  const note = new TextDecoder().decode(t.note)
  if (!note.includes(`
address: ${me}
nonce: ${nonce}
`) || !note.endsWith('This transaction pays nothing and is never sent.')) throw new Error('The sign-in request has an unexpected note, so the site refused it. Nothing was signed.')
  const gh = GENESIS[network]
  if (gh !== undefined && toB64(t.genesisHash ?? new Uint8Array()) !== gh) throw new Error('The sign-in request is for another Algorand network. Nothing was signed.')
}
