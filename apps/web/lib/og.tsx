import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ImageResponse } from 'next/og'
import { API } from './api'
import { fmtPrice } from './format'

/**
 * The share cards (Open Graph images, 1200 x 630) that X, Telegram and Discord show under a link.
 * Rendered on the server with next/og; static Nunito instances, because the renderer reads neither
 * WOFF2 nor variable fonts. Flat like the site: the brand blue, the navy, one dot grid.
 */
export const OG_SIZE = { width: 1200, height: 630 }
export const OG_TYPE = 'image/png'

const C = { bg: '#000d1a', s1: '#06172a', line: '#1d3a57', tx: '#eaf2fa', mut: '#8396ab', brand: '#2d2df1', up: '#3dffb0', dn: '#ff4d7a', warn: '#ffc53d', sky: '#a5dbfb' }

async function fonts() {
  const dir = join(process.cwd(), 'assets/og')
  const [b, k] = await Promise.all([readFile(join(dir, 'nunito-700.ttf')), readFile(join(dir, 'nunito-900.ttf'))])
  return [
    { name: 'Nunito', data: b, weight: 700 as const, style: 'normal' as const },
    { name: 'Nunito', data: k, weight: 900 as const, style: 'normal' as const },
  ]
}

/**
 * A rendered card, cached at the CDN per URL for `ttl` seconds (and served stale for a day while it
 * renders again), so a link shared a thousand times renders about once an hour. A fallback card
 * (the API did not answer) gets a short ttl, so a hiccup does not pin a token to the generic card.
 */
export async function card(node: React.ReactElement, ttl = 3600): Promise<ImageResponse> {
  return new ImageResponse(node, { ...OG_SIZE, fonts: await fonts(), headers: { 'Cache-Control': `public, max-age=0, s-maxage=${ttl}, stale-while-revalidate=86400` } })
}

/**
 * The answer for an asset that is not a token here: a redirect to the site's own card, which is
 * built once, instead of a render (random ids would otherwise each cost one). Relative, as the
 * image route gets no request to take the origin from.
 */
export function siteCardRedirect(): Response {
  return new Response(null, { status: 307, headers: { Location: '/opengraph-image', 'Cache-Control': 'public, max-age=0, s-maxage=3600' } })
}

/** The qwoop wordmark, white with mint pupils. */
export function OgWordmark({ width, color = '#fff' }: { width: number; color?: string }) {
  return (
    <svg viewBox="0 0 628 256" width={width} height={(width * 256) / 628}>
      <g transform="translate(10 0)" fill={color} fillRule="evenodd">
        <path d="M0 124a56.0 56.0 0 1 0 112.0 0a56.0 56.0 0 1 0 -112.0 0ZM26 124a30.0 30.0 0 1 1 60.0 0a30.0 30.0 0 1 1 -60.0 0Z" />
        <path d="M99 81A13 13 0 0 1 112 94V214A13 13 0 0 1 99 227A13 13 0 0 1 86 214V94A13 13 0 0 1 99 81Z" />
        <path d="M130 81L156 167L182 107L208 167L234 81" fill="none" stroke={color} strokeWidth="26" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M248.6 124a56.0 56.0 0 1 0 112.0 0a56.0 56.0 0 1 0 -112.0 0ZM274.6 124a30.0 30.0 0 1 1 60.0 0a30.0 30.0 0 1 1 -60.0 0ZM369.6 124a56.0 56.0 0 1 0 112.0 0a56.0 56.0 0 1 0 -112.0 0ZM395.6 124a30.0 30.0 0 1 1 60.0 0a30.0 30.0 0 1 1 -60.0 0Z" />
        <circle cx="313.6" cy="115" r="15" fill={C.up} />
        <circle cx="434.6" cy="115" r="15" fill={C.up} />
        <path d="M493.6 124a56.0 56.0 0 1 0 112.0 0a56.0 56.0 0 1 0 -112.0 0ZM519.6 124a30.0 30.0 0 1 1 60.0 0a30.0 30.0 0 1 1 -60.0 0Z" />
        <path d="M506.6 81A13 13 0 0 1 519.6 94V214A13 13 0 0 1 506.6 227A13 13 0 0 1 493.6 214V94A13 13 0 0 1 506.6 81Z" />
      </g>
    </svg>
  )
}

/** The site's own card: the brand blue with the dot grid, the headline and the wordmark. A page can change the words. */
export function SiteCard({
  kicker = 'BUILT ON ALGORAND',
  title = 'Trade any Algorand token.',
  accent = 'Launch your own.',
  foot = 'Fair launches · liquidity locked forever · open source',
}: { kicker?: string; title?: string; accent?: string; foot?: string } = {}) {
  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', background: C.bg, padding: 28, fontFamily: 'Nunito' }}>
      <div
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          borderRadius: 40,
          padding: '64px 70px',
          backgroundColor: C.brand,
          backgroundImage: 'radial-gradient(circle, rgba(255,255,255,0.14) 1.6px, transparent 2.2px)',
          backgroundSize: '30px 30px',
          color: '#fff',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div style={{ fontSize: 26, fontWeight: 900, letterSpacing: 3, color: 'rgba(255,255,255,0.75)' }}>{kicker}</div>
          <div style={{ display: 'flex', flexDirection: 'column', marginTop: 22, fontSize: 76, fontWeight: 900, lineHeight: 1.05, letterSpacing: -2.5 }}>
            <span>{title}</span>
            <span style={{ color: C.up }}>{accent}</span>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', fontSize: 28, fontWeight: 700, color: 'rgba(255,255,255,0.85)' }}>{foot}</div>
          <OgWordmark width={250} />
        </div>
      </div>
    </div>
  )
}

const SUB = '₀₁₂₃₄₅₆₇₈₉'

/** A price with the subscript zeros drawn small (the font has no subscript digits). */
export function OgPrice({ v, unit, size }: { v: number; unit: string; size: number }) {
  const s = fmtPrice(v)
  const i = [...s].findIndex((c) => SUB.includes(c))
  const pre = unit === '$' ? '$' : ''
  const post = unit === '$' ? '' : ` ${unit}`
  if (i < 0) return <span style={{ display: 'flex' }}>{`${pre}${s}${post}`}</span>
  const chars = [...s]
  let j = i
  while (j < chars.length && SUB.includes(chars[j]!)) j++
  const zeros = chars
    .slice(i, j)
    .map((c) => SUB.indexOf(c))
    .join('')
  return (
    <span style={{ display: 'flex', alignItems: 'baseline' }}>
      <span>{`${pre}${chars.slice(0, i).join('')}`}</span>
      <span style={{ fontSize: size * 0.55, marginTop: size * 0.35 }}>{zeros}</span>
      <span>{`${chars.slice(j).join('')}${post}`}</span>
    </span>
  )
}

/** A token's logo from the API as a PNG data URL, or null (no logo, API down, slow). */
export async function logoData(path: string | null | undefined): Promise<string | null> {
  // only the API's own routes: a path like "@evil.example/x" would send this server's fetch to another host
  if (!path || API === '' || !/^\/v1\/[A-Za-z0-9._~/%-]*$/.test(path) || path.includes('..')) return null
  try {
    const r = await fetch(`${API}${path}?format=png`, { signal: AbortSignal.timeout(3_000), next: { revalidate: 86_400 } })
    if (!r.ok || r.headers.get('content-type') !== 'image/png') return null
    const b = Buffer.from(await r.arrayBuffer())
    return b.length > 0 && b.length < 2_000_000 ? `data:image/png;base64,${b.toString('base64')}` : null
  } catch {
    return null
  }
}

/** The token's picture, or its first letter on a colour of its own when there is none. */
export function OgAvatar({ src, label, size }: { src: string | null; label: string; size: number }) {
  if (src) return <img src={src} width={size} height={size} style={{ borderRadius: size * 0.24 }} alt="" />
  return (
    <div style={{ width: size, height: size, borderRadius: size * 0.24, background: C.brand, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: size * 0.48, fontWeight: 900 }}>
      {(label.trim()[0] ?? '?').toUpperCase()}
    </div>
  )
}

export interface OgFact {
  label: string
  value: React.ReactNode
}

export interface OgChip {
  text: string
  tone: 'ok' | 'warn' | 'sky'
}

/** A token card: picture, name and ticker, the price and its day, a few facts, the chips, the brand. */
export function TokenCard(p: { src: string | null; name: string; ticker: string; price: React.ReactNode; change: number | null; facts: OgFact[]; chips: OgChip[]; where: string; progress?: number | null }) {
  const tone = { ok: C.up, warn: C.warn, sky: C.sky }
  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', background: C.bg, color: C.tx, fontFamily: 'Nunito', padding: '56px 64px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 32 }}>
        <OgAvatar src={p.src} label={p.ticker || p.name} size={136} />
        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', fontSize: 64, fontWeight: 900, letterSpacing: -2, lineHeight: 1.05, maxWidth: 900, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{p.name}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 10 }}>
            <span style={{ fontSize: 32, fontWeight: 900, color: C.sky }}>{p.ticker}</span>
            {p.chips.map((c) => (
              <span key={c.text} style={{ display: 'flex', fontSize: 22, fontWeight: 900, color: tone[c.tone], border: `2px solid ${tone[c.tone]}`, borderRadius: 99, padding: '4px 14px' }}>
                {c.text}
              </span>
            ))}
          </div>
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 24, marginTop: 44 }}>
        <div style={{ display: 'flex', fontSize: 84, fontWeight: 900, letterSpacing: -2 }}>{p.price}</div>
        {p.change !== null && (
          <div style={{ display: 'flex', fontSize: 40, fontWeight: 900, color: p.change >= 0 ? C.up : C.dn }}>
            {`${p.change >= 0 ? '+' : ''}${p.change.toFixed(2)}% 24h`}
          </div>
        )}
      </div>
      {p.progress != null && (
        <div style={{ display: 'flex', marginTop: 20, height: 18, borderRadius: 99, background: C.s1, border: `2px solid ${C.line}`, width: 1072 }}>
          <div style={{ display: 'flex', width: `${Math.max(2, Math.min(100, p.progress))}%`, borderRadius: 99, background: C.up }} />
        </div>
      )}
      <div style={{ display: 'flex', gap: 16, marginTop: 'auto' }}>
        {p.facts.map((f) => (
          <div key={f.label} style={{ display: 'flex', flexDirection: 'column', background: C.s1, border: `2px solid ${C.line}`, borderRadius: 22, padding: '16px 22px', minWidth: 210 }}>
            <span style={{ fontSize: 22, fontWeight: 700, color: C.mut }}>{f.label}</span>
            <span style={{ display: 'flex', fontSize: 34, fontWeight: 900, marginTop: 4 }}>{f.value}</span>
          </div>
        ))}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', justifyContent: 'flex-end', marginLeft: 'auto', gap: 8 }}>
          <OgWordmark width={190} />
          <span style={{ fontSize: 22, fontWeight: 700, color: C.mut }}>{p.where}</span>
        </div>
      </div>
    </div>
  )
}
