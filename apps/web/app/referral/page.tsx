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

// what the shares come to on one swap: arithmetic on the rates above, not a forecast
const EXAMPLE = 1_000
const FEE = EXAMPLE / 100

const RULES = [
  ['Same price for them', 'The trader pays the same Qwoop fee with or without your link.'],
  ['Paid in the swap', 'Your share is sent as an extra payment inside their transaction, straight to your wallet. On most trades, Qwoop covers the extra network fee for that payment.'],
  ['The first link stays', 'A trader is permanently tied to the first referral link they trade through. A link opened in a browser is remembered there for 30 days.'],
  ['Three levels, then it stops', 'You get 20% from the traders you bring in, 3% from the ones they bring in and 2% one level further.'],
  ['When nothing is paid', 'A share under about 0.002 ALGO, or due to a wallet with under 0.1 ALGO in it, stays in the Qwoop fee.'],
] as const

export default function ReferralPage() {
  return (
    <main className="wrap mp">
      <PageHero
        art="referral"
        kicker="Referrals · 3 levels"
        title="Bring traders in, get a share of every swap's fee"
        sub="Share your link. When someone swaps through it, part of our 1% fee goes to you, in the same transaction. They pay nothing extra, and there is nothing to claim."
        figures={FIGURES}
      />
      <div className="mp-grid">
        <aside className="mp-side mp-first">{LIVE ? <Referral /> : <p className="empty none" data-glyph="tree">Referral links open with the app on chain.</p>}</aside>
        <div className="mp-main">
          <section className="panel" aria-labelledby="ex-title">
            <div className="panel-head">
              <h2 id="ex-title">What one {EXAMPLE.toLocaleString('en-US')} ALGO swap pays</h2>
              <span className="tag">1% fee = {FEE} ALGO</span>
            </div>
            <ul className="ref-ex">
              {REF_LEVELS.map((l) => (
                <li key={l.level}>
                  <span className="ref-ex-who">
                    <b>{l.who}</b>
                    <span>{l.pct}% of the fee</span>
                  </span>
                  <span className="ref-ex-bar" aria-hidden>
                    <i style={{ width: `${(l.pct / REF_LEVELS[0].pct) * 100}%` }} />
                  </span>
                  <b className="tnum">{((FEE * l.pct) / 100).toLocaleString('en-US')} ALGO</b>
                </li>
              ))}
            </ul>
            <p className="fine">An example of how the fee is split, not an estimate of what you will get. It depends on what people trade, and it can be nothing.</p>
          </section>
          <section className="panel" aria-labelledby="rr-title">
            <div className="panel-head">
              <h2 id="rr-title">How it works</h2>
            </div>
            <dl className="pv-rules">
              {RULES.map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          </section>
          <RefKit />
        </div>
      </div>
    </main>
  )
}
