import * as C from '@qwoop/curve'
import type { Metadata } from 'next'
import Link from 'next/link'
import { VestingNote } from '@/components/VestingNote'
import { Wordmark } from '@/components/bits'
import { fmtAlgo } from '@/lib/format'
import { FOUNDER, FOUNDER_QUOTE, TEAM_LINK, TEAM_PAGE } from '@/lib/team'
import './about.css'

export const metadata: Metadata = {
  title: 'About',
  description:
    'Qwoop is a Terminal for every Algorand token with a funded Tinyman v2 or Pact pool and a launchpad where everyone who deposits in the ~28-second Window pays the same price. Immutable contracts, open source, a public team.',
}

// every number below comes from the same math the contracts run (packages/curve) or from docs/RULES.md
const MICRO = 1_000_000
const CAP = `~${Math.round(Number(C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)) / MICRO)}`
const TARGET = fmtAlgo(Number(C.DEFAULT_PARAMS.targetAlgo) / MICRO)
const SUPPLY = (C.DEFAULT_PARAMS.supply / BigInt(MICRO)).toLocaleString('en-US')
const ROUNDS = C.WINDOW_ROUNDS.toString()
const FEE = `${Number(C.DEFAULT_FEES.feeBps) / 100}%`
const CREATOR = `${Number(C.DEFAULT_FEES.creatorShareBps) / 100}%`
const PLATFORM = `${Number(C.DEFAULT_FEES.platformShareBps) / 100}%`
const LIQUIDITY = `${(10_000 - Number(C.DEFAULT_FEES.creatorShareBps) - Number(C.DEFAULT_FEES.platformShareBps)) / 100}%`

const GITHUB = 'https://github.com/qwoopfun/qwoop'
// LinkedIn's official mark: the white "in" drawn on its blue square
const LINKEDIN_IN =
  'M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.889 1.637-1.84 3.37-1.84 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452z'
const RULES = `${GITHUB}/blob/main/docs/RULES.md`

const STEPS = [
  {
    n: '1',
    title: 'Launch',
    time: 'one transaction',
    body: `Pick a name, a ticker and an image, and pay 10 ALGO plus the minimum balances. All ${SUPPLY} tokens are created inside the contract, and the token's manager, freeze and clawback stay empty permanently. The creator can make a first buy in the same transaction, before the Window, on the fresh curve from the start price: at most 2% of the supply, locked until graduation.`,
  },
  {
    n: '2',
    title: 'The Window',
    time: `${ROUNDS} blocks, ~28 s`,
    body: `For the first ${ROUNDS} blocks a buy is a deposit. When the Window closes, all deposits fill as one buy and every depositor gets the same price. One wallet can put in up to ${CAP} ALGO (at most 2% of the supply). The creator cannot deposit: their first buy, if any, was made at launch.`,
  },
  {
    n: '3',
    title: 'The curve',
    time: 'until it fills',
    body: `Trading then runs on a bonding curve. Every buy and sell pays ${FEE}: ${CREATOR} to the creator, ${PLATFORM} to the platform and ${LIQUIDITY} to the token's own liquidity. The creator's first-buy tokens stay locked until graduation.`,
  },
  {
    n: '4',
    title: 'Graduation',
    time: `at ${TARGET} ALGO`,
    body: 'Anyone can then move the token to Tinyman v2. The pool opens at the price where the curve ended, the LP tokens stay in the contract forever, and the curve’s leftover tokens go to the BurnVault, which has no way out.',
  },
] as const

/** The landing page: what Qwoop is, how a launch works, where the fees go and who builds it. */
export default function AboutPage() {
  return (
    <main className="ab">
      <section className="ab-hero">
        <div className="ab-hero-text">
          <p className="ab-kicker">Built on Algorand</p>
          <h1>
            Trade any Algorand token.
            <br />
            <span>Launch your own.</span>
          </h1>
          <p className="ab-sub">
            One Terminal for every token with a funded Tinyman v2 or Pact pool, and a launchpad where everyone who deposits in the Window, the first ~28 seconds, pays the same price. The contracts have no admin key and cannot be
            changed, and all the code is public.
          </p>
          <div className="ab-cta">
            <Link href="/market" className="btn btn-brand ab-btn">
              Open the Terminal
            </Link>
            <a href="#launch" className="btn ab-btn ab-btn-ghost">
              How a launch works
            </a>
          </div>
          <p className="ab-team-line">Built in public by a doxxed team of five.</p>
        </div>
        <div className="ab-hero-mark" aria-hidden>
          <Wordmark width={360} />
        </div>
      </section>

      <section className="ab-sec" aria-labelledby="ab-what">
        <h2 id="ab-what">What you can do here</h2>
        <div className="ab-cards">
          <article className="ab-card">
            <h3>The Terminal</h3>
            <p className="ab-card-lead">Every Algorand token with a funded Tinyman v2 or Pact pool, not only the ones launched here.</p>
            <ul>
              <li>Real logos, from Tinyman&apos;s list and the token&apos;s own metadata</li>
              <li>Charts in USD or ALGO</li>
              <li>Top holders, with the token&apos;s reserve kept apart</li>
              <li>A flag when a token&apos;s settings allow a clawback or a freeze</li>
            </ul>
            <p className="fine">A swap pays Tinyman&apos;s 0.3% and a 1% Qwoop fee, on a buy and on a sell. Both are shown before you sign.</p>
          </article>
          <article className="ab-card">
            <h3>The launchpad</h3>
            <p className="ab-card-lead">A new token in one transaction, for 10 ALGO.</p>
            <ul>
              <li>No manager, no freeze, no clawback, ever</li>
              <li>The Qwoop Window: one price for every deposit in the first {ROUNDS} blocks</li>
              <li>The creator&apos;s first buy comes before the Window, from the start price: capped at 2% and locked until graduation</li>
              <li>Liquidity locked forever on Tinyman v2</li>
            </ul>
            <p className="fine">Being first in the block gives no edge, so bots have nothing to race for.</p>
          </article>
          <article className="ab-card">
            <h3>Rules in code</h3>
            <p className="ab-card-lead">Nobody can do more than the contracts allow, and that includes us.</p>
            <ul>
              <li>No update, no delete, no admin key that moves funds</li>
              <li>Every fee the contracts take is logged on chain</li>
              <li>Open source: CI rebuilds the contracts and checks they match</li>
              <li>The treasury sits on a post-quantum Falcon account</li>
            </ul>
            <p className="fine">
              Changing a rule means deploying a new version. The old one keeps running as written.
            </p>
          </article>
        </div>
      </section>

      <section className="ab-sec" id="launch" aria-labelledby="ab-launch">
        <h2 id="ab-launch">How a launch works</h2>
        <ol className="ab-steps">
          {STEPS.map((s) => (
            <li key={s.n} className="ab-step">
              <span className="ab-step-n" aria-hidden>
                {s.n}
              </span>
              <div>
                <h3>
                  {s.title} <small>{s.time}</small>
                </h3>
                <p>{s.body}</p>
                {s.n === '2' && (
                  <VestingNote>
                    <p>
                      Launches on Qwoop&apos;s v2 factory vest their Window shares: 25% unlocks when the Window settles, right after it closes, and the rest unlocks linearly over the next 48 hours.
                      Unlocked tokens can be sold on the curve, or moved to the wallet after graduation, as often as needed. Launches on the earlier factory, $QWOOP included, hand out the whole share at
                      once. Each token page says which applies.
                    </p>
                  </VestingNote>
                )}
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section className="ab-sec ab-split" aria-labelledby="ab-fees">
        <div>
          <h2 id="ab-fees">Where the fees go</h2>
          <p className="ab-p">
            The platform&apos;s share goes to an immutable buyback app. It sends 20% to the treasury, for the team and the running costs, and spends the other 80% on $QWOOP, which it locks in the BurnVault for
            good. $QWOOP itself launches on Qwoop like any other token: the team&apos;s first buy comes at launch, before the Window (at most 2% of the supply, locked until graduation), then the same
            Window and the same curve.
          </p>
          <p className="ab-p">We pay the network fee on most trades, within daily caps.</p>
        </div>
        <div className="ab-note">
          <h3>The fee rebate</h3>
          <p>
            The ALGO waiting in the curves can earn Algorand&apos;s block rewards. Whatever it earns goes back to traders each week, up to half of the platform fee each one paid. It depends on the network and can be
            zero. It is a rebate, never yield.
          </p>
        </div>
      </section>

      <section className="ab-sec" aria-labelledby="ab-checks">
        <h2 id="ab-checks">Checks you can see</h2>
        <div className="ab-checks">
          <div>
            <h3>Safety checks</h3>
            <p>The top 10 holders, the creator&apos;s share and the creator&apos;s other launches, read from the chain for every launch. You see which ones are over their limit.</p>
          </div>
          <div>
            <h3>Lookalikes</h3>
            <p>A token whose name or ticker copies a well-known Algorand token is marked &quot;Not the official …&quot;. Always check the asset ID.</p>
          </div>
          <div>
            <h3>Reserve watch</h3>
            <p>The big Tinyman pools and every Qwoop pool are read from the chain every few minutes. If a pool looks drained, the site stops building buys into it.</p>
          </div>
          <div>
            <h3>Before you sign</h3>
            <p>Your browser checks every transaction before your wallet opens: the sender is you, no rekey, no close-out, only Qwoop&apos;s apps and the token&apos;s own pool.</p>
          </div>
        </div>
        <p className="ab-honest">
          No outside firm has audited the contracts. They are tested, and the tests are public, but tests can miss bugs. Read the <Link href="/risks">risks</Link> before you trade.
        </p>
      </section>

      <section className="ab-sec ab-team" aria-labelledby="ab-team">
        <h2 id="ab-team">
          Built by{' '}
          <a href={TEAM_PAGE} rel="noopener">
            nextry
          </a>
        </h2>
        <figure className="ab-founder">
          {/* eslint-disable-next-line @next/next/no-img-element -- one small fixed portrait, lazy */}
          <img src={FOUNDER.photo} alt={FOUNDER.name} width={480} height={600} loading="lazy" decoding="async" />
          <figcaption>
            <p className="ab-person-name">{FOUNDER.name}</p>
            <p className="ab-person-role">{FOUNDER.role}</p>
            <a className="ab-in" href={FOUNDER.linkedin} rel="noopener" aria-label={`${FOUNDER.name} on LinkedIn`}>
              <svg viewBox="0 0 24 24" width={18} height={18} aria-hidden="true">
                <rect width="24" height="24" rx="4" fill="#0A66C2" />
                <path fill="#fff" d={LINKEDIN_IN} />
              </svg>
              LinkedIn
            </a>
          </figcaption>
          <blockquote>
            <p>{FOUNDER_QUOTE}</p>
          </blockquote>
        </figure>
        <div className="ab-links ab-team-links">
          <a className="ab-team-cta" href={TEAM_LINK} rel="noopener">
            Meet the rest of the team
          </a>
          <a href="https://x.com/qwoopfun" rel="noreferrer">
            X · @qwoopfun
          </a>
          <a href="https://t.me/qwoopfun" rel="noreferrer">
            Telegram · @qwoopfun
          </a>
          <a href={GITHUB} rel="noreferrer">
            GitHub · qwoopfun/qwoop
          </a>
          <Link href="/stats">Stats from the chain</Link>
        </div>
      </section>

      <section className="ab-end">
        <h2>See it for yourself.</h2>
        <div className="ab-cta">
          <Link href="/market" className="btn btn-brand ab-btn">
            Open the Terminal
          </Link>
          <a href={RULES} rel="noreferrer" className="btn ab-btn ab-btn-ghost">
            Read the rules
          </a>
        </div>
        <p className="fine">Any token can go to zero. Qwoop guarantees the rules in its contracts, not the value of any token. Nothing here is investment advice.</p>
      </section>
    </main>
  )
}
