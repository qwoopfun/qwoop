import { cleanLabel } from '@qwoop/market'
import { API, ApiError, LIVE, api, micro } from '@/lib/api'
import { fmtAlgo, fmtCompact, fmtUsd } from '@/lib/format'
import { BuyCard, OG_SIZE, OG_TYPE, SiteCard, card, logoData, short4, siteCardRedirect } from '@/lib/og'
import { notOfficial } from '@/lib/reserved'

export const alt = 'A buy on Qwoop'
export const size = OG_SIZE
export const contentType = OG_TYPE
// a buy never changes: the card is rendered once a day at most
export const revalidate = 86_400

const isTxid = (s: string) => /^[A-Z2-7]{52}$/.test(s)

/** The size of the buy in words, from the ALGO paid: a label, not a judgement of the token. */
function tier(algo: number): string {
  if (algo >= 5_000) return 'WHALE BUY'
  if (algo >= 1_000) return 'BIG BUY'
  return 'BOUGHT'
}

/** The buyer as the site shows them: the name they set or their NFD, else the address as four and four. */
async function buyerName(address: string): Promise<{ text: string; isAddress: boolean }> {
  const fallback = { text: short4(address), isAddress: true }
  try {
    const r = await fetch(`${API}/v1/names?address=${address}`, { signal: AbortSignal.timeout(3_000), next: { revalidate: 3600 } })
    if (!r.ok) return fallback
    const b = (await r.json()) as { names?: Record<string, string>; profiles?: Record<string, { name?: string | null }> }
    const n = b.profiles?.[address]?.name ?? b.names?.[address]
    const clean = n ? cleanLabel(n).trim() : ''
    // the receipt's line holds about sixteen characters at a size that reads in a feed
    return clean ? { text: clean.length > 16 ? `${clean.slice(0, 15)}…` : clean, isAddress: false } : fallback
  } catch {
    return fallback
  }
}

/**
 * The share-your-buy card (qwoop.fun/b/<txid>): the amount bought, huge, and a receipt beside it with
 * what was paid, the price and who bought, ending in the way to trade it. Drawn only from the indexed
 * buy, so it cannot show a trade that did not happen; no prediction, no price talk beyond the price paid.
 * The buyer's referral rides on the link itself (the page), not on the picture.
 */
export default async function Image({ params }: { params: Promise<{ txid: string }> }) {
  const txid = (await params).txid
  if (!LIVE || !isTxid(txid)) return siteCardRedirect()
  try {
    let b
    try {
      b = await api.buyOfTx(txid, revalidate)
    } catch (e) {
      // not indexed (yet), or not a buy: the site card, rendered again soon
      if (e instanceof ApiError && e.status === 404) return card(<SiteCard />, 30)
      throw e
    }
    const usd = await fetch(`${API}/v1/market/algo-usd`, { next: { revalidate: 3600 } })
      .then((r) => (r.ok ? (r.json() as Promise<{ algoUsd: number | null }>) : null))
      .then((r) => r?.algoUsd ?? null)
      .catch(() => null)
    const [src, who] = await Promise.all([logoData(b.imageCid ? `/v1/img/${b.imageCid}` : null), buyerName(b.trader)])
    const algo = micro(b.algo)
    const tokens = micro(b.tokens)
    const fake = notOfficial(b.ticker, b.name, b.assetId, undefined, { factoryAppId: b.factoryAppId })
    return card(
      <BuyCard
        src={src}
        name={cleanLabel(b.name)}
        ticker={cleanLabel(b.ticker)}
        warn={fake ? `NOT OFFICIAL ${fake}` : null}
        tier={tier(algo)}
        amount={fmtCompact(tokens)}
        paid={fmtAlgo(algo)}
        paidUsd={usd ? fmtUsd(algo * usd) : null}
        price={tokens > 0 ? algo / tokens : 0}
        buyer={who.text}
        buyerIsAddress={who.isAddress}
        txid={txid}
      />,
      revalidate,
    )
  } catch {
    return card(<SiteCard />, 60)
  }
}
