import Link from 'next/link'
import { awardOf } from '@/lib/awards'
import { Icon } from './Icon'

/**
 * A dated competition badge (lib/awards.ts) in the token header, styled like the other flags with only
 * the trophy in gold. It opens the winners list on /compete, where the prize, its payment and what a
 * prize means are shown on any screen (a hover title alone would hide that on phones). Nothing for any
 * other token.
 */
export function AwardBadge({ asset }: { asset: string }) {
  const a = awardOf(asset)
  if (a === undefined) return null
  return (
    <Link className="mk-flag award-flag" href="/compete#winners" title={`${a.contest}: ${a.category}, ${a.prizeAlgo.toLocaleString('en-US')} ALGO prize. Judged on the entry, not an audit, endorsement or advice.`}>
      <Icon name="trophy" size={12} />
      {a.round} winner · {a.short}
      <span className="sr-only"> (Qwoop competition prize: see the winners and the payment)</span>
    </Link>
  )
}
