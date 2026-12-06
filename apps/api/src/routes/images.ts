import type algosdk from 'algosdk'
import type { FastifyPluginAsync } from 'fastify'
import sharp from 'sharp'
import { ImageError, type ImageService, MAX_UPLOAD_BYTES, isCid, smallCopy, smallSize } from '../images.js'
import { sessionAddress } from '../session.js'

/** Uploads per address per day: a launch needs one image, a few tries are plenty. */
const UPLOADS_PER_DAY = 6
/** What a wallet must hold to upload: wallets are free, funded ones are not (and a launch costs 10 ALGO). */
export const UPLOAD_MIN_BALANCE_MICRO = 1_000_000n

/** Whether an account holds at least UPLOAD_MIN_BALANCE_MICRO (an account the node does not know holds nothing). */
export async function walletFunded(algod: Pick<algosdk.Algodv2, 'accountInformation'>, address: string): Promise<boolean> {
  try {
    return BigInt((await algod.accountInformation(address).do()).amount) >= UPLOAD_MIN_BALANCE_MICRO
  } catch (e) {
    if ((e as { response?: { status?: number } }).response?.status === 404) return false
    throw e
  }
}

/**
 * GET  /img/:cid      the token image, 256 x 256 WebP, cached for a year (a CID never changes); ?format=png for the share cards,
 *                     ?s=64 or ?s=128 for a smaller copy (lists)
 * GET  /images        whether uploads are on, and their limits (the launch form reads it)
 * POST /me/image      the creator's image (raw PNG, JPEG, GIF or WebP body), pinned on IPFS; needs a session
 *                     from a wallet holding at least 1 ALGO
 */
export function imagesRoutes(images: ImageService, uploadsPerDayTotal = 50, uploadsTotal = 450, funded: (address: string) => Promise<boolean> = async () => false): FastifyPluginAsync {
  return async (app) => {
    const { db } = app.deps

    app.get('/img/:cid', async (req, reply) => {
      const { cid } = req.params as { cid: string }
      if (!isCid(cid)) return reply.code(404).header('cache-control', 'public, max-age=3600').send({ error: 'not_found' })
      try {
        const thumb = await images.thumb(cid)
        // the share cards' renderer reads PNG, not WebP
        if ((req.query as { format?: unknown }).format === 'png') return reply.type('image/png').header('cache-control', 'public, max-age=31536000, immutable').send(await sharp(thumb).png().toBuffer())
        const small = smallSize(req.query)
        return reply.type('image/webp').header('cache-control', 'public, max-age=31536000, immutable').send(small === null ? thumb : await smallCopy(`img:${cid}`, thumb, small))
      } catch (e) {
        const code = e instanceof ImageError ? e.code : 'gateway_failed'
        // a short cache either way: a launch may point to it soon, a gateway may answer next time
        return reply
          .code(code === 'not_found' ? 404 : 502)
          .header('cache-control', 'public, max-age=60')
          .send({ error: code })
      }
    })

    app.get('/images', async (_req, reply) => {
      // the launch form asks whether to show the file picker
      reply.header('cache-control', 'public, max-age=300')
      return { uploads: images.uploadsOn, maxBytes: MAX_UPLOAD_BYTES, kinds: ['png', 'jpeg', 'gif', 'webp'] }
    })

    app.addContentTypeParser(['image/png', 'image/jpeg', 'image/gif', 'image/webp'], { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES }, (_req, body, done) => done(null, body))

    app.post('/me/image', { bodyLimit: MAX_UPLOAD_BYTES, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
      reply.header('cache-control', 'private, no-store')
      const who = await sessionAddress(db, req)
      if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
      if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'not_an_image', message: 'send the image itself as the body (PNG, JPEG, GIF or WebP)' })
      // an empty wallet costs nothing to make: only funded ones take a share of the uploads
      if (!(await funded(who))) return reply.code(403).send({ error: 'fund_wallet_first', message: 'Fund this wallet with at least 1 ALGO first.' })
      if ((await images.uploadsToday(who)) >= UPLOADS_PER_DAY) return reply.code(429).send({ error: 'too_many_uploads', message: `${UPLOADS_PER_DAY} images a day per wallet` })
      // wallets are free, so the per-wallet cap alone would not stop one person filling the Pinata plan:
      // a cap on all uploads ever (the plan's 500 files, minus room for the team) and one per day
      if ((await images.uploadsAll()) >= uploadsTotal) return reply.code(429).send({ error: 'uploads_busy', message: 'image uploads are full: paste an IPFS link (ipfs://<CID>) instead' })
      if ((await images.uploadsTodayAll()) >= uploadsPerDayTotal) return reply.code(429).send({ error: 'uploads_busy', message: 'image uploads are full for today: paste an IPFS link (ipfs://<CID>) instead' })
      try {
        const { cid } = await images.upload(new Uint8Array(req.body), who)
        return { cid, url: `ipfs://${cid}` }
      } catch (e) {
        if (!(e instanceof ImageError)) throw e
        const status = e.code === 'upload_off' ? 503 : e.code === 'pin_failed' ? 502 : e.code === 'too_large' ? 413 : 400
        return reply.code(status).send({ error: e.code, message: e.message })
      }
    })
  }
}
