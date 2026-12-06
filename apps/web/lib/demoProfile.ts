/**
 * A wallet's profile on the demo data (lib/demo.ts, lib/demoSocial.ts): the same shapes the API
 * serves (AccountSummary, Positions, calls, launches), so the profile page draws demo and live alike.
 * Profit per period is the demo leaderboard's own row; nothing here is on chain.
 */
import type { AccountSummary, Positions } from './api'
import { type CoinRow, demoCoinRow } from './coins'
import { demoTokens } from './demo'
import { demoSocial } from './demoSocial'
import type { CallItem, Period } from './social'
import { tokenView } from './view'

export interface DemoProfile {
  summary: AccountSummary
  positions: Positions
  calls: CallItem[]
  coins: CoinRow[]
  hues: Record<string, readonly [number, number]>
  /** ALGO the creator's demo launches earned in fees. */
  creatorEarned: number
}

const PERIODS: Period[] = ['24h', '1w', '1m', 'all']
const toMicro = (whole: number) => BigInt(Math.round(whole * 1e6)).toString()

export function demoProfile(address: string): DemoProfile {
  const social = demoSocial()
  const hues: Record<string, readonly [number, number]> = {}
  let trades = 0
  let volume = 0n
  let first: number | null = null
  const seen = (t: number) => (first = first === null ? t : Math.min(first, t))
  const positions: Positions = { address, positions: [], windowDeposits: [] }
  const coins: CoinRow[] = []
  let creatorEarned = 0
  let graduated = 0

  for (const d of demoTokens()) {
    const asset = d.asset.toString()
    hues[asset] = d.hue
    let deposited = 0n
    for (const { time, event: e } of d.events) {
      if (e.name === 'Launched' && e.creator === address) seen(time)
      if (e.name === 'CreatorBought' && e.creator === address) {
        trades++
        volume += e.algo
        seen(time)
      }
      if (e.name === 'Deposited' && e.depositor === address) {
        trades++
        volume += e.amount
        deposited += e.amount
        seen(time)
      }
      if (e.name === 'Traded' && e.trader === address) {
        trades++
        volume += e.algo
        seen(time)
      }
    }
    const v = tokenView(d)
    if (d.creator === address) {
      coins.push(demoCoinRow(d, '24h'))
      creatorEarned += v.creatorEarned
      if (v.stage === 'graduated') graduated++
    }
    if (v.stage === 'window' && deposited > 0n) {
      positions.windowDeposits.push({ factoryAppId: '', launchId: asset, assetId: asset, name: d.name, status: 'window', deposited: deposited.toString(), claimable: false })
      continue
    }
    // the demo's holder book keeps the top 20 of each token: enough for every wallet the pages link to
    const mine = v.topHolders.filter((h) => h.address === address)
    if (mine.length === 0) continue
    const locked = mine.filter((h) => h.tag === 'creator (locked)').reduce((s, h) => s + h.tokens, 0)
    const free = mine.filter((h) => h.tag !== 'creator (locked)').reduce((s, h) => s + h.tokens, 0)
    positions.positions.push({
      factoryAppId: '',
      launchId: asset,
      assetId: asset,
      name: d.name,
      ticker: d.ticker,
      status: v.stage,
      inApp: v.stage === 'graduated' ? '0' : toMicro(free),
      wallet: v.stage === 'graduated' ? toMicro(free) : '0',
      locked: toMicro(locked),
      price: String(v.price),
      claimable: '0',
    })
  }

  const calls = social.calls.filter((c) => c.author === address)
  for (const c of calls) seen(c.time)
  const pnl = Object.fromEntries(
    PERIODS.map((p) => {
      const row = social.leaders.traders[p].find((r) => r.address === address)
      return [p, row ? { profit: row.profit, trades: row.trades } : null]
    }),
  ) as AccountSummary['pnl']

  return {
    summary: {
      address,
      trades,
      volume: volume.toString(),
      launches: coins.length,
      graduated,
      calls: calls.length,
      followers: 0,
      following: 0,
      firstSeen: first,
      pnl,
      basis: 'Profit over the period from the simulated trades (est.).',
    },
    positions,
    calls,
    coins,
    hues,
    creatorEarned,
  }
}
