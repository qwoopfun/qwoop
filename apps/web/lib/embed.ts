import { cleanLabel } from '@qwoop/market'
import { fmtCompact, fmtPct, fmtPrice, fmtUsd, fmtUsdCompact, signClass } from './format'
import { isRefCode } from './referral'
import { usdChangeBps } from './market'

/**
 * The card other sites put on their page (GET /embed/<asset id>, app/embed/[asset]/route.ts): a token's
 * price, its week, its pool and who controls it, in one small HTML page without a line of JavaScript.
 * It never connects a wallet and has nothing to sign: its one link opens qwoop.fun in a new tab, so a
 * page that frames it cannot trick anyone into approving something. With the host's referral code in
 * the link, the host earns the referral share of the Terminal fee of the trades it brings.
 */
export interface EmbedOptions {
  theme: 'dark' | 'light'
  view: 'card' | 'line'
  ref: string | null
}

export function embedOptions(q: URLSearchParams): EmbedOptions {
  const ref = q.get('ref')?.trim().toLowerCase() ?? null
  return { theme: q.get('theme') === 'light' ? 'light' : 'dark', view: q.get('view') === 'line' ? 'line' : 'card', ref: isRefCode(ref) ? ref : null }
}

export interface EmbedData {
  assetId: string
  name: string | null
  unitName: string | null
  /** ALGO per whole token. */
  price: number | null
  change24hBps: number | null
  usdcChangeBps: number | null
  algoUsd: number | null
  liquidityAlgo: number | null
  volume24hAlgo: number | null
  qwoop: boolean
  /** Hourly closes, old to new, already in dollars (or in ALGO without a dollar price). */
  week: readonly number[]
  /** null: could not be read. */
  control: { manager: boolean; freeze: boolean; clawback: boolean; lastChange: string | null } | null
  logo: string | null
}

/** Text from the chain or an API, safe between tags and inside a quoted attribute. */
export const esc = (s: string): string => s.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`)

/** The card's Content-Security-Policy: no script at all, any site may frame it. */
export const embedCsp = (api: string): string =>
  ["default-src 'none'", "style-src 'unsafe-inline'", `img-src ${api || "'none'"}`, "base-uri 'none'", "form-action 'none'", 'frame-ancestors *'].join('; ')

function line(points: readonly number[], w: number, h: number): string {
  if (points.length < 2) return ''
  const lo = Math.min(...points)
  const hi = Math.max(...points)
  const y = (p: number) => (hi - lo < hi * 1e-9 ? h / 2 : 3 + (1 - (p - lo) / (hi - lo)) * (h - 6))
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${((i / (points.length - 1)) * w).toFixed(1)} ${y(p).toFixed(1)}`).join('')
  const tone = signClass((points[points.length - 1]! / points[0]! - 1) * 100) || 'mut'
  return `<svg class="${tone}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Price over the last 7 days"><path d="${d}" vector-effect="non-scaling-stroke"/></svg>`
}

/** One sentence on who controls the asset: only what the chain says. */
export function controlLine(c: EmbedData['control']): string {
  if (c === null) return ''
  const can = [c.freeze && 'freeze', c.clawback && 'clawback'].filter(Boolean) as string[]
  const on = can.join(' and ')
  const now = can.length > 0 ? `${on.charAt(0).toUpperCase()}${on.slice(1)} ${can.length > 1 ? 'are' : 'is'} enabled.` : c.manager ? 'No freeze or clawback. A manager address is set.' : 'No freeze, clawback or manager: control is locked.'
  return c.lastChange === null ? now : `${now} Control last changed ${new Date(c.lastChange).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}.`
}

const CSS = `*{box-sizing:border-box;margin:0}html{background:#000d1a}html.light{background:#fff}body{font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-variant-numeric:tabular-nums}
a{color:inherit;text-decoration:none}.k{--bg:#000d1a;--s:#0c1a2b;--l:#1d3a57;--t:#fff;--m:#93a7bf;--u:#3dffb0;--d:#ff5c7c}.k.light{--bg:#fff;--s:#f3f6fa;--l:#d9e1ea;--t:#0b1624;--m:#55677c;--u:#007a4d;--d:#c2183e}
.k{background:var(--bg);color:var(--t);border:1px solid var(--l);border-radius:12px;overflow:hidden;height:100vh;display:flex}
.up{color:var(--u)}.dn{color:var(--d)}.mut,.m{color:var(--m)}img{border-radius:50%;flex:none;background:var(--s)}
.n{min-width:0;flex:1}.n b,.n span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.n span{color:var(--m);font-size:12px}.p{text-align:right;white-space:nowrap}.p b{display:block;font-size:18px}
.b{background:#2d2df1;color:#fff;font-weight:600;border-radius:8px;padding:9px 14px;white-space:nowrap}.b:hover{background:#4545ff}a:focus-visible{outline:2px solid var(--t);outline-offset:2px}
.card{flex-direction:column;padding:16px;gap:12px}.r{display:flex;align-items:center;gap:10px}.card svg{width:100%;flex:1;min-height:36px;display:block}svg path{fill:none;stroke:currentColor;stroke-width:1.75;stroke-linejoin:round}
.f{display:flex;gap:18px;font-size:13px}.f span{color:var(--m);margin-right:5px}.w{margin-left:auto}.c{font-size:12px;color:var(--m)}.e{justify-content:space-between}
.line{align-items:center;gap:12px;padding:0 12px}.line .p b{font-size:15px;display:inline;margin-right:8px}.line .b{padding:7px 12px}
@media(max-width:300px){.line .b{display:none}}`

/** The whole page. Every value from outside goes through esc(). */
export function embedHtml(d: EmbedData, o: EmbedOptions): string {
  const label = cleanLabel(d.unitName ?? '') || `Asset ${d.assetId}`
  const name = cleanLabel(d.name ?? '') || label
  const usd = d.algoUsd
  const price = d.price === null ? 'n/a' : usd !== null ? fmtUsd(d.price * usd) : `${fmtPrice(d.price)} ALGO`
  const bps = usd !== null ? usdChangeBps(d.change24hBps, d.usdcChangeBps) : d.change24hBps
  const pct = bps === null ? '' : `<span class="${signClass(bps / 100)}">${esc(fmtPct(bps / 100))}</span> <span class="m">24h</span>`
  const money = (algo: number | null) => (algo === null ? 'n/a' : usd !== null ? fmtUsdCompact(algo * usd) : `${fmtCompact(algo)} ALGO`)
  const href = `https://qwoop.fun/${d.qwoop ? 't' : 'm'}/${d.assetId}${o.ref ? `?ref=${o.ref}` : ''}`
  const link = (cls: string, text: string) => `<a${cls ? ` class="${cls}"` : ''} href="${esc(href)}" target="_blank" rel="noopener">${text}</a>`
  const logo = d.logo ? `<img src="${esc(d.logo)}" alt="" width="${o.view === 'line' ? 28 : 40}" height="${o.view === 'line' ? 28 : 40}">` : ''
  const id = `<div class="n"><b>${esc(name)}</b><span>${esc(label)}</span></div>`
  const body =
    o.view === 'line'
      ? `<main class="k line ${o.theme}">${logo}${id}<div class="p"><b>${esc(price)}</b>${pct}</div>${link('b', 'Trade')}</main>`
      : `<main class="k card ${o.theme}"><div class="r">${logo}${id}<div class="p"><b>${esc(price)}</b>${pct}</div></div>${line(d.week, 600, 80)}<div class="f"><div><span>Liquidity</span>${esc(money(d.liquidityAlgo))}</div><div><span>Volume 24h</span>${esc(money(d.volume24hAlgo))}</div>${d.week.length > 1 ? '<div class="w"><span>Chart</span>7 days</div>' : ''}</div>${d.control ? `<p class="c">${esc(controlLine(d.control))}</p>` : ''}<div class="r e">${link('m', 'Live on Qwoop')}${link('b', `Trade ${esc(label)}`)}</div></main>`
  // read again every five minutes: the page has no script to do it
  return `<!doctype html><html lang="en" class="${o.theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="300"><title>${esc(name)} on Qwoop</title><style>${CSS}</style></head><body>${body}</body></html>`
}

/** The HTML a site pastes. No script runs in the card, so the frame is given nothing but its links. */
export function embedSnippet(assetId: string, o: EmbedOptions): string {
  const q = new URLSearchParams({ ...(o.view === 'line' ? { view: 'line' } : {}), ...(o.theme === 'light' ? { theme: 'light' } : {}), ...(o.ref ? { ref: o.ref } : {}) }).toString()
  const h = o.view === 'line' ? 56 : 300
  return `<iframe src="https://qwoop.fun/embed/${assetId}${q ? `?${q}` : ''}" title="Token price on Qwoop" width="100%" height="${h}" style="max-width:${o.view === 'line' ? 560 : 420}px;border:0;border-radius:12px" loading="lazy" sandbox="allow-popups allow-popups-to-escape-sandbox"></iframe>`
}
