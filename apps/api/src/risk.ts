import { type ChainReader, type Custodian, createRestReader, parseAssetId, type RiskReport, scan } from '@qwoop/asa-risk'

/**
 * The ASA risk scanner behind /v1/risk/:assetId (packages/asa-risk). Every new scan reads algod and
 * the indexer (at most 25 calls, 3 s), so reads are kept and shared, and new ones are rationed:
 *   - one scan in flight per asset (everyone asking meanwhile waits for the same one), and at most
 *     `maxInFlight` scans at once for the whole process;
 *   - a report is kept 30 s when degraded, 10 minutes for a destroyed asset, 60 s under a day old,
 *     4 minutes with no manager (the roles are fixed, but the pool and the holders are not), 2 minutes
 *     otherwise; an asset that does not exist is remembered for 30 s. With the route's cache-control
 *     (30 s, and 60 s stale-while-revalidate) a reader can see a report up to ~2.5 minutes older;
 *   - new scans: at most `scansPerMinute` for the whole process, counted in node calls (a scan reserves
 *     25 and gives back what it did not use, so an id that does not exist costs one), and
 *     `perClientPerMinute` per client. Past either, an older report is served marked stale: up to
 *     15 minutes for an asset under a day old, 2 hours for others, 24 hours for a destroyed one;
 *     beyond that, 503.
 */

export const RISK_TTL = { destroyedMs: 10 * 60_000, noManagerMs: 4 * 60_000, youngMs: 60_000, degradedMs: 30_000, otherMs: 2 * 60_000, missingMs: 30_000 }
export const RISK_STALE_MAX = { youngMs: 15 * 60_000, activeMs: 2 * 3600_000, destroyedMs: 24 * 3600_000 }
/** A scan's node calls at most (the REST reader's maxCalls): what one reserves of the global quota. */
export const CALLS_PER_SCAN = 25

export interface RiskConfig {
  algod: string
  indexer: string
  /** Sent as X-Algo-API-Token (unset on Nodely's free tier). */
  token?: string
  scansPerMinute: number
  perClientPerMinute: number
  /** Reports kept (the oldest go first). */
  maxReports?: number
  /** Unknown asset ids remembered. */
  maxMissing?: number
  /** Scans running at once, for the whole process (default 6): each can open several node calls together. */
  maxInFlight?: number
  /** Who owns what a locker holds, as of a round (src/custody.ts scanCustody); unset: the scan does without. */
  custody?: (assetId: bigint, round: bigint) => Promise<Custodian[]>
  /** For tests: the scan itself. */
  scanner?: (assetId: string) => Promise<RiskReport | null>
  /** For tests: the scan with the node calls it made. */
  scan?: (assetId: string) => Promise<{ report: RiskReport | null; calls?: number }>
  now?: () => number
}

export type RiskAnswer =
  | { kind: 'report'; report: RiskReport; cache: 'hit' | 'miss' | 'stale'; ageMs: number }
  | { kind: 'not_found'; cache: 'hit' | 'miss' }
  | { kind: 'bad_id' }
  | { kind: 'busy'; retryAfterS: number }
  | { kind: 'failed' }

interface Kept {
  at: number
  ttl: number
  report: RiskReport
}

/** One counted use: its time and its weight (a weight can be lowered once the cost is known). */
interface Hit {
  t: number
  w: number
}

/** A sliding one-minute window of weighted uses, per key; keys beyond `max` drop the oldest. */
class Window {
  private hits = new Map<string, Hit[]>()
  constructor(
    private readonly limit: number,
    private readonly max = 50_000,
  ) {}
  private recent(key: string, now: number): Hit[] {
    return (this.hits.get(key) ?? []).filter((h) => now - h.t < 60_000)
  }
  /** Counts `w` now if it fits under the limit, and returns the counted use (null: refused, nothing counted). */
  take(key: string, now: number, w = 1): Hit | null {
    const recent = this.recent(key, now)
    if (recent.reduce((s, h) => s + h.w, 0) + w > this.limit) {
      this.hits.set(key, recent)
      return null
    }
    const hit = { t: now, w }
    recent.push(hit)
    this.hits.delete(key)
    this.hits.set(key, recent)
    while (this.hits.size > this.max) this.hits.delete(this.hits.keys().next().value!)
    return hit
  }
  /** Whether `w` more would fit now, counting nothing. */
  can(key: string, now: number, w = 1): boolean {
    return this.recent(key, now).reduce((s, h) => s + h.w, 0) + w <= this.limit
  }
  /** Seconds until the oldest counted use leaves the window. */
  retryAfter(key: string, now: number): number {
    const oldest = this.recent(key, now)[0]
    return oldest === undefined ? 1 : Math.max(1, Math.ceil((60_000 - (now - oldest.t)) / 1000))
  }
}

/** Created less than a day before `now`, by the report's age fact. */
function young(r: RiskReport, now: number): boolean {
  const age = r.facts.find((f) => f.code === 'age')
  const created = age?.status === 'ok' ? Date.parse((age.value as { assetCreatedAt?: string } | undefined)?.assetCreatedAt ?? '') : NaN
  return Number.isFinite(created) && now - created < 24 * 3600_000
}

export function ttlFor(r: RiskReport, now: number): number {
  if (r.facts.some((f) => f.degraded)) return RISK_TTL.degradedMs
  // nothing about a destroyed asset can change
  if (r.assetState === 'destroyed') return RISK_TTL.destroyedMs
  if (young(r, now)) return RISK_TTL.youngMs
  const manager = r.facts.find((f) => f.code === 'manager')
  // no manager fixes the roles, not the pool or the holders: an LP pull or a dump takes one block
  if (manager?.status === 'ok' && (manager.value as { address: string | null }).address === null) return RISK_TTL.noManagerMs
  return RISK_TTL.otherMs
}

/** How old a kept report may be and still be served (marked stale) when a new scan is not possible. */
export function staleMaxFor(r: RiskReport, now: number): number {
  if (r.assetState === 'destroyed') return RISK_STALE_MAX.destroyedMs
  return young(r, now) ? RISK_STALE_MAX.youngMs : RISK_STALE_MAX.activeMs
}

export class RiskService {
  private reports = new Map<string, Kept>()
  private missing = new Map<string, number>()
  private inflight = new Map<string, Promise<RiskReport | null>>()
  private global: Window
  private perClient: Window
  private now: () => number
  private run: (assetId: string) => Promise<{ report: RiskReport | null; calls?: number }>

  constructor(private readonly c: RiskConfig) {
    this.global = new Window(c.scansPerMinute * CALLS_PER_SCAN, 1)
    this.perClient = new Window(c.perClientPerMinute)
    this.now = c.now ?? Date.now
    const scanner = c.scanner
    this.run = c.scan ?? (scanner ? async (assetId) => ({ report: await scanner(assetId) }) : (assetId) => scanWithLabel(c, assetId))
  }

  async get(rawId: string, client: string): Promise<RiskAnswer> {
    const parsed = parseAssetId(rawId)
    if (!parsed) return { kind: 'bad_id' }
    const id = parsed.canonical
    const now = this.now()
    const kept = this.reports.get(id)
    if (kept && now - kept.at < kept.ttl) return { kind: 'report', report: kept.report, cache: 'hit', ageMs: now - kept.at }
    const gone = this.missing.get(id)
    if (gone !== undefined && now - gone < RISK_TTL.missingMs) return { kind: 'not_found', cache: 'hit' }
    // a scan already running for this asset costs nothing more to wait for
    const stale = (): RiskAnswer | null => (kept && now - kept.at < staleMaxFor(kept.report, now) ? { kind: 'report', report: kept.report, cache: 'stale', ageMs: now - kept.at } : null)
    let flight = this.inflight.get(id)
    if (!flight) {
      // each scan can open several node calls together: past `maxInFlight` at once, wait a moment
      if (this.inflight.size >= (this.c.maxInFlight ?? 6)) return stale() ?? { kind: 'busy', retryAfterS: 2 }
      // a refusal by either window counts against neither
      if (!this.perClient.can(client, now)) return stale() ?? { kind: 'busy', retryAfterS: this.perClient.retryAfter(client, now) }
      const slot = this.global.take('all', now, CALLS_PER_SCAN)
      if (!slot) return stale() ?? { kind: 'busy', retryAfterS: this.global.retryAfter('all', now) }
      this.perClient.take(client, now)
      flight = this.run(id)
        .then((r) => {
          // what the scan did not use goes back (an id that does not exist costs one call)
          if (r.calls !== undefined) slot.w = Math.max(1, Math.min(CALLS_PER_SCAN, r.calls))
          return r.report
        })
        .finally(() => this.inflight.delete(id))
      this.inflight.set(id, flight)
    }
    let report: RiskReport | null
    try {
      report = await flight
    } catch {
      // the node failed before the asset itself could be read: an older report is better than none
      return stale() ?? { kind: 'failed' }
    }
    const done = this.now()
    if (report === null) {
      this.missing.delete(id)
      this.missing.set(id, done)
      while (this.missing.size > (this.c.maxMissing ?? 5000)) this.missing.delete(this.missing.keys().next().value!)
      return { kind: 'not_found', cache: 'miss' }
    }
    this.missing.delete(id)
    this.reports.delete(id)
    this.reports.set(id, { at: done, ttl: ttlFor(report, done), report })
    while (this.reports.size > (this.c.maxReports ?? 2000)) this.reports.delete(this.reports.keys().next().value!)
    return { kind: 'report', report, cache: 'miss', ageMs: 0 }
  }
}

export interface AssetLabel {
  name: string | null
  unitName: string | null
  decimals: number
}
/** The report as the API sends it: `asset` sits beside the report's own fields, never inside them. */
export type LabeledReport = RiskReport & { asset?: AssetLabel }

/**
 * A scan, with the asset's name, unit and decimals beside it (`asset`) for the page's head.
 * Taken from the scan's own read of the asset (no extra call); written on chain by anyone, so a page
 * shows them as text only, never as markup or a link.
 */
async function scanWithLabel(c: RiskConfig, assetId: string): Promise<{ report: LabeledReport | null; calls: number }> {
  const reader = createRestReader({ algod: c.algod, indexer: c.indexer, ...(c.token ? { token: c.token } : {}), maxCalls: CALLS_PER_SCAN, maxMs: 3000 })
  // a scan that throws keeps its full reservation (what it cost is not known)
  return { report: await scanLabeled(c.custody ? { ...reader, getCustody: c.custody } : reader, assetId), calls: reader.calls() }
}

/**
 * The scan reads other assets too (the main pool's LP token), so the label is taken only from the read
 * of the scanned asset itself.
 */
export async function scanLabeled(reader: ChainReader, assetId: string): Promise<LabeledReport | null> {
  const want = BigInt(assetId)
  let label: AssetLabel | null = null
  const getAsset: ChainReader['getAsset'] = async (id) => {
    const a = await reader.getAsset(id)
    if (a && id === want) label = { name: a.params.name, unitName: a.params.unitName, decimals: a.params.decimals }
    return a
  }
  const report = await scan({ ...reader, getAsset }, assetId)
  return report && label ? { ...report, asset: label } : report
}

/** JSON with bigints as strings (amounts in the report are strings already; this is the safety net). */
export const riskJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))
