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
 *    Falcon-1024 (deterministic, compressed) instead of EdDSA; the response carries the PQ signer.
 *  - verifyArc60Auth() is the dApp side, which the reference does not have: one verifier for both
 *    key types. It checks the domain against the verifier's own domain, not the one in the response.
 *
 * Request: `signer` is the 32-byte account the dApp wants (for a Falcon account, its address bytes;
 * a dApp does not hold the 1,793-byte public key before the user signs).
 * Response: when the authorizing key is Falcon-1024, `pqSigner = { scheme: "f1", publicKey }`. The
 * verifier derives the address from it (algosdk `addressFromPQKey`, canonical salt) and compares it with
 * the account's authorizing address.
 *
 * What the caller still owns (as with Ed25519 today): a single-use challenge and an expiry inside
 * `data`, the account address inside `data` (CAIP-122 `account_address`), and the authorizing address
 * read from a trusted node (`auth-addr` when the account is rekeyed).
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

/** The PQ signature scheme id algosdk uses for Falcon-1024 ("f1"). */
export const PQ_SCHEME_FALCON_1024 = Buffer.from(algosdk.FALCON_1024_SCHEME).toString()

/** Proposed: the signature does not verify for the signer it names. */
export const ERROR_INVALID_SIGNATURE: SignDataError = new SignDataError(4611, 'Invalid Signature')

/** WebAuthn authenticatorData: rpIdHash (32) || flags (1) || signCount (4), at least. */
const AUTHENTICATOR_DATA_MIN_BYTES = 37
const FLAG_USER_PRESENT = 0x01

export interface PqSigner {
  scheme: string
  publicKey: Uint8Array
}

export interface StdSigDataPqResponse extends StdSigDataResponse {
  pqSigner?: PqSigner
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
  /** The accounts this key may sign for: its own address, plus any account rekeyed to it. */
  private readonly accounts: Uint8Array[]

  /**
   * @param seed - seed for the deterministic Falcon-1024 key generation
   * @param rekeyedAccounts - 32-byte addresses rekeyed to this key's address (the wallet knows them)
   */
  constructor(seed: Uint8Array, rekeyedAccounts: Uint8Array[] = []) {
    const { publicKey, privateKey } = falcon1024.generateKey(seed)
    this.publicKey = publicKey
    this.privateKey = privateKey
    this.accounts = [falconAddressBytes(publicKey), ...rekeyedAccounts.map((a) => new Uint8Array(a))]
  }

  get address(): Uint8Array {
    return new Uint8Array(this.accounts[0])
  }

  /** Same contract as Arc60WalletApi.signData; the response adds `pqSigner`. */
  async signData(signingData: StdSigData, metadata: StdSignMetadata): Promise<StdSigDataPqResponse> {
    if (!this.accounts.some((a) => equal(a, signingData.signer))) throw ERROR_INVALID_SIGNER
    const toSign = authMessage(signingData, metadata)
    return {
      ...signingData,
      signature: falcon1024.signCompressed(this.privateKey, toSign),
      pqSigner: { scheme: PQ_SCHEME_FALCON_1024, publicKey: new Uint8Array(this.publicKey) },
    }
  }
}

export interface VerifyOptions {
  /** The verifier's own domain (its rpId). Never taken from the request or response. */
  expectedDomain: string
  /** The account the dApp asked for (32 bytes). */
  expectedSigner: Uint8Array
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
 * Ed25519: the authorizing address is the public key, as ARC-60 defines it today. Falcon-1024:
 * `pqSigner` carries the key, and its derived address must be the authorizing address.
 */
export async function verifyArc60Auth(response: StdSigDataPqResponse, metadata: StdSignMetadata, opts: VerifyOptions): Promise<void> {
  await ready // libsodium
  // read every field once, then work on copies
  const signer = response.signer
  const domain = response.domain
  const data = response.data
  const authenticationData = response.authenticationData
  const signature = response.signature
  const pq = response.pqSigner
  const pqScheme = pq?.scheme
  const pqKey = pq?.publicKey
  const { expectedDomain, expectedSigner, authAddress } = opts

  if (typeof expectedDomain !== 'string' || expectedDomain.length === 0) throw ERROR_MISSING_DOMAIN
  if (!isBytes(expectedSigner) || expectedSigner.byteLength !== 32) throw ERROR_INVALID_SIGNER
  if (authAddress !== undefined && (!isBytes(authAddress) || authAddress.byteLength !== 32)) throw ERROR_INVALID_SIGNER
  if (!isBytes(signer) || !equal(signer, expectedSigner)) throw ERROR_INVALID_SIGNER
  if (domain !== expectedDomain) throw ERROR_FAILED_DOMAIN_AUTH
  if (!isBytes(authenticationData) || authenticationData.byteLength < AUTHENTICATOR_DATA_MIN_BYTES) throw ERROR_MISSING_AUTHENTICATION_DATA
  if ((opts.requireUserPresence ?? true) && (authenticationData[32] & FLAG_USER_PRESENT) === 0) throw ERROR_FAILED_DOMAIN_AUTH
  const toSign = authMessage({ data, signer: new Uint8Array(signer), domain, authenticationData: new Uint8Array(authenticationData) }, metadata)
  if (!isBytes(signature) || signature.byteLength === 0) throw ERROR_INVALID_SIGNATURE
  const sig = new Uint8Array(signature)
  const authorizer = new Uint8Array(authAddress ?? expectedSigner)

  if (pq === undefined) {
    if (sig.byteLength !== 64 || !ed25519Verify(authorizer, toSign, sig)) throw ERROR_INVALID_SIGNATURE
    return
  }

  if (pqScheme !== PQ_SCHEME_FALCON_1024) throw ERROR_INVALID_SIGNER
  if (!isBytes(pqKey) || pqKey.byteLength !== FALCON_DET1024_PUBKEY_SIZE) throw ERROR_INVALID_SIGNER
  const key = new Uint8Array(pqKey)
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
