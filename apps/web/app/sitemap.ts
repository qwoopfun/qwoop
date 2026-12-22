import type { MetadataRoute } from 'next'
import { inSitemap, tokenPath } from '@/lib/about'
import { LIVE, api } from '@/lib/api'

const SITE = 'https://qwoop.fun'

/**
 * The public pages that stay put, for search engines (/sitemap.xml), and the page of every token with some
 * depth that traded this week (lib/about.ts inSitemap): never a copy of a known name. Profiles are left out,
 * and so are the pages of features not live on mainnet.
 */
const PAGES: { path: string; freq: MetadataRoute.Sitemap[number]['changeFrequency']; priority: number }[] = [
  { path: '/', freq: 'hourly', priority: 1 },
  { path: '/market', freq: 'hourly', priority: 0.9 },
  { path: '/coins', freq: 'hourly', priority: 0.8 },
  { path: '/start', freq: 'monthly', priority: 0.8 },
  { path: '/real-assets', freq: 'daily', priority: 0.8 },
  { path: '/embed', freq: 'monthly', priority: 0.6 },
  { path: '/vestige', freq: 'weekly', priority: 0.8 },
  { path: '/vestige/vaults', freq: 'weekly', priority: 0.7 },
  { path: '/fund', freq: 'monthly', priority: 0.6 },
  { path: '/launch', freq: 'monthly', priority: 0.7 },
  { path: '/docs', freq: 'weekly', priority: 0.6 },
  { path: '/whitepaper', freq: 'monthly', priority: 0.6 },
  { path: '/docs/api', freq: 'weekly', priority: 0.6 },
  { path: '/docs/vestige', freq: 'weekly', priority: 0.6 },
  { path: '/about', freq: 'monthly', priority: 0.5 },
  { path: '/roadmap', freq: 'weekly', priority: 0.5 },
  { path: '/stats', freq: 'daily', priority: 0.5 },
  { path: '/transparency', freq: 'daily', priority: 0.5 },
  { path: '/status', freq: 'daily', priority: 0.3 },
  { path: '/burn', freq: 'daily', priority: 0.4 },
  { path: '/leaderboard', freq: 'hourly', priority: 0.4 },
  { path: '/risks', freq: 'monthly', priority: 0.4 },
  { path: '/terms', freq: 'monthly', priority: 0.2 },
]

/** Read again every six hours; the API gives a hundred tokens at a time. */
const REFRESH = 21_600
const PER_PAGE = 100
const MAX_PAGES = 20

async function tokens(): Promise<MetadataRoute.Sitemap> {
  if (!LIVE) return []
  const out: MetadataRoute.Sitemap = []
  const now = Date.now() / 1000
  for (let i = 0; i < MAX_PAGES; i++) {
    // a page that cannot be read ends the list: what was read so far still goes out
    const r = await api.marketTokens(`limit=${PER_PAGE}&offset=${i * PER_PAGE}&sort=liquidity`, REFRESH).catch(() => null)
    if (r === null) break
    for (const t of r.tokens) if (inSitemap(t, now)) out.push({ url: `${SITE}${tokenPath(t)}`, changeFrequency: 'daily', priority: 0.6 })
    if (r.tokens.length < PER_PAGE) break
  }
  return out
}

export const revalidate = 21600

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const pages = PAGES.map((p) => ({ url: `${SITE}${p.path === '/' ? '' : p.path}`, changeFrequency: p.freq, priority: p.priority }))
  const seen = new Set<string>()
  // the list moves while it is read: a token on two pages of it goes out once
  return [...pages, ...(await tokens())].filter((x) => !seen.has(x.url) && seen.add(x.url))
}
