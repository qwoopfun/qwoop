/**
 * Tests for arc60.falcon.ts, in the spirit of the reference suite (arc60wallet.api.spec.ts).
 *   npm test   (node:test through tsx)
 * The Ed25519 cases sign with the unchanged reference wallet (upstream.arc60wallet.api.ts), so they
 * also show that authMessage() builds the same bytes the reference signs.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as crypto from 'crypto'
import algosdk from 'algosdk'
import { Arc60WalletApi, ERROR_BAD_JSON, ERROR_FAILED_DECODING, ERROR_FAILED_DOMAIN_AUTH, ERROR_INVALID_SIGNER, ERROR_MISSING_AUTHENTICATION_DATA, ERROR_MISSING_DOMAIN, ScopeType, SignDataError, type StdSigData, type StdSignMetadata } from './upstream.arc60wallet.api'
import { Arc60FalconWalletApi, ERROR_INVALID_SIGNATURE, ERROR_UNSUPPORTED_SCHEME, SCHEME_FALCON_1024, falconAddressBytes, verifyArc60Auth, type StdSigDataWithScheme } from './arc60.falcon'

const sha256 = (s: string) => new Uint8Array(crypto.createHash('sha256').update(s).digest())
const DOMAIN = 'arc60.io'
const META: StdSignMetadata = { scope: ScopeType.AUTH, encoding: 'base64' }
// the seed of the reference test vectors (assets/arc-0060/test-vectors.json)
const ED_SEED = Buffer.from('b12e7cb8127d8fd07b03893f1aaa743bb737cff749ebac7f9af62b376f4494cc', 'hex')
const FALCON_SEED = sha256('arc60-falcon reference test seed')

function authenticatorData(domain: string, flags = 0x01, signCount = 0): Uint8Array {
  const out = new Uint8Array(37)
  out.set(sha256(domain), 0)
  out[32] = flags
  new DataView(out.buffer).setUint32(33, signCount)
  return out
}

function request(signer: Uint8Array, domain = DOMAIN, payload: object = { challenge: 'b3f1c0de', iat: 1797724800, aud: DOMAIN }): StdSigData {
  return { data: Buffer.from(JSON.stringify(payload)).toString('base64'), signer, domain, authenticationData: authenticatorData(domain) }
}

/** The same request for a Falcon key, as ARCs#494 has it: the key in `signer`, and its scheme. */
const falconRequest = (publicKey: Uint8Array, domain = DOMAIN): StdSigDataWithScheme => ({ ...request(publicKey, domain), scheme: SCHEME_FALCON_1024 })

async function rejects(p: Promise<unknown>, err: SignDataError) {
  await assert.rejects(p, (e: unknown) => e instanceof SignDataError && e.code === err.code && e.message === err.message)
}

describe('ARC-60 AUTH with Falcon-1024 accounts', () => {
  describe('Ed25519, unchanged reference wallet', () => {
    it('(OK) the reference signature verifies with the shared verifier', async () => {
      const wallet = new Arc60WalletApi(ED_SEED)
      const pk = await Arc60WalletApi.getPublicKey(ED_SEED)
      const res = await wallet.signData(request(pk), META)
      await verifyArc60Auth(res, META, { expectedDomain: DOMAIN, account: pk })
    })
    it('(FAILS) verifier on another domain', async () => {
      const pk = await Arc60WalletApi.getPublicKey(ED_SEED)
      const res = await new Arc60WalletApi(ED_SEED).signData(request(pk), META)
      await rejects(verifyArc60Auth(res, META, { expectedDomain: 'evil.example', account: pk }), ERROR_FAILED_DOMAIN_AUTH)
    })
    it('(FAILS) altered signature', async () => {
      const pk = await Arc60WalletApi.getPublicKey(ED_SEED)
      const res = await new Arc60WalletApi(ED_SEED).signData(request(pk), META)
      const sig = Buffer.from(res.signature)
      sig[10] ^= 0x01
      await rejects(verifyArc60Auth({ ...res, signature: sig }, META, { expectedDomain: DOMAIN, account: pk }), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) small-order key: the identity point with R = identity, S = 0', async () => {
      const identity = new Uint8Array(32)
      identity[0] = 1
      const forged = { ...request(identity), signature: new Uint8Array([...identity, ...new Uint8Array(32)]) }
      await rejects(verifyArc60Auth(forged, META, { expectedDomain: DOMAIN, account: identity }), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) empty verifier domain', async () => {
      const pk = await Arc60WalletApi.getPublicKey(ED_SEED)
      const res = await new Arc60WalletApi(ED_SEED).signData(request(pk), META)
      await rejects(verifyArc60Auth(res, META, { expectedDomain: '', account: pk }), ERROR_MISSING_DOMAIN)
    })
  })

  describe('Falcon-1024 wallet', () => {
    const wallet = new Arc60FalconWalletApi(FALCON_SEED)
    const addr = wallet.address
    const key = wallet.getPublicKey()

    it('(OK) signs, and the response verifies', async () => {
      const res = await wallet.signData(falconRequest(key), META)
      assert.equal(res.scheme, 'falcon-1024-det')
      assert.equal(res.signer.byteLength, 1793)
      await verifyArc60Auth(res, META, { expectedDomain: DOMAIN, account: addr })
    })
    it('(OK) the address is the algosdk PQ address of the key (canonical salt)', async () => {
      const res = await wallet.signData(falconRequest(key), META)
      assert.equal(algosdk.encodeAddress(addr), algosdk.addressFromPQKey(algosdk.FALCON_1024_SCHEME, res.signer).address.toString())
    })
    it('(OK) accounts with a zero and a non-zero canonical salt both verify', async () => {
      const seen = new Set<number>()
      for (let i = 0; seen.size < 2 && i < 64; i++) {
        const w = new Arc60FalconWalletApi(sha256(`salt search ${i}`))
        const res = await w.signData(falconRequest(w.getPublicKey()), META)
        const { salt } = algosdk.addressFromPQKey(algosdk.FALCON_1024_SCHEME, res.signer)
        const bucket = salt === 0 ? 0 : 1
        if (seen.has(bucket)) continue
        await verifyArc60Auth(res, META, { expectedDomain: DOMAIN, account: w.address })
        seen.add(bucket)
      }
      assert.equal(seen.size, 2)
    })
    it('(OK) deterministic: the same request gives the same signature', async () => {
      const a = await wallet.signData(falconRequest(key), META)
      const b = await wallet.signData(falconRequest(key), META)
      assert.deepEqual(Buffer.from(a.signature), Buffer.from(b.signature))
    })
    it('(FAILS) signer that is not this key: another Falcon key, or the 32-byte address', async () => {
      const other = new Arc60FalconWalletApi(sha256('another falcon key')).getPublicKey()
      await rejects(wallet.signData(falconRequest(other), META), ERROR_INVALID_SIGNER)
      await rejects(wallet.signData(falconRequest(addr), META), ERROR_INVALID_SIGNER)
    })
    it('(FAILS) scheme omitted (Ed25519), Falcon-512 or unknown: never signed with another scheme instead', async () => {
      await rejects(wallet.signData(request(key), META), ERROR_UNSUPPORTED_SCHEME)
      for (const scheme of ['ed25519', 'falcon-512-det', 'f1', '']) await rejects(wallet.signData({ ...falconRequest(key), scheme }, META), ERROR_UNSUPPORTED_SCHEME)
    })
    it('(FAILS) invalid scope and encoding together: encoding is reported first, as in the reference', async () => {
      await rejects(wallet.signData(falconRequest(key), { scope: ScopeType.UNKNOWN, encoding: 'hex' }), ERROR_FAILED_DECODING)
    })
    it('(FAILS) bad JSON', async () => {
      await rejects(wallet.signData({ ...falconRequest(key), data: Buffer.from('{not json').toString('base64') }, META), ERROR_BAD_JSON)
    })
    it('(FAILS) missing domain', async () => {
      await rejects(wallet.signData({ ...falconRequest(key), domain: undefined as unknown as string }, META), ERROR_MISSING_DOMAIN)
    })
    it('(FAILS) authenticatorData for another domain', async () => {
      await rejects(wallet.signData({ ...falconRequest(key), authenticationData: authenticatorData('evil.example') }, META), ERROR_FAILED_DOMAIN_AUTH)
    })
  })

  describe('Falcon-1024 verifier', () => {
    const wallet = new Arc60FalconWalletApi(FALCON_SEED)
    const other = new Arc60FalconWalletApi(sha256('another falcon key'))
    const addr = wallet.address
    const key = wallet.getPublicKey()
    const opts = { expectedDomain: DOMAIN, account: addr }
    const signed = () => wallet.signData(falconRequest(key), META)

    it('(FAILS) verifier on another domain', async () => {
      await rejects(verifyArc60Auth(await signed(), META, { ...opts, expectedDomain: 'evil.example' }), ERROR_FAILED_DOMAIN_AUTH)
    })
    it('(FAILS) a response signed for another domain, presented to this one', async () => {
      const res = await wallet.signData(falconRequest(key, 'evil.example'), META)
      await rejects(verifyArc60Auth(res, META, opts), ERROR_FAILED_DOMAIN_AUTH)
    })
    it('(FAILS) data changed after signing', async () => {
      const res = await signed()
      const data = Buffer.from(JSON.stringify({ challenge: 'b3f1c0de', iat: 1, aud: DOMAIN })).toString('base64')
      await rejects(verifyArc60Auth({ ...res, data }, META, opts), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) response for another account than the one signing in', async () => {
      await rejects(verifyArc60Auth(await signed(), META, { ...opts, account: other.address }), ERROR_INVALID_SIGNER)
    })
    it('(FAILS) another key signing in the name of this account: its own key, or this one in its place', async () => {
      const forged = await other.signData(falconRequest(other.getPublicKey()), META)
      await rejects(verifyArc60Auth(forged, META, opts), ERROR_INVALID_SIGNER)
      await rejects(verifyArc60Auth({ ...forged, signer: key }, META, opts), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) unknown scheme', async () => {
      const res = await signed()
      await rejects(verifyArc60Auth({ ...res, scheme: 'falcon-512-det' }, META, opts), ERROR_UNSUPPORTED_SCHEME)
    })
    it('(FAILS) public key one byte short', async () => {
      const res = await signed()
      await rejects(verifyArc60Auth({ ...res, signer: res.signer.subarray(0, 1792) }, META, opts), ERROR_INVALID_SIGNER)
    })
    it('(FAILS) truncated signature', async () => {
      const res = await signed()
      await rejects(verifyArc60Auth({ ...res, signature: res.signature.subarray(0, res.signature.byteLength - 10) }, META, opts), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) one signature bit flipped', async () => {
      const res = await signed()
      const sig = Buffer.from(res.signature)
      sig[Math.floor(sig.length / 2)] ^= 0x01
      await rejects(verifyArc60Auth({ ...res, signature: sig }, META, opts), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) empty signature', async () => {
      await rejects(verifyArc60Auth({ ...(await signed()), signature: new Uint8Array(0) }, META, opts), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) signature longer than the compressed maximum', async () => {
      await rejects(verifyArc60Auth({ ...(await signed()), signature: new Uint8Array(1424).fill(1) }, META, opts), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) a Falcon response with its scheme removed is read as Ed25519 and refused', async () => {
      const { scheme: _, ...res } = await signed()
      await rejects(verifyArc60Auth(res, META, opts), ERROR_INVALID_SIGNER)
    })
    it('(FAILS) no scheme, the Falcon address as an Ed25519 key and a 64-byte signature', async () => {
      const { scheme: _, ...res } = await signed()
      await rejects(verifyArc60Auth({ ...res, signer: addr, signature: new Uint8Array(64).fill(3) }, META, opts), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) one byte appended to the signature', async () => {
      const res = await signed()
      await rejects(verifyArc60Auth({ ...res, signature: new Uint8Array([...res.signature, 0]) }, META, opts), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) authenticatorData changed after signing (signCount)', async () => {
      const res = await signed()
      const ad = Buffer.from(res.authenticationData)
      ad[36] ^= 0x01
      await rejects(verifyArc60Auth({ ...res, authenticationData: ad }, META, opts), ERROR_INVALID_SIGNATURE)
    })
    it('(FAILS) user-present flag not set', async () => {
      const res = await wallet.signData({ ...falconRequest(key), authenticationData: authenticatorData(DOMAIN, 0x00) }, META)
      await rejects(verifyArc60Auth(res, META, opts), ERROR_FAILED_DOMAIN_AUTH)
    })
    it('(FAILS) authenticatorData shorter than 37 bytes', async () => {
      const res = await wallet.signData({ ...falconRequest(key), authenticationData: authenticatorData(DOMAIN).subarray(0, 33) }, META)
      await rejects(verifyArc60Auth(res, META, opts), ERROR_MISSING_AUTHENTICATION_DATA)
    })
    it('(FAILS) wrong types: signer as Float64Array, missing signer, signature as a plain array', async () => {
      const res = await signed()
      await rejects(verifyArc60Auth({ ...res, signer: new Float64Array(4) as unknown as Uint8Array }, META, opts), ERROR_INVALID_SIGNER)
      await rejects(verifyArc60Auth({ ...res, signer: undefined as unknown as Uint8Array }, META, opts), ERROR_INVALID_SIGNER)
      await rejects(verifyArc60Auth({ ...res, signature: [...res.signature] as unknown as Uint8Array }, META, opts), ERROR_INVALID_SIGNATURE)
    })
  })

  describe('rekeyed account', () => {
    const edAccount = algosdk.generateAccount().addr.publicKey // an Ed25519 account, rekeyed to the Falcon key
    const wallet = new Arc60FalconWalletApi(FALCON_SEED)
    const key = wallet.getPublicKey()

    it('(OK) the Falcon key signs for the rekeyed account; verified against its auth-addr', async () => {
      const res = await wallet.signData(falconRequest(key), META)
      await verifyArc60Auth(res, META, { expectedDomain: DOMAIN, account: edAccount, authAddress: falconAddressBytes(res.signer) })
    })
    it('(FAILS) the account\'s old Ed25519 key, once it is rekeyed to the Falcon key', async () => {
      const edWallet = new Arc60WalletApi(ED_SEED)
      const edPk = await Arc60WalletApi.getPublicKey(ED_SEED)
      const res = await edWallet.signData(request(edPk), META)
      await rejects(verifyArc60Auth(res, META, { expectedDomain: DOMAIN, account: edPk, authAddress: wallet.address }), ERROR_INVALID_SIGNER)
    })
    it('(FAILS) without the on-chain auth-addr, the key does not match the account', async () => {
      const res = await wallet.signData(falconRequest(key), META)
      await rejects(verifyArc60Auth(res, META, { expectedDomain: DOMAIN, account: edAccount }), ERROR_INVALID_SIGNER)
    })
  })
})
