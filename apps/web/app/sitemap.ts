import type { MetadataRoute } from 'next'

const SITE = 'https://qwoop.fun'

/**
 * The public pages that stay put, for search engines (/sitemap.xml). Token, launch and profile pages
 * are left out: there are too many and they change by the minute; the Market and the launch list link
 * to them. Pages of features not live on mainnet are left out too.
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

export default function sitemap(): MetadataRoute.Sitemap {
  return PAGES.map((p) => ({ url: `${SITE}${p.path === '/' ? '' : p.path}`, changeFrequency: p.freq, priority: p.priority }))
}
