import { OG_SIZE, OG_TYPE, SiteCard, card } from '@/lib/og'

export const alt = 'New to Algorand: from no wallet to your first swap, in 4 steps.'
export const size = OG_SIZE
export const contentType = OG_TYPE

/** The share card of /start. */
export default async function Image() {
  return card(<SiteCard kicker="NEW TO ALGORAND" title="From no wallet" accent="to your first swap." foot="Wallet · first ALGO · check the asset ID · swap" />, 86400)
}
