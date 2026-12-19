import { OG_SIZE, OG_TYPE, SiteCard, card } from '@/lib/og'

export const alt = 'Qwoop status: every part, checked live'
export const size = OG_SIZE
export const contentType = OG_TYPE

/** /status' card says what the page does, never a state: a cached "all working" could be a lie an hour later. */
export default async function Image() {
  return card(<SiteCard kicker="STATUS · LIVE" title="Every part of Qwoop," accent="checked live." />)
}
