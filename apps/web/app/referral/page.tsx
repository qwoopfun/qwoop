import type { Metadata } from 'next'
import { PageHero } from '@/components/PageHero'
import { RefKit, Referral } from '@/components/Referral'
import { LIVE } from '@/lib/api'
import { REF_LEVELS } from '@/lib/referral'

export const metadata: Metadata = {
  title: 'Referrals',
  description: 'Share your Qwoop link: 20% of the Qwoop fee on the swaps of the traders you bring in, 3% and 2% on the next two levels, paid on chain in the same transaction.',
}

// the shares are the ones the Terminal pays (lib/referral.ts REF_LEVELS); nothing here is an estimate of earnings
const FIGURES = [
  ...REF_LEVELS.map((l) => ({ k: l.who, v: `${l.pct}%`, note: l.level === 1 ? 'of the 1% Qwoop fee' : `level ${l.level}` })),
  { k: 'Paid', v: 'In the swap', note: 'to your wallet, nothing to claim' },
]

export default function ReferralPage() {
  return (
    <main className="wrap narrow">
      <PageHero
        art="referral"
        kicker="Referrals · 3 levels"
        title="Bring traders in, get a share of every swap's fee"
        sub="A trader who comes through your link pays the same 1% Qwoop fee as anyone else. Part of that fee goes to you, inside their own transaction, on every swap they make through the Qwoop Terminal."
        figures={FIGURES}
      />
      <ol className="mh-steps" aria-label="How it works">
        <li>
          <b>Get your link</b>
          <span>Connect a wallet and sign in once. No transaction.</span>
        </li>
        <li>
          <b>Someone trades through it</b>
          <span>They swap on the Qwoop Terminal and stay linked to you: a trader's link is set once and never changed.</span>
        </li>
        <li>
          <b>Your share lands at once</b>
          <span>One more small payment in their swap&apos;s group, straight to your wallet.</span>
        </li>
      </ol>
      {LIVE ? <Referral /> : <p className="empty none" data-glyph="tree">Referral links open with the app on chain.</p>}
      <RefKit />
    </main>
  )
}
