import algosdk from 'algosdk'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { NONCE_MINUTES, clearSessionCookie, createSession, ed25519Verify, hashIp, newNonce, revokeSession, sessionAddress, setSessionCookie, signInNote } from '../session.js'
import { address } from './public.js'

/**
 * Sign-in with the wallet, for writes only (watchlist, reports, posts): trades need no login, the
 * transaction signature is the proof. The wallet signs a 0 ALGO payment to itself with fee 0 and
 * the nonce in the note. With fee 0 it can never enter a block on its own, so a leaked one is
 * harmless; every wallet can sign it (Pera, Defly, Lute), unlike ARC-60 signData.
 * Rekeyed accounts sign with their auth address, which is read from algod. Falcon (logicsig)
 * accounts are refused for now: their signature is checked by the AVM, not by a library here.
 */
export const authRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand, config } = app.deps
  const limit = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }

  app.post('/nonce', limit, async (req) => {
    const body = z.object({ address }).parse(req.body)
    const nonce = newNonce()
    const expiresAt = new Date(Date.now() + NONCE_MINUTES * 60_000)
    await db.insertInto('auth_nonces').values({ nonce, address: body.address, domain: config.domain, expires_at: expiresAt }).execute()
    const note = signInNote(config.domain, body.address, nonce)
    const sp = await algorand.client.algod.getTransactionParams().do()
    const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: body.address,
      receiver: body.address,
      amount: 0,
      note: new TextEncoder().encode(note),
      suggestedParams: { ...sp, fee: 0, flatFee: true },
    })
    return { nonce, expiresAt, note, txn: Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64') }
  })

  app.post('/verify', limit, async (req, reply) => {
    const body = z.object({ nonce: z.string().min(22).max(64), signedTxn: z.string().min(10).max(4_000) }).parse(req.body)
    const row = await db.selectFrom('auth_nonces').selectAll().where('nonce', '=', body.nonce).executeTakeFirst()
    if (row === undefined || row.used_at !== null || row.expires_at < new Date() || row.domain !== config.domain) return reply.code(401).send({ error: 'nonce_invalid' })

    let stxn: algosdk.SignedTransaction
    try {
      stxn = algosdk.decodeSignedTransaction(Buffer.from(body.signedTxn, 'base64'))
    } catch {
      return reply.code(400).send({ error: 'signed_txn_invalid' })
    }
    const t = stxn.txn
    const pay = t.payment
    const ok =
      t.type === algosdk.TransactionType.pay &&
      pay !== undefined &&
      t.sender.toString() === row.address &&
      pay.receiver.toString() === row.address &&
      pay.amount === 0n &&
      pay.closeRemainderTo === undefined &&
      t.rekeyTo === undefined &&
      t.fee === 0n &&
      Buffer.from(t.genesisHash ?? new Uint8Array()).toString('base64') === config.genesisHash &&
      new TextDecoder().decode(t.note) === signInNote(config.domain, row.address, row.nonce)
    if (!ok) return reply.code(401).send({ error: 'sign_in_txn_mismatch' })
    if (stxn.sig === undefined) return reply.code(401).send({ error: 'account_type_unsupported', message: 'Sign in with a standard (ed25519) account; Falcon sign-in comes later. Trading works with every account.' })

    // a rekeyed account signs with its auth address
    let signer = t.sender
    try {
      const info = await algorand.client.algod.accountInformation(t.sender).do()
      if (info.authAddr !== undefined) signer = info.authAddr
    } catch (e) {
      // an account that never received ALGO does not exist on chain: its own key signs. Any other
      // error (a node limit, a timeout) refuses: an old key of a rekeyed account must not get in.
      const status = (e as { response?: { status?: number }; status?: number }).response?.status ?? (e as { status?: number }).status
      if (status !== 404) return reply.code(503).send({ error: 'busy', message: 'Could not check the account right now. Try again.' })
    }
    if (!ed25519Verify(signer.publicKey, t.bytesToSign(), stxn.sig)) return reply.code(401).send({ error: 'signature_invalid' })

    // the nonce is spent exactly once, even under two concurrent requests
    const used = await db.updateTable('auth_nonces').set({ used_at: new Date() }).where('nonce', '=', row.nonce).where('used_at', 'is', null).executeTakeFirst()
    if (used.numUpdatedRows !== 1n) return reply.code(401).send({ error: 'nonce_invalid' })

    const s = await createSession(db, row.address, req.headers['user-agent'], hashIp(req.clientIp, config.ipSalt))
    setSessionCookie(reply, config, s.token, s.expiresAt)
    return { address: row.address, expiresAt: s.expiresAt }
  })

  app.post('/logout', async (req, reply) => {
    await revokeSession(db, req)
    clearSessionCookie(reply, config)
    return { ok: true }
  })

  app.get('/session', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    return { address: await sessionAddress(db, req) }
  })
}
