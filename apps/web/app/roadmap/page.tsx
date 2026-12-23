import type { Metadata } from 'next'
import Link from 'next/link'
import './roadmap.css'

export const metadata: Metadata = {
  title: 'Roadmap',
  description:
    'What is live on Qwoop, what we are building next and what comes later: agents (MCP), Telegram alerts and trading, creator profiles, the fee rebate, staking and more. No dates, no price promises.',
}

type Icon = 'window' | 'terminal' | 'burn' | 'gas' | 'referral' | 'code' | 'agent' | 'docs' | 'bell' | 'profile' | 'rebate' | 'glass' | 'bot' | 'x' | 'phone' | 'lock' | 'name' | 'factory' | 'bridge'
type Item = { icon: Icon; title: string; body: string }

const LIVE: Item[] = [
  { icon: 'window', title: 'Launchpad + the Window', body: 'A new token in one transaction. For the first ~28 seconds every buy is a deposit, filled at one price.' },
  { icon: 'terminal', title: 'Qwoop Terminal', body: 'Every Algorand token with a funded Tinyman v2 or Pact pool: charts, top holders, logos and safety checks.' },
  { icon: 'burn', title: 'Buyback and burn', body: "80% of the platform's fees buy $QWOOP and lock it permanently. Written into the contract." },
  { icon: 'gas', title: 'Gas on us', body: 'We cover the network fee on most trades, within daily caps.' },
  { icon: 'referral', title: 'Referrals', body: '20% / 3% / 2% of the Qwoop fee to the people who brought a trader, paid in the same transaction.' },
  { icon: 'code', title: 'Open and immutable', body: 'All the code is public. No update, no delete, no admin key over the funds.' },
]

const NEXT: Item[] = [
  { icon: 'agent', title: 'Qwoop for AI agents', body: 'An MCP server: launch and trade from Claude, ChatGPT or Cursor. You approve every transaction in your own wallet.' },
  { icon: 'docs', title: 'Docs', body: 'How launches, the Window, the fees and the API work, with a guide for agents and builders.' },
  { icon: 'bell', title: 'Alerts on Telegram', body: 'Follow wallets and creators. Get a ping when a Window opens, a call drops or a token graduates.' },
  { icon: 'profile', title: 'Creator profiles', body: "Every creator's track record: launches, graduations, fees earned and what they did at graduation." },
  { icon: 'rebate', title: 'The fee rebate', body: "Weekly cashback from the block rewards the curves' ALGO earns, when the network pays. A rebate, never yield." },
  { icon: 'glass', title: 'Transparency page', body: 'Burns, buybacks, the treasury and the rebates, live from the chain.' },
]

const LATER: Item[] = [
  { icon: 'bot', title: 'Trade on Telegram', body: 'Buy and sell from the chat, with daily caps and your key exportable any time.' },
  { icon: 'x', title: 'One-click buy from X', body: 'A browser extension: see a ticker or a qwoop.fun link on X, buy it in one click.' },
  { icon: 'phone', title: 'Qwoop on your phone', body: 'Install it from the browser, with push notifications for your tokens.' },
  { icon: 'lock', title: 'Stake $QWOOP', body: 'Lock $QWOOP for lower fees, featured spots and early access to new features.' },
  { icon: 'name', title: 'ticker.qwoop.algo', body: 'A name for every token, so wallets and explorers show who it belongs to.' },
  { icon: 'bridge', title: 'EVM assets on Qwoop', body: "Asked for in our Telegram: tokens from EVM chains on Qwoop, through Pera's multichain wallet. We are looking at how first; Algorand stays home." },
  { icon: 'factory', title: 'Factory v2', body: 'USDC pairs and fees after graduation, built only if the numbers ask for it. The current contracts keep running as written.' },
]

const PHASES = [
  { id: 'live', label: 'Live', lead: 'On qwoop.fun today.', items: LIVE },
  { id: 'next', label: 'Next', lead: 'What we are building now.', items: NEXT },
  { id: 'later', label: 'Later', lead: 'After that, in roughly this order.', items: LATER },
] as const

/** Small line drawings, one per item: plain SVG, no library, colours from the site's palette. */
function Art({ icon }: { icon: Icon }) {
  const s = { fill: 'none', stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const }
  const d: Record<Icon, React.ReactNode> = {
    window: (
      <>
        <rect x="8" y="12" width="32" height="24" rx="5" {...s} />
        <path d="M14 30h20M16 24h4M24 24h4M32 24h0" {...s} />
        <circle cx="38" cy="12" r="5" className="rm-a2" />
      </>
    ),
    terminal: (
      <>
        <rect x="7" y="10" width="34" height="28" rx="5" {...s} />
        <path d="M13 31l7-8 5 5 9-11" {...s} className="rm-a1" />
      </>
    ),
    burn: <path d="M24 40c-7 0-12-5-12-11 0-8 8-11 8-19 4 3 6 6 6 10 2-2 3-4 3-6 4 4 7 9 7 15 0 6-5 11-12 11z" {...s} className="rm-a3" />,
    gas: (
      <>
        <rect x="10" y="10" width="18" height="28" rx="3" {...s} />
        <path d="M14 18h10M28 20l6 4v10a3 3 0 006 0V18l-5-5" {...s} />
      </>
    ),
    referral: (
      <>
        <circle cx="16" cy="16" r="5" {...s} />
        <circle cx="34" cy="16" r="5" {...s} />
        <circle cx="25" cy="34" r="5" {...s} className="rm-a1" />
        <path d="M19 20l4 9M31 20l-4 9" {...s} />
      </>
    ),
    code: (
      <>
        <path d="M17 15l-9 9 9 9M31 15l9 9-9 9" {...s} />
        <path d="M27 11l-6 26" {...s} className="rm-a1" />
      </>
    ),
    agent: (
      <>
        <rect x="11" y="14" width="26" height="22" rx="7" {...s} />
        <circle cx="19" cy="25" r="2.5" className="rm-a1" />
        <circle cx="29" cy="25" r="2.5" className="rm-a1" />
        <path d="M24 14V8M21 8h6" {...s} />
      </>
    ),
    docs: (
      <>
        <path d="M14 8h14l8 8v24H14z" {...s} />
        <path d="M28 8v8h8M19 24h12M19 30h12" {...s} />
      </>
    ),
    bell: (
      <>
        <path d="M14 32h20l-3-5v-7a7 7 0 00-14 0v7z" {...s} />
        <path d="M21 36a3 3 0 006 0" {...s} />
        <circle cx="34" cy="14" r="4" className="rm-a3" />
      </>
    ),
    profile: (
      <>
        <circle cx="24" cy="18" r="6" {...s} />
        <path d="M12 38c2-7 7-10 12-10s10 3 12 10" {...s} />
        <path d="M33 10l2 2 4-4" {...s} className="rm-a1" />
      </>
    ),
    rebate: (
      <>
        <circle cx="24" cy="24" r="13" {...s} />
        <path d="M24 17v14M20 21h6a2.5 2.5 0 010 5h-4a2.5 2.5 0 000 5h6" {...s} className="rm-a1" />
      </>
    ),
    glass: (
      <>
        <circle cx="21" cy="21" r="10" {...s} />
        <path d="M29 29l9 9" {...s} />
        <path d="M17 24v-4M21 24v-7M25 24v-2" {...s} className="rm-a1" />
      </>
    ),
    bot: (
      <>
        <path d="M8 22l30-12-6 28-9-8-5 6v-8z" {...s} />
        <path d="M23 30l15-20" {...s} className="rm-a2" />
      </>
    ),
    x: (
      <>
        <path d="M12 12l24 24M36 12L12 36" {...s} />
        <circle cx="36" cy="36" r="5" className="rm-a1" />
      </>
    ),
    phone: (
      <>
        <rect x="15" y="7" width="18" height="34" rx="4" {...s} />
        <path d="M22 35h4" {...s} />
        <circle cx="32" cy="10" r="4" className="rm-a3" />
      </>
    ),
    lock: (
      <>
        <rect x="12" y="21" width="24" height="18" rx="4" {...s} />
        <path d="M17 21v-5a7 7 0 0114 0v5" {...s} />
        <circle cx="24" cy="30" r="2.5" className="rm-a1" />
      </>
    ),
    name: (
      <>
        <rect x="7" y="16" width="34" height="16" rx="8" {...s} />
        <path d="M14 24h12" {...s} className="rm-a1" />
        <circle cx="34" cy="24" r="2" className="rm-a2" />
      </>
    ),
    bridge: (
      <>
        <circle cx="11" cy="30" r="5" {...s} />
        <circle cx="37" cy="30" r="5" {...s} />
        <path d="M16 28c3-10 13-10 16 0" {...s} className="rm-a1" />
        <path d="M21 21l3-3 3 3" {...s} className="rm-a2" />
      </>
    ),
    factory: (
      <>
        <path d="M8 38V22l9 5v-5l9 5v-5l9 5V12h5v26z" {...s} />
        <path d="M14 33h4M23 33h4" {...s} className="rm-a1" />
      </>
    ),
  }
  return (
    <svg viewBox="0 0 48 48" width={48} height={48} aria-hidden="true">
      {d[icon]}
    </svg>
  )
}

/** The public roadmap: Live / Next / Later, no dates. */
export default function RoadmapPage() {
  return (
    <main className="rm">
      <section className="rm-hero">
        <p className="rm-kicker">Roadmap</p>
        <h1>
          What&apos;s live, <span>what&apos;s next.</span>
        </h1>
        <p className="rm-sub">We ship when it is tested, so there are no dates here. The order can change when traders and creators ask for something else.</p>
        <nav className="rm-jump" aria-label="Phases">
          {PHASES.map((p) => (
            <a key={p.id} href={`#${p.id}`}>
              {p.label}
            </a>
          ))}
        </nav>
      </section>

      {PHASES.map((p) => (
        <section key={p.id} id={p.id} className={`rm-phase rm-${p.id}`} aria-labelledby={`rm-${p.id}-h`}>
          <div className="rm-phase-head">
            <h2 id={`rm-${p.id}-h`}>
              <span className="rm-dot" aria-hidden />
              {p.label}
            </h2>
            <p>{p.lead}</p>
          </div>
          <ul className="rm-grid">
            {p.items.map((it) => (
              <li key={it.title} className="rm-item">
                <span className="rm-art">
                  <Art icon={it.icon} />
                </span>
                <h3>{it.title}</h3>
                <p>{it.body}</p>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <section className="rm-phase rm-explore" aria-labelledby="rm-explore-h">
        <h2 id="rm-explore-h">Exploring</h2>
        <p>Perps, once Algorand has a source we trust. Other chains, when the tools to bring the same contracts there are ready.</p>
      </section>

      <p className="rm-fine">
        Nothing on this page is a promise about any token&apos;s price, and nothing here is investment advice. Every new contract is tested the same way as the current ones before it ships. How things work today:{' '}
        <Link href="/about">About</Link> · <a href="https://github.com/qwoopfun/qwoop/blob/main/docs/RULES.md" rel="noopener">the rules in plain words</a>.
      </p>
    </main>
  )
}
