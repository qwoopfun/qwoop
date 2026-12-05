import { OG_SIZE, OG_TYPE, SiteCard, card } from '@/lib/og'

export const alt = 'Qwoop: trade any Algorand token, launch your own'
export const size = OG_SIZE
export const contentType = OG_TYPE

/** The share card of every page without one of its own (the home page, /about, /market, ...). */
export default async function Image() {
  return card(<SiteCard />)
}
