import { API, LIVE } from '@/lib/api'
import { fmtAlgo, fmtCompact, fmtInt } from '@/lib/format'
import { OG_SIZE, OG_TYPE, PageCard, SiteCard, card, ogDay } from '@/lib/og'

export const alt = 'Qwoop burns: $QWOOP bought back and burned, read from Algorand'
export const size = OG_SIZE
export const contentType = OG_TYPE
export const revalidate = 3600

const SUPPLY_BASE = 1_000_000_000_000_000

interface Burns {
  inVault: string | null
  totals: { burns: number; spent: string; burned: string }
}

/** /burn's share card: what is burned for good, the ALGO spent on buybacks and how many there were (D6). */
export default async function Image() {
  if (!LIVE) return card(<SiteCard />)
  try {
    const r = await fetch(`${API}/v1/burns?limit=1`, { signal: AbortSignal.timeout(8_000), next: { revalidate: 3600 } } as RequestInit)
    if (!r.ok) throw new Error(String(r.status))
    const d = (await r.json()) as Burns
    const burned = Number(d.totals.burned)
    const shown = d.inVault != null ? Math.max(Number(d.inVault), burned) : burned
    const pct = (shown * 100) / SUPPLY_BASE
    return card(
      <PageCard
        kicker="BURN · ON ALGORAND"
        title={`${fmtCompact(shown / 1e6)} $QWOOP`}
        accent="permanently burned."
        at={ogDay()}
        cells={[
          { label: 'OF THE SUPPLY', value: `${pct.toFixed(2)}%` },
          { label: 'ALGO SPENT', value: fmtAlgo(Math.round(Number(d.totals.spent) / 1e6)) },
          { label: 'BUYBACKS', value: fmtInt(d.totals.burns) },
        ]}
      />,
    )
  } catch {
    return card(<SiteCard kicker="BURN · ON ALGORAND" title="Every buyback," accent="burned on-chain." />)
  }
}
