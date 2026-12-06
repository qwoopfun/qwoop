import { cleanLabel } from '@qwoop/market'
import { API, ApiError, LIVE, api } from '@/lib/api'
import { demoToken } from '@/lib/demo'
import { fmtAlgo, fmtUsdCompact } from '@/lib/format'
import { cidOfUrl } from '@/lib/image'
import { OG_SIZE, OG_TYPE, OgPrice, SiteCard, TokenCard, card, logoData, siteCardRedirect, type OgChip } from '@/lib/og'
import { notOfficial } from '@/lib/reserved'
import { tokenView } from '@/lib/view'

export const alt = 'A token launched on Qwoop'
export const size = OG_SIZE
export const contentType = OG_TYPE
// a share card may be up to an hour old (it costs a render each time): the page itself is live
export const revalidate = 3600

const STAGE = { window: 'In the Window', curve: 'On the curve', completed: 'Curve full', graduated: 'On Tinyman' } as const

interface Card {
  src: string | null
  asset: string
  name: string
  ticker: string
  stage: keyof typeof STAGE
  price: number
  change: number
  marketCap: number
  progress: number
  holders: number
  safety: { score: number; level: 'ok' | 'caution' | 'warning' } | null
  /** Dollars per ALGO, when known: the market cap is then shown in dollars. */
  usd?: number | null
  /** The launch's creator and factory (live only): $QWOOP's own launch is known by them before its ASA id is set. */
  creator?: string
  factoryAppId?: string
}

function render(c: Card) {
  const chips: OgChip[] = [{ text: STAGE[c.stage], tone: 'sky' }]
  const fake = notOfficial(c.ticker, c.name, c.asset, undefined, { creator: c.creator, factoryAppId: c.factoryAppId })
  if (fake) chips.unshift({ text: `Not the official ${fake}`, tone: 'warn' })
  // no score while the Window is open: nobody holds a token yet
  if (c.safety && c.stage !== 'window') chips.push({ text: `Safety ${c.safety.score}`, tone: c.safety.level === 'ok' ? 'ok' : 'warn' })
  const open = c.stage === 'window' || c.stage === 'curve'
  return card(
    <TokenCard
      src={c.src}
      name={cleanLabel(c.name)}
      ticker={`$${cleanLabel(c.ticker)}`}
      price={c.price > 0 ? <OgPrice v={c.price} unit="ALGO" size={84} /> : 'One Window price'}
      change={c.stage === 'window' || c.price <= 0 ? null : c.change}
      progress={open ? c.progress : null}
      facts={[
        { label: 'Market cap', value: c.usd ? fmtUsdCompact(c.marketCap * c.usd) : `${fmtAlgo(c.marketCap)} ALGO` },
        { label: 'Holders', value: c.holders.toLocaleString('en-US') },
        { label: 'Curve', value: open ? `${Math.floor(c.progress)}%` : 'Filled' },
      ]}
      chips={chips.slice(0, 3)}
      where={`ASA ${c.asset}`}
    />,
  )
}

/** The share card of a Qwoop launch: image, name, stage, price, how far the curve has filled. */
export default async function Image({ params }: { params: Promise<{ asset: string }> }) {
  const asset = (await params).asset
  if (!/^\d{1,20}$/.test(asset)) return siteCardRedirect()
  if (!LIVE) {
    const d = demoToken(BigInt(asset))
    if (!d) return siteCardRedirect()
    const t = tokenView(d)
    return render({ src: null, asset, name: t.name, ticker: t.ticker, stage: t.stage, price: t.price, change: t.change24h, marketCap: t.marketCap, progress: t.progress, holders: t.holders, safety: t.safety })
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
    const { launch: l, safety } = await api.launch(ref, revalidate)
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
      safety,
      creator: l.creator,
      factoryAppId: l.factoryAppId,
      usd,
    })
  } catch {
    return card(<SiteCard />, 60)
  }
}
