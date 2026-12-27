/**
 * Demo calls and leaderboard, derived from the demo launches' simulated events (lib/demo.ts) with
 * the same rules the API uses (apps/api/src/social.ts): positions from Window shares and trades,
 * valued at the current price; period profit marked to market. The writers and their words are
 * made up for the demo and say so on the page.
 */
import { DEMO_NOW, type DemoToken, demoTokens } from './demo'
import type { CallItem, CallPosition, LeaderKind, LeaderRow, Period } from './social'
import { tokenView } from './view'

interface Flow {
  time: number
  cash: bigint
  dtok: bigint
  vol: bigint
}

interface Book {
  spent: bigint
  received: bigint
  bought: bigint
  sold: bigint
  pending: bigint
  flows: Flow[]
}

function books(t: DemoToken): Map<string, Book> {
  const out = new Map<string, Book>()
  const get = (a: string) => {
    let b = out.get(a)
    if (!b) out.set(a, (b = { spent: 0n, received: 0n, bought: 0n, sold: 0n, pending: 0n, flows: [] }))
    return b
  }
  let settledAt = 0
  for (const { time, event: e } of t.events) {
    if (e.name === 'CreatorBought') {
      // the creator's first buy, at launch before the Window: locked until graduation, still the creator's
      const b = get(e.creator)
      b.spent += e.algo
      b.bought += e.tokens
      b.flows.push({ time, cash: -e.algo, dtok: e.tokens, vol: e.algo })
    }
    if (e.name === 'Deposited') get(e.depositor).pending += e.amount
    if (e.name === 'WindowSettled') settledAt = time
    if (e.name === 'WindowClaimed') {
      const b = get(e.holder)
      const cost = e.deposit - e.refund
      b.pending = 0n
      b.spent += cost
      b.bought += e.tokens
      b.flows.push({ time: settledAt || time, cash: -cost, dtok: e.tokens, vol: cost })
    }
    if (e.name === 'Traded') {
      const b = get(e.trader)
      if (e.isBuy) {
        b.spent += e.algo
        b.bought += e.tokens
      } else {
        b.received += e.algo
        b.sold += e.tokens
      }
      b.flows.push({ time, cash: e.isBuy ? -e.algo : e.algo, dtok: e.isBuy ? e.tokens : -e.tokens, vol: e.algo })
    }
  }
  return out
}

const micro = (tokens: bigint, price: number) => BigInt(Math.floor(Number(tokens) * price))

function position(b: Book, price: number): CallPosition {
  if (b.pending > 0n && b.bought === 0n) {
    return { tokens: '0', value: '0', costBasis: b.pending.toString(), spent: b.pending.toString(), received: '0', profit: null, profitBps: null, estimate: true, reason: 'window_open', note: null, pendingDeposit: b.pending.toString() }
  }
  const held = b.bought > b.sold ? b.bought - b.sold : 0n
  const value = micro(held, price)
  const profit = value + b.received - b.spent
  return {
    tokens: held.toString(),
    value: value.toString(),
    costBasis: b.bought > 0n ? ((b.spent * held) / b.bought).toString() : '0',
    spent: b.spent.toString(),
    received: b.received.toString(),
    profit: profit.toString(),
    profitBps: b.spent > 0n ? Number((profit * 10_000n) / b.spent) : null,
    estimate: true,
    reason: null,
    note: null,
    pendingDeposit: '0',
  }
}

/** The demo writers' words: reasons and facts, never a price target. */
const WORDS = [
  'Got in during the Window at the same price as every other depositor. Creator share is locked and the top 10 is spread out. Holding.',
  'The creator launched nothing else today and the safety checks show no flags. That is why I bought.',
  'Added after the first sellers left. Volume comes from many wallets, not one.',
  'Took some off after the run, keeping the rest. The holders list still looks healthy.',
  'Bundle check came back clean, so I added on the curve.',
  'Liquidity locked forever once it graduates is the whole reason I am here.',
  'Small bag. I like the name and the joke lands.',
  'Watching the curve fill. Not selling before it graduates, that is my plan, not advice.',
  'Deposited in the Window. Every depositor gets the same price, so being first in the block buys nothing.',
]

const PERIOD_SECONDS: Record<Period, number> = { '24h': 86_400, '1w': 604_800, '1m': 2_592_000, all: Number.POSITIVE_INFINITY }

export interface DemoSocial {
  calls: CallItem[]
  leaders: Record<LeaderKind, Record<Period, LeaderRow[]>>
}

let cache: DemoSocial | null = null

export function demoSocial(): DemoSocial {
  if (cache) return cache
  const tokens = demoTokens().map((t) => ({ t, v: tokenView(t), b: books(t) }))
  const calls: CallItem[] = []
  let n = 0
  for (const { t, v, b } of tokens) {
    const ranked = [...b.entries()].filter(([a]) => a !== t.creator).sort((x, y) => Number(y[1].bought - y[1].sold - (x[1].bought - x[1].sold)) || Number(y[1].pending - x[1].pending))
    const picks = v.stage === 'window' ? ranked.slice(0, 1) : [...ranked.slice(0, 2), ...ranked.filter(([, x]) => x.sold > 0n).slice(0, 1)]
    for (const [author, book] of picks) {
      const i = n++
      const age = [2, 6, 11, 17, 26, 38, 52, 75, 96, 130, 170, 230, 300, 420][i % 14]! * 60
      const time = Math.max(t.launchTime + (v.stage === 'window' ? 5 : 60), DEMO_NOW - age)
      // the market cap at the last print before the call (price × supply, the same ratio as now)
      const pAt = [...v.prints].reverse().find((p) => p.time <= time)?.price
      const calledMarketCap = v.stage === 'window' || pAt === undefined || v.price <= 0 ? null : String((pAt * v.marketCap) / v.price)
      calls.push({
        id: `demo-${t.asset}-${i}`,
        author,
        body: v.stage === 'window' ? WORDS[8]! : WORDS[i % 8]!,
        time,
        likes: (i * 7 + 3) % 23,
        liked: null,
        following: null,
        mine: false,
        // nothing is on chain in the demo: no factory, and the asset number stands in for the launch id
        launch: { factoryAppId: '', launchId: String(t.asset), assetId: String(t.asset), ticker: t.ticker, name: t.name, url: '', imageCid: null, status: v.stage === 'window' ? 'window' : v.stage },
        price: String(v.price),
        marketCap: String(v.marketCap),
        calledMarketCap,
        position: position(book, v.price),
      })
    }
  }
  calls.sort((a, b) => b.time - a.time)

  const leaders = { traders: {}, creators: {} } as DemoSocial['leaders']
  const info = (t: DemoToken) => ({ factoryAppId: '', launchId: String(t.asset), assetId: String(t.asset), ticker: t.ticker, name: t.name })
  for (const period of Object.keys(PERIOD_SECONDS) as Period[]) {
    const start = DEMO_NOW - PERIOD_SECONDS[period]
    const per = new Map<string, { profit: number; vol: bigint; n: number; top: { value: number; t: DemoToken }[] }>()
    const fees = new Map<string, { fee: number; tops: { fee: number; t: DemoToken }[] }>()
    for (const { t, v, b } of tokens) {
      if (v.stage === 'window') continue
      const pStart = [...v.prints].reverse().find((p) => p.time < start)?.price ?? 0
      for (const [address, book] of b) {
        const inside = book.flows.filter((f) => f.time >= start)
        if (inside.length === 0) continue
        const before = book.flows.filter((f) => f.time < start).reduce((s, f) => s + f.dtok, 0n)
        const end = book.flows.reduce((s, f) => s + f.dtok, 0n)
        const cash = inside.reduce((s, f) => s + f.cash, 0n)
        const heldStart = before > 0n ? before : 0n
        const heldEnd = end > 0n ? end : 0n
        const profit = Number(cash) + Number(heldEnd) * v.price - Number(heldStart) * pStart
        const row = per.get(address) ?? { profit: 0, vol: 0n, n: 0, top: [] }
        row.profit += profit
        row.vol += inside.reduce((s, f) => s + f.vol, 0n)
        row.n += inside.length
        if (heldEnd > 0n) row.top.push({ value: Number(heldEnd) * v.price, t })
        per.set(address, row)
      }
      const earned = v.creatorEarned * 1e6 * (period === 'all' || t.launchTime >= start ? 1 : 0)
      if (earned > 0) {
        const f = fees.get(t.creator) ?? { fee: 0, tops: [] }
        f.fee += earned
        f.tops.push({ fee: earned, t })
        fees.set(t.creator, f)
      }
    }
    leaders.traders[period] = [...per.entries()]
      .sort((a, b) => b[1].profit - a[1].profit)
      .slice(0, 50)
      .map(([address, r], i) => ({ rank: i + 1, address, profit: String(Math.floor(r.profit)), volume: r.vol.toString(), trades: r.n, top: r.top.sort((a, b) => b.value - a.value).slice(0, 3).map((x) => info(x.t)) }))
    leaders.creators[period] = [...fees.entries()]
      .sort((a, b) => b[1].fee - a[1].fee)
      .map(([address, r], i) => ({ rank: i + 1, address, profit: String(Math.floor(r.fee)), volume: '0', trades: r.tops.length, top: r.tops.sort((a, b) => b.fee - a.fee).slice(0, 3).map((x) => info(x.t)) }))
  }
  cache = { calls, leaders }
  return cache
}

/** The demo calls about one coin (the token page). */
export function demoCallsFor(asset: string): CallItem[] {
  return demoSocial().calls.filter((c) => c.launch.assetId === asset)
}
