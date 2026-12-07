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

const C = { brand: '#2d2df1', navy: '#000d1a', s1: '#07182a', s2: '#0f2338', line: '#1c3350', tx: '#eaf2fa', mut: '#8396ab', up: '#3dffb0', ink: '#001324', sky: '#a5dbfb', warn: '#ffc53d' }

const isTxid = (s: string) => /^[A-Z2-7]{52}$/.test(s)

/** The size of the buy in words, from the ALGO paid: a label, not a judgement of the token. */
function tier(algo: number): string {
  if (algo >= 5_000) return 'WHALE BUY'
  if (algo >= 1_000) return 'BIG BUY'
  return 'BOUGHT'
}

/** The buyer as the site shows them: the name they set, their NFD, or the short address. */
async function buyerName(address: string): Promise<string> {
  try {
    const r = await fetch(`${API}/v1/names?address=${address}`, { signal: AbortSignal.timeout(3_000), next: { revalidate: 3600 } })
    if (!r.ok) return shortAddress(address)
    const b = (await r.json()) as { names?: Record<string, string>; profiles?: Record<string, { name?: string | null }> }
    const n = b.profiles?.[address]?.name ?? b.names?.[address]
    const clean = n ? cleanLabel(n).trim() : ''
    return clean ? clean.slice(0, 22) : shortAddress(address)
  } catch {
    return shortAddress(address)
  }
}

function Row({ label, children, last }: { label: string; children: React.ReactNode; last?: boolean }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', padding: '14px 0', borderBottom: last ? 'none' : `2px solid ${C.line}` }}>
      <span style={{ fontSize: 19, fontWeight: 700, color: C.mut }}>{label}</span>
      <div style={{ display: 'flex', alignItems: 'baseline', marginTop: 2, fontSize: 30, fontWeight: 900, color: '#fff' }}>{children}</div>
    </div>
  )
}

/**
 * The share-your-buy card (qwoop.fun/b/<txid>): on the brand blue, the buy itself large (the token,
 * how much, the size of the buy), and a receipt beside it with what was paid, the price and who
 * bought, ending in the buyer's referral link. Drawn only from the indexed buy, so it cannot show a
 * trade that did not happen; no prediction, no price talk beyond the price paid.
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
    const when = new Date(b.time).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    const big = fmtCompact(tokens)
    return card(
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          position: 'relative',
          background: C.brand,
          backgroundImage: 'radial-gradient(circle, rgba(255,255,255,.16) 2px, transparent 2.5px)',
          backgroundSize: '26px 26px',
          color: C.tx,
          fontFamily: 'Nunito',
          padding: '44px 48px 44px 56px',
        }}
      >
        {/* the glows: mint behind the token, gold up top, as on the posts */}
        <div style={{ position: 'absolute', left: -120, top: 120, width: 520, height: 520, borderRadius: 520, background: 'radial-gradient(circle, rgba(61,255,176,.38) 0%, rgba(45,45,241,0) 66%)' }} />
        <div style={{ position: 'absolute', left: 300, top: -260, width: 520, height: 520, borderRadius: 520, background: 'radial-gradient(circle, rgba(255,197,61,.42) 0%, rgba(45,45,241,0) 66%)' }} />

        <div style={{ display: 'flex', flexDirection: 'column', width: 560, position: 'relative' }}>
          <OgWordmark width={150} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 22, marginTop: 34 }}>
            <div style={{ display: 'flex', borderRadius: 25, boxShadow: `0 0 0 8px rgba(61,255,176,.22), 0 0 50px rgba(61,255,176,.55)` }}>
              <OgAvatar src={src} label={ticker || name} size={104} />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
              <div style={{ display: 'flex', fontSize: 46, fontWeight: 900, letterSpacing: -1.5, lineHeight: 1.05, maxWidth: 400, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', color: '#fff' }}>{name}</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 4 }}>
                <span style={{ fontSize: 26, fontWeight: 900, color: C.up }}>{`$${ticker}`}</span>
                {fake && <span style={{ display: 'flex', fontSize: 17, fontWeight: 900, color: C.ink, background: C.warn, borderRadius: 99, padding: '3px 12px' }}>{`Not the official ${fake}`}</span>}
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 'auto' }}>
            <span style={{ display: 'flex', fontSize: 24, fontWeight: 900, letterSpacing: 2, color: C.ink, background: C.up, borderRadius: 99, padding: '8px 22px', boxShadow: '0 10px 30px rgba(0,8,40,.35)' }}>{tier(algo)}</span>
            <span style={{ display: 'flex', fontSize: 30, fontWeight: 900, color: C.up }}>{`$${ticker}`}</span>
          </div>
          <div style={{ display: 'flex', marginTop: 4 }}>
            <span style={{ display: 'flex', fontSize: big.length > 6 ? 130 : 156, fontWeight: 900, letterSpacing: -5, lineHeight: 1, color: '#fff', textShadow: '0 12px 40px rgba(0,8,40,.45)' }}>{big}</span>
            </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            marginLeft: 'auto',
            width: 476,
            position: 'relative',
            background: C.s1,
            border: `2px solid ${C.line}`,
            borderRadius: 34,
            padding: '24px 30px 26px',
            boxShadow: '0 30px 70px rgba(0,8,40,.5)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 19, fontWeight: 900, letterSpacing: 2, color: C.tx }}>
              <span style={{ display: 'flex', width: 12, height: 12, borderRadius: 12, background: C.up, boxShadow: `0 0 12px ${C.up}` }} />
              ON-CHAIN BUY
            </span>
            <span style={{ fontSize: 19, fontWeight: 700, color: C.mut }}>{when}</span>
          </div>
          <Row label="Paid">
            <span style={{ fontSize: 36 }}>{`${fmtAlgo(algo)} ALGO`}</span>
            {usd ? <span style={{ fontSize: 22, fontWeight: 900, color: C.sky, marginLeft: 12 }}>{`~${fmtUsd(algo * usd)}`}</span> : null}
          </Row>
          <Row label="Price per token">
            <OgPrice v={price} unit="ALGO" size={30} />
          </Row>
          <Row label="Buyer">{who}</Row>
          <Row label="Transaction" last>
            <span style={{ fontSize: 24, color: C.sky }}>{`${txid.slice(0, 6)}…${txid.slice(-6)}`}</span>
          </Row>
          <div style={{ display: 'flex', flexDirection: 'column', marginTop: 'auto', background: C.up, borderRadius: 22, padding: '12px 20px', color: C.ink }}>
            <span style={{ fontSize: 28, fontWeight: 900 }}>{`Trade $${ticker}`}</span>
            <span style={{ fontSize: 18, fontWeight: 700, opacity: 0.75 }}>{`qwoop.fun/?ref=${b.refCode}`}</span>
          </div>
        </div>
      </div>,
      revalidate,
    )
  } catch {
    return card(<SiteCard />, 60)
  }
}
