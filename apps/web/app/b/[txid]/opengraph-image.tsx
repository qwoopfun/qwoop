import { cleanLabel } from '@qwoop/market'
import { API, ApiError, LIVE, api, micro } from '@/lib/api'
import { fmtAlgo, fmtCompact, fmtUsd, shortAddress } from '@/lib/format'
import { OG_SIZE, OG_TYPE, OgAvatar, OgPrice, OgWordmark, SiteCard, card, logoData, siteCardRedirect } from '@/lib/og'
import { notOfficial } from '@/lib/reserved'

export const alt = 'A buy on Qwoop'
export const size = OG_SIZE
export const contentType = OG_TYPE
// a buy never changes: the card is rendered once a day at most
export const revalidate = 86_400

const C = { bg: '#000d1a', s1: '#06172a', line: '#1d3a57', tx: '#eaf2fa', mut: '#8396ab', up: '#3dffb0', sky: '#a5dbfb', warn: '#ffc53d' }

const isTxid = (s: string) => /^[A-Z2-7]{52}$/.test(s)

/** The buyer as the site shows them: the name they set, their NFD, or the short address. */
async function buyerName(address: string): Promise<string> {
  try {
    const r = await fetch(`${API}/v1/names?address=${address}`, { signal: AbortSignal.timeout(3_000), next: { revalidate: 3600 } })
    if (!r.ok) return shortAddress(address)
    const b = (await r.json()) as { names?: Record<string, string>; profiles?: Record<string, { name?: string | null }> }
    const n = b.profiles?.[address]?.name ?? b.names?.[address]
    const clean = n ? cleanLabel(n).trim() : ''
    return clean ? clean.slice(0, 28) : shortAddress(address)
  } catch {
    return shortAddress(address)
  }
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', background: C.s1, border: `2px solid ${C.line}`, borderRadius: 22, padding: '16px 24px' }}>
      <span style={{ fontSize: 22, fontWeight: 700, color: C.mut }}>{label}</span>
      <span style={{ display: 'flex', fontSize: 34, fontWeight: 900, marginTop: 4 }}>{children}</span>
    </div>
  )
}

/**
 * The share-your-buy card (qwoop.fun/b/<txid>): the token, how much was bought, for how much ALGO and
 * at what price, who bought, and the buyer's referral link. Drawn only from the indexed buy, so it
 * cannot show a trade that did not happen; no prediction, no price talk beyond the price paid.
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
    const price = tokens > 0 ? algo / tokens : 0
    const name = cleanLabel(b.name)
    const ticker = cleanLabel(b.ticker)
    const fake = notOfficial(b.ticker, b.name, b.assetId, undefined, { factoryAppId: b.factoryAppId })
    return card(
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', background: C.bg, color: C.tx, fontFamily: 'Nunito', padding: '48px 60px 40px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 30 }}>
          <OgAvatar src={src} label={ticker || name} size={120} />
          <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
            <div style={{ display: 'flex', fontSize: 58, fontWeight: 900, letterSpacing: -2, lineHeight: 1.05, maxWidth: 760, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{name}</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 8 }}>
              <span style={{ fontSize: 30, fontWeight: 900, color: C.sky }}>{`$${ticker}`}</span>
              {fake && <span style={{ display: 'flex', fontSize: 20, fontWeight: 900, color: C.warn, border: `2px solid ${C.warn}`, borderRadius: 99, padding: '3px 12px' }}>{`Not the official ${fake}`}</span>}
            </div>
          </div>
          <OgWordmark width={190} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 26, marginTop: 36 }}>
          <span style={{ display: 'flex', fontSize: 26, fontWeight: 900, color: C.bg, background: C.up, borderRadius: 99, padding: '8px 20px' }}>BOUGHT</span>
          <span style={{ display: 'flex', alignItems: 'baseline', gap: 18 }}>
            <span style={{ display: 'flex', fontSize: 92, fontWeight: 900, letterSpacing: -3, color: C.up }}>{fmtCompact(tokens)}</span>
            <span style={{ display: 'flex', fontSize: 50, fontWeight: 900, color: C.sky }}>{`$${ticker}`}</span>
          </span>
        </div>
        <div style={{ display: 'flex', gap: 16, marginTop: 'auto' }}>
          <Fact label="Paid">
            {`${fmtAlgo(algo)} ALGO`}
            {usd ? <span style={{ fontSize: 24, color: C.mut, marginLeft: 10, marginTop: 8 }}>{`~${fmtUsd(algo * usd)}`}</span> : null}
          </Fact>
          <Fact label="Price per token">
            <OgPrice v={price} unit="ALGO" size={34} />
          </Fact>
          <Fact label="Buyer">{who}</Fact>
        </div>
        <div style={{ display: 'flex', marginTop: 18, fontSize: 24, fontWeight: 700, color: C.mut }}>
          <span>Trade it on</span>
          <span style={{ color: C.tx, marginLeft: 8 }}>{`qwoop.fun/?ref=${b.refCode}`}</span>
        </div>
      </div>,
      revalidate,
    )
  } catch {
    return card(<SiteCard />, 60)
  }
}
