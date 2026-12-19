import { fmtAlgo, fmtCompact } from '@/lib/format'
import { OG_SIZE, OG_TYPE, PageCard, SiteCard, card, ogDay } from '@/lib/og'
import { loadTreasury, totalsOf } from '@/lib/treasury'

export const alt = "Qwoop's treasury: every move it signed, read from Algorand"
export const size = OG_SIZE
export const contentType = OG_TYPE
export const revalidate = 3600

/** /transparency's share card: what the treasury holds, the fees it took in and the $QWOOP it bought (D6). */
export default async function Image() {
  try {
    const d = await loadTreasury()
    const t = totalsOf(d.moves)
    return card(
      <PageCard
        kicker="TREASURY · ON ALGORAND"
        title="Every move it signed,"
        accent="in public."
        at={ogDay()}
        cells={[
          { label: 'HOLDS, ALGO', value: fmtAlgo(Math.round(Number(d.holdings.algo) / 1e6)) },
          { label: 'FEES IN, ALGO', value: fmtAlgo(Math.round(Number(d.terminalFees.algo) / 1e6)) },
          { label: '$QWOOP BOUGHT', value: fmtCompact(Number(t.boughtQwoop) / 1e6) },
        ]}
      />,
    )
  } catch {
    return card(<SiteCard kicker="TREASURY · ON ALGORAND" title="Every move it signed," accent="in public." />)
  }
}
