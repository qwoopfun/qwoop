import { type EmbedData, embedCsp, embedHtml, embedOptions } from '@/lib/embed'
import type { MarketCandle, MarketToken } from '@/lib/api'
import { MAINNET_USDC } from '@/lib/market'
import { usdConverter } from '@/lib/usdHistory'

const API = (process.env.NEXT_PUBLIC_QWOOP_API ?? '').replace(/\/$/, '')

/** One of the API's public reads, shared by every visitor for a minute; null when it does not answer. */
async function read<T>(path: string): Promise<{ status: number; body: T | null }> {
  try {
    const r = await fetch(`${API}${path}`, { next: { revalidate: 60 }, signal: AbortSignal.timeout(6_000) })
    return { status: r.status, body: r.ok ? ((await r.json()) as T) : null }
  } catch {
    return { status: 0, body: null }
  }
}
const html = (status: number, body: string, cache: string) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': cache, 'content-security-policy': embedCsp(API), 'x-robots-tag': 'noindex' } })
const say = (status: number, text: string) => html(status, `<!doctype html><meta charset="utf-8"><title>Qwoop</title><body style="font:14px system-ui;color:#7a91ab">${text}</body>`, 'public, max-age=0, s-maxage=30')

/** GET /embed/<asset id>?theme=dark|light&view=card|line&ref=<code>: the card (lib/embed.ts), cached a minute at the edge. */
export async function GET(req: Request, { params }: { params: Promise<{ asset: string }> }): Promise<Response> {
  const { asset } = await params
  if (!/^[1-9]\d{0,19}$/.test(asset) || !API) return say(404, 'No such asset.')
  const o = embedOptions(new URL(req.url).searchParams)
  type Tok = { token: MarketToken; algoUsd?: number | null }
  type Can = { candles: MarketCandle[] }
  // the token first: an id nobody trades costs one read, not five
  const t = await read<Tok>(`/v1/market/tokens/${asset}`)
  if (t.status === 404) return say(404, 'This asset has no pool with ALGO.')
  if (t.body === null) return say(503, 'The price could not be read. It is tried again shortly.')
  const [usdc, week, usdcWeek, control] = await Promise.all([
    read<Tok>(`/v1/market/tokens/${MAINNET_USDC}`),
    o.view === 'card' ? read<Can>(`/v1/market/tokens/${asset}/candles?span=1h&limit=168`) : null,
    o.view === 'card' ? read<Can>(`/v1/market/tokens/${MAINNET_USDC}/candles?span=1h&limit=400`) : null,
    o.view === 'card' ? read<{ now: { manager: string | null; freeze: string | null; clawback: string | null }; changes: { time: string }[] }>(`/v1/assets/${asset}/control`) : null,
  ])
  const k = t.body.token
  const usd = t.body.algoUsd ?? null
  const candle = (c: MarketCandle) => ({ time: c.t, open: Number(c.o), high: Number(c.h), low: Number(c.l), close: Number(c.c), volume: BigInt(c.v), trades: c.buys + c.sells })
  const from = Date.now() / 1000 - 7 * 86_400
  const hours = (week?.body?.candles ?? []).map(candle).filter((c) => c.time >= from)
  const toUsd = usd !== null ? usdConverter((usdcWeek?.body?.candles ?? []).map(candle), [], usd) : null
  const d: EmbedData = {
    assetId: asset,
    name: k.name ?? null,
    unitName: k.unitName ?? null,
    price: k.price === null ? null : Number(k.price),
    change24hBps: k.change24hBps,
    usdcChangeBps: usdc.body?.token.change24hBps ?? null,
    algoUsd: usd,
    liquidityAlgo: k.liquidityAlgo === null ? null : Number(k.liquidityAlgo) / 1e6,
    volume24hAlgo: Number(k.volume24hAlgo),
    qwoop: Boolean(k.qwoop),
    week: hours.map((c) => (toUsd ? toUsd(c).close : c.close)),
    control: control?.body ? { manager: control.body.now.manager !== null, freeze: control.body.now.freeze !== null, clawback: control.body.now.clawback !== null, lastChange: control.body.changes[0]?.time ?? null } : null,
    logo: k.logo ? `${API}${k.logo}?s=128` : null,
  }
  return html(200, embedHtml(d, o), 'public, max-age=30, s-maxage=60, stale-while-revalidate=600')
}
