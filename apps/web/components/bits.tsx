import Link from 'next/link'
import type { SignalView, TokenView } from '@/lib/view'
import { NETWORK } from '@/lib/api'
import { fmtBps } from '@/lib/format'
import { CompetitionBanner } from './CompetitionBanner'
import { GovPopup } from './GovPopup'
import { PauseBanner } from './PauseBanner'
import { RailNav } from './RailNav'
import { Name } from './Name'
import { WalletDot } from './WalletDot'

export { WalletDot }

export { TokenImage } from './TokenImage'

/** An account's whole history on chain: allo.info on mainnet, Lora elsewhere. */
export function walletHistoryUrl(address: string): string {
  return NETWORK === 'mainnet' ? `https://allo.info/account/${encodeURIComponent(address)}` : `https://lora.algokit.io/${NETWORK}/account/${encodeURIComponent(address)}`
}

/**
 * The creator's dot and name. With `history`, a link to the wallet's whole history on chain, to see
 * what else it launched and sold before (not inside another link: lists keep it plain).
 */
export function Creator({ address, history = false }: { address: string; history?: boolean }) {
  if (history) {
    return (
      <a className="creator creator-link" href={walletHistoryUrl(address)} target="_blank" rel="noopener noreferrer" title={`${address}: wallet history on ${NETWORK === 'mainnet' ? 'allo.info' : 'Lora'}`}>
        <WalletDot address={address} />
        <Name address={address} />
        <span className="creator-ext" aria-hidden="true">
          ↗
        </span>
      </a>
    )
  }
  return (
    <span className="creator" title={address}>
      <WalletDot address={address} />
      <Name address={address} />
    </span>
  )
}

export function Wordmark({ width = 96 }: { width?: number }) {
  return (
    <svg className="wordmark" viewBox="0 0 628 256" width={width} role="img" aria-label="qwoop">
      <g transform="translate(10 0)" fill="currentColor" fillRule="evenodd">
        <path d="M0 124a56.0 56.0 0 1 0 112.0 0a56.0 56.0 0 1 0 -112.0 0ZM26 124a30.0 30.0 0 1 1 60.0 0a30.0 30.0 0 1 1 -60.0 0Z" />
        <path d="M99 81A13 13 0 0 1 112 94V214A13 13 0 0 1 99 227A13 13 0 0 1 86 214V94A13 13 0 0 1 99 81Z" />
        <path d="M130 81L156 167L182 107L208 167L234 81" fill="none" stroke="currentColor" strokeWidth="26" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M248.6 124a56.0 56.0 0 1 0 112.0 0a56.0 56.0 0 1 0 -112.0 0ZM274.6 124a30.0 30.0 0 1 1 60.0 0a30.0 30.0 0 1 1 -60.0 0ZM369.6 124a56.0 56.0 0 1 0 112.0 0a56.0 56.0 0 1 0 -112.0 0ZM395.6 124a30.0 30.0 0 1 1 60.0 0a30.0 30.0 0 1 1 -60.0 0Z" />
        <g className="pupils">
          <circle cx="313.6" cy="115" r="15" />
          <circle cx="434.6" cy="115" r="15" />
        </g>
        <path d="M493.6 124a56.0 56.0 0 1 0 112.0 0a56.0 56.0 0 1 0 -112.0 0ZM519.6 124a30.0 30.0 0 1 1 60.0 0a30.0 30.0 0 1 1 -60.0 0Z" />
        <path d="M506.6 81A13 13 0 0 1 519.6 94V214A13 13 0 0 1 506.6 227A13 13 0 0 1 493.6 214V94A13 13 0 0 1 506.6 81Z" />
      </g>
    </svg>
  )
}

/** The two "oo" eyes of the wordmark, used as the small mark in the rail. */
function Eyes() {
  return (
    <svg viewBox="0 0 250 140" width="30" aria-hidden className="eyes">
      <g fill="currentColor" fillRule="evenodd">
        <path d="M3 70a56 56 0 1 0 112 0a56 56 0 1 0 -112 0ZM29 70a30 30 0 1 1 60 0a30 30 0 1 1 -60 0ZM124 70a56 56 0 1 0 112 0a56 56 0 1 0 -112 0ZM150 70a30 30 0 1 1 60 0a30 30 0 1 1 -60 0Z" />
      </g>
      <g className="pupils">
        <circle cx="68" cy="61" r="15" />
        <circle cx="189" cy="61" r="15" />
      </g>
    </svg>
  )
}

const ICONS = {
  launches: 'M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09ZM12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2ZM9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5',
  create: 'M12 8v8M8 12h8M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z',
  code: 'm16 18 6-6-6-6M8 6l-6 6 6 6',
  wallet: 'M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2.5M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4',
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1Z',
  coins: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM18.09 10.37A6 6 0 1 1 10.34 18M7 6h1v4M16.71 13.88l.7.71-2.82 2.82',
  trophy: 'M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22M18 2H6v7a6 6 0 0 0 12 0V2Z',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4 21a8 8 0 0 1 16 0',
  share: 'M18 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM8.6 13.5l6.8 4M15.4 6.5l-6.8 4',
  stats: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  flame: 'M12 22c4 0 7-3 7-7 0-3-2-6-4-8 0 2-1 4-3 4 0-3-1-6-4-9 0 4-3 6-3 10 0 2 0 3 1 4-1 0-2-1-2-2-1 1-1 2-1 3 0 3 3 5 9 5Z',
  market: 'M3 17l6-6 4 4 8-8M15 7h6v6',
  fund: 'M8 7a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2M3 12h11m-3.5-3.5L14 12l-3.5 3.5M17.5 12h.01',
  globe: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20ZM2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z',
  edit: 'M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5ZM15 5l4 4',
} as const

export function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={ICONS[name]} />
    </svg>
  )
}

/** Brand marks, filled (Simple Icons, CC0): the networks a token links to. */
const BRANDS = {
  x: 'M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z',
  telegram:
    'M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z',
  discord:
    'M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z',
} as const

export function BrandIcon({ name }: { name: keyof typeof BRANDS }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden>
      <path d={BRANDS[name]} />
    </svg>
  )
}

/** Left rail on desktop; on phones a top bar (brand, wallet) and a tab bar at the bottom (the Pons layout, in Qwoop colours). */
export function Shell({ children, wallet, canLaunch }: { children: React.ReactNode; wallet: React.ReactNode; canLaunch: boolean }) {
  return (
    <div className="shell">
      {/* the first stop for Tab on every page: past the rail, straight to the page's content */}
      <a href="#content" className="skip-link">
        Skip to content
      </a>
      <aside className="rail">
        <Link href="/" className="rail-mark" aria-label="Qwoop home">
          <Eyes />
        </Link>
        <Link href="/" className="rail-mobile-brand" aria-label="Qwoop home">
          <Wordmark width={86} />
        </Link>
        <RailNav canLaunch={canLaunch} />
        <div className="rail-foot">
          <a href="https://github.com/qwoopfun/qwoop" rel="noreferrer" title="Code on GitHub" aria-label="Code on GitHub" className="rail-code">
            <Icon name="code" />
          </a>
          {wallet}
        </div>
      </aside>
      <div className="page" id="content" tabIndex={-1}>
        <PauseBanner />
        <CompetitionBanner />
        <GovPopup />
        {/* at least a screen tall: while a page loads its data the footer waits below the fold instead of
            showing up top and being pushed down (9 Dec: most of the layout shift on /t, /coins, /stats, /market) */}
        <div className="page-body">{children}</div>
        <SiteFoot />
      </div>
    </div>
  )
}

/** The footer of every page: the rules, the risks, the code. */
function SiteFoot() {
  return (
    <footer className="site-foot">
      <nav aria-label="About Qwoop">
        <Link href="/about">About</Link>
        <Link href="/docs">Docs</Link>
        <Link href="/roadmap">Roadmap</Link>
        <Link href="/memes">Memes</Link>
        <Link href="/compete">Competition</Link>
        <Link href="/vote">Vote</Link>
        <Link href="/verify">Get verified</Link>
        <Link href="/stats">Stats</Link>
        <Link href="/burn">Burn</Link>
        <Link href="/risks">Risks</Link>
        <Link href="/terms">Terms</Link>
        <a href="https://github.com/qwoopfun/qwoop/blob/main/docs/RULES.md" rel="noreferrer">
          Rules
        </a>
        <a href="https://github.com/qwoopfun/qwoop/blob/main/SECURITY.md" rel="noreferrer">
          Security
        </a>
        <a href="https://github.com/qwoopfun/qwoop" rel="noreferrer">
          Code
        </a>
      </nav>
      <p className="fine">Immutable contracts on Algorand. Any token can go to zero. Nothing here is investment advice.</p>
    </footer>
  )
}

export function DemoNote() {
  return <p className="demo-note">Demo data, simulated on the real curve. Nothing here is on chain yet.</p>
}

/** Score badge: the number is a count of signals over their thresholds, never a verdict. */
export function ScoreBadge({ score, level }: { score: number; level: TokenView['safety']['level'] }) {
  return (
    <span className={`score score-${level}`} title="Safety score: 100 minus 10 per caution and 25 per warning" aria-label={`Safety score ${score} of 100, ${level}`}>
      {score}
    </span>
  )
}

export function Progress({ value }: { value: number }) {
  return (
    <span className="progress" role="progressbar" aria-label="Curve progress" aria-valuenow={value} aria-valuemin={0} aria-valuemax={100} aria-valuetext={`${Math.round(value)}% of the curve filled`}>
      <b style={{ width: `${value}%` }} />
    </span>
  )
}

const LABEL: Record<SignalView['code'], string> = {
  bundle: 'Bundled wallets',
  top10: 'Top 10 holders',
  creator: 'Creator holds',
  serialLauncher: "Creator's launches, 24h",
}
const WHY: Record<SignalView['code'], string> = {
  bundle: 'Share held by wallets first funded from the same address.',
  top10: 'Share of the supply in the 10 largest free balances.',
  creator: 'Free and locked tokens of the creator.',
  serialLauncher: 'Tokens this creator launched in the last 24 hours.',
}

export function SafetyCard({ safety, stage }: { safety: TokenView['safety']; stage: TokenView['stage'] }) {
  if (stage === 'window') {
    return (
      <section className="panel safety">
        <div className="panel-head">
          <h2>Safety score</h2>
          <span className="score score-wait">…</span>
        </div>
        <p className="fine">The score appears when the Window closes: until then nobody holds a single token, so there is nothing to measure yet.</p>
      </section>
    )
  }
  return (
    <section className="panel safety">
      <div className="panel-head">
        <h2>Safety score</h2>
        <ScoreBadge score={safety.score} level={safety.level} />
      </div>
      <ul>
        {safety.signals.map((s) => (
          <li key={s.code} title={WHY[s.code]}>
            <span>{LABEL[s.code]}</span>
            <span className="tnum">{s.code === 'serialLauncher' ? s.value : fmtBps(s.value)}</span>
            <span className={`lv lv-${s.level}`}>{s.level}</span>
          </li>
        ))}
      </ul>
      <p className="fine">
        Facts read from the chain, each with a threshold. A high score is not a promise: any token can go to zero.
        {safety.bundleWallets > 0 ? ` The bundle is ${safety.bundleWallets} wallets.` : ''}
        {safety.signals.some((s) => s.code === 'bundle') ? '' : ' Bundled wallets are not checked yet.'}
      </p>
    </section>
  )
}
