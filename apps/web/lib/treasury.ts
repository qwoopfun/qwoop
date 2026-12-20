/**
 * The treasury's ledger, read from the chain (D4, Neon's "trust" step): every group the treasury
 * signed, summed and named, plus the Terminal fees it received. The amounts and the transactions come
 * from a public Algorand indexer; only the names of a few known addresses (a competition winner, a
 * creator who got a fee back) are ours, and they are written below where anyone can read them.
 *
 * The page reads this through app/transparency/data (cached for 15 minutes): the fee history is more
 * than a megabyte of indexer JSON, too much for a phone.
 */
import { LOCKER_V2_APP, QWOOP_ASA, TINYMAN_APP, TINYMAN_QWOOP_POOL, TREASURY, POL_LP_ASA } from './opsGroup'

/** Algorand's public indexer (Nodely's free endpoint, no token). */
export const INDEXER = 'https://mainnet-idx.algonode.cloud'

/** The apps the treasury has called, by id. */
const VALAR_APP = 2713948864n
const NFD_REGISTRY = 760937186n
/** The NFD qwoop.algo itself (its app, named in the registry call that bought it). */
const NFD_QWOOP = 3796310381n
/** Pera's swap fee account: Pera adds a 1% fee payment to swaps made in the app. */
const PERA_SWAP_FEE = 'V73GWLED56UUKKGOESJYHQADILUFMDM4RIBZZOLOOR4RKONZFDXYTVPMRM'

/**
 * Who got paid, for the payments that are not to a contract: checked by hand against the posts that
 * announced them (TG, X). A new outflow without a name shows as "Sent ALGO" with its address.
 */
const PAYEES: Readonly<Record<string, { kind: MoveKind; title: string }>> = {
  W4FETGND5PA7ABI4M4BA354MFSI2BZHQKOUUNDN2G6PZIK25RBGX5EQ7Z4: { kind: 'prize', title: 'Competition prize, $POQ creator' },
  MLERXGQ2HYZJ5PQHKFAHQ7O5DBDZAFCSC6XP6UTWFO2EZ6EHAEJP4XCGIA: { kind: 'prize', title: 'Competition prize, $FLOOP creator' },
  OW7Y54NPIGPC6QAS2TTS22D6QQM4LXOA4ZTYEXVUULNTMYJLCJOJ3T6JKA: { kind: 'feeBack', title: 'Launch fee sent back, $QUDOG creator' },
  '7VPPPFINTXKARA5QP4NTXJNR2MOZ5Z5HKERQDLOJ4RFU5NJAG2S755JLPI': { kind: 'ops', title: 'Fees for the deploy account' },
}

/** The part of an indexer transaction this reads. */
export interface IdxTxn {
  readonly id?: string
  readonly 'tx-type': string
  readonly sender: string
  readonly group?: string
  readonly 'round-time': number
  readonly 'confirmed-round'?: number
  readonly note?: string
  readonly 'payment-transaction'?: { readonly amount: number | bigint; readonly receiver: string }
  readonly 'asset-transfer-transaction'?: { readonly 'asset-id': number | bigint; readonly amount: number | bigint; readonly receiver: string }
  readonly 'application-transaction'?: { readonly 'application-id': number | bigint; readonly 'application-args'?: readonly string[] }
  readonly 'inner-txns'?: readonly IdxTxn[]
}

export type MoveKind = 'buy' | 'liquidity' | 'lock' | 'consensus' | 'prize' | 'feeBack' | 'ops' | 'name' | 'other'

/** One thing the treasury did: a whole group, with what left and what came back. */
export interface TreasuryMove {
  readonly kind: MoveKind
  readonly title: string
  /** The first transaction of the group, the one the link opens. */
  readonly txid: string
  readonly round: number
  /** Unix seconds. */
  readonly time: number
  /** µALGO the treasury paid out, swap fees included (fees of the transactions themselves are not counted). */
  readonly algoOut: string
  /** Of algoOut, what went to a wallet's swap fee (Pera's 1%). */
  readonly swapFee: string
  /** Base units of each asset the treasury sent out, by asset id. */
  readonly assetsOut: Readonly<Record<string, string>>
  /** Base units of each asset the treasury received in the same group, by asset id. */
  readonly assetsIn: Readonly<Record<string, string>>
  /** For a lock: when it opens (unix seconds), read from the Locker call. */
  readonly until?: number
  /** For a payment to a wallet: who got it. */
  readonly to?: string
}

const b64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const u64 = (s: string | undefined): bigint | null => {
  if (s === undefined) return null
  const b = b64(s)
  if (b.length !== 8) return null
  return b.reduce((acc, x) => (acc << 8n) | BigInt(x), 0n)
}
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const LOCK_SELECTOR = 'd7b53e84'
const add = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v)
const plain = (m: Map<string, bigint>): Record<string, string> => Object.fromEntries([...m].filter(([, v]) => v > 0n).map(([k, v]) => [k, v.toString()]))

/** The whole ledger: the transactions the treasury sent, grouped, newest first. */
export function ledgerOf(sent: readonly IdxTxn[], treasury = TREASURY): TreasuryMove[] {
  const groups = new Map<string, IdxTxn[]>()
  for (const t of sent) {
    if (t.sender !== treasury) continue
    const key = t.group ?? t.id ?? `${t['round-time']}`
    const g = groups.get(key)
    if (g) g.push(t)
    else groups.set(key, [t])
  }
  const moves: TreasuryMove[] = []
  for (const txns of groups.values()) {
    const m = moveOf(txns, treasury)
    if (m !== null) moves.push(m)
  }
  return moves.sort((a, b) => b.round - a.round || b.time - a.time)
}

function moveOf(txns: readonly IdxTxn[], treasury: string): TreasuryMove | null {
  let algoOut = 0n
  let swapFee = 0n
  const assetsOut = new Map<string, bigint>()
  const assetsIn = new Map<string, bigint>()
  const apps = new Set<bigint>()
  const payees = new Set<string>()
  let until: number | undefined
  const visitInner = (t: IdxTxn) => {
    const x = t['asset-transfer-transaction']
    if (t['tx-type'] === 'axfer' && x && x.receiver === treasury) add(assetsIn, BigInt(x['asset-id']).toString(), BigInt(x.amount))
    for (const i of t['inner-txns'] ?? []) visitInner(i)
  }
  for (const t of txns) {
    const pay = t['payment-transaction']
    const axf = t['asset-transfer-transaction']
    const appl = t['application-transaction']
    if (t['tx-type'] === 'pay' && pay && pay.receiver !== treasury) {
      const amt = BigInt(pay.amount)
      algoOut += amt
      if (pay.receiver === PERA_SWAP_FEE) swapFee += amt
      else payees.add(pay.receiver)
    }
    if (t['tx-type'] === 'axfer' && axf && axf.receiver !== treasury && BigInt(axf.amount) > 0n) add(assetsOut, BigInt(axf['asset-id']).toString(), BigInt(axf.amount))
    if (t['tx-type'] === 'appl' && appl) {
      const id = BigInt(appl['application-id'])
      apps.add(id)
      // Locker v2's lock(axfer,pay,uint64)uint64 (selector d7b53e84): the uint64 is when the lock opens, in unix seconds
      const args = appl['application-args']
      if (id === LOCKER_V2_APP && args?.[0] !== undefined && hex(b64(args[0])) === LOCK_SELECTOR) {
        const v = u64(args[1])
        if (v !== null) until = Number(v)
      }
    }
    for (const i of t['inner-txns'] ?? []) visitInner(i)
  }
  const first = txns.reduce((a, b) => ((a['confirmed-round'] ?? 0) <= (b['confirmed-round'] ?? 0) ? a : b))
  const base = {
    txid: first.id ?? '',
    round: first['confirmed-round'] ?? 0,
    time: first['round-time'],
    algoOut: algoOut.toString(),
    swapFee: swapFee.toString(),
    assetsOut: plain(assetsOut),
    assetsIn: plain(assetsIn),
  }
  const q = QWOOP_ASA.toString()
  const lp = POL_LP_ASA.toString()
  if (apps.has(TINYMAN_APP)) {
    // liquidity: ALGO and $QWOOP both into the $QWOOP pool, LP tokens back
    if (assetsOut.has(q) && assetsIn.has(lp) && payees.has(TINYMAN_QWOOP_POOL)) return { ...base, kind: 'liquidity', title: 'Added liquidity to the $QWOOP/ALGO pool' }
    if (assetsIn.has(q) && !assetsOut.has(q)) return { ...base, kind: 'buy', title: 'Bought $QWOOP on Tinyman' }
    // any other swap is shown as it is, never counted as a $QWOOP buy
    if (assetsIn.size > 0) return { ...base, kind: 'other', title: 'Swap on Tinyman' }
  }
  if (apps.has(LOCKER_V2_APP)) return { ...base, kind: 'lock', title: assetsOut.has(lp) ? 'Locked the LP tokens in Qwoop Locker' : 'Lock in Qwoop Locker', ...(until !== undefined ? { until } : {}) }
  if (apps.has(VALAR_APP)) return { ...base, kind: 'consensus', title: 'Kept the factory online in consensus (Valar)' }
  if (apps.has(NFD_REGISTRY) || apps.has(NFD_QWOOP)) return { ...base, kind: 'name', title: algoOut >= 10_000_000n ? 'Bought the name qwoop.algo (NFD)' : 'Set up the name qwoop.algo (NFD)' }
  if (algoOut === 0n && assetsOut.size === 0) return null
  if (apps.size === 0 && payees.size === 1) {
    const to = [...payees][0] ?? ''
    const known = PAYEES[to]
    if (known) return { ...base, kind: known.kind, title: known.title, to }
    return { ...base, kind: 'other', title: 'Sent ALGO', to }
  }
  return { ...base, kind: 'other', title: 'Other transaction' }
}

/** Totals over a ledger, for the summary line. */
export function totalsOf(moves: readonly TreasuryMove[]): { boughtAlgo: bigint; boughtQwoop: bigint; swapFees: bigint; prizes: bigint; feeBacks: bigint } {
  let boughtAlgo = 0n
  let boughtQwoop = 0n
  let swapFees = 0n
  let prizes = 0n
  let feeBacks = 0n
  const q = QWOOP_ASA.toString()
  for (const m of moves) {
    if (m.kind === 'buy' && m.assetsIn[q]) {
      boughtAlgo += BigInt(m.algoOut) - BigInt(m.swapFee)
      boughtQwoop += BigInt(m.assetsIn[q])
      swapFees += BigInt(m.swapFee)
    }
    if (m.kind === 'prize') prizes += BigInt(m.algoOut)
    if (m.kind === 'feeBack') feeBacks += BigInt(m.algoOut)
  }
  return { boughtAlgo, boughtQwoop, swapFees, prizes, feeBacks }
}

/** What GET /transparency/data answers. */
export interface TreasuryData {
  readonly at: string
  readonly treasury: string
  /** Current holdings, from the indexer's account read. */
  readonly holdings: { readonly algo: string; readonly qwoop: string }
  /** Every Terminal fee the treasury received (payments noted qwoop/terminal-fee). */
  readonly terminalFees: { readonly algo: string; readonly count: number; readonly since: number | null }
  readonly moves: readonly TreasuryMove[]
  /** True when a page limit cut a list short: the numbers are then a floor. */
  readonly partial: boolean
}

const NOTE_FEE = btoa('qwoop/terminal-fee')

async function idx(path: string): Promise<Record<string, unknown>> {
  const r = await fetch(INDEXER + path, { signal: AbortSignal.timeout(12_000), next: { revalidate: 900 } } as RequestInit)
  if (!r.ok) throw new Error(`indexer ${r.status}`)
  return (await r.json()) as Record<string, unknown>
}

/**
 * Indexer page size. Next.js keeps a fetch in its data cache only under 2 MB, and 1000 of the treasury's
 * transactions (swaps with their inner transactions) came to 1.84 MB on 20 Dec: 500 keeps each page well under.
 */
const PAGE = 500

/** Pages through an indexer list, at most `pages` of PAGE. */
async function all(path: string, pages: number): Promise<{ txns: IdxTxn[]; partial: boolean }> {
  const txns: IdxTxn[] = []
  let next: string | undefined
  for (let i = 0; i < pages; i++) {
    const d = await idx(`${path}&limit=${PAGE}${next ? `&next=${encodeURIComponent(next)}` : ''}`)
    const page = (d.transactions as IdxTxn[] | undefined) ?? []
    txns.push(...page)
    next = d['next-token'] as string | undefined
    // only an empty page or no next-token ends the list: a short page (a proxy cutting it) must not read as the end
    if (!next || page.length === 0) return { txns, partial: false }
  }
  return { txns, partial: true }
}

/** Reads the whole ledger from the indexer (server side). */
export async function loadTreasury(treasury = TREASURY): Promise<TreasuryData> {
  const a = encodeURIComponent(treasury)
  const [sent, fees, acct] = await Promise.all([
    all(`/v2/transactions?address=${a}&address-role=sender`, 10),
    all(`/v2/transactions?address=${a}&address-role=receiver&tx-type=pay&note-prefix=${encodeURIComponent(NOTE_FEE)}`, 20),
    idx(`/v2/accounts/${a}?exclude=apps-local-state,created-apps,created-assets`),
  ])
  let feeAlgo = 0n
  let since: number | null = null
  for (const t of fees.txns) {
    const p = t['payment-transaction']
    if (!p || p.receiver !== treasury) continue
    feeAlgo += BigInt(p.amount)
    since = since === null ? t['round-time'] : Math.min(since, t['round-time'])
  }
  const account = (acct.account ?? {}) as { amount?: number; assets?: { 'asset-id': number; amount: number }[] }
  const qwoop = account.assets?.find((x) => BigInt(x['asset-id']) === QWOOP_ASA)?.amount ?? 0
  return {
    at: new Date().toISOString(),
    treasury,
    holdings: { algo: String(account.amount ?? 0), qwoop: String(qwoop) },
    terminalFees: { algo: feeAlgo.toString(), count: fees.txns.length, since },
    moves: ledgerOf(sent.txns, treasury),
    partial: sent.partial || fees.partial,
  }
}
