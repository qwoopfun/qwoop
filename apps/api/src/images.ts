import type { QwoopDb } from '@qwoop/db'
import { isCid } from '@qwoop/market'
import { sql } from 'kysely'
import sharp from 'sharp'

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
/** One frame (or a still image), as for the thumbnail. */
export const MAX_FRAME_PIXELS = 40_000_000
/** Frames of an animated GIF or WebP that is pinned. */
export const MAX_FRAMES = 300
/**
 * All frames of an animation together: 60 M (a 640 x 640 animation of ~145 frames). Decoding holds
 * ~4 bytes a pixel, so one clean takes at most ~240 MB, and cleans run one at a time (cleanSlot).
 */
export const MAX_ANIMATION_PIXELS = 60_000_000
const MAX_GATEWAY_BYTES = 5_000_000
const THUMB = 256

/** A response body read up to `max` bytes; null (and the rest left unread) when it is longer. */
export async function readCapped(r: Response, max: number): Promise<Uint8Array | null> {
  if (r.body === null) return new Uint8Array(0)
  const reader = r.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      await reader.cancel().catch(() => {})
      return null
    }
    parts.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** The smaller copies lists ask for (?s=64 or ?s=128): a token row shows its logo at 16 to 48 px. */
export const SMALL_SIZES = [64, 128] as const
export type SmallSize = (typeof SMALL_SIZES)[number]
/** ?s= read as one of SMALL_SIZES, else null (the 256 px copy). */
export const smallSize = (q: unknown): SmallSize | null => {
  const n = Number((q as { s?: unknown } | null)?.s)
  return (SMALL_SIZES as readonly number[]).includes(n) ? (n as SmallSize) : null
}
const smallMemo = new Map<string, Buffer>()
/** The 256 px copy made smaller, kept in memory per key (a few KB each, the oldest dropped past 2,000). */
export async function smallCopy(key: string, thumb: Buffer, size: SmallSize): Promise<Buffer> {
  const k = `${key}|${size}`
  const hit = smallMemo.get(k)
  if (hit) return hit
  const out = await sharp(thumb).resize(size, size, { fit: 'cover' }).webp({ quality: 80 }).toBuffer()
  smallMemo.set(k, out)
  if (smallMemo.size > 2000) smallMemo.delete(smallMemo.keys().next().value as string)
  return out
}

/** The 256 x 256 WebP copy (first frame of an animation), or an error when the bytes do not decode as an image. */
export function makeThumb(bytes: Uint8Array): Promise<Buffer> {
  return oneDecode(() =>
    sharp(bytes, { limitInputPixels: MAX_FRAME_PIXELS, animated: false })
      .rotate()
      .resize(THUMB, THUMB, { fit: 'cover' })
      .webp({ quality: 82 })
      .toBuffer(),
  )
}

/**
 * Runs a decode of untrusted image bytes in the one decode slot: thumbnails, banners and cleans
 * never decode in parallel, so many large uploads at once cannot add up in memory (the API also
 * builds the trades). Never call it from inside another decode: it would wait for itself.
 */
export function oneDecode<T>(decode: () => Promise<T>): Promise<T> {
  const run = cleanSlot.then(decode)
  cleanSlot = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * A GET on an IPFS gateway that follows a redirect only inside that gateway (its own host, or a
 * <cid>.ipfs.<host> / <cid>.ipns.<host> subdomain, on the same scheme), at most 3 hops. A directory's
 * _redirects file can send a gateway anywhere; the API must not follow it to another host (an
 * internal address, for one). A redirect it does not follow comes back as the 3xx, which is not ok.
 */
export async function fetchGateway(fetchFn: typeof fetch, url: string, signal: AbortSignal): Promise<Response> {
  const start = new URL(url)
  let u = start
  for (let hop = 0; ; hop++) {
    const r = await fetchFn(u.toString(), { signal, redirect: 'manual' })
    const loc = r.status >= 300 && r.status < 400 ? r.headers.get('location') : null
    if (loc === null || hop === 3) return r
    const next = new URL(loc, u)
    const h = next.hostname
    const inside = h === start.hostname || h.endsWith(`.ipfs.${start.hostname}`) || h.endsWith(`.ipns.${start.hostname}`)
    if (next.protocol !== start.protocol || !inside || next.username !== '' || next.password !== '') return r
    await r.body?.cancel()
    u = next
  }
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

async function cleanOne(bytes: Uint8Array, kind: ImageKind): Promise<Buffer> {
  const animated = kind === 'gif' || kind === 'webp'
  // sharp's limitInputPixels counts every frame of an animation, so the limits are checked here per
  // frame, in frames and in all frames together (the header only: nothing is decoded yet)
  const meta = await sharp(bytes, { limitInputPixels: false, animated }).metadata()
  const frame = (meta.width ?? 0) * (meta.pageHeight ?? meta.height ?? 0)
  const pages = animated ? Math.max(1, meta.pages ?? 1) : 1
  if (frame > MAX_FRAME_PIXELS) throw new ImageError('too_large', `images up to ${MAX_FRAME_PIXELS / 1_000_000} megapixels`)
  if (pages > MAX_FRAMES) throw new ImageError('too_large', `too many frames: animations up to ${MAX_FRAMES} frames`)
  if (frame * pages > MAX_ANIMATION_PIXELS) throw new ImageError('too_large', `animation too large: up to ${MAX_ANIMATION_PIXELS / 1_000_000} megapixels over all frames`)
  const img = sharp(bytes, { limitInputPixels: Math.max(1, frame * pages), animated })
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
    // Pinata first: it pins the uploads, and it served images ipfs.io and dweb.link refused with 429
    // from Railway's addresses (Dec 10: ~1,200 failed /v1/img requests a day for one launch image)
    this.gateways = o.gateways && o.gateways.length > 0 ? o.gateways : ['https://gateway.pinata.cloud', 'https://ipfs.io', 'https://dweb.link']
    this.fetchFn = o.fetchFn ?? fetch
    this.now = o.now ?? Date.now
  }

  get uploadsOn(): boolean {
    return (this.o.pinataJwt ?? '') !== ''
  }

  /** True when a launch points to this CID and the moderation log does not hide that launch. */
  async served(cid: string): Promise<boolean> {
    const r = await sql<{ ok: number }>`
      select 1 as ok from qwoop.launches l
      where (l.url = ${`ipfs://${cid}`} or l.url = ${`ipfs://${cid}/`} or l.url = ${`ipfs://ipfs/${cid}`} or l.url like ${`https://%/ipfs/${cid}`})
        and not exists (
          select 1 from qwoop.moderation m where m.target = 'launch' and m.target_id = l.asset_id::text and m.action = 'hide'
            and m.created_at = (select max(m2.created_at) from qwoop.moderation m2
                                where m2.target = 'launch' and m2.target_id = l.asset_id::text and m2.action in ('hide', 'unhide')))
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
        if (this.misses.size > 10_000) this.misses.clear()
        return thumb
      } catch {
        // next gateway
      }
    }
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
    let thumb: Buffer
    let clean: Buffer
    try {
      thumb = await makeThumb(bytes)
      clean = await cleanImage(bytes, kind)
    } catch (e) {
      if (e instanceof ImageError) throw e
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

  /** Uploads ever pinned by this service. Pinata's free plan holds 500 files for the life of the account, and nothing is unpinned. */
  async uploadsAll(): Promise<number> {
    const r = await this.db.selectFrom('images').select(sql<number>`count(*)::int`.as('n')).where('source', '=', 'upload').executeTakeFirstOrThrow()
    return r.n
  }

  /** Uploads by everyone in the last day (spreads the plan over days). */
  async uploadsTodayAll(): Promise<number> {
    const r = await this.db
      .selectFrom('images')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('source', '=', 'upload')
      .where('created_at', '>', sql<Date>`now() - interval '1 day'`)
      .executeTakeFirstOrThrow()
    return r.n
  }

  /** Uploads by one address in the last day (the daily cap). */
  async uploadsToday(address: string): Promise<number> {
    const r = await this.db
      .selectFrom('images')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('uploader', '=', address)
      .where('created_at', '>', sql<Date>`now() - interval '1 day'`)
      .executeTakeFirstOrThrow()
    return r.n
  }
}
