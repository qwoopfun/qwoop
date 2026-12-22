import { cleanLabel } from '@qwoop/market'
import type { Metadata } from 'next'
import type { LaunchSummary, MarketToken } from './api'
import { tokenLabel } from './market'
import { notOfficial } from './reserved'

/**
 * The words a shared token link unfurls with on X, Telegram and the rest: a title and one line of
 * plain public data (where it trades, how far the curve has filled, holders). No price and nothing
 * that reads as a promise. The share card itself is the route's opengraph-image.
 */
export interface ShareText {
  title: string
  description: string
}

const SITE = 'https://qwoop.fun'
const holders = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'holder' : 'holders'}`

/** A Qwoop launch (/t/<asset>): its stage, the curve's fill while it is open, its holders. */
export function launchShareText(
  l: Pick<LaunchSummary, 'name' | 'ticker' | 'assetId' | 'status' | 'progressBps' | 'holders'> & Partial<Pick<LaunchSummary, 'creator' | 'factoryAppId'>>,
): ShareText {
  const name = cleanLabel(l.name)
  const ticker = cleanLabel(l.ticker)
  const parts: string[] = []
  const fake = notOfficial(l.ticker, l.name, l.assetId, undefined, { creator: l.creator, factoryAppId: l.factoryAppId })
  if (fake) parts.push(`Not the official $${fake}`)
  if (l.status === 'window') parts.push('Launch Window open: every deposit pays the same price')
  else if (l.status === 'curve') parts.push(`On the bonding curve · ${Math.min(99, Math.floor(l.progressBps / 100))}% to graduation`)
  else if (l.status === 'completed') parts.push('Curve full')
  else parts.push('Trading on Tinyman')
  if (l.status !== 'window' && l.holders > 0) parts.push(holders(l.holders))
  parts.push('Terminal on qwoop.fun')
  return { title: `${name} ($${ticker}) on Qwoop`, description: parts.join(' · ') }
}

/** A Terminal token (/m/<asset>): the pool it trades on and its traders of the day. */
export function marketShareText(t: Pick<MarketToken, 'assetId' | 'name' | 'unitName' | 'traders24h'> & Partial<Pick<MarketToken, 'amm' | 'verified'>>): ShareText {
  const label = tokenLabel(t)
  const name = t.name?.trim() || label
  const ticker = label.startsWith('#') ? '' : ` ($${cleanLabel(label)})`
  const parts: string[] = []
  const fake = notOfficial(label, name, t.assetId)
  if (fake) parts.push(`Not the official $${fake}`)
  else if (t.verified) parts.push('Verified by Tinyman')
  parts.push(`Trading on ${t.amm === 'pact' ? 'Pact' : 'Tinyman'}`)
  if (t.traders24h > 0) parts.push(`${t.traders24h.toLocaleString('en-US')} ${t.traders24h === 1 ? 'trader' : 'traders'} in 24h`)
  parts.push('Terminal on qwoop.fun')
  // USDC (USDC) says it twice: the name alone then
  const same = cleanLabel(name) === cleanLabel(label)
  return { title: `${cleanLabel(name)}${same ? '' : ticker} on Qwoop`, description: parts.join(' · ') }
}

/**
 * The page metadata for a shared token: tab title, description, canonical URL and the Open Graph and
 * X fields. `openGraph` is set whole here because a page's object replaces the layout's; the card
 * image comes from the route's opengraph-image file, which Next.js adds on top. `search`: the longer
 * description a search result shows, and whether the page is offered to search engines at all.
 */
export function shareMetadata(path: string, tabTitle: string, s: ShareText, search?: { description?: string; index?: boolean }): Metadata {
  return {
    title: tabTitle,
    description: search?.description ?? s.description,
    ...(search?.index === false ? { robots: { index: false, follow: true } } : {}),
    alternates: { canonical: path },
    openGraph: { siteName: 'Qwoop', type: 'website', url: `${SITE}${path}`, title: s.title, description: s.description },
    twitter: { card: 'summary_large_image', site: '@qwoopfun', title: s.title, description: s.description },
  }
}

/** Metadata never waits on a slow API: past `ms` the page goes out with the site's own title instead. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('metadata_timeout')), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}
