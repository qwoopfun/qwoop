import { OG_SIZE, OG_TYPE, SiteCard, card } from '@/lib/og'

export const alt = "Vestige's API closes on 31 Dec. Change the base URL."
export const size = OG_SIZE
export const contentType = OG_TYPE

/** The share card of /docs/vestige: the site's card with the page's own words. */
export default async function Image() {
  return card(<SiteCard kicker="DOCS · MIGRATING FROM VESTIGE" title="Vestige's API closes on 31 Dec." accent="Change the base URL." foot="A read-only, Vestige v4-compatible API · no key" />, 86400)
}
