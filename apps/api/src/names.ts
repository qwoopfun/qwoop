/**
 * NFD names for wallet addresses (nf.domains reverse lookup), cached in the process.
 *
 * Only verified links count (allowUnverified=false): an NFD whose owner proved the address. The
 * lookup goes out from the API, not from browsers, so one answer serves every visitor and the site's
 * CSP stays closed. If NFD is slow or down, the cache keeps serving and the page falls back to the
 * generated wallet names: a missing name never breaks anything.
 */

export interface NfdName {
  name: string
}

type Fetch = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

/** NFD's lookup takes at most 20 addresses per call. */
const CHUNK = 20
/** A name is re-checked after an hour; an address without one after 30 minutes. */
const HIT_MS = 60 * 60_000
const MISS_MS = 30 * 60_000
const MAX_ENTRIES = 50_000
const TIMEOUT_MS = 3_000
/** What an NFD name looks like: lowercase segments ending in .algo. Anything else is dropped. */
const NAME = /^[a-z0-9]{1,27}(\.[a-z0-9]{1,27})?\.algo$/

export class NameService {
  private readonly cache = new Map<string, { name: string | null; at: number }>()

  constructor(
    /** e.g. https://api.nf.domains (mainnet) or https://api.testnet.nf.domains; undefined: off. */
    private readonly base: string | undefined,
    private readonly fetchFn: Fetch = fetch as unknown as Fetch,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.base !== undefined
  }

  /** Names for the addresses that have a verified NFD; the others are absent from the map. */
  async lookup(addresses: readonly string[]): Promise<Map<string, NfdName>> {
    const out = new Map<string, NfdName>()
    if (!this.base) return out
    const t = this.now()
    const missing: string[] = []
    for (const a of new Set(addresses)) {
      const c = this.cache.get(a)
      if (c && t - c.at < (c.name ? HIT_MS : MISS_MS)) {
        if (c.name) out.set(a, { name: c.name })
      } else missing.push(a)
    }
    for (let i = 0; i < missing.length; i += CHUNK) {
      const part = missing.slice(i, i + CHUNK)
      const got = await this.fetchChunk(part)
      if (got === null) {
        // NFD did not answer: serve what is cached, even if stale, and ask again next time
        for (const a of part) {
          const c = this.cache.get(a)
          if (c?.name) out.set(a, { name: c.name })
        }
        continue
      }
      for (const a of part) {
        const name = got.get(a) ?? null
        this.remember(a, name, t)
        if (name) out.set(a, { name })
      }
    }
    return out
  }

  private remember(address: string, name: string | null, at: number): void {
    if (this.cache.size >= MAX_ENTRIES) {
      // the oldest entries go first (a Map keeps insertion order)
      const drop = this.cache.keys().next().value
      if (drop !== undefined) this.cache.delete(drop)
    }
    this.cache.delete(address)
    this.cache.set(address, { name, at })
  }

  /** null when NFD failed (timeout, 5xx, bad body); an empty map when none of them has a name. */
  private async fetchChunk(addresses: readonly string[]): Promise<Map<string, string> | null> {
    const q = new URLSearchParams({ view: 'tiny', allowUnverified: 'false' })
    for (const a of addresses) q.append('address', a)
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
    try {
      const r = await this.fetchFn(`${this.base}/nfd/lookup?${q}`, { signal: ctl.signal, headers: { accept: 'application/json' } })
      // 404: none of these addresses has a verified NFD
      if (r.status === 404) return new Map()
      if (!r.ok) return null
      const body = (await r.json()) as Record<string, { name?: unknown } | null>
      const out = new Map<string, string>()
      for (const a of addresses) {
        const n = body?.[a]?.name
        if (typeof n === 'string' && n.length <= 64 && NAME.test(n)) out.set(a, n)
      }
      return out
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
}
