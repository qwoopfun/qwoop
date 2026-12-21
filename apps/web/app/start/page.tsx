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
  { k: 'Per token held', v: '0.1 ALGO', note: "Algorand's minimum balance, freed when you remove it" },
  { k: 'Wallets', v: 'Pera · Lute', note: 'you keep the keys' },
]

type Step = { id: string; title: string; body: React.ReactNode; watch: React.ReactNode; actions: { href: string; label: string; external?: boolean; brand?: boolean }[] }

const STEPS: Step[] = [
  {
    id: 'wallet',
    title: 'Get a wallet',
    body: (
      <>
        <p>
          Install <b>Pera Wallet</b> on your phone (iOS or Android), or use <b>Lute</b> in your browser. Create an account: the wallet shows you a recovery phrase of 24 or 25 words (new Pera accounts use 24). Write it on paper and keep it offline.
        </p>
        <p>Your address is 58 capital letters and digits. It is safe to share: that is where people send you ALGO.</p>
      </>
    ),
    watch: (
      <>
        Anyone who has those words owns the account. Qwoop never asks for them, and no one from Qwoop will message you first. A site or a “support” account that asks for your phrase is stealing.
      </>
    ),
    actions: [
      { href: 'https://perawallet.app', label: 'Get Pera Wallet', external: true },
      { href: 'https://lute.app', label: 'Open Lute', external: true },
    ],
  },
  {
    id: 'algo',
    title: 'Get your first ALGO',
    body: (
      <>
        <p>Three ways, whichever you have:</p>
        <ul className="st-ways">
          <li>
            <b>From another chain.</b> Send USDC, ETH, SOL or USDT from Base, Arbitrum, Ethereum, Polygon, Solana or Tron through <Link href="/fund">Fund</Link>. SideShift swaps it and pays your Algorand address. Qwoop adds no fee. On a new
            wallet, pick <b>ALGO</b>: an address needs ALGO before it can opt in to USDC or any other token.
          </li>
          <li>
            <b>From an exchange.</b> Buy ALGO where you already trade and withdraw it to your address. Pick <b>Algorand</b> as the network; your own wallet needs no memo.
          </li>
          <li>
            <b>From someone you know.</b> Send them your address.
          </li>
        </ul>
      </>
    ),
    watch: (
      <>
        Every Algorand account keeps 0.1 ALGO it cannot spend, plus 0.1 ALGO for each token it holds, so the first transfer to a new address must be at least 0.1 ALGO: a small test amount below that fails. Start with a few ALGO more than you plan to swap. A withdrawal on another network than Algorand can be lost.
      </>
    ),
    actions: [{ href: '/fund', label: 'Fund from another chain', brand: true }],
  },
  {
    id: 'check',
    title: 'Find the token, check its asset ID',
    body: (
      <>
        <p>
          Open the <Link href="/market">Market</Link> and search by name, ticker or asset ID. Every Algorand token has an ID, a number that no one else can take. Names are not like that: anyone can create a token with any name.
        </p>
        <p>Before you buy, look at the token page: its liquidity, its holders, who created it and whether anyone can freeze it, claw it back out of your wallet or change it.</p>
      </>
    ),
    watch: (
      <>
        Copy the asset ID from the project&apos;s own site or account and compare it with the token page. A token page that says <b>Not the official</b> is a look-alike. Read <Link href="/risks">Risks</Link> once before your first trade.
      </>
    ),
    actions: [{ href: '/market', label: 'Open the Market', brand: true }],
  },
  {
    id: 'swap',
    title: 'Make your first swap',
    body: (
      <>
        <p>
          On the token page, connect your wallet and type an amount. Before you press Buy, the Terminal shows what you receive, the {FEE_PCT} Qwoop fee, the price impact and your maximum slippage. Your wallet then shows the transaction: sign
          it, and it is final in about 2.8 seconds.
        </p>
        <p>Algorand asks every account to opt in to a token before it can hold it. On your first buy of a token, the opt-in goes in the same group you sign, and 0.1 ALGO of yours stays in the account as its deposit. Selling all of a token does not give it back: remove the token in your wallet (opt out) and the 0.1 ALGO is free again.</p>
      </>
    ),
    watch: (
      <>
        Your ALGO goes to the pool and the tokens come back in the one group you sign: no Qwoop account holds them in between. A small pool moves a lot on a big order (the price impact turns red from 5%), and small tokens can go to
        zero. Swap only what you can afford to lose.
      </>
    ),
    actions: [{ href: '/market', label: 'Choose a token', brand: true }],
  },
]

const NEXT: { href: string; title: string; text: string }[] = [
  { href: '/vestige', title: 'Coming from Vestige', text: 'Your watchlist in one paste, the charts you used, and an API with the same paths.' },
  { href: '/coins', title: 'Tokens launched on Qwoop', text: 'Fair launches on a bonding curve, then a locked Tinyman pool.' },
  { href: '/docs', title: 'How Qwoop works', text: 'The contracts, the fees and the treasury, with the transactions to check them.' },
]

/**
 * /start: from no wallet to a first swap, for someone new to Algorand. Each step says what to do,
 * then what can go wrong; the numbers are the Terminal's fee (lib/market.ts) and Algorand's own rules.
 */
export default function StartPage() {
  return (
    <main className="wrap narrow st">
      <PageHero
        art="start"
        kicker="New to Algorand · 4 steps"
        title="From no wallet to your first swap on Algorand"
        sub="A wallet you hold the keys to, some ALGO and one swap on the Qwoop Terminal. Each step says what it costs and what to watch for."
        figures={FIGURES}
      />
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
      <h2 className="st-next-h">Next</h2>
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
