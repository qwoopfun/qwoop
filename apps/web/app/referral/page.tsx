import type { Metadata } from 'next'
import { RefKit, Referral } from '@/components/Referral'
import { LIVE } from '@/lib/api'

export const metadata: Metadata = {
  title: 'Referrals',
  description: 'Share your Qwoop link: 20% of the Qwoop fee on the swaps of the traders you bring in, 3% and 2% on the next two levels, paid on chain in the same transaction.',
}

export default function ReferralPage() {
  return (
    <main className="wrap narrow">
      <header className="page-head">
        <h1>Referrals</h1>
      </header>
      {LIVE ? <Referral /> : <p className="empty">Referral links open with the app on chain.</p>}
      <RefKit />
    </main>
  )
}
