import type { QwoopDb } from '@qwoop/db'
import { arc19Location, arc69Logo, imageOfMetadata, isArc3, logoLocation, tinymanListLogos, type LogoSource } from '@qwoop/market'
import algosdk from 'algosdk'
import { sql } from 'kysely'

export const TINYMAN_LIST_URL = 'https://asa-list.tinyman.org/assets.json'
/** A token without a logo is looked at again after this long (a creator may add ARC-69 metadata later). */
const RETRY_DAYS = 7
const MAX_JSON_BYTES = 1_000_000
/** Per gateway request: a CID nobody pins must not cost the loop more than a few seconds. */
export const GATEWAY_TIMEOUT_MS = 2_000

export interface LogoFinderOptions {
  db: QwoopDb
  algod: algosdk.Algodv2
  indexer: algosdk.Indexer
  /** IPFS gateways for ARC-3 / ARC-19 metadata, tried in order (default ipfs.io, dweb.link). */
  gateways?: readonly string[]
  fetchFn?: typeof fetch
}

/**
 * Finds where each Terminal token's logo is and writes it to market_logos; the API makes and keeps
 * the thumbnails. Tinyman's list first (verified tokens), refreshed hourly; then, once per token,
 * ARC-19, ARC-3, a plain ipfs:// picture and ARC-69 (packages/market logos.ts). Nothing here is
 * trusted beyond a location: the API fetches only ipfs:// and the allowed https hosts, and keeps
 * only bytes that decode as an image.
 */
export class LogoFinder {
  private readonly gateways: readonly string[]
  private readonly fetchFn: typeof fetch

  constructor(private readonly o: LogoFinderOptions) {
    this.gateways = o.gateways && o.gateways.length > 0 ? o.gateways : ['https://ipfs.io', 'https://dweb.link']
    this.fetchFn = o.fetchFn ?? fetch
  }

  /** Reads Tinyman's asset list and writes its logos (verified). Returns how many. */
  async refreshList(): Promise<number> {
    const r = await this.fetchFn(TINYMAN_LIST_URL, { signal: AbortSignal.timeout(15_000) })
    if (!r.ok) throw new Error(`Tinyman asset list: HTTP ${r.status}`)
    const logos = tinymanListLogos(await r.json())
    if (logos.size === 0) return 0
    const rows = [...logos].map(([asset_id, location]) => ({ asset_id, source: 'tinyman' as const, location, verified: true, checked_at: new Date() }))
    for (let i = 0; i < rows.length; i += 500) {
      await this.o.db
        .insertInto('market_logos')
        .values(rows.slice(i, i + 500))
        .onConflict((oc) => oc.column('asset_id').doUpdateSet((eb) => ({ source: eb.ref('excluded.source'), location: eb.ref('excluded.location'), verified: true, checked_at: eb.ref('excluded.checked_at') })))
        .execute()
    }
    // a token taken off the list is no longer shown as verified
    await this.o.db.updateTable('market_logos').set({ verified: false }).where('verified', '=', true).where('asset_id', 'not in', [...logos.keys()]).execute()
    return logos.size
  }

  /**
   * Looks for the logo of up to `limit` tokens the Terminal lists and has not looked at (or found
   * nothing for in RETRY_DAYS). Returns how many it looked at.
   */
  async resolve(limit = 20): Promise<number> {
    const todo = await sql<{ asset_id: bigint; url: string; name: string; reserve: string | null }>`
      select a.asset_id, a.url, a.name, a.reserve from qwoop.market_assets a
      left join qwoop.market_logos l on l.asset_id = a.asset_id
      where not a.deleted
        and (l.asset_id is null or (l.location is null and l.checked_at < now() - make_interval(days => ${RETRY_DAYS})))
      order by a.fetched_at desc
      limit ${limit}`.execute(this.o.db)
    for (const a of todo.rows) {
      let found: { source: LogoSource; location: string } | null = null
      try {
        found = await this.find(a)
      } catch {
        // a gateway or the indexer failed: nothing found this time, looked at again later
      }
      await this.o.db
        .insertInto('market_logos')
        .values({ asset_id: a.asset_id, source: found?.source ?? null, location: found?.location ?? null, verified: false, checked_at: new Date() })
        .onConflict((oc) => oc.column('asset_id').doUpdateSet({ source: found?.source ?? null, location: found?.location ?? null, checked_at: new Date() }))
        .execute()
    }
    return todo.rows.length
  }

  private async find(a: { asset_id: bigint; url: string; name: string; reserve: string | null }): Promise<{ source: LogoSource; location: string } | null> {
    const url = a.url.trim()
    if (url.startsWith('template-ipfs://') && a.reserve) {
      const loc = arc19Location(url, algosdk.decodeAddress(a.reserve).publicKey)
      if (loc !== null) {
        const pic = await this.pictureAt(loc)
        if (pic !== null) return { source: 'arc19', location: pic }
      }
    }
    const direct = logoLocation(url)
    if (direct !== null && direct.startsWith('ipfs://')) {
      const pic = await this.pictureAt(direct)
      if (pic !== null) return { source: isArc3(url, a.name) ? 'arc3' : 'url', location: pic }
    }
    const arc69 = await this.arc69(a.asset_id)
    if (arc69 !== null) return { source: 'arc69', location: arc69 }
    return null
  }

  /**
   * The picture an ipfs location stands for: itself when it is an image, the `image` it names when
   * it is metadata JSON, null when neither (or no gateway answers).
   */
  private async pictureAt(loc: string): Promise<string | null> {
    const path = loc.slice('ipfs://'.length)
    for (const gw of this.gateways) {
      let r: Response
      try {
        r = await this.fetchFn(`${gw}/ipfs/${path}`, { signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS), redirect: 'follow' })
      } catch {
        continue
      }
      if (!r.ok) continue
      const type = r.headers.get('content-type') ?? ''
      if (type.startsWith('image/')) {
        await r.body?.cancel()
        return loc
      }
      if (Number(r.headers.get('content-length') ?? '0') > MAX_JSON_BYTES) return null
      // read at most MAX_JSON_BYTES even when the gateway sends no length: one hostile object cannot fill the memory
      const text = await readText(r, MAX_JSON_BYTES)
      if (text === null) return null
      if (!/^\s*\{/.test(text)) return null
      try {
        const pic = imageOfMetadata(JSON.parse(text))
        return pic !== null && pic !== loc ? pic : null
      } catch {
        return null
      }
    }
    return null
  }

  /** ARC-69: the media in the note of the asset's latest configuration that has one. */
  private async arc69(assetId: bigint): Promise<string | null> {
    const r = await this.o.indexer.lookupAssetTransactions(assetId).txType('acfg').limit(50).do()
    const txns = [...(r.transactions ?? [])].reverse()
    for (const t of txns) {
      const pic = arc69Logo(t.note)
      if (pic !== null) return pic
    }
    return null
  }
}

/** The body as text, or null past `max` bytes (stops reading there). */
async function readText(r: Response, max: number): Promise<string | null> {
  if (r.body === null) return ''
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
  return new TextDecoder().decode(Buffer.concat(parts))
}
