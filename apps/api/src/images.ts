import { randomUUID } from 'node:crypto'
import type { QwoopDb } from '@qwoop/db'
import { DEFAULT_IPFS_GATEWAYS, fetchGateway, isCid, readCapped } from '@qwoop/market'
import { sql } from 'kysely'
import sharp, { type Metadata } from 'sharp'
import { notHiddenSql } from './moderation.js'

/**
 * Token images. Two jobs:
 *   - thumb(cid): one 256 x 256 WebP copy of a token's image, made once from an IPFS gateway and kept
 *     in Postgres, so browsers never hit a gateway (free ones allow a few thousand requests a month);
 *   - upload(bytes): the creator's image pinned on IPFS (Pinata), before the launch, so the token's
 *     URL on chain can be ipfs://<cid>. Off until QWOOP_PINATA_JWT is set.
 * Only CIDs that a launch points to (and the moderation log does not hide) or that a profile shows
 * as its picture are ever served:
 * the API is not an open IPFS proxy.
 */

export { cidOfUrl, isCid } from '@qwoop/market'

export type ImageKind = 'png' | 'jpeg' | 'gif' | 'webp'

/** What the bytes are, from their first bytes (never from a name or a header someone sent). SVG is refused: it can carry script. */
export function sniffImage(b: Uint8Array): ImageKind | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg'
  if (b.length >= 6 && String.fromCharCode(...b.slice(0, 4)) === 'GIF8') return 'gif'
  if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return 'webp'
  return null
}

export const MAX_UPLOAD_BYTES = 2_000_000
/** A still image a gateway serves for a launch's thumbnail (a phone photo is 12 to 48 MP). */
export const MAX_FRAME_PIXELS = 40_000_000
/**
 * A still image that is uploaded and pinned: 20 M pixels (5000 x 4000), the same budget as all frames
 * of an animation (MAX_ANIMATION_PIXELS). It is a token logo, a banner or an avatar; a 2 MB file of
 * more pixels is a compressed flat area that would cost ~80 MB and more to decode.
 */
export const MAX_STILL_PIXELS = 20_000_000
/**
 * One frame of an animated GIF or WebP that is pinned: 1024 x 1024. An animation is a token logo
 * or an avatar, shown at 256 px at most; a bigger one only costs memory while it is decoded.
 */
export const MAX_ANIMATED_FRAME_PIXELS = 1024 * 1024
/** Frames of an animated GIF or WebP that is pinned (a few seconds of a looping logo). */
export const MAX_FRAMES = 120
/**
 * All frames of an animation together: 20 M (a 512 x 512 animation of 76 frames, or 400 x 400 of
 * 120). Decoding holds ~4 bytes a pixel, so one clean takes at most ~80 MB, and cleans run one at a
 * time (cleanSlot).
 */
export const MAX_ANIMATION_PIXELS = 20_000_000
/** Decodes waiting for the one decode slot, the running one included; past it a request is answered 503 busy. */
export const MAX_DECODE_QUEUE = 8
const MAX_GATEWAY_BYTES = 5_000_000
const THUMB = 256

export { readCapped }

/** The smaller copies lists ask for (?s=64 or ?s=128): a token row shows its logo at 16 to 48 px. */
export const SMALL_SIZES = [64, 128] as const
export type SmallSize = (typeof SMALL_SIZES)[number]
/** ?s= read as one of SMALL_SIZES, else null (the 256 px copy). */
export const smallSize = (q: unknown): SmallSize | null => {
  const n = Number((q as { s?: unknown } | null)?.s)
  return (SMALL_SIZES as readonly number[]).includes(n) ? (n as SmallSize) : null
}
/** Image bytes kept in memory, the least recently used dropped first, bounded in entries and in bytes. */
export class BytesLru {
  private readonly m = new Map<string, Buffer>()
  private held = 0
  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
  ) {}
  get(k: string): Buffer | undefined {
    const v = this.m.get(k)
    if (v !== undefined) {
      this.m.delete(k)
      this.m.set(k, v)
    }
    return v
  }
  set(k: string, v: Buffer): void {
    const old = this.m.get(k)
    if (old !== undefined) {
      this.held -= old.length
      this.m.delete(k)
    }
    this.m.set(k, v)
    this.held += v.length
    while (this.m.size > this.maxEntries || this.held > this.maxBytes) {
      const first = this.m.keys().next().value as string
      this.held -= this.m.get(first)!.length
      this.m.delete(first)
    }
  }
  get size(): number {
    return this.m.size
  }
  get bytes(): number {
    return this.held
  }
}
/** The smaller and the PNG copies of the 256 px thumbnails: a few KB each (a PNG up to ~200 KB), 2,000 or 48 MB at most. */
const copyMemo = new BytesLru(2000, 48_000_000)
/** The 256 px copy made smaller, kept in memory per key. */
export async function smallCopy(key: string, thumb: Buffer, size: SmallSize): Promise<Buffer> {
  const k = `${key}|${size}`
  const hit = copyMemo.get(k)
  if (hit) return hit
  const out = await sharp(thumb).resize(size, size, { fit: 'cover' }).webp({ quality: 80 }).toBuffer()
  copyMemo.set(k, out)
  return out
}
/** The 256 px copy as a PNG (the share cards' renderer reads PNG, not WebP), kept in memory per key. */
export async function pngCopy(key: string, thumb: Buffer): Promise<Buffer> {
  const k = `${key}|png`
  const hit = copyMemo.get(k)
  if (hit) return hit
  const out = await sharp(thumb).png().toBuffer()
  copyMemo.set(k, out)
  return out
}

/** The 256 x 256 WebP copy (first frame of an animation), or an error when the bytes do not decode as an image. */
export function makeThumb(bytes: Uint8Array, maxPixels: number = MAX_FRAME_PIXELS): Promise<Buffer> {
  return oneDecode(() =>
    sharp(bytes, { limitInputPixels: maxPixels, animated: false })
      .rotate()
      .resize(THUMB, THUMB, { fit: 'cover' })
      .webp({ quality: 82 })
      .toBuffer(),
  )
}

/** The decode queue is full: a 503 busy (the error handler reads statusCode and publicError), retry later. */
export class DecodeBusy extends Error {
  readonly statusCode = 503
  readonly publicError = 'busy'
  constructor() {
    super('image decoding is busy, try again in a moment')
  }
}
let decodesPending = 0
/** Decodes queued or running now (for tests). */
export const decodeQueueLength = (): number => decodesPending

/**
 * Runs a decode of untrusted image bytes in the one decode slot: thumbnails, banners and cleans
 * never decode in parallel, so many large uploads at once cannot add up in memory (the API also
 * builds the trades). At most MAX_DECODE_QUEUE wait or run: past that the decode is refused with
 * DecodeBusy at once, so a flood of uploads or new images cannot queue without end, each holding
 * its bytes. Never call it from inside another decode: it would wait for itself.
 */
export function oneDecode<T>(decode: () => Promise<T>): Promise<T> {
  if (decodesPending >= MAX_DECODE_QUEUE) return Promise.reject(new DecodeBusy())
  decodesPending++
  const run = cleanSlot.then(decode)
  cleanSlot = run.then(
    () => undefined,
    () => undefined,
  )
  return run.finally(() => {
    decodesPending--
  })
}

/**
 * The image encoded again in its own format, without its metadata (sharp writes no EXIF, XMP or
 * ICC by default): a JPEG is turned upright first, since its orientation tag goes with the EXIF;
 * an animated GIF or WebP keeps all its frames.
 */
export function cleanImage(bytes: Uint8Array, kind: ImageKind): Promise<Buffer> {
  // one decode at a time: parallel uploads of large animations must not add up in memory (the API also builds the trades)
  return oneDecode(() => cleanOne(bytes, kind))
}
let cleanSlot: Promise<void> = Promise.resolve()

/**
 * The pixels of an image that is uploaded, from its header only (nothing is decoded): a still image
 * up to MAX_STILL_PIXELS; an animation up to MAX_ANIMATED_FRAME_PIXELS a frame, MAX_FRAMES frames and
 * MAX_ANIMATION_PIXELS over all frames. Throws ImageError('too_large') past them, so an upload is
 * refused before its thumbnail or its clean copy is decoded. Returns all frames' pixels together.
 */
export async function uploadPixels(bytes: Uint8Array, kind: ImageKind): Promise<number> {
  const animated = kind === 'gif' || kind === 'webp'
  // sharp's limitInputPixels counts every frame of an animation, so the limits are checked here per
  // frame, in frames and in all frames together
  let meta: Metadata
  try {
    meta = await sharp(bytes, { limitInputPixels: false, animated }).metadata()
  } catch {
    throw new ImageError('not_an_image', 'the file does not open as an image')
  }
  const frame = (meta.width ?? 0) * (meta.pageHeight ?? meta.height ?? 0)
  const pages = animated ? Math.max(1, meta.pages ?? 1) : 1
  if (pages === 1 && frame > MAX_STILL_PIXELS) throw new ImageError('too_large', `images up to ${MAX_STILL_PIXELS / 1_000_000} megapixels`)
  if (pages > 1 && frame > MAX_ANIMATED_FRAME_PIXELS) throw new ImageError('too_large', 'animations up to 1024 x 1024 pixels')
  if (pages > MAX_FRAMES) throw new ImageError('too_large', `too many frames: animations up to ${MAX_FRAMES} frames`)
  if (pages > 1 && frame * pages > MAX_ANIMATION_PIXELS) throw new ImageError('too_large', `animation too large: up to ${MAX_ANIMATION_PIXELS / 1_000_000} megapixels over all frames`)
  return frame * pages
}

async function cleanOne(bytes: Uint8Array, kind: ImageKind): Promise<Buffer> {
  const animated = kind === 'gif' || kind === 'webp'
  const pixels = await uploadPixels(bytes, kind)
  const img = sharp(bytes, { limitInputPixels: Math.max(1, pixels), animated })
  return (kind === 'jpeg' ? img.rotate() : img).toFormat(kind).toBuffer()
}

export class ImageError extends Error {
  constructor(
    readonly code: 'not_an_image' | 'too_large' | 'upload_off' | 'pin_failed' | 'not_found' | 'gateway_failed',
    message: string,
  ) {
    super(message)
  }
}

export interface ImageOptions {
  /** Gateways tried in order, without a trailing slash (a dedicated one first, then public ones). */
  gateways?: readonly string[]
  /** Pinata JWT: uploads are off without it. */
  pinataJwt?: string
  fetchFn?: typeof fetch
  now?: () => number
}

export class ImageService {
  private readonly gateways: readonly string[]
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private readonly inflight = new Map<string, Promise<Buffer>>()
  /** CIDs that failed lately: not asked again for ten minutes. */
  private readonly misses = new Map<string, number>()

  constructor(
    private readonly db: QwoopDb,
    private readonly o: ImageOptions = {},
  ) {
    // Pinata first (DEFAULT_IPFS_GATEWAYS): ipfs.io and dweb.link refused images with 429 from Railway's
    // addresses (Dec 10: ~1,200 failed /v1/img requests a day for one launch image)
    this.gateways = o.gateways && o.gateways.length > 0 ? o.gateways : DEFAULT_IPFS_GATEWAYS
    this.fetchFn = o.fetchFn ?? fetch
    this.now = o.now ?? Date.now
  }

  get uploadsOn(): boolean {
    return (this.o.pinataJwt ?? '') !== ''
  }

  /**
   * True when a launch points to this CID and the moderation log does not hide that launch. The
   * launch's CID is launches.image_cid, which the indexer fills from the URL with the same cidOfUrl
   * the site uses to ask for it (so ipfs://ipfs/<cid>/ and a gateway URL with a trailing slash count
   * too); a row without one (written before 4 Dec) is matched on its URL as before. The URL patterns
   * only run on those rows: the LIKE no longer reads every launch's URL.
   */
  async served(cid: string): Promise<boolean> {
    const r = await sql<{ ok: number }>`
      select 1 as ok from qwoop.launches l
      where (l.image_cid = ${cid}
          or (l.image_cid is null and (l.url = ${`ipfs://${cid}`} or l.url = ${`ipfs://${cid}/`} or l.url = ${`ipfs://ipfs/${cid}`} or l.url like ${`https://%/ipfs/${cid}`})))
        and ${notHiddenSql('launch', sql`l.asset_id::text`)}
      union all
      -- a wallet's profile picture, unless the wallet is banned
      select 1 as ok from qwoop.profiles p join qwoop.accounts a on a.address = p.address
      where p.avatar_cid = ${cid} and a.banned_at is null
      limit 1`.execute(this.db)
    return r.rows.length > 0
  }

  /** The thumbnail of a served CID: from Postgres, or made once from a gateway. */
  async thumb(cid: string): Promise<Buffer> {
    if (!isCid(cid) || !(await this.served(cid))) throw new ImageError('not_found', 'no launch shows this image')
    const kept = await this.db.selectFrom('images').select('thumb').where('cid', '=', cid).executeTakeFirst()
    if (kept) return kept.thumb
    const missed = this.misses.get(cid)
    if (missed !== undefined && this.now() - missed < 600_000) throw new ImageError('gateway_failed', 'the image could not be fetched lately')
    let p = this.inflight.get(cid)
    if (!p) {
      p = this.fromGateway(cid).finally(() => this.inflight.delete(cid))
      this.inflight.set(cid, p)
    }
    return p
  }

  private async fromGateway(cid: string): Promise<Buffer> {
    for (const gw of this.gateways) {
      try {
        const r = await fetchGateway(this.fetchFn, `${gw}/ipfs/${cid}`, AbortSignal.timeout(8_000))
        if (!r.ok) continue
        const len = Number(r.headers.get('content-length') ?? '0')
        if (len > MAX_GATEWAY_BYTES) break
        const bytes = await readCapped(r, MAX_GATEWAY_BYTES)
        if (bytes === null || sniffImage(bytes) === null) break
        const thumb = await makeThumb(bytes)
        await this.db.insertInto('images').values({ cid, thumb, source: 'gateway', uploader: null }).onConflict((c) => c.column('cid').doNothing()).execute()
        return thumb
      } catch (e) {
        // a full decode queue says nothing about the image: not a miss, the next request tries again
        if (e instanceof DecodeBusy) throw e
        // next gateway
      }
    }
    // the map only grows here: a flood of failing CIDs is dropped in one go, never without end
    if (this.misses.size >= 10_000) this.misses.clear()
    this.misses.set(cid, this.now())
    throw new ImageError('gateway_failed', 'no gateway gave an image for this CID')
  }

  /**
   * Pins the creator's image on IPFS and keeps its thumbnail. Returns the CID for ipfs://<cid>.
   * What is pinned is a fresh encoding of the image, never the file as sent: the ASA's URL never
   * changes, so EXIF, GPS and other metadata from the creator's camera must not reach IPFS.
   */
  async upload(bytes: Uint8Array, uploader: string): Promise<{ cid: string }> {
    if (!this.uploadsOn) throw new ImageError('upload_off', 'image uploads are not switched on: paste an IPFS link (ipfs://<CID> or https://<gateway>/ipfs/<CID>)')
    if (bytes.length > MAX_UPLOAD_BYTES) throw new ImageError('too_large', `images up to ${MAX_UPLOAD_BYTES / 1_000_000} MB`)
    const kind = sniffImage(bytes)
    if (kind === null) throw new ImageError('not_an_image', 'PNG, JPEG, GIF or WebP only')
    // the pixel limits first, from the header: nothing is decoded for an image past them
    await uploadPixels(bytes, kind)
    let thumb: Buffer
    let clean: Buffer
    try {
      thumb = await makeThumb(bytes, MAX_STILL_PIXELS)
      clean = await cleanImage(bytes, kind)
    } catch (e) {
      if (e instanceof ImageError || e instanceof DecodeBusy) throw e
      throw new ImageError('not_an_image', 'the file does not open as an image')
    }
    if (clean.length > MAX_UPLOAD_BYTES) throw new ImageError('too_large', `images up to ${MAX_UPLOAD_BYTES / 1_000_000} MB`)
    const form = new FormData()
    form.append('network', 'public')
    form.append('name', `qwoop-${Date.now()}.${kind === 'jpeg' ? 'jpg' : kind}`)
    form.append('file', new Blob([new Uint8Array(clean)], { type: `image/${kind}` }), `image.${kind === 'jpeg' ? 'jpg' : kind}`)
    let cid: string | undefined
    try {
      const r = await this.fetchFn('https://uploads.pinata.cloud/v3/files', {
        method: 'POST',
        headers: { authorization: `Bearer ${this.o.pinataJwt}` },
        body: form,
        signal: AbortSignal.timeout(30_000),
      })
      if (r.ok) cid = ((await r.json()) as { data?: { cid?: string } }).data?.cid
    } catch {
      // below
    }
    if (!cid || !isCid(cid)) throw new ImageError('pin_failed', 'the image could not be pinned on IPFS, try again')
    await this.db.insertInto('images').values({ cid, thumb, source: 'upload', uploader }).onConflict((c) => c.column('cid').doNothing()).execute()
    return { cid }
  }

  /**
   * Takes an upload slot for this wallet, or says which cap is full: the wallet's day (every slot,
   * refused images too), all uploads ever (Pinata's free plan holds 500 files, and nothing is
   * unpinned) and everyone's day (spreads the plan over days). One transaction under one lock, so
   * uploads sent at the same moment cannot all pass the count; taken before anything is decoded.
   */
  async reserveUpload(uploader: string, caps: UploadCaps): Promise<{ id: string } | { full: 'wallet' | 'total' | 'day' }> {
    return this.db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(${sql.raw(UPLOAD_SLOTS_LOCK.toString())})`.execute(trx)
      const r = await sql<{ mine: number; day: number; total: number }>`
        select count(*) filter (where uploader = ${uploader} and created_at > now() - interval '1 day')::int as mine,
               count(*) filter (where state <> 'refused' and created_at > now() - interval '1 day')::int as day,
               count(*) filter (where state <> 'refused')::int as total
        from qwoop.image_uploads`.execute(trx)
      const n = r.rows[0]!
      if (n.mine >= caps.perWalletDay) return { full: 'wallet' as const }
      if (n.total >= caps.total) return { full: 'total' as const }
      if (n.day >= caps.perDay) return { full: 'day' as const }
      const id = randomUUID()
      await trx.insertInto('image_uploads').values({ id, uploader }).execute()
      return { id }
    })
  }

  /** The slot's upload is pinned, or the image was refused (it still counts for the wallet's day). */
  async settleUpload(id: string, state: 'pinned' | 'refused'): Promise<void> {
    await this.db.updateTable('image_uploads').set({ state }).where('id', '=', id).execute()
  }

  /** Gives the slot back: only when Pinata or the network failed, or the decode queue was full (nothing was tried). */
  async releaseUpload(id: string): Promise<void> {
    await this.db.deleteFrom('image_uploads').where('id', '=', id).execute()
  }
}

/** The caps an upload slot is taken under. */
export interface UploadCaps {
  /** Slots one wallet takes in a day, refused images included. */
  perWalletDay: number
  /** Uploads by everyone in a day. */
  perDay: number
  /** Uploads ever. */
  total: number
}

/** The advisory lock the upload slots are counted and taken under (any 64-bit number unique to it). */
const UPLOAD_SLOTS_LOCK = 7_142_019_377n
