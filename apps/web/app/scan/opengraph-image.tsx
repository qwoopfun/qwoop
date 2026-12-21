import { OG_SIZE, OG_TYPE, SiteCard, card } from '@/lib/og'

export const alt = 'Qwoop risk scanner: facts about any Algorand asset, read from the chain, each with its proof.'
export const size = OG_SIZE
export const contentType = OG_TYPE

/** The share card of /scan and of every report under it: one card, no per-asset read (a crawler would pay for a scan). */
export default async function Image() {
  return card(<SiteCard kicker="RISK SCANNER" title="Facts on any asset," accent="each with its proof." foot="Clawback · freeze · supply · holders · pool and LP lock" />, 86400)
}
