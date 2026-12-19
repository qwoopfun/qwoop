import { API, LIVE } from '@/lib/api'
import { fmtCompact, fmtInt } from '@/lib/format'
import { OG_SIZE, OG_TYPE, PageCard, SiteCard, card, ogDay } from '@/lib/og'

export const alt = 'Qwoop stats: this week on Qwoop, read from Algorand'
export const size = OG_SIZE
export const contentType = OG_TYPE
export const revalidate = 3600

interface Totals {
  totals: { current: { volume: string; trades: number; traders: number } }
}

/** /stats' share card: this week's volume, trades and traders (D6). */
export default async function Image() {
  if (!LIVE) return card(<SiteCard />)
  try {
    const r = await fetch(`${API}/v1/stats?period=week&compare=previous`, { signal: AbortSignal.timeout(8_000), next: { revalidate: 3600 } } as RequestInit)
    if (!r.ok) throw new Error(String(r.status))
    const t = ((await r.json()) as Totals).totals.current
    return card(
      <PageCard
        kicker="STATS · THIS WEEK"
        title="Every trade on Qwoop,"
        accent="read from Algorand."
        at={ogDay()}
        cells={[
          { label: 'VOLUME, ALGO', value: fmtCompact(Number(t.volume) / 1e6) },
          { label: 'TRADES', value: fmtInt(t.trades) },
          { label: 'TRADERS', value: fmtInt(t.traders) },
        ]}
      />,
    )
  } catch {
    return card(<SiteCard kicker="STATS · ON ALGORAND" title="Every trade on Qwoop," accent="read from Algorand." />)
  }
}
