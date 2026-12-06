import Link from 'next/link'
import type { SignalView, TokenView } from '@/lib/view'
import { fmtBps, walletPicture } from '@/lib/format'
import { PauseBanner } from './PauseBanner'
import { RailNav } from './RailNav'
import { Name } from './Name'

export { TokenImage } from './TokenImage'

/** A wallet's picture: the animal and colour of its readable name, so the two always match. */
export function WalletDot({ address }: { address: string }) {
  const p = walletPicture(address)
  return <span className="wdot" style={{ backgroundColor: p.color, backgroundImage: `url(${p.src})` }} aria-hidden />
}

export function Creator({ address }: { address: string }) {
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
  market: 'M3 17l6-6 4 4 8-8M15 7h6v6',
} as const

export function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={ICONS[name]} />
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
        {children}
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
        <Link href="/roadmap">Roadmap</Link>
        <Link href="/stats">Stats</Link>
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
