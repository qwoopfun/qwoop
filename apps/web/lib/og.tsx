import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ImageResponse } from 'next/og'
import { API } from './api'
import { fmtPrice } from './format'

/**
 * The share cards (Open Graph images, 1200 x 630) that X, Telegram and Discord show under a link.
 * Rendered on the server with next/og, "Signal Stage" (19 Dec): every card has two planes, the verdict
 * set in type on the left (ticker, price, amount) and one large object on the right (the price line, the
 * logo's eyes, the Window panel, the receipt), a status rail along the top and a soft light whose colour
 * comes only from the real state. Built for a 300px-wide thumbnail (a quarter of the canvas): nothing that
 * must be read is under 28px (26px for short mono labels), structural lines are 2px.
 * The renderer is flexbox only: no filter, blur or backdrop, no clipped-text gradients, and every element
 * with more than one child is display:flex. Geist 400/600 and Geist Mono 500 only.
 * Colour: the brand blue only as a fill under white text; green for a rise, a buy or live; red for a fall;
 * the violet-to-green gradient only on a launch in its Window.
 */
export const OG_SIZE = { width: 1200, height: 630 }
export const OG_TYPE = 'image/png'

/** The site's :root tokens (app/globals.css), as literals: the renderer has no CSS variables. */
export const OG_C = {
  bg: '#000d1a',
  s1: '#05111e',
  s2: '#0a1828',
  s3: '#102236',
  line: '#132438',
  line2: '#1d334d',
  tx: '#edf3fa',
  tx2: '#b4c2d1',
  mut: '#8a9eb5',
  brand: '#2d2df1',
  link: '#788bff',
  up: '#3dffb0',
  upBg: '#07271d',
  dn: '#ff4d6d',
  dnBg: '#2b0d18',
  sky: '#a5dbfb',
  skyBg: '#0b2236',
  warn: '#f5b731',
  warnBg: '#291f0b',
  /** The Window's own violet: the start of the one gradient that marks a launch in its Window. */
  win: '#5b5bff',
} as const
const C = OG_C

/** The Window's gradient: on a launch in its Window and nowhere else. */
const WINDOW_GRAD = (deg: number) => `linear-gradient(${deg}deg, ${C.win} 0%, ${C.up} 100%)`
/** The inner sheen of a raised panel (the renderer has no backdrop blur). */
const SHEEN = 'linear-gradient(180deg, rgba(165,219,251,0.06) 0%, transparent 48%)'

export const OG_FONT = 'Geist'
export const OG_MONO = 'Geist Mono'

async function fonts() {
  const dir = join(process.cwd(), 'assets/og')
  const [r, s, m] = await Promise.all([readFile(join(dir, 'geist-400.ttf')), readFile(join(dir, 'geist-600.ttf')), readFile(join(dir, 'geist-mono-500.ttf'))])
  return [
    { name: OG_FONT, data: r, weight: 400 as const, style: 'normal' as const },
    { name: OG_FONT, data: s, weight: 600 as const, style: 'normal' as const },
    { name: OG_MONO, data: m, weight: 500 as const, style: 'normal' as const },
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

/** A soft light behind the content: a radial gradient on an absolute box (the renderer has no blur). */
export interface OgGlow {
  x: number
  y: number
  w: number
  h: number
  bg: string
}

/**
 * The card's canvas: the navy with a faint 80px grid, a status rail along the top edge and, under
 * the content, the state's light.
 */
export function OgCanvas({ children, padding = '48px 56px 44px 56px', rail, railH = 5, glows = [] }: { children: React.ReactNode; padding?: string; rail?: string; railH?: number; glows?: OgGlow[] }) {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        position: 'relative',
        padding,
        backgroundColor: C.bg,
        backgroundImage: 'linear-gradient(rgba(29,51,77,0.32) 1px, transparent 1px), linear-gradient(90deg, rgba(29,51,77,0.32) 1px, transparent 1px)',
        backgroundSize: '80px 80px',
        backgroundPosition: '-1px -1px',
        color: C.tx,
        fontFamily: OG_FONT,
        fontWeight: 400,
      }}
    >
      {glows.map((g, i) => (
        <div key={i} style={{ display: 'flex', position: 'absolute', left: g.x, top: g.y, width: g.w, height: g.h, backgroundImage: g.bg }} />
      ))}
      {rail ? <div style={{ display: 'flex', position: 'absolute', left: 0, top: 0, width: 1200, height: railH, ...(rail.includes('gradient') ? { backgroundImage: rail } : { backgroundColor: rail }) }} /> : null}
      {children}
    </div>
  )
}

/** The qwoop wordmark, white with mint pupils (the logo, as in the site's top bar). */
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

/** The site's address on a brand-blue fill: the one place the electric blue appears, under white text. */
function OgDomain() {
  return <span style={{ display: 'flex', alignItems: 'center', height: 56, padding: '0 24px', borderRadius: 10, backgroundColor: C.brand, color: '#fff', fontSize: 28, fontWeight: 600 }}>qwoop.fun</span>
}

/**
 * The logo's two eyes, large, looking up and right at a bonding curve that ends in a live dot: the
 * one illustrative curve in the system (it stands for the mechanism, not for a price).
 */
function EyesEmblem() {
  return (
    <div style={{ display: 'flex', width: 400, height: 312, borderRadius: 20, overflow: 'hidden', backgroundColor: C.s1, backgroundImage: SHEEN, border: `2px solid ${C.line2}` }}>
      <svg width={396} height={308} viewBox="0 0 400 312">
        <defs>
          <linearGradient id="siteCurveStroke" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor={C.link} />
            <stop offset="100%" stopColor={C.sky} />
          </linearGradient>
          <linearGradient id="siteCurveFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={C.sky} stopOpacity="0.22" />
            <stop offset="100%" stopColor={C.sky} stopOpacity="0" />
          </linearGradient>
        </defs>
        <line x1="0" y1="126" x2="400" y2="126" stroke={C.line} strokeWidth="2" />
        <line x1="200" y1="0" x2="200" y2="210" stroke={C.line} strokeWidth="2" />
        <circle cx="124" cy="126" r="54" fill={C.bg} stroke={C.tx} strokeWidth="32" />
        <circle cx="276" cy="126" r="54" fill={C.bg} stroke={C.tx} strokeWidth="32" />
        <circle cx="135" cy="115" r="28" fill={C.up} fillOpacity="0.2" />
        <circle cx="135" cy="115" r="19" fill={C.up} />
        <circle cx="287" cy="115" r="28" fill={C.up} fillOpacity="0.2" />
        <circle cx="287" cy="115" r="19" fill={C.up} />
        <path d="M 28 282 C 148 280 256 260 364 214 L 364 312 L 28 312 Z" fill="url(#siteCurveFill)" />
        <path d="M 28 282 C 148 280 256 260 364 214" fill="none" stroke="url(#siteCurveStroke)" strokeWidth="4.5" strokeLinecap="round" />
        <circle cx="364" cy="214" r="15" fill={C.up} fillOpacity="0.22" />
        <circle cx="364" cy="214" r="6.5" fill={C.up} />
      </svg>
    </div>
  )
}

/**
 * The three facts along the foot of the site's card, each true of every launch: the Window gives all
 * its depositors one price, the pool's LP tokens stay in the contract forever, the code is public.
 * (Live counts could replace them once they are large enough to mean something; none are read here.)
 */
const PILLARS: { text: string; color: string }[] = [
  { text: 'Fair Window', color: C.link },
  { text: 'LP locked forever', color: C.sky },
  { text: 'Open source', color: C.up },
]

/** The site's own card: wordmark and address, the headline on the left, the eyes on the right, three facts below. A page can change the words. */
export function SiteCard({
  kicker = 'BUILT ON ALGORAND',
  title = 'Trade any Algorand token.',
  accent = 'Launch your own.',
  foot,
}: { kicker?: string; title?: string; accent?: string; foot?: string } = {}) {
  // a longer headline steps down a size so it keeps to three short lines
  const size = Math.max(title.length, accent.length) > 28 ? 60 : 72
  return (
    <OgCanvas
      padding="56px 64px 52px 64px"
      rail={`linear-gradient(90deg, ${C.link} 0%, ${C.sky} 100%)`}
      railH={4}
      glows={[
        { x: 580, y: -60, w: 680, h: 680, bg: 'radial-gradient(circle at 55% 48%, rgba(120,139,255,0.22) 0%, rgba(120,139,255,0.06) 44%, transparent 72%)' },
        { x: 780, y: 130, w: 340, h: 260, bg: 'radial-gradient(circle at 50% 50%, rgba(61,255,176,0.12) 0%, transparent 65%)' },
      ]}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 76 }}>
        <OgWordmark width={186} />
        <OgDomain />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 28, height: 312 }}>
        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', width: 636 }}>
          <div style={{ display: 'flex', fontFamily: OG_MONO, fontWeight: 500, fontSize: 28, letterSpacing: 2.2, color: C.sky }}>{kicker}</div>
          <div style={{ display: 'flex', flexDirection: 'column', marginTop: 18, fontSize: size, fontWeight: 600, lineHeight: 1.05, letterSpacing: -size * 0.03 }}>
            <span style={{ display: 'flex', color: C.tx }}>{title}</span>
            <span style={{ display: 'flex', color: C.link }}>{accent}</span>
          </div>
        </div>
        <EyesEmblem />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: foot ? 'flex-start' : 'space-between', marginTop: 'auto', paddingTop: 22, borderTop: `2px solid ${C.line2}`, height: 72 }}>
        {foot ? (
          <span style={{ display: 'flex', fontSize: 30, fontWeight: 600, color: C.tx2 }}>{foot}</span>
        ) : (
          PILLARS.map((p) => (
            <div key={p.text} style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
              <div style={{ display: 'flex', width: 10, height: 10, borderRadius: 2, backgroundColor: p.color }} />
              <span style={{ display: 'flex', fontSize: 30, fontWeight: 600, color: C.tx }}>{p.text}</span>
            </div>
          ))
        )}
      </div>
    </OgCanvas>
  )
}

const SUB = '₀₁₂₃₄₅₆₇₈₉'

/** How many characters a price takes on the card, to step its size down when it is long. */
export function priceChars(v: number, unit: string): number {
  return fmtPrice(v).length + (unit === '$' ? 1 : 0)
}

/**
 * A price with the subscript zeros drawn small (drawn, so it reads the same in any font). A unit
 * other than "$" follows the digits at `unitSize` in the label grey: it says what, not how much.
 */
export function OgPrice({ v, unit, size, unitSize }: { v: number; unit: string; size: number; unitSize?: number }) {
  const s = fmtPrice(v)
  const pre = unit === '$' ? '$' : ''
  const tail =
    unit === '$' ? null : (
      <span style={{ display: 'flex', fontSize: unitSize ?? size, ...(unitSize ? { color: C.mut } : {}), marginLeft: Math.round((unitSize ?? size) * 0.3), letterSpacing: 0 }}>{unit}</span>
    )
  const i = [...s].findIndex((c) => SUB.includes(c))
  if (i < 0)
    return (
      <span style={{ display: 'flex', alignItems: 'baseline' }}>
        <span style={{ display: 'flex' }}>{`${pre}${s}`}</span>
        {tail}
      </span>
    )
  const chars = [...s]
  let j = i
  while (j < chars.length && SUB.includes(chars[j]!)) j++
  const zeros = chars
    .slice(i, j)
    .map((c) => SUB.indexOf(c))
    .join('')
  return (
    <span style={{ display: 'flex', alignItems: 'baseline' }}>
      <span style={{ display: 'flex' }}>{`${pre}${chars.slice(0, i).join('')}`}</span>
      <span style={{ display: 'flex', fontSize: size * 0.55, marginTop: size * 0.35 }}>{zeros}</span>
      <span style={{ display: 'flex' }}>{chars.slice(j).join('')}</span>
      {tail}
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

/** The token's picture, or its first letter on a raised surface lit faintly in the state's colour. */
export function OgAvatar({ src, label, size, tint = 'rgba(165,219,251,0.18)' }: { src: string | null; label: string; size: number; tint?: string | undefined }) {
  if (src)
    return (
      <div style={{ display: 'flex', width: size, height: size, borderRadius: 14, overflow: 'hidden', border: `2px solid ${C.line2}`, backgroundColor: C.s2 }}>
        <img src={src} width={size - 4} height={size - 4} alt="" />
      </div>
    )
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: 14,
        backgroundColor: C.s2,
        backgroundImage: `radial-gradient(circle at 30% 25%, ${tint} 0%, transparent 70%)`,
        border: `2px solid ${C.line2}`,
        color: C.tx,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: Math.round(size * 0.46),
        fontWeight: 600,
      }}
    >
      {(label.replace(/^\$/, '').trim()[0] ?? '?').toUpperCase()}
    </div>
  )
}

/** The amber warning that a token copies a reserved name: large enough to read in a feed. */
export function OgWarnBadge({ text }: { text: string }) {
  return (
    <span style={{ display: 'flex', alignItems: 'center', height: 40, padding: '0 14px', borderRadius: 8, backgroundColor: C.warnBg, border: `2px solid ${C.warn}`, color: C.warn, fontSize: 26, fontWeight: 600, whiteSpace: 'nowrap' }}>
      {text}
    </span>
  )
}

export interface OgFact {
  label: string
  value: React.ReactNode
  /** The value's colour and size, when not the default (52px, primary text). */
  color?: string
  size?: number
}

export interface OgChip {
  text: string
  tone: 'ok' | 'warn' | 'sky'
}

type Level = 'ok' | 'caution' | 'warning'

/** One safety signal, in the order the token page lists them. */
export interface OgSignal {
  code: 'bundle' | 'top10' | 'creator' | 'serialLauncher'
  level: Level
}

const SIGNALS: OgSignal['code'][] = ['bundle', 'top10', 'creator', 'serialLauncher']
const LEVEL_C: Record<Level, string> = { ok: C.sky, caution: C.warn, warning: C.dn }
/** The score's band, as on the site's badge (85 and up sky, 50 to 84 amber, under 50 red). */
const band = (score: number): Level => (score >= 85 ? 'ok' : score >= 50 ? 'caution' : 'warning')

/** The safety score as the number and four pips, one per signal, each in its own level's colour (a dark block: not checked). */
function SafetyPips({ score, signals }: { score: number; signals: readonly OgSignal[] }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
      <span style={{ display: 'flex', color: LEVEL_C[band(score)] }}>{score}</span>
      <div style={{ display: 'flex', gap: 10 }}>
        {/* the checked signals first, the ones not checked yet (dark blocks) last */}
        {[...SIGNALS].sort((a, b) => Number(!signals.some((x) => x.code === a)) - Number(!signals.some((x) => x.code === b))).map((code) => {
          const s = signals.find((x) => x.code === code)
          return <div key={code} style={{ display: 'flex', width: 52, height: 24, borderRadius: 5, backgroundColor: s ? LEVEL_C[s.level] : C.s3, border: s ? 'none' : '2px solid #2a4361' }} />
        })}
      </div>
    </div>
  )
}

/** The direction of the day: green up, red down, sky when flat or unknown. */
const isFlat = (change: number | null) => change === null || Math.abs(change) < 0.005
const trendOf = (change: number | null) => (isFlat(change) ? C.sky : (change ?? 0) > 0 ? C.up : C.dn)
const trendRgb = (change: number | null) => (isFlat(change) ? '165,219,251' : (change ?? 0) > 0 ? '61,255,176' : '255,77,109')

/** A tag on a flat tinted surface with a 2px edge in the tone's colour. */
function OgTag({ text, tone }: OgChip) {
  const c = tone === 'warn' ? { fg: C.warn, bg: C.warnBg } : { fg: C.sky, bg: C.skyBg }
  return (
    <span style={{ display: 'flex', alignItems: 'center', gap: 8, height: 44, padding: '0 14px', borderRadius: 8, backgroundColor: c.bg, border: `2px solid ${c.fg}`, color: c.fg, fontSize: 26, fontWeight: 600, whiteSpace: 'nowrap' }}>
      {tone === 'ok' ? (
        <svg width={18} height={18} viewBox="0 0 24 24">
          <path d="M4 12.5l5 5L20 6.5" fill="none" stroke={c.fg} strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : null}
      {text}
    </span>
  )
}

/** The day's change as a large pill, then "24H". */
function ChangePill({ change, h = 54, size = 36 }: { change: number; h?: number; size?: number }) {
  // a flat day (as printed) is neither green nor red
  const flat = change.toFixed(2) === '0.00' || change.toFixed(2) === '-0.00'
  const up = change > 0
  const c = flat ? { fg: C.tx2, bg: C.s2, edge: C.line2 } : up ? { fg: C.up, bg: C.upBg, edge: C.up } : { fg: C.dn, bg: C.dnBg, edge: C.dn }
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
      <span
        style={{
          display: 'flex',
          alignItems: 'center',
          height: h,
          padding: '0 20px',
          borderRadius: 10,
          backgroundColor: c.bg,
          border: `2px solid ${c.edge}`,
          color: c.fg,
          fontSize: size,
          fontWeight: 600,
        }}
      >
        {flat ? '0.00%' : `${up ? '+' : ''}${change.toFixed(2)}%`}
      </span>
      <span style={{ display: 'flex', fontFamily: OG_MONO, fontWeight: 500, fontSize: 28, color: C.mut }}>24H</span>
    </div>
  )
}

/** At most `max` points of a series, keeping its first and last. */
function downsample(s: readonly number[], max = 36): number[] {
  if (s.length <= max) return [...s]
  const out: number[] = []
  for (let k = 0; k < max; k++) out.push(s[Math.round((k * (s.length - 1)) / (max - 1))]!)
  return out
}

/**
 * The price line of the real series (no candles: at a quarter size they turn to noise), with a soft
 * area under it, the opening price as a flat line and a lit dot on the last price. Under two points:
 * a flat line and a label, never a drawn curve.
 */
function Spark({ series, change, w, h, empty }: { series: readonly number[] | null; change: number | null; w: number; h: number; empty: string }) {
  const pts = downsample((series ?? []).filter((v) => Number.isFinite(v) && v > 0))
  const box = { display: 'flex', position: 'relative', width: w, height: h, borderRadius: 16, overflow: 'hidden', backgroundColor: C.s1, backgroundImage: SHEEN, border: `2px solid ${C.line2}` } as const
  const iw = w - 4
  const ih = h - 4
  if (pts.length < 2) {
    return (
      <div style={box}>
        <svg width={iw} height={ih} viewBox={`0 0 ${iw} ${ih}`}>
          <line x1={22} y1={ih / 2} x2={iw - 22} y2={ih / 2} stroke={C.line2} strokeWidth="3" />
          <circle cx={iw - 22} cy={ih / 2} r="16" fill={C.sky} fillOpacity="0.2" />
          <circle cx={iw - 22} cy={ih / 2} r="7" fill={C.sky} />
        </svg>
        <div style={{ display: 'flex', position: 'absolute', left: 24, top: ih / 2 - 56, fontFamily: OG_MONO, fontWeight: 500, fontSize: 26, letterSpacing: 1, color: C.mut }}>{empty}</div>
      </div>
    )
  }
  const n = pts.length
  const padX = 22
  const padTop = 28
  const padBot = 26
  const plotW = iw - padX * 2
  const plotH = ih - padTop - padBot
  const min = Math.min(...pts)
  const max = Math.max(...pts)
  const span = max - min
  const x = (i: number) => padX + (i / (n - 1)) * plotW
  // a flat series sits mid-height instead of on the floor
  const y = (i: number) => (span > 0 ? padTop + (1 - (pts[i]! - min) / span) * plotH : padTop + plotH / 2)
  const color = trendOf(change ?? (pts[n - 1]! > pts[0]! ? 1 : pts[n - 1]! < pts[0]! ? -1 : 0))
  const lineD = pts.map((_, i) => `${i === 0 ? 'M' : 'L'} ${x(i).toFixed(1)} ${y(i).toFixed(1)}`).join(' ')
  const areaD = `${lineD} L ${x(n - 1).toFixed(1)} ${ih} L ${x(0).toFixed(1)} ${ih} Z`
  return (
    <div style={box}>
      <svg width={iw} height={ih} viewBox={`0 0 ${iw} ${ih}`}>
        <defs>
          <linearGradient id="ogSpark" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.34" />
            <stop offset="72%" stopColor={color} stopOpacity="0.05" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        <line x1={padX} y1={y(0)} x2={iw - padX} y2={y(0)} stroke={C.line2} strokeWidth="2" />
        <path d={areaD} fill="url(#ogSpark)" />
        <path d={lineD} fill="none" stroke={color} strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx={x(n - 1)} cy={y(n - 1)} r="18" fill={color} fillOpacity="0.22" />
        <circle cx={x(n - 1)} cy={y(n - 1)} r="7" fill={color} />
        <circle cx={x(n - 1)} cy={y(n - 1)} r="3" fill="#ffffff" />
      </svg>
    </div>
  )
}

/** The three-cell dock along the foot of a token card. `widths` fixes the cells' widths; else they share the row. */
function Dock({ cells, widths }: { cells: OgFact[]; widths?: number[] | undefined }) {
  return (
    <div style={{ display: 'flex', height: 140, marginTop: 'auto', borderRadius: 16, overflow: 'hidden', backgroundColor: C.s1, border: `2px solid ${C.line2}` }}>
      {cells.map((f, i) => (
        <div
          key={f.label}
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            ...(widths?.[i] ? { width: widths[i] } : { flexGrow: 1, flexBasis: 0 }),
            padding: '0 28px',
            borderLeft: i === 0 ? 'none' : `2px solid ${C.line2}`,
          }}
        >
          <span style={{ display: 'flex', fontFamily: OG_MONO, fontWeight: 500, fontSize: 28, letterSpacing: 0.8, lineHeight: 1.2, color: C.mut, whiteSpace: 'nowrap' }}>{f.label}</span>
          <div style={{ display: 'flex', alignItems: 'center', height: 60, marginTop: 6, fontSize: f.size ?? 52, fontWeight: 600, letterSpacing: -1.2, lineHeight: 1, color: f.color ?? C.tx, whiteSpace: 'nowrap' }}>
            {f.value}
          </div>
        </div>
      ))}
    </div>
  )
}

/** The stage pill under the wordmark. */
function StagePill({ text, window: win, color = C.sky }: { text: string; window?: boolean; color?: string }) {
  return (
    <span
      style={{
        display: 'flex',
        alignItems: 'center',
        height: 40,
        padding: '0 16px',
        borderRadius: 8,
        fontSize: 26,
        fontWeight: 600,
        whiteSpace: 'nowrap',
        ...(win ? { backgroundImage: WINDOW_GRAD(90), color: C.bg } : { backgroundColor: C.skyBg, border: `2px solid ${color}`, color }),
      }}
    >
      {text}
    </span>
  )
}

/** The header every token card shares: picture, ticker (the hero), name and any warning; the wordmark and the stage on the right. */
function TokenHeader({ src, ticker, name, sub, warn, pill, tint }: { src: string | null; ticker: string; name: string; sub?: string; warn?: string | null | undefined; pill: React.ReactNode; tint?: string | undefined }) {
  // a token without a ticker leads with its name; the second line then carries its id
  const hero = ticker || name
  const second = ticker ? name : (sub ?? '')
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 104 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 22 }}>
        <OgAvatar src={src} label={hero} size={104} tint={tint} />
        <div style={{ display: 'flex', flexDirection: 'column', maxWidth: 720 }}>
          <div style={{ display: 'flex', fontSize: 56, fontWeight: 600, letterSpacing: -1.6, lineHeight: 1.04, maxWidth: 720, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{hero}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginTop: 6 }}>
            {second ? (
              <span style={{ display: 'flex', fontSize: 30, fontWeight: 400, color: C.tx2, maxWidth: 360, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', ...(ticker ? {} : { fontFamily: OG_MONO, fontWeight: 500, fontSize: 28 }) }}>
                {second}
              </span>
            ) : null}
            {warn ? <OgWarnBadge text={warn} /> : null}
          </div>
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', justifyContent: 'space-between', height: 104 }}>
        <OgWordmark width={142} />
        {pill}
      </div>
    </div>
  )
}

/** The price, large, with its unit small and grey, and the day's change under it. */
function PriceBlock({ price, chars, change, size, small, pillH = 54, pillSize = 36, gap = 22 }: { price: React.ReactNode; chars: number; change: number | null; size: number; small: number; pillH?: number; pillSize?: number; gap?: number }) {
  const s = chars > 9 ? small : size
  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', fontSize: s, fontWeight: 600, letterSpacing: -s * 0.03, lineHeight: 1, color: C.tx }}>{price}</div>
      {change !== null ? (
        <div style={{ display: 'flex', marginTop: gap }}>
          <ChangePill change={change} h={pillH} size={pillSize} />
        </div>
      ) : null}
    </div>
  )
}

export type OgStage = 'window' | 'curve' | 'completed' | 'graduated'

/** The light and the rail of a stage, from the real state. */
function stageLight(stage: OgStage, change: number | null): { rail: string; railH: number; glows: OgGlow[]; tint: string } {
  if (stage === 'window')
    return {
      rail: WINDOW_GRAD(90),
      railH: 6,
      glows: [{ x: 480, y: 0, w: 760, h: 480, bg: 'radial-gradient(circle at 62% 38%, rgba(61,255,176,0.16) 0%, rgba(91,91,255,0.18) 38%, transparent 72%)' }],
      tint: 'rgba(91,91,255,0.35)',
    }
  if (stage === 'curve')
    return {
      rail: C.sky,
      railH: 5,
      glows: [{ x: 560, y: 30, w: 680, h: 420, bg: 'radial-gradient(circle at 60% 42%, rgba(165,219,251,0.16) 0%, transparent 66%)' }],
      tint: 'rgba(165,219,251,0.22)',
    }
  const rgb = trendRgb(change)
  return {
    rail: trendOf(change),
    railH: 5,
    glows: [{ x: 560, y: 40, w: 680, h: 460, bg: `radial-gradient(circle at 60% 45%, rgba(${rgb},0.16) 0%, transparent 66%)` }],
    tint: `rgba(${rgb},0.22)`,
  }
}

/** How far the curve has filled, as a wide bar with quarter marks. */
function CurveBar({ progress }: { progress: number }) {
  const p = Math.max(0, Math.min(100, progress))
  const fill = Math.max(22, Math.round((826 * p) / 100))
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 20, height: 54 }}>
      <span style={{ display: 'flex', width: 106, fontFamily: OG_MONO, fontWeight: 500, fontSize: 28, color: C.sky }}>CURVE</span>
      <div style={{ display: 'flex', position: 'relative', width: 830, height: 26, borderRadius: 7, backgroundColor: C.s2, border: `2px solid ${C.line2}`, overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'flex-end', width: fill, height: 22, borderRadius: 5, backgroundImage: `linear-gradient(90deg, ${C.link} 0%, ${C.sky} 100%)` }}>
          <div style={{ display: 'flex', width: 5, height: 22, backgroundColor: C.tx }} />
        </div>
        {[0.25, 0.5, 0.75].map((q) => (
          <div key={q} style={{ display: 'flex', position: 'absolute', left: Math.round(826 * q), top: 0, width: 2, height: 22, backgroundColor: C.bg, opacity: 0.45 }} />
        ))}
      </div>
      <span style={{ display: 'flex', justifyContent: 'flex-end', width: 112, fontSize: 38, fontWeight: 600, color: C.tx }}>{`${Math.floor(p)}%`}</span>
    </div>
  )
}

const STAGE_PILL: Record<Exclude<OgStage, 'window'>, string> = { curve: 'ON CURVE', completed: 'CURVE FULL', graduated: 'GRADUATED' }

/**
 * A Qwoop launch's card, one skeleton for every stage, told apart at a glance by the rail, the light
 * and the middle: the Window's panel (one price for everyone), the price over the curve's fill, or the
 * price beside its line once the curve is done. The safety score sits in the dock once anyone holds.
 */
export function TokenCard(p: {
  stage: OgStage
  src: string | null
  name: string
  ticker: string
  warn?: string | null
  /** The price, drawn (OgPrice), and its length in characters; null in the Window. */
  price: React.ReactNode | null
  priceChars: number
  change: number | null
  series: readonly number[] | null
  /** Shown on the empty chart: no point in the series. */
  empty: string
  progress: number
  /** Two facts for the dock (the safety score is the third); in the Window, three. */
  facts: OgFact[]
  safety?: { score: number; signals: readonly OgSignal[] } | null
  /** In the Window: ALGO deposited so far, as text. */
  deposited?: string
}) {
  const light = stageLight(p.stage, p.change)
  const pill = p.stage === 'window' ? <StagePill text="WINDOW OPEN" window /> : <StagePill text={STAGE_PILL[p.stage]} />
  const cells: OgFact[] = [...p.facts]
  if (p.safety && p.stage !== 'window') cells.push({ label: 'SAFETY SCORE', value: <SafetyPips score={p.safety.score} signals={p.safety.signals} /> })
  const widths = cells.length === 3 && p.safety && p.stage !== 'window' ? [330, 278, 476] : undefined
  return (
    <OgCanvas rail={light.rail} railH={light.railH} glows={light.glows}>
      <TokenHeader src={p.src} ticker={p.ticker} name={p.name} warn={p.warn} pill={pill} tint={light.tint} />
      <div style={{ display: 'flex', height: 248, marginTop: 22 }}>
        {p.stage === 'window' ? (
          <WindowPanel deposited={p.deposited ?? '0'} />
        ) : p.stage === 'curve' ? (
          <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', width: 1088 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 176 }}>
              <div style={{ display: 'flex', width: 560 }}>
                {p.price !== null ? (
                  <PriceBlock price={p.price} chars={p.priceChars} change={p.change} size={76} small={66} pillH={48} pillSize={34} gap={14} />
                ) : (
                  <span style={{ display: 'flex', fontSize: 52, fontWeight: 600, color: C.tx2 }}>No trades yet</span>
                )}
              </div>
              <Spark series={p.series} change={p.change} w={496} h={176} empty={p.empty} />
            </div>
            <CurveBar progress={p.progress} />
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: 1088 }}>
            <div style={{ display: 'flex', width: 560 }}>
              {p.price !== null ? <PriceBlock price={p.price} chars={p.priceChars} change={p.change} size={84} small={72} /> : null}
            </div>
            <Spark series={p.series} change={p.change} w={496} h={248} empty={p.empty} />
          </div>
        )}
      </div>
      <Dock cells={cells} widths={widths} />
    </OgCanvas>
  )
}

/** The Window's panel: what it promises (the same price for every depositor) and how much is in. */
function WindowPanel({ deposited }: { deposited: string }) {
  return (
    <div style={{ display: 'flex', position: 'relative', alignItems: 'center', justifyContent: 'space-between', width: 1088, height: 248, padding: '28px 36px 28px 42px', borderRadius: 18, overflow: 'hidden', backgroundColor: C.s1, backgroundImage: SHEEN, border: '2px solid #2b3f66' }}>
      <div style={{ display: 'flex', position: 'absolute', left: 0, top: 0, width: 8, height: 248, backgroundImage: WINDOW_GRAD(180) }} />
      <div style={{ display: 'flex', flexDirection: 'column', width: 630 }}>
        <span style={{ display: 'flex', fontFamily: OG_MONO, fontWeight: 500, fontSize: 28, letterSpacing: 1.2, color: C.up }}>FAIR LAUNCH WINDOW · OPEN</span>
        <div style={{ display: 'flex', flexDirection: 'column', marginTop: 14, fontSize: 62, fontWeight: 600, lineHeight: 1.06, letterSpacing: -1.8 }}>
          <span style={{ display: 'flex', color: C.tx }}>Same entry price</span>
          <span style={{ display: 'flex', color: C.sky }}>for everyone.</span>
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', justifyContent: 'center', width: 340 }}>
        <span style={{ display: 'flex', alignItems: 'baseline', fontSize: deposited.length > 6 ? 64 : 76, fontWeight: 600, lineHeight: 1, letterSpacing: -2.4, color: C.tx }}>
          {deposited}
          <span style={{ display: 'flex', fontSize: 34, letterSpacing: 0, color: C.mut, marginLeft: 10 }}>ALGO</span>
        </span>
        <span style={{ display: 'flex', marginTop: 12, fontFamily: OG_MONO, fontWeight: 500, fontSize: 28, color: C.tx2 }}>DEPOSITED SO FAR</span>
      </div>
    </div>
  )
}

/**
 * A Terminal token's card (/m, any Algorand token with a pool): the same precision as a finished
 * launch, marked TERMINAL in the link blue, with the asset's settings as tags under the price.
 */
export function MarketCard(p: {
  src: string | null
  name: string
  ticker: string
  /** The asset id, shown under the name only when there is no ticker to tell it apart. */
  asset: string
  warn?: string | null
  price: React.ReactNode | null
  priceChars: number
  change: number | null
  series: readonly number[] | null
  empty: string
  tags: OgChip[]
  facts: OgFact[]
}) {
  const light = stageLight('graduated', p.change)
  const rail = p.change === null ? C.link : light.rail
  const glows = p.change === null ? [{ x: 560, y: 40, w: 680, h: 460, bg: 'radial-gradient(circle at 60% 45%, rgba(120,139,255,0.16) 0%, transparent 66%)' }] : light.glows
  return (
    <OgCanvas rail={rail} glows={glows}>
      <TokenHeader src={p.src} ticker={p.ticker} name={p.name} sub={`#${p.asset}`} warn={p.warn} pill={<StagePill text="TERMINAL" color={C.link} />} tint={light.tint} />
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 248, marginTop: 22 }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: 560 }}>
          {p.price !== null ? (
            <PriceBlock price={p.price} chars={p.priceChars} change={p.change} size={88} small={76} gap={18} />
          ) : (
            <span style={{ display: 'flex', fontSize: 56, fontWeight: 600, color: C.tx2 }}>No trades yet</span>
          )}
          {p.tags.length > 0 ? (
            <div style={{ display: 'flex', gap: 12, marginTop: 18 }}>
              {p.tags.slice(0, 3).map((t) => (
                <OgTag key={t.text} text={t.text} tone={t.tone} />
              ))}
            </div>
          ) : null}
        </div>
        <Spark series={p.series} change={p.change} w={496} h={248} empty={p.empty} />
      </div>
      <Dock cells={p.facts} />
    </OgCanvas>
  )
}

/** Four characters, an ellipsis, four characters: an address or a txid that reads at a quarter size. */
export const short4 = (s: string) => (s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s)

/**
 * The share-your-buy card: the amount bought, huge, on the left; on the right a receipt that reads at a
 * quarter size (paid, price, buyer and transaction, then the way to trade it on the brand-blue fill).
 * No date (the post carries its own) and no link text (the card itself is the link).
 */
export function BuyCard(p: {
  src: string | null
  name: string
  ticker: string
  warn?: string | null
  tier: string
  amount: string
  paid: string
  paidUsd: string | null
  price: number
  buyer: string
  buyerIsAddress: boolean
  txid: string
}) {
  const base = p.amount.length <= 5 ? 168 : p.amount.length <= 7 ? 136 : 108
  const big = p.warn ? base - 20 : base
  const label = (t: string) => <span style={{ display: 'flex', fontFamily: OG_MONO, fontWeight: 500, fontSize: 26, color: C.mut }}>{t}</span>
  const divider = <div style={{ display: 'flex', height: 2, backgroundColor: C.line }} />
  return (
    <OgCanvas
      padding="48px 52px 48px 56px"
      rail={C.up}
      railH={6}
      glows={[{ x: -80, y: 150, w: 760, h: 540, bg: 'radial-gradient(circle at 38% 62%, rgba(61,255,176,0.19) 0%, rgba(7,39,29,0.24) 44%, transparent 72%)' }]}
    >
      <div style={{ display: 'flex', flex: 1, justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: 596 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 20, height: 60 }}>
            <OgWordmark width={148} />
            <span style={{ display: 'flex', alignItems: 'center', gap: 10, height: 40, padding: '0 16px', borderRadius: 8, backgroundColor: C.upBg, border: `2px solid ${C.up}`, fontFamily: OG_MONO, fontWeight: 500, fontSize: 26, color: C.up }}>
              <span style={{ display: 'flex', width: 10, height: 10, borderRadius: 10, backgroundColor: C.up }} />
              ON-CHAIN BUY
            </span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 28 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
              <OgAvatar src={p.src} label={p.ticker || p.name} size={96} tint="rgba(61,255,176,0.22)" />
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                <span style={{ display: 'flex', fontSize: 48, fontWeight: 600, letterSpacing: -1.2, lineHeight: 1.08, color: C.tx }}>{p.ticker ? `$${p.ticker}` : p.name}</span>
                {p.ticker ? (
                  <span style={{ display: 'flex', marginTop: 4, fontSize: 28, fontWeight: 400, color: C.tx2, maxWidth: 460, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{p.name}</span>
                ) : null}
              </div>
            </div>
            {p.warn ? (
              <div style={{ display: 'flex' }}>
                <OgWarnBadge text={p.warn} />
              </div>
            ) : null}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', marginTop: 'auto' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 6 }}>
              {/* a buy: the one green fill on the card */}
              <span style={{ display: 'flex', alignItems: 'center', height: 42, padding: '0 16px', borderRadius: 8, backgroundColor: C.up, color: C.bg, fontSize: 28, fontWeight: 600 }}>{p.tier}</span>
              {p.ticker ? <span style={{ display: 'flex', fontSize: 34, fontWeight: 600, color: C.tx2 }}>{`$${p.ticker}`}</span> : null}
            </div>
            <span style={{ display: 'flex', fontSize: big, fontWeight: 600, lineHeight: 0.94, letterSpacing: -5, color: C.tx }}>{p.amount}</span>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', width: 460, padding: '28px 30px', borderRadius: 20, backgroundColor: C.s1, backgroundImage: 'linear-gradient(180deg, rgba(165,219,251,0.05) 0%, transparent 40%)', border: `2px solid ${C.line2}` }}>
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {label('PAID')}
            <span style={{ display: 'flex', alignItems: 'baseline', marginTop: 4, fontSize: p.paid.length > 7 ? 38 : 46, fontWeight: 600, letterSpacing: -1.2, color: C.tx }}>
              {p.paid}
              <span style={{ display: 'flex', fontSize: 30, letterSpacing: 0, color: C.mut, marginLeft: 10 }}>ALGO</span>
            </span>
            {p.paidUsd ? <span style={{ display: 'flex', marginTop: 2, fontSize: 30, fontWeight: 600, color: C.tx2 }}>{`~${p.paidUsd}`}</span> : null}
          </div>
          {divider}
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {label('PRICE')}
            <div style={{ display: 'flex', marginTop: 4, fontSize: 34, fontWeight: 600, color: C.tx }}>
              <OgPrice v={p.price} unit="ALGO" size={34} unitSize={24} />
            </div>
          </div>
          {divider}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              {label('BUYER')}
              <span style={{ display: 'flex', fontSize: 28, color: C.tx, ...(p.buyerIsAddress ? { fontFamily: OG_MONO, fontWeight: 500 } : { fontWeight: 600 }) }}>{p.buyer}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              {label('TX')}
              <span style={{ display: 'flex', fontFamily: OG_MONO, fontWeight: 500, fontSize: 28, color: C.link }}>{short4(p.txid)}</span>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 72, padding: '0 24px', borderRadius: 12, backgroundColor: C.brand }}>
            <span style={{ display: 'flex', fontSize: 32, fontWeight: 600, color: '#fff', maxWidth: 330, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{p.ticker ? `Trade $${p.ticker}` : 'Trade it on Qwoop'}</span>
            <svg width={28} height={28} viewBox="0 0 24 24">
              <path d="M5 12h14M13 6l6 6-6 6" fill="none" stroke="#ffffff" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
        </div>
      </div>
    </OgCanvas>
  )
}

/**
 * The card of a page with its own numbers (D6): /stats, /burn, /transparency. The page's name, one line of what
 * it is, and three live figures in the dock. Facts only, read when the card was drawn (`at` says when).
 */
export function PageCard({ kicker, title, accent, cells, at }: { kicker: string; title: string; accent?: string; cells: OgFact[]; at: string }) {
  const size = Math.max(title.length, accent?.length ?? 0) > 26 ? 60 : 68
  return (
    <OgCanvas
      padding="48px 56px 44px 56px"
      rail={`linear-gradient(90deg, ${C.link} 0%, ${C.sky} 100%)`}
      railH={4}
      glows={[{ x: 640, y: -120, w: 640, h: 560, bg: 'radial-gradient(circle at 55% 45%, rgba(120,139,255,0.18) 0%, rgba(120,139,255,0.05) 45%, transparent 72%)' }]}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 64 }}>
        <OgWordmark width={160} />
        <span style={{ display: 'flex', fontFamily: OG_MONO, fontWeight: 500, fontSize: 24, letterSpacing: 1.2, color: C.mut }}>{at}</span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', marginTop: 34 }}>
        <span style={{ display: 'flex', fontFamily: OG_MONO, fontWeight: 500, fontSize: 28, letterSpacing: 2.2, color: C.sky }}>{kicker}</span>
        <span style={{ display: 'flex', marginTop: 14, fontSize: size, fontWeight: 600, lineHeight: 1.05, letterSpacing: -size * 0.03, color: C.tx }}>{title}</span>
        {accent && <span style={{ display: 'flex', fontSize: size, fontWeight: 600, lineHeight: 1.05, letterSpacing: -size * 0.03, color: C.link }}>{accent}</span>}
      </div>
      <Dock cells={cells} />
    </OgCanvas>
  )
}

/** "19 DEC 2026": the day a page card was drawn, in the cards' mono caps. */
export function ogDay(d = new Date()): string {
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).toUpperCase()
}
