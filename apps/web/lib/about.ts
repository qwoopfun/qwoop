import { cleanLabel } from '@qwoop/market'
import type { AssetControl, LaunchSummary, MarketToken } from './api'
import { changeText, day } from './controlUse'
import { fmtCompact, fmtPrice, fmtUsd } from './format'
import { READING_SINCE, tokenLabel } from './market'
import { marketNotOfficial, notOfficial } from './reserved'

/**
 * What a token's page says in words, written on the server: the live page draws itself in the browser, so a
 * reader without JavaScript (a search engine, a link preview, a screen reader in a hurry) got "Loading…".
 * Only facts the page shows anyway, each from the chain; no verdict and no advice.
 */
export interface TokenAbout {
  name: string
  label: string
  paragraphs: string[]
  facts: [string, string][]
}

/** A pool this thin, or a copy of a known name, is not offered to search engines. */
const INDEX_MIN_ALGO = 100
/** In the sitemap: a pool with some depth that traded this week. */
const SITEMAP_MIN_ALGO = 500
const WEEK_SECONDS = 7 * 86_400

const algoOf = (v: string | null | undefined) => (v == null ? 0 : Number(v) / 1e6)

export function indexable(t: Pick<MarketToken, 'assetId' | 'unitName' | 'name' | 'verified' | 'liquidityAlgo'>): boolean {
  const named = Boolean(t.name?.trim() || t.unitName?.trim())
  return named && marketNotOfficial(t) === null && algoOf(t.liquidityAlgo) >= INDEX_MIN_ALGO
}

export function inSitemap(t: Pick<MarketToken, 'assetId' | 'unitName' | 'name' | 'verified' | 'liquidityAlgo' | 'lastTradeAt'>, nowSeconds: number): boolean {
  return indexable(t) && algoOf(t.liquidityAlgo) >= SITEMAP_MIN_ALGO && t.lastTradeAt !== null && nowSeconds - t.lastTradeAt < WEEK_SECONDS
}

/** The token's own page: a Qwoop launch has one, and its Terminal page points there. */
export const tokenPath = (t: Pick<MarketToken, 'assetId' | 'qwoop'>) => (t.qwoop ? `/t/${t.assetId}` : `/m/${t.assetId}`)

export function searchTitle(t: Pick<MarketToken, 'assetId' | 'unitName' | 'name'>): string {
  const label = cleanLabel(tokenLabel(t))
  const name = cleanLabel(t.name?.trim() || label)
  return `${name === label ? name : `${name} (${label})`} price and chart on Algorand`
}

export function searchDescription(t: Pick<MarketToken, 'assetId' | 'unitName' | 'name' | 'amm'>): string {
  const label = cleanLabel(tokenLabel(t))
  return `Live ${label} price, chart, trades and top holders on Algorand (asset ID ${t.assetId}), and who can freeze it or take it back. Swap it directly from your own wallet.`
}

/** Who can still act on the token, in one sentence. */
function powers(f: MarketToken['flags']): string {
  // the callers pass `freeze` only for an address: an asset that merely starts frozen is said apart
  if (!f.known) return 'Its settings are being read from the chain.'
  const has = [f.manager && 'a manager', f.freeze && 'a freeze address', f.clawback && 'a clawback address'].filter(Boolean) as string[]
  if (has.length === 0) return 'It has no manager, no freeze and no clawback address.'
  return `It has ${has.length === 1 ? has[0] : `${has.slice(0, -1).join(', ')} and ${has.at(-1)}`}.`
}

export function aboutToken(t: MarketToken, algoUsd: number | null, control: AssetControl | null): TokenAbout {
  const label = cleanLabel(tokenLabel(t))
  const name = cleanLabel(t.name?.trim() || label)
  const fake = marketNotOfficial(t)
  const venue = t.amm === 'pact' ? 'a Pact pool' : 'a Tinyman v2 pool'
  const paragraphs: string[] = []
  paragraphs.push(
    `${name}${name === label ? '' : ` (${label})`} is a token on Algorand with asset ID ${t.assetId}. It trades against ALGO in ${venue}.${fake ? ` It is not the official ${fake}: only the name looks like it.` : ''}`,
  )
  // the flag is also set for an asset whose wallets start frozen with no freeze address left to open them
  const stuck = t.flags.freeze && control !== null && control.now.freeze === null
  const f = { ...t.flags, freeze: t.flags.freeze && !stuck }
  const can = [f.freeze && 'The freeze address can block any wallet from sending or receiving it.', f.clawback && 'The clawback address can take it out of any wallet.', f.manager && (f.freeze || f.clawback) && `The manager can reassign or remove ${f.freeze && f.clawback ? 'these controls' : 'this control'}.`].filter(Boolean)
  paragraphs.push([powers(f), stuck ? 'Every wallet starts frozen for this token, and no freeze address is left to unfreeze them.' : '', ...can, !stuck && f.known && !f.manager && !f.freeze && !f.clawback ? 'Those stay empty permanently, so nobody can freeze it, take it back or change its control addresses.' : ''].filter(Boolean).join(' '))
  if (control !== null && control.complete) {
    const last = control.changes[0]
    paragraphs.push(
      last === undefined
        ? 'Control has not changed since creation.'
        : `Control changed ${control.changes.length === 1 ? 'once' : control.changes.length === 2 ? 'twice' : `${control.changes.length} times`} since creation, last on ${day(last.time)}: ${changeText(last).replace(/^./, (c) => c.toLowerCase())}.`,
    )
  }
  const facts: [string, string][] = [['Asset ID', t.assetId]]
  if (t.price !== null) {
    const p = Number(t.price)
    facts.push(['Price', `${fmtPrice(p)} ALGO${algoUsd === null ? '' : `, about ${fmtUsd(p * algoUsd)}`}`])
  }
  facts.push(['In the pool', `${fmtCompact(algoOf(t.liquidityAlgo))} ALGO, both sides together`])
  if (t.lastTradeAt === null) facts.push(['Last trade', `None since ${READING_SINCE}`])
  else facts.push(['Traded in 24 h', `${fmtCompact(Number(t.volume24hAlgo))} ALGO by ${t.traders24h.toLocaleString('en-US')} ${t.traders24h === 1 ? 'wallet' : 'wallets'}`])
  if (t.marketCapAlgo != null) facts.push(['Market cap', `${fmtCompact(Number(t.marketCapAlgo))} ALGO`])
  if (t.decimals !== null) facts.push(['Decimals', String(t.decimals)])
  return { name, label, paragraphs, facts }
}

type Launch = Pick<LaunchSummary, 'name' | 'ticker' | 'assetId' | 'status' | 'progressBps' | 'holders' | 'creator' | 'factoryAppId' | 'launchedAt' | 'price' | 'trades'>

/** A token launched on Qwoop: its contract leaves the manager, freeze and clawback empty in the asset it creates. */
export function aboutLaunch(l: Launch): TokenAbout & { fake: string | null } {
  const name = cleanLabel(l.name)
  const label = cleanLabel(l.ticker)
  const fake = notOfficial(l.ticker, l.name, l.assetId, undefined, { creator: l.creator, factoryAppId: l.factoryAppId })
  const stage =
    l.status === 'graduated'
      ? 'It graduated: it trades on its Tinyman v2 pool, and the liquidity from graduation is permanently locked.'
      : l.status === 'completed'
        ? 'Its bonding curve is full, and it moves to a Tinyman v2 pool next.'
        : l.status === 'window'
          ? 'Its launch Window is open: everyone who deposits before it closes pays the same price.'
          : `It trades on its bonding curve, ${l.progressBps < 100 ? 'less than 1' : Math.min(99, Math.floor(l.progressBps / 100))}% of the way to graduation. When the curve is full, it moves to a Tinyman v2 pool.`
  return {
    name,
    label,
    fake,
    paragraphs: [
      `${name} (${label}) is a token on Algorand with asset ID ${l.assetId}, launched on Qwoop on ${day(new Date(l.launchedAt * 1000).toISOString())}.${fake ? ` It is not the official ${fake}: only the name looks like it.` : ''}`,
      stage,
      'It has no manager, no freeze and no clawback address, so nobody can freeze it, take it back or change its control addresses. The creator\'s first buy, if there was one, stays locked until graduation, or permanently if it never graduates.',
    ],
    facts: [
      ['Asset ID', l.assetId],
      ['Price', `${fmtPrice(Number(l.price))} ALGO`],
      ['Holders', l.holders.toLocaleString('en-US')],
      ['Trades', l.trades.toLocaleString('en-US')],
    ],
  }
}
