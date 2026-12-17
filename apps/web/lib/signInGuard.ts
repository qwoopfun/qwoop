import algosdk from 'algosdk'
import { NETWORK } from './api'
import { decodeExact } from './exactTxn'
import { GENESIS } from './nodes'

const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
const sameBytes = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && a.length === b.length && a.every((v, i) => v === b[i])

/** A nonce as the API makes them (apps/api/src/session.ts newNonce): 18 random bytes, base64url. */
const NONCE = /^[A-Za-z0-9_-]{24}$/
/** A host name (the API's QWOOP_DOMAIN: qwoop.fun in production, localhost on LocalNet). */
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/

/** The exact note of a sign-in: the same text as apps/api/src/session.ts signInNote. */
export function signInNote(domain: string, address: string, nonce: string): string {
  return `${domain} sign-in\naddress: ${address}\nnonce: ${nonce}\nThis transaction pays nothing and is never sent.`
}

/** The domain this page signs in to: its own host name, without "www." (www.qwoop.fun signs in to qwoop.fun). */
export function signInDomain(): string {
  if (typeof location === 'undefined') return ''
  return location.hostname.toLowerCase().replace(/^www\./, '')
}

/**
 * The sign-in transaction is checked here before the wallet sees it, like every trade (lib/guard.ts):
 * a compromised API must not be able to slip a real payment, a close-out or a rekey into a "sign in"
 * prompt. It must be a 0 ALGO payment from the account to itself, fee 0 (so no block takes it),
 * alone (no group, no lease), on this site's network, and carry exactly the note this page expects,
 * byte for byte: this site's own domain, the account and a nonce in the API's format (signInNote, the
 * same text apps/api/src/session.ts writes). A compromised API must not be able to get a signature for
 * another site's sign-in, or for any other text, out of a "sign in to Qwoop" prompt.
 */
export function checkSignIn(blob: Uint8Array, me: string, nonce: string, network: string = NETWORK, domain: string = signInDomain()): void {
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
    t.group === undefined &&
    (t.lease === undefined || t.lease.every((b) => b === 0))
  if (!ok) throw new Error('The sign-in request was not a free 0 ALGO note to yourself, so the site refused it. Nothing was signed.')
  // the whole note, byte for byte: a text decode would let other bytes through (a BOM, invalid UTF-8 read as U+FFFD)
  if (!DOMAIN.test(domain) || !NONCE.test(nonce) || !sameBytes(t.note, new TextEncoder().encode(signInNote(domain, me, nonce))))
    throw new Error('The sign-in request has an unexpected note, so the site refused it. Nothing was signed.')
  const gh = GENESIS[network]
  if (gh !== undefined && toB64(t.genesisHash ?? new Uint8Array()) !== gh) throw new Error('The sign-in request is for another Algorand network. Nothing was signed.')
}
