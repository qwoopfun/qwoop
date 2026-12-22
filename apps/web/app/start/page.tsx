import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHero } from '@/components/PageHero'
import { TERMINAL_FEE_BPS } from '@/lib/market'
import './start.css'

export const metadata: Metadata = {
  title: 'Start on Algorand',
  description: 'New to Algorand? Set up a Pera or Lute wallet, get your first ALGO from an exchange or another chain, check a token by its asset ID and make your first swap on the Qwoop Terminal.',
  alternates: { canonical: '/start' },
}

// the Terminal fee is the one the swaps are built with (lib/market.ts); the rest are Algorand's own rules
const FEE_PCT = `${Number(TERMINAL_FEE_BPS) / 100}%`
const FIGURES = [
  { k: 'Qwoop fee', v: FEE_PCT, note: 'per swap on the Terminal' },
  { k: 'To final', v: '~2.8 s', note: 'one Algorand round, no waiting for confirmations' },
  { k: 'Per token held', v: '0.1 ALGO', note: "Algorand's minimum balance, unlocked when you remove the token." },
  { k: 'Wallets', v: 'Pera · Lute', note: 'you keep the keys' },
]

type Step = { id: string; title: string; short: string; body: React.ReactNode; watch: React.ReactNode; actions: { href: string; label: string; external?: boolean; brand?: boolean }[] }

const STEPS: Step[] = [
  {
    id: 'wallet',
    title: 'Get a wallet',
    short: 'Pera on a phone, Lute in a browser',
    body: (
      <>
        <p>
          Install <b>Pera</b> on your phone, or open <b>Lute</b> in your browser, and create an account. It shows you 24 or 25 recovery words: write them on paper and keep them offline.
        </p>
        <p>Your address is the 58 capital letters and digits. Share it freely: it is where people send you ALGO.</p>
      </>
    ),
    watch: <>Whoever has your recovery words has your money. Qwoop never asks for them and never messages you first. Any site or “support” account that does is trying to steal your funds.</>,
    actions: [
      { href: 'https://perawallet.app', label: 'Get Pera', external: true },
      { href: 'https://lute.app', label: 'Open Lute', external: true },
    ],
  },
  {
    id: 'algo',
    title: 'Get your first ALGO',
    short: 'From another chain, an exchange or a friend',
    body: (
      <ul className="st-ways">
        <li>
          <b>From another chain.</b> Our <Link href="/fund">Fund</Link> page takes USDC, ETH, SOL or USDT from six networks and delivers ALGO to your address. SideShift, an outside service, does the swap; Qwoop adds no fee. With a new wallet, pick <b>ALGO</b>, not USDC: an address needs
          some ALGO before it can hold anything else.
        </li>
        <li>
          <b>From an exchange.</b> Buy ALGO where you already trade and withdraw it to your address, on the <b>Algorand</b> network. Your own wallet needs no memo.
        </li>
        <li>
          <b>From someone you know.</b> Send them your address.
        </li>
      </ul>
    ),
    watch: <>An account always keeps 0.1 ALGO, plus 0.1 for each token it holds. A first transfer under 0.1 ALGO fails, so send a few ALGO more than you plan to swap. Coins sent on the wrong network can be lost.</>,
    actions: [{ href: '/fund', label: 'Fund from another chain', brand: true }],
  },
  {
    id: 'check',
    title: 'Find the token, check its asset ID',
    short: 'Names can be copied, the ID cannot',
    body: (
      <>
        <p>
          Search the <Link href="/market">Market</Link> by name, ticker or asset ID. Anyone can give a token any name. The asset ID is a number that belongs to one token only.
        </p>
        <p>The token page shows how deep its pool is, who holds it, who made it, and whether anyone can freeze it or take it out of your wallet.</p>
      </>
    ),
    watch: (
      <>
        Copy the ID from the project&apos;s own site and compare. <b>Not the official</b> on a token page means a look-alike. Read <Link href="/risks">Risks</Link> once before your first trade.
      </>
    ),
    actions: [{ href: '/market', label: 'Open the Market', brand: true }],
  },
  {
    id: 'swap',
    title: 'Make your first swap',
    short: 'See every cost, sign once, done in ~2.8 s',
    body: (
      <>
        <p>Connect your wallet on the token page and type an amount. You see the estimated amount you will receive, the Qwoop fee ({FEE_PCT} or less), the price impact and your slippage limit before you press Buy. Sign it in your wallet and it is final in about 2.8 seconds.</p>
        <p>The first time you buy a token, 0.1 ALGO of yours is set aside for it. It stays aside even after you sell everything: remove the token in your wallet (opt out) to get it back.</p>
      </>
    ),
    watch: <>Your ALGO goes to the pool and the tokens come back in the same step: no Qwoop account holds them in between. A big order moves a small pool a lot, and any token can go to zero. Swap only what you can afford to lose.</>,
    actions: [{ href: '/market', label: 'Choose a token', brand: true }],
  },
]

const NEXT: { href: string; title: string; text: string }[] = [
  { href: '/vestige', title: 'Coming from Vestige', text: 'Your watchlist in one paste, the charts you used, and an API with the same paths.' },
  { href: '/coins', title: 'Tokens launched on Qwoop', text: 'One price for everyone in the opening Window, then a bonding curve, then a locked Tinyman pool.' },
  { href: '/docs', title: 'How Qwoop works', text: 'The contracts, the fees and the treasury, with the transactions to check them.' },
]

/**
 * /start: from no wallet to a first swap, for someone new to Algorand. Each step says what to do,
 * then what can go wrong; the numbers are the Terminal's fee (lib/market.ts) and Algorand's own rules.
 */
export default function StartPage() {
  return (
    <main className="wrap mp st">
      <PageHero
        art="start"
        kicker="New to Algorand · 4 steps"
        title="From no wallet to your first swap on Algorand"
        sub="You need a wallet, a little ALGO and one swap. Each step says what to do, what it costs and what can go wrong."
        figures={FIGURES}
      />
      <div className="mp-grid">
      <ol className="st-steps">
        {STEPS.map((s) => (
          <li key={s.id} id={s.id} className="st-step">
            <h2>{s.title}</h2>
            <div className="st-body">{s.body}</div>
            <p className="st-watch">
              <b>Watch for:</b> {s.watch}
            </p>
            <div className="st-act">
              {s.actions.map((a) =>
                a.external ? (
                  <a key={a.href} href={a.href} className={`btn btn-sm ${a.brand ? 'btn-brand' : 'btn-soft'}`} target="_blank" rel="noopener noreferrer">
                    {a.label} ↗
                  </a>
                ) : (
                  <Link key={a.href} href={a.href} className={`btn btn-sm ${a.brand ? 'btn-brand' : 'btn-soft'}`}>
                    {a.label}
                  </Link>
                ),
              )}
            </div>
          </li>
        ))}
      </ol>
      <aside className="mp-side">
        <nav className="panel mp-toc" aria-label="The four steps">
          <h2>In short</h2>
          <ol>
            {STEPS.map((s) => (
              <li key={s.id}>
                <a href={`#${s.id}`}>
                  <b>{s.title}</b>
                  <span>{s.short}</span>
                </a>
              </li>
            ))}
          </ol>
        </nav>
        <section className="panel" aria-labelledby="st-have">
          <h2 id="st-have">Already have a wallet and ALGO?</h2>
          <p className="fine">Go straight to the Market. Every Algorand token whose Tinyman v2 or Pact ALGO pool has traded since 5 December 2026 is there.</p>
          <Link href="/market" className="btn btn-soft wide">
            Open the Market
          </Link>
        </section>
      </aside>
      </div>
      <h2 className="st-next-h">Where to go next</h2>
      <ul className="mh-cards st-next">
        {NEXT.map((n) => (
          <li key={n.href} className="mh-card">
            <h3>
              <Link href={n.href}>{n.title}</Link>
            </h3>
            <p className="fine">{n.text}</p>
          </li>
        ))}
      </ul>
    </main>
  )
}
