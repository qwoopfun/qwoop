import { cleanLabel } from '@qwoop/market'
import { API, ApiError, LIVE, api, micro, type MarketCandle } from '@/lib/api'
import { fmtCompact, fmtUsdCompact } from '@/lib/format'
import { tokenLabel, tokenWarnings } from '@/lib/market'
import { OG_C as C, OG_SIZE, OG_TYPE, MarketCard, OgPrice, SiteCard, card, logoData, priceChars, siteCardRedirect, type OgChip, type OgFact } from '@/lib/og'
import { notOfficial } from '@/lib/reserved'

export const alt = 'A token on the Qwoop Terminal'
export const size = OG_SIZE
export const contentType = OG_TYPE
// a share card may be up to an hour old (it costs a render each time): the page itself is live
export const revalidate = 3600

/**
 * The last day's prices in ALGO, oldest first: the hourly candles' closes, after the first one's open.
 * The same unit as the day's change, so the line and the percentage agree. Empty when the read fails.
 */
async function daySeries(asset: string): Promise<number[]> {
  try {
    const r = await fetch(`${API}/v1/market/tokens/${encodeURIComponent(asset)}/candles?span=1h&limit=24`, { signal: AbortSignal.timeout(3_000), next: { revalidate } })
    if (!r.ok) return []
    const { candles } = (await r.json()) as { candles?: MarketCandle[] }
    if (!candles?.length) return []
    return [Number(candles[0]!.o), ...candles.map((c) => Number(c.c))]
  } catch {
    return []
  }
}

/** The share card of a Terminal token: logo, ticker, price and its day, the day's line, its settings, liquidity, volume, traders. */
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
    const algo = (v: number): React.ReactNode =>
      usd !== null ? (
        fmtUsdCompact(v * usd)
      ) : (
        <span style={{ display: 'flex', alignItems: 'baseline' }}>
          {fmtCompact(v)}
          <span style={{ display: 'flex', fontSize: 28, letterSpacing: 0, color: C.mut, marginLeft: 8 }}>ALGO</span>
        </span>
      )
    // no launch origin here: t.creator is the ASA creator (the factory app), and a pool exists only after graduation
    const fake = notOfficial(label, name, t.assetId)
    const tags: OgChip[] = []
    if (!fake && t.verified) tags.push({ text: 'Tinyman Verified', tone: 'ok' })
    for (const w of tokenWarnings(t.flags).filter((w) => w.code === 'clawback' || w.code === 'freeze')) tags.push({ text: w.short, tone: 'warn' })
    const facts: OgFact[] = [
      ...(t.liquidityAlgo !== null
        ? [{ label: 'LIQUIDITY', value: algo(micro(t.liquidityAlgo)) }]
        : t.marketCapAlgo
          ? [{ label: 'MARKET CAP', value: algo(Number(t.marketCapAlgo)) }]
          : []),
      { label: 'VOLUME 24H', value: algo(Number(t.volume24hAlgo)) },
      { label: 'TRADERS 24H', value: t.traders24h.toLocaleString('en-US') },
    ]
    const [src, series] = await Promise.all([logoData(t.logo), price === null ? Promise.resolve([]) : daySeries(asset)])
    const shown = price === null ? null : usd !== null ? price * usd : price
    const unit = usd !== null ? '$' : 'ALGO'
    return card(
      <MarketCard
        src={src}
        name={cleanLabel(name)}
        ticker={label.startsWith('#') ? '' : `$${cleanLabel(label)}`}
        asset={t.assetId}
        warn={fake ? `NOT OFFICIAL ${fake}` : null}
        price={shown === null ? null : <OgPrice v={shown} unit={unit} size={88} unitSize={40} />}
        priceChars={shown === null ? 0 : priceChars(shown, unit)}
        change={t.change24hBps === null ? null : t.change24hBps / 100}
        series={series}
        empty={t.trades24h > 0 ? 'NO CHART DATA' : 'NO TRADES IN 24H'}
        tags={tags}
        facts={facts}
      />,
    )
  } catch {
    return card(<SiteCard />, 60)
  }
}
