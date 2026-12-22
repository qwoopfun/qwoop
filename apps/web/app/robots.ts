import type { MetadataRoute } from 'next'

/** Open to search engines and AI crawlers; the pages that are nobody's search result say noindex themselves. */
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: '*', allow: '/' }, sitemap: 'https://qwoop.fun/sitemap.xml' }
}
