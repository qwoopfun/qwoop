/**
 * ARC-60 AUTH for Falcon-1024 (post-quantum) accounts, next to the existing Ed25519 path.
 *
 * Written against the ARC-60 reference implementation (assets/arc-0060/arc60wallet.api.ts, copied here
 * as upstream.arc60wallet.api.ts, unchanged but for one expired image link in a comment) so it can be
 * dropped next to it:
 *  - authMessage() builds the AUTH bytes exactly as the reference does today:
 *    SHA256(canonical JSON of data) || SHA256(authenticatorData). Both key types sign the same bytes.
 *    If ARC-60 settles on another form (ARCs#357 uses the raw authenticatorData), only this function changes.
 *  - Arc60FalconWalletApi is the wallet side: the reference's checks and errors, in its order, with
 *    Falcon-1024 (deterministic, compressed) instead of EdDSA.
 *  - verifyArc60Auth() is the dApp side, which the reference does not have: one verifier for both
 *    key types. It checks the domain against the verifier's own domain, not the one in the response.
 *
 * The shape is the one of ARCs#494: `signer` is the public key in the format of `scheme`, and `scheme` is
 * "falcon-1024-det" (omitted: Ed25519). The response repeats both. A dApp gets the 1,793-byte key and the
 * scheme when the wallet connects (use-wallet's `emptySignature`); it cannot work them out from the address.
 * The verifier derives the address from the key (algosdk `addressFromPQKey`, canonical salt) and compares it
 * with the account's authorizing address, so a valid signature by some other key proves nothing.
 *
 * What the caller still owns (as with Ed25519 today): a single-use challenge and an expiry inside
 * `data`, the account address inside `data` (CAIP-122 `account_address`; the response names a key, not an
 * account), and the authorizing address read from a trusted node (`auth-addr` when the account is rekeyed).
 */
import * as crypto from 'crypto'
import algosdk from 'algosdk'
import { falcon1024, FALCON_DET1024_PUBKEY_SIZE, FALCON_DET1024_SIG_COMPRESSED_MAXSIZE } from '@algorandfoundation/falcon-wasm'
import { crypto_sign_verify_detached, ready } from 'libsodium-wrappers-sumo'
import {
  ERROR_BAD_JSON,
  ERROR_FAILED_DECODING,
  ERROR_FAILED_DOMAIN_AUTH,
  ERROR_INVALID_SCOPE,
  ERROR_INVALID_SIGNER,
  ERROR_MISSING_AUTHENTICATION_DATA,
  ERROR_MISSING_DOMAIN,
  ScopeType,
  SignDataError,
  type StdSigData,
  type StdSigDataResponse,
  type StdSignMetadata,
} from './upstream.arc60wallet.api'

const truestamp = require('@truestamp/canonify')

/** The ARC-60 names of the schemes handled here (ARCs#494). */
export const SCHEME_ED25519 = 'ed25519'
export const SCHEME_FALCON_1024 = 'falcon-1024-det'

/** ARCs#494 names this error without a number; use-wallet throws 4601 for it. */
export const ERROR_UNSUPPORTED_SCHEME: SignDataError = new SignDataError(4601, 'Unsupported Scheme')

/** Proposed: the signature does not verify for the signer it names. */
export const ERROR_INVALID_SIGNATURE: SignDataError = new SignDataError(4611, 'Invalid Signature')

/** WebAuthn authenticatorData: rpIdHash (32) || flags (1) || signCount (4), at least. */
const AUTHENTICATOR_DATA_MIN_BYTES = 37
const FLAG_USER_PRESENT = 0x01

/** The request of ARCs#494: `signer` is the public key of `scheme`. */
export interface StdSigDataWithScheme extends StdSigData {
  scheme?: string
}

export interface StdSigDataWithSchemeResponse extends StdSigDataResponse {
  scheme?: string
}

const sha256 = (b: Uint8Array | string) => crypto.createHash('sha256').update(b).digest()
const isBytes = (x: unknown): x is Uint8Array => x instanceof Uint8Array
const equal = (a: Uint8Array, b: Uint8Array) => isBytes(a) && isBytes(b) && a.byteLength === b.byteLength && a.every((v, i) => v === b[i])

/**
 * The AUTH bytes to sign, with the reference implementation's checks, in its order:
 * encoding, scope, JSON, canonical form, domain, authenticatorData, rpIdHash.
 * (The reference checks the signer first; the wallet below does too.)
 */
export function authMessage(signingData: StdSigData, metadata: StdSignMetadata): Uint8Array {
  if (metadata.encoding !== 'base64' || typeof signingData.data !== 'string') throw ERROR_FAILED_DECODING
  const decoded = Buffer.from(signingData.data, 'base64')
  if (metadata.scope !== ScopeType.AUTH) throw ERROR_INVALID_SCOPE
  let canonical: string | undefined
  try {
    canonical = truestamp.canonify(JSON.parse(decoded.toString()))
  } catch {
    throw ERROR_BAD_JSON
  }
  if (!canonical) throw ERROR_BAD_JSON
  const domain = signingData.domain ?? (() => { throw ERROR_MISSING_DOMAIN })()
  if (typeof domain !== 'string' || domain.length === 0) throw ERROR_MISSING_DOMAIN
  const authenticatorData = signingData.authenticationData ?? (() => { throw ERROR_MISSING_AUTHENTICATION_DATA })()
  if (!isBytes(authenticatorData)) throw ERROR_MISSING_AUTHENTICATION_DATA
  if (Buffer.compare(Buffer.from(authenticatorData).subarray(0, 32), sha256(domain)) !== 0) throw ERROR_FAILED_DOMAIN_AUTH
  return new Uint8Array(Buffer.concat([sha256(canonical), sha256(authenticatorData)]))
}

/** The 32 address bytes of a Falcon-1024 public key (canonical salt, as algosdk derives it). */
export function falconAddressBytes(publicKey: Uint8Array): Uint8Array {
  return algosdk.addressFromPQKey(algosdk.FALCON_1024_SCHEME, publicKey).address.publicKey
}

/** Wallet side for a Falcon-1024 key: the counterpart of Arc60WalletApi. */
export class Arc60FalconWalletApi {
  private readonly publicKey: Uint8Array
  private readonly privateKey: Uint8Array

  /** @param seed - seed for the deterministic Falcon-1024 key generation */
  constructor(seed: Uint8Array) {
    const { publicKey, privateKey } = falcon1024.generateKey(seed)
    this.publicKey = publicKey
    this.privateKey = privateKey
  }

  /** The 1,793-byte key: what the wallet gives the dApp on connect, and what `signer` must be. */
  getPublicKey(): Uint8Array {
    return new Uint8Array(this.publicKey)
  }

  /** The key's own account. Accounts rekeyed to it are signed for with the same key. */
  get address(): Uint8Array {
    return falconAddressBytes(this.publicKey)
  }

  /** Same contract as Arc60WalletApi.signData, for `scheme: 'falcon-1024-det'` only: never another scheme instead. */
  async signData(signingData: StdSigDataWithScheme, metadata: StdSignMetadata): Promise<StdSigDataWithSchemeResponse> {
    if (signingData.scheme !== SCHEME_FALCON_1024) throw ERROR_UNSUPPORTED_SCHEME
    if (!equal(this.publicKey, signingData.signer)) throw ERROR_INVALID_SIGNER
    const toSign = authMessage(signingData, metadata)
    return { ...signingData, signature: falcon1024.signCompressed(this.privateKey, toSign) }
  }
}

export interface VerifyOptions {
  /** The verifier's own domain (its rpId). Never taken from the request or response. */
  expectedDomain: string
  /** The address of the account that signs in (32 bytes). */
  account: Uint8Array
  /**
   * The account's authorizing address, read from a trusted node: its `auth-addr` when the account is
   * rekeyed. Leaving it out is only correct for an account that is not rekeyed; otherwise the account's
   * old key would still be accepted.
   */
  authAddress?: Uint8Array
  /** Require the WebAuthn user-present flag in authenticatorData (default true). */
  requireUserPresence?: boolean
}

function ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  // libsodium refuses small-order public keys and non-canonical encodings; node:crypto does not.
  try {
    return crypto_sign_verify_detached(signature, message, publicKey)
  } catch {
    return false
  }
}

/**
 * dApp side: checks an AUTH response for either key type. Resolves on success, throws a SignDataError.
 * The key in `signer` must be the account's authorizing key: for Ed25519 it is the authorizing address
 * itself, for Falcon-1024 the address derived from it must be the authorizing address.
 */
export async function verifyArc60Auth(response: StdSigDataWithSchemeResponse, metadata: StdSignMetadata, opts: VerifyOptions): Promise<void> {
  await ready // libsodium
  // read every field once, then work on copies
  const signer = response.signer
  const domain = response.domain
  const data = response.data
  const authenticationData = response.authenticationData
  const signature = response.signature
  const scheme = response.scheme ?? SCHEME_ED25519
  const { expectedDomain, account, authAddress } = opts

  if (typeof expectedDomain !== 'string' || expectedDomain.length === 0) throw ERROR_MISSING_DOMAIN
  if (!isBytes(account) || account.byteLength !== 32) throw ERROR_INVALID_SIGNER
  if (authAddress !== undefined && (!isBytes(authAddress) || authAddress.byteLength !== 32)) throw ERROR_INVALID_SIGNER
  if (scheme !== SCHEME_ED25519 && scheme !== SCHEME_FALCON_1024) throw ERROR_UNSUPPORTED_SCHEME
  if (!isBytes(signer) || signer.byteLength !== (scheme === SCHEME_ED25519 ? 32 : FALCON_DET1024_PUBKEY_SIZE)) throw ERROR_INVALID_SIGNER
  const key = new Uint8Array(signer)
  if (domain !== expectedDomain) throw ERROR_FAILED_DOMAIN_AUTH
  if (!isBytes(authenticationData) || authenticationData.byteLength < AUTHENTICATOR_DATA_MIN_BYTES) throw ERROR_MISSING_AUTHENTICATION_DATA
  if ((opts.requireUserPresence ?? true) && (authenticationData[32] & FLAG_USER_PRESENT) === 0) throw ERROR_FAILED_DOMAIN_AUTH
  const toSign = authMessage({ data, signer: key, domain, authenticationData: new Uint8Array(authenticationData) }, metadata)
  if (!isBytes(signature) || signature.byteLength === 0) throw ERROR_INVALID_SIGNATURE
  const sig = new Uint8Array(signature)
  const authorizer = new Uint8Array(authAddress ?? account)

  if (scheme === SCHEME_ED25519) {
    if (!equal(key, authorizer)) throw ERROR_INVALID_SIGNER
    if (sig.byteLength !== 64 || !ed25519Verify(key, toSign, sig)) throw ERROR_INVALID_SIGNATURE
    return
  }

  let derived: Uint8Array
  try {
    derived = falconAddressBytes(key)
  } catch {
    throw ERROR_INVALID_SIGNER
  }
  if (!equal(derived, authorizer)) throw ERROR_INVALID_SIGNER
  if (sig.byteLength > FALCON_DET1024_SIG_COMPRESSED_MAXSIZE) throw ERROR_INVALID_SIGNATURE
  let ok = false
  try {
    ok = falcon1024.verifyCompressed(key, sig, toSign)
  } catch (e) {
    // falcon-wasm 1.0.1 throws VerificationError on a bad signature instead of returning false
    if ((e as Error)?.name !== 'VerificationError') throw ERROR_INVALID_SIGNATURE
  }
  if (!ok) throw ERROR_INVALID_SIGNATURE
}
