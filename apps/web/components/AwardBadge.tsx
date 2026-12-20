import Link from 'next/link'
import { awardOf } from '@/lib/awards'
import { Icon } from './Icon'

/**
 * A dated competition badge (lib/awards.ts) in the token header: a pill with a gold rim and a gold coin
 * carrying the trophy, a shape no warning flag uses (those are flat, square-cornered fills). Nothing moves
 * on its own; a sheen crosses it on hover only. A phone shows WINNER and the date (the category stays for
 * screen readers), so the badge never reads as an undated pick. It opens its own row in the winners list on /compete, where
 * the prize, its payment and what a prize means are shown on any screen (a hover title alone would hide that
 * on phones). Nothing for any other token.
 */
export function AwardBadge({ asset }: { asset: string }) {
  const a = awardOf(asset)
  if (a === undefined) return null
  return (
    <Link className="award" href={`/compete#winner-${asset}`} title={`${a.contest}: ${a.category}, ${a.prizeAlgo.toLocaleString('en-US')} ALGO prize. Judged on the entry, not an audit, endorsement or advice.`}>
      <span className="award-coin" aria-hidden="true">
        <Icon name="trophy" size={11} />
      </span>
      <span className="award-k">Winner</span> <span>{a.round}</span>
      <span className="award-cat">
        <span aria-hidden="true"> · </span>
        {a.short}
      </span>
      <span className="sr-only"> ({a.contest}, not an audit or endorsement: see the winners and the payment)</span>
    </Link>
  )
}
