import { OG_SIZE, OG_TYPE, SiteCard, card } from '@/lib/og'

export const alt = 'Every token vault created with Vestige, read from Algorand: what is left, who can claim it and when it next releases.'
export const size = OG_SIZE
export const contentType = OG_TYPE

/** The share card of /vestige/vaults (without it, the page took /vestige's card). */
export default async function Image() {
  return card(<SiteCard kicker="VESTIGE VAULTS" title="Vestige vaults," accent="still on chain." foot="Search by token, owner or vault · what is left · next release" />, 86400)
}
