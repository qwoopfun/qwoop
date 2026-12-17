import algosdk from 'algosdk'

/**
 * The one paginated search every indexer of this process reads the chain with (QwoopIndexer,
 * MarketIndexer, PactIndexer): `application-id = app, min-round..max-round`, page after page.
 *
 * Every indexer answer carries current-round: how far the node that served it had ingested the
 * chain. Behind a load balancer the pages of one pass can come from different nodes, some of them
 * behind: what a page returned is complete up to its own node's round and no further. So a scan
 * reports the lowest current-round of its pages (`upTo`), and a watermark never goes past it
 * (`capWatermark`): a round no node had seen is read again on the next pass, never skipped.
 */

export type IndexerTxn = algosdk.indexerModels.Transaction

/** Transactions asked per page (the indexer's own default page). */
export const PAGE = 1_000

/** One page of a search. */
export interface Page<T> {
  items: readonly T[]
  currentRound: bigint
  nextToken?: string | undefined
}

/** What one search read. */
export interface Scan<T> {
  items: T[]
  /** The lowest current-round of the pages read (null: no page read). */
  upTo: bigint | null
  /** Indexer requests made. */
  requests: number
  /** False when the page cap was reached before the last page: `items` are then only the first pages. */
  complete: boolean
}

/**
 * Every page of one search, up to `maxPages`. A page shorter than the limit is not the end: the
 * indexer applies its limit to rows, inner transactions included, then folds the inner ones into
 * their root, so a page can come back short with more after it. The search ends on an empty page
 * or one without a next token (as algokit-utils' paginator, which the subscriber used, did).
 */
export async function scanPages<T>(fetch: (next: string | undefined) => Promise<Page<T>>, maxPages = Number.POSITIVE_INFINITY): Promise<Scan<T>> {
  const items: T[] = []
  let upTo: bigint | null = null
  let requests = 0
  let next: string | undefined
  while (requests < maxPages) {
    const p = await fetch(next)
    requests++
    if (upTo === null || p.currentRound < upTo) upTo = p.currentRound
    items.push(...p.items)
    if (p.items.length === 0 || p.nextToken === undefined || p.nextToken === '') return { items, upTo, requests, complete: true }
    next = p.nextToken
  }
  return { items, upTo, requests, complete: false }
}

/** Every root transaction that called `appId` (itself or in an inner call) in rounds [from, to], as algosdk's models. */
export function searchApp(indexer: algosdk.Indexer, appId: bigint, from: bigint, to: bigint, maxPages?: number): Promise<Scan<IndexerTxn>> {
  return scanPages(async (next) => {
    let q = indexer.searchForTransactions().applicationID(appId).minRound(from).maxRound(to).limit(PAGE)
    if (next !== undefined) q = q.nextToken(next)
    const r = await q.do()
    return { items: r.transactions, currentRound: BigInt(r.currentRound), nextToken: r.nextToken }
  }, maxPages)
}

/** The same search, as the REST JSON gives it (integers as bigint): for readers that walk the raw tree (pact.ts). */
export function searchAppJson<T>(indexer: algosdk.Indexer, appId: bigint, from: bigint, to: bigint, maxPages?: number): Promise<Scan<T>> {
  return scanPages(async (next) => {
    let q = indexer.searchForTransactions().applicationID(appId).minRound(from).maxRound(to).limit(PAGE)
    if (next !== undefined) q = q.nextToken(next)
    const raw = await q.doRaw()
    const body = algosdk.parseJSON(new TextDecoder().decode(raw), { intDecoding: algosdk.IntDecoding.BIGINT }) as { transactions?: T[]; 'current-round': bigint; 'next-token'?: string }
    return { items: body.transactions ?? [], currentRound: BigInt(body['current-round']), nextToken: body['next-token'] }
  }, maxPages)
}

/**
 * How far a watermark may go after a pass that searched up to `synced`: no further than the lowest
 * current-round of the answers (`upTo`, the sound bound: measured on the very answers the events
 * came from), and never back below the stored `watermark`.
 */
export function capWatermark(watermark: bigint, synced: bigint, upTo: bigint | null): bigint {
  const next = upTo !== null && upTo < synced ? upTo : synced
  return next > watermark ? next : watermark
}

/**
 * A transaction as the indexers decode it: an indexer transaction with an id, inner transactions
 * named `<root>/inner/<n>` (n counts the tree's inner transactions depth first from 1) with their own
 * offset in the block (the root's plus n), and, for an inner one, the root it sits under. Each one's
 * `innerTxns` is every transaction under it, all levels, depth first.
 */
export type ChainTxn = Omit<IndexerTxn, 'id' | 'innerTxns'> & {
  id: string
  innerTxns?: ChainTxn[]
  /** The root's id, for an inner transaction. */
  parentTransactionId?: string
  /** The root of the tree (for an inner transaction). */
  root?: IndexerTxn
}

/** One search's filter: the app called, and optionally a test on each matching transaction. */
export interface AppFilter {
  appId: bigint
  test?: (t: ChainTxn) => boolean
}

const make = (t: IndexerTxn, extra: { id: string; intraRoundOffset?: number; innerTxns: ChainTxn[]; parentTransactionId?: string; root?: IndexerTxn }): ChainTxn =>
  Object.assign(new algosdk.indexerModels.Transaction({ ...(t as unknown as ConstructorParameters<typeof algosdk.indexerModels.Transaction>[0]), ...(extra.intraRoundOffset !== undefined ? { intraRoundOffset: extra.intraRoundOffset } : {}) }), {
    id: extra.id,
    innerTxns: extra.innerTxns,
    ...(extra.parentTransactionId !== undefined ? { parentTransactionId: extra.parentTransactionId, root: extra.root } : {}),
  }) as unknown as ChainTxn

/** The inner transactions under `parent`, all levels, depth first, named and placed as ChainTxn says. */
function inners(root: IndexerTxn, parent: IndexerTxn, n: { next: number }): ChainTxn[] {
  return (parent.innerTxns ?? []).flatMap((t) => {
    const at = ++n.next
    const below = inners(root, t, n)
    const tx = make(t, { id: `${root.id}/inner/${at}`, intraRoundOffset: (root.intraRoundOffset ?? 0) + at, innerTxns: below, parentTransactionId: root.id!, root })
    return [tx, ...below]
  })
}

/**
 * The transactions of the roots a search returned that call the app themselves (the indexer returns
 * a root when an inner transaction matched), and pass the filter's test: what the subscriber's
 * `appId` filter with a `customFilter` returned for the same roots.
 */
export function matching(roots: readonly IndexerTxn[], f: AppFilter): ChainTxn[] {
  const out: ChainTxn[] = []
  for (const r of roots) {
    const below = inners(r, r, { next: 0 })
    for (const t of [make(r, { id: r.id!, innerTxns: below }), ...below]) {
      const calls = t.createdApplicationIndex === f.appId || t.applicationTransaction?.applicationId === f.appId
      if (calls && (f.test === undefined || f.test(t))) out.push(t)
    }
  }
  return out
}

/** Chain order (round, then the place in the block), each transaction once: several searches' matches as one list. */
export function merge(lists: readonly (readonly ChainTxn[])[]): ChainTxn[] {
  const all = lists.flat()
  // a stable sort: within a round and offset, the order the searches gave
  all.sort((a, b) => {
    const ra = a.confirmedRound ?? 0n
    const rb = b.confirmedRound ?? 0n
    return ra !== rb ? (ra < rb ? -1 : 1) : (a.intraRoundOffset ?? 0) - (b.intraRoundOffset ?? 0)
  })
  const seen = new Set<string>()
  return all.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)))
}

/** Every search of one pass, in parallel: their matches in chain order, the lowest current-round, the requests. */
export async function scanApps(indexer: algosdk.Indexer, filters: readonly AppFilter[], from: bigint, to: bigint): Promise<{ txns: ChainTxn[]; byFilter: ChainTxn[][]; upTo: bigint | null; requests: number }> {
  const scans = await Promise.all(filters.map(async (f) => {
    const s = await searchApp(indexer, f.appId, from, to)
    return { s, matched: matching(s.items, f) }
  }))
  let upTo: bigint | null = null
  let requests = 0
  for (const { s } of scans) {
    requests += s.requests
    if (s.upTo !== null && (upTo === null || s.upTo < upTo)) upTo = s.upTo
  }
  const byFilter = scans.map((x) => x.matched)
  return { txns: merge(byFilter), byFilter, upTo, requests }
}
