import { OG_SIZE, OG_TYPE, SiteCard, card } from '@/lib/og'

export const alt = 'Vestige closes on 31 Dec. Your charts and watchlist can move to Qwoop.'
export const size = OG_SIZE
export const contentType = OG_TYPE

/** The share card of /vestige: the site's card with the page's own words. */
export default async function Image() {
  return card(<SiteCard kicker="COMING FROM VESTIGE?" title="Vestige closes on 31 Dec." accent="Bring your watchlist." foot="Charts · holders · flags · a compatible API" />, 86400)
}
