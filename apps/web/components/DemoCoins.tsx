'use client'

import { useSearchParams } from 'next/navigation'
import { type CoinRow, type Interval, parseCoinsQuery } from '@/lib/coins'
import { DEMO_NOW } from '@/lib/demo'
import { CoinsView } from './CoinsView'

/** The coins page on the demo launches: every interval is built at build time, the URL picks one. */
export function DemoCoins({ byInterval }: { byInterval: Record<Interval, CoinRow[]> }) {
  const sp = useSearchParams()
  const query = parseCoinsQuery((k) => sp.get(k))
  return <CoinsView rows={byInterval[query.iv]} query={query} now={DEMO_NOW} demo buy={null} />
}
