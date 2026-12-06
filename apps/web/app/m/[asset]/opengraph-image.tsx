import { cleanLabel } from '@qwoop/market'
import { ApiError, LIVE, api, micro } from '@/lib/api'
import { fmtCompact, fmtUsdCompact } from '@/lib/format'
import { tokenLabel, tokenWarnings } from '@/lib/market'
import { OG_SIZE, OG_TYPE, OgPrice, SiteCard, TokenCard, card, logoData, siteCardRedirect, type OgChip } from '@/lib/og'
import { notOfficial } from '@/lib/reserved'

export const alt = 'A token on the Qwoop Terminal'
export const size = OG_SIZE
export const contentType = OG_TYPE
// a share card may be up to an hour old (it costs a render each time): the page itself is live
export const revalidate = 3600

/** The share card of a Terminal token: logo, name, price and its day, liquidity, the facts its settings allow. */
export default async function Image({ params }: { params: Promise<{ asset: string }> }) {
  const asset = (await params).asset
  if (!LIVE || !/^\d{1,20}$/.test(asset)) return siteCardRedirect()
  try {
    let got
    try {
      got = await api.marketToken(asset, revalidate)
    } catch (e) {
      // not a token on the Terminal: the site card, without a render
      if (e instanceof ApiError && e.status === 404) return siteCardRedirect()
      throw e
    }
    const { token: t, algoUsd } = got
    const label = tokenLabel(t)
    const name = t.name?.trim() || label
    const usd = algoUsd ?? null
    const price = t.price === null ? null : Number(t.price)
    const algo = (v: number) => (usd !== null ? fmtUsdCompact(v * usd) : `${fmtCompact(v)} ALGO`)
    const chips: OgChip[] = []
    // no launch origin here: t.creator is the ASA creator (the factory app), and a pool exists only after graduation
    const fake = notOfficial(label, name, t.assetId)
    if (fake) chips.push({ text: `Not the official ${fake}`, tone: 'warn' })
    else if (t.verified) chips.push({ text: 'Verified by Tinyman', tone: 'ok' })
    for (const w of tokenWarnings(t.flags).filter((w) => w.code === 'clawback' || w.code === 'freeze')) chips.push({ text: w.short, tone: 'warn' })
    return card(
      <TokenCard
        src={await logoData(t.logo)}
        name={cleanLabel(name)}
        ticker={label.startsWith('#') ? '' : `$${cleanLabel(label)}`}
        price={price === null ? 'No trades yet' : usd !== null ? <OgPrice v={price * usd} unit="$" size={84} /> : <OgPrice v={price} unit="ALGO" size={84} />}
        change={t.change24hBps === null ? null : t.change24hBps / 100}
        facts={[
          ...(t.liquidityAlgo !== null ? [{ label: 'Liquidity', value: algo(micro(t.liquidityAlgo)) }] : []),
          { label: 'Volume 24h', value: algo(Number(t.volume24hAlgo)) },
          { label: 'Traders 24h', value: t.traders24h.toLocaleString('en-US') },
        ]}
        chips={chips.slice(0, 3)}
        where={`ASA ${t.assetId}`}
      />,
    )
  } catch {
    return card(<SiteCard />, 60)
  }
}
