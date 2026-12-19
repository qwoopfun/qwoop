'use client'

import { useEffect, useState } from 'react'
import type { ChartMine } from '@/components/Chart'
import { api, micro } from './api'
import { onTx } from './txEvents'
import { useWallet } from './wallet'

/** A confirmed trade reaches the indexer a block or two later: the marks are read again after this. */
const REINDEX_MS = 6_000

/**
 * The connected wallet on one Qwoop token (D2), for the chart: its average buy price (the same figure
 * as "Your position": spent over bought, from the API's indexed trades and Window shares) and its last
 * trades here (from its latest 100 across all tokens). Read when a wallet connects and again a few
 * seconds after each of its confirmed transactions; null without a wallet or with nothing on this token.
 */
export function useMine(asset: string, enabled = true): ChartMine | undefined {
  const { activeAddress } = useWallet()
  const [mine, setMine] = useState<ChartMine | undefined>(undefined)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (!enabled || !activeAddress) return
    let t: ReturnType<typeof setTimeout> | undefined
    const off = onTx((e) => {
      if (e.phase !== 'done') return
      clearTimeout(t)
      t = setTimeout(() => setTick((n) => n + 1), REINDEX_MS)
    })
    return () => {
      off()
      clearTimeout(t)
    }
  }, [enabled, activeAddress])

  useEffect(() => {
    if (!enabled || !activeAddress) return setMine(undefined)
    let live = true
    Promise.all([api.positions(activeAddress).catch(() => null), api.accountTrades(activeAddress, undefined, 100).catch(() => null)]).then(([pos, tr]) => {
      if (!live) return
      const p = pos?.positions.find((x) => x.assetId === asset)
      const pnl = p?.pnl ?? null
      const bought = pnl ? micro(pnl.bought) : 0
      const avg = pnl && bought > 0 ? micro(pnl.spent) / bought : null
      const trades = (tr?.trades ?? [])
        .filter((x) => x.launch.assetId === asset && x.side !== 'window')
        .map((x) => ({ time: x.time, side: x.side as 'buy' | 'sell', price: Number(x.price ?? 0) }))
      setMine(avg === null && trades.length === 0 ? undefined : { avg, trades })
    })
    return () => {
      live = false
    }
  }, [enabled, activeAddress, asset, tick])

  return mine
}
