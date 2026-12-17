import { falcon1024 } from '@algorandfoundation/falcon-wasm'
import algosdk from 'algosdk'
import { algodStatus } from './algod.js'
import { ed25519Verify } from './session.js'

/**
 * The signature checks shared by sign-in (routes/auth.ts) and votes (routes/governance.ts): both take a
 * 0 ALGO payment to oneself with fee 0, signed by the wallet and never sent, from a standard (ed25519)
 * or a Falcon account, rekeyed or not.
 *
 * Falcon accounts (Pera Quantum, native Falcon-1024 since go-algorand v5) sign with a pqsig: the
 * scheme, salt and public key travel with the signature. The address the key derives to must be the
 * account's signer (its own address, or its auth address when an old account was upgraded), and the
 * signature is checked with the Algorand Foundation's Falcon library (14 Dec).
 */

/**
 * The longest signed vote the vote route takes, base64 (sign-in keeps its own, looser limit). A
 * Falcon-1024 signature is ~1,280 bytes (at most 1,462) and carries its 1,793-byte public key; the
 * transaction with the longest vote note we build (an 80-character option label in any script, ~600
 * bytes) is under 800 bytes: under 4,200 bytes in all, 5,600 characters of base64. An ed25519 vote is
 * under 1,100. The database keeps the same bound (migration 0035).
 */
export const VOTE_SIGNED_TXN_MAX_CHARS = 6_000

/** msgpack: a map (0x80–0x8f) whose first key is the 5-letter string "pqsig" (0xa5 'pqsig'). */
const PQSIG = Buffer.from([0xa5, 0x70, 0x71, 0x73, 0x69, 0x67])
export function isFalconSigned(bytes: Buffer): boolean {
  return bytes.length > 7 && ((bytes[0] ?? 0) & 0xf0) === 0x80 && bytes.subarray(1, 7).equals(PQSIG)
}

/**
 * Whether a signed transaction's signature is the signer's: ed25519 against the signer's key, or a
 * Falcon-1024 pqsig whose key derives to the signer's address and whose signature checks. A pqsig of
 * another scheme, a multisig or a logicsig is 'unsupported'.
 */
export function signatureCheck(stxn: algosdk.SignedTransaction, signer: algosdk.Address): 'ok' | 'invalid' | 'unsupported' {
  const msg = stxn.txn.bytesToSign()
  if (stxn.sig !== undefined) return ed25519Verify(signer.publicKey, msg, stxn.sig) ? 'ok' : 'invalid'
  const pq = stxn.pqsig
  if (pq === undefined) return 'unsupported'
  if (!Buffer.from(pq.sch).equals(Buffer.from(algosdk.FALCON_1024_SCHEME))) return 'unsupported'
  let derived: algosdk.Address
  try {
    derived = algosdk.addressFromPQSig(pq)
  } catch {
    return 'invalid' // a salt that is not the canonical one
  }
  if (!derived.equals(signer)) return 'invalid'
  try {
    return falcon1024.verifyCompressed(pq.pk, pq.sig, msg) ? 'ok' : 'invalid'
  } catch {
    return 'invalid' // the library throws on a signature that does not verify or does not parse
  }
}

/**
 * The key that signs for `sender`: its auth address when the account is rekeyed (to an ed25519 or a
 * Falcon key alike), else the account itself. An account that never received ALGO does not exist on
 * chain (404): its own key signs. Any other error (a node limit, a timeout) is { ok: false }: the caller
 * refuses, because an old key of a rekeyed account must not get in.
 */
export async function accountSigner(
  algod: Pick<algosdk.Algodv2, 'accountInformation'>,
  sender: algosdk.Address,
): Promise<{ ok: true; signer: algosdk.Address } | { ok: false; status: number | undefined }> {
  try {
    const info = await algod.accountInformation(sender).do()
    return { ok: true, signer: info.authAddr ?? sender }
  } catch (e) {
    const status = algodStatus(e)
    return status === 404 ? { ok: true, signer: sender } : { ok: false, status }
  }
}
