import { cleanLabel } from '@qwoop/market'
import { API, ApiError, LIVE, api, micro } from '@/lib/api'
import { demoToken } from '@/lib/demo'
import { fmtAlgo, fmtCompact, fmtUsdCompact } from '@/lib/format'
import { cidOfUrl } from '@/lib/image'
import { OG_C as C, OG_SIZE, OG_TYPE, OgPrice, SiteCard, TokenCard, card, logoData, priceChars, siteCardRedirect, type OgFact, type OgSignal, type OgStage } from '@/lib/og'
import { notOfficial } from '@/lib/reserved'
import { tokenView } from '@/lib/view'

export const alt = 'A token launched on Qwoop'
export const size = OG_SIZE
export const contentType = OG_TYPE
// a share card may be up to an hour old (it costs a render each time): the page itself is live
export const revalidate = 3600
/** The Window lasts about 28 seconds: a card drawn while it is open must not outlive it by an hour. */
const WINDOW_TTL = 15

interface Card {
  src: string | null
  asset: string
  name: string
  ticker: string
  stage: OgStage
  price: number
  change: number
  marketCap: number
  progress: number
  holders: number
  /** ALGO traded in the last 24 hours. */
  volume24h: number
  /** Trades ever made (0: none yet). */
  trades: number
  /** The day's prices, oldest first (the API's spark): the chart draws only these. */
  series: number[]
  /** In the Window: ALGO deposited and the wallets that deposited. */
  windowAlgo: number
  windowDepositors: number
  safety: { score: number; level: 'ok' | 'caution' | 'warning'; signals: readonly OgSignal[] } | null
  /** Dollars per ALGO, when known: amounts are then shown in dollars. */
  usd?: number | null
  /** The launch's creator and factory (live only): $QWOOP's own launch is known by them before its ASA id is set. */
  creator?: string
  factoryAppId?: string
}

/** An ALGO amount for the dock: in dollars when the rate is known, else compact with a small unit. */
function amount(v: number, usd: number | null | undefined): React.ReactNode {
  if (usd) return fmtUsdCompact(v * usd)
  return (
    <span style={{ display: 'flex', alignItems: 'baseline' }}>
      {fmtCompact(v)}
      <span style={{ display: 'flex', fontSize: 28, letterSpacing: 0, color: C.mut, marginLeft: 8 }}>ALGO</span>
    </span>
  )
}

function render(c: Card) {
  const fake = notOfficial(c.ticker, c.name, c.asset, undefined, { creator: c.creator, factoryAppId: c.factoryAppId })
  const priced = c.stage !== 'window' && c.price > 0
  const facts: OgFact[] =
    c.stage === 'window'
      ? [
          { label: 'WALLETS IN', value: c.windowDepositors.toLocaleString('en-US') },
          { label: 'MARKET CAP', value: amount(c.marketCap, c.usd) },
          // what the launch guarantees once it graduates: the pool's LP tokens never leave the contract
          { label: 'LP AT GRADUATION', value: 'Locked forever', color: C.sky, size: 36 },
        ]
      : c.stage === 'curve' || c.volume24h <= 0
        ? [
            { label: 'MARKET CAP', value: amount(c.marketCap, c.usd) },
            { label: 'HOLDERS', value: c.holders.toLocaleString('en-US') },
          ]
        : [
            { label: 'MARKET CAP', value: amount(c.marketCap, c.usd) },
            { label: 'VOL 24H', value: amount(c.volume24h, c.usd) },
          ]
  return card(
    <TokenCard
      stage={c.stage}
      src={c.src}
      name={cleanLabel(c.name)}
      ticker={cleanLabel(c.ticker) ? `$${cleanLabel(c.ticker)}` : ''}
      warn={fake ? `NOT OFFICIAL ${fake}` : null}
      price={priced ? <OgPrice v={c.price} unit="ALGO" size={84} unitSize={40} /> : null}
      priceChars={priced ? priceChars(c.price, 'ALGO') : 0}
      change={priced ? c.change : null}
      series={c.series}
      empty={c.trades > 0 ? 'NO TRADES IN 24H' : 'AWAITING TRADES'}
      progress={c.progress}
      // no score while the Window is open: nobody holds a token yet
      safety={c.safety && c.stage !== 'window' ? { score: c.safety.score, signals: c.safety.signals } : null}
      facts={facts}
      deposited={fmtAlgo(c.windowAlgo)}
    />,
    c.stage === 'window' ? WINDOW_TTL : revalidate,
  )
}

/** The share card of a Qwoop launch: image, ticker, stage, price and its day, the curve or the price line, the dock. */
export default async function Image({ params }: { params: Promise<{ asset: string }> }) {
  const asset = (await params).asset
  if (!/^\d{1,20}$/.test(asset)) return siteCardRedirect()
  if (!LIVE) {
    const d = demoToken(BigInt(asset))
    if (!d) return siteCardRedirect()
    const t = tokenView(d)
    return render({
      src: null,
      asset,
      name: t.name,
      ticker: t.ticker,
      stage: t.stage,
      price: t.price,
      change: t.change24h,
      marketCap: t.marketCap,
      progress: t.progress,
      holders: t.holders,
      volume24h: t.volume24h,
      trades: t.trades,
      series: t.prints.map((p) => p.price),
      windowAlgo: t.windowAlgo,
      windowDepositors: t.windowDepositors,
      safety: t.safety,
    })
  }
  try {
    let ref
    try {
      ref = await api.launchOfAsset(asset, revalidate)
    } catch (e) {
      // no Qwoop launch made this asset: the site card, without a render
      if (e instanceof ApiError && e.status === 404) return siteCardRedirect()
      throw e
    }
    let detail = await api.launch(ref, revalidate)
    // in the Window the read is kept for seconds, not an hour (it lowers this render's revalidation too)
    if (detail.launch.status === 'window') detail = await api.launch(ref, WINDOW_TTL)
    const { launch: l, safety } = detail
    const usd = await fetch(`${API}/v1/market/algo-usd`, { next: { revalidate } })
      .then((r) => (r.ok ? (r.json() as Promise<{ algoUsd: number | null }>) : null))
      .then((r) => r?.algoUsd ?? null)
      .catch(() => null)
    const cid = cidOfUrl(l.url)
    return render({
      src: await logoData(cid ? `/v1/img/${cid}` : null),
      asset,
      name: l.name,
      ticker: l.ticker,
      stage: l.status,
      price: Number(l.price),
      change: l.change24hBps / 100,
      marketCap: Number(l.marketCap),
      progress: l.progressBps / 100,
      holders: l.holders,
      volume24h: micro(l.volume24h),
      trades: l.trades,
      series: (l.spark ?? []).map(Number),
      windowAlgo: micro(l.windowTotal),
      windowDepositors: l.windowDepositors,
      safety,
      creator: l.creator,
      factoryAppId: l.factoryAppId,
      usd,
    })
  } catch {
    return card(<SiteCard />, 60)
  }
}
