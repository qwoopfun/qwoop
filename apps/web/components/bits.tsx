import Link from 'next/link'
import { CommandPalette, PaletteButton } from './CommandPalette'
import { WindowBadge } from './WindowBadge'
import type { SignalView, TokenView } from '@/lib/view'
import { NETWORK } from '@/lib/api'
import { fmtBps } from '@/lib/format'
import { CompetitionBanner } from './CompetitionBanner'
import { CornerNote } from './ControlNote'
import { Icon } from './Icon'
import { PauseBanner } from './PauseBanner'
import { PhoneBar, RailNav, TopSearch } from './RailNav'
import { TxToast } from './TxToast'
import { FeedIndicator } from './FeedIndicator'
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

export { Icon, type IconName } from './Icon'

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

/** One bar across the top on desktop; on phones a top bar (brand, wallet) and a tab bar at the bottom. */
export function Shell({ children, wallet, canLaunch }: { children: React.ReactNode; wallet: React.ReactNode; canLaunch: boolean }) {
  return (
    <div className="shell">
      {/* the first stop for Tab on every page: past the bar, straight to the page's content */}
      <a href="#content" className="skip-link">
        Skip to content
      </a>
      {/* one 48 px bar across the top on desktop (Neon, phase 2: no side rail); on phones the brand and the wallet,
          with the main entries in a tab bar at the bottom */}
      <header className="topbar">
        <Link href="/" className="tb-brand" aria-label="Qwoop home">
          <Wordmark width={84} />
        </Link>
        <RailNav canLaunch={canLaunch} />
        <TopSearch />
        <div className="tb-act">
          <FeedIndicator />
          <PaletteButton />
          <Link href="/about" className="tb-icon" title="How Qwoop works" aria-label="How Qwoop works">
            <Icon name="help" size={18} />
          </Link>
          <a href="https://github.com/qwoopfun/qwoop" rel="noreferrer" title="Code on GitHub" aria-label="Code on GitHub" className="tb-icon">
            <Icon name="code" size={18} />
          </a>
          {canLaunch && (
            <Link href="/launch" className="btn btn-sm tb-launch">
              Launch
            </Link>
          )}
          <PhoneBar />
          {wallet}
        </div>
      </header>
      <div className="page" id="content" tabIndex={-1}>
        <PauseBanner />
        <CompetitionBanner />
        <CornerNote />
        {/* at least a screen tall: while a page loads its data the footer waits below the fold instead of
            showing up top and being pushed down (9 Dec: most of the layout shift on /t, /coins, /stats, /market) */}
        <div className="page-body">{children}</div>
        <SiteFoot />
      </div>
      <TxToast />
      <CommandPalette />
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
        <Link href="/whitepaper">Whitepaper</Link>
        <Link href="/roadmap">Roadmap</Link>
        <Link href="/memes">Memes</Link>
        <Link href="/compete">Competition</Link>
        <Link href="/vote">Vote</Link>
        <Link href="/verify">Get verified</Link>
        <Link href="/real-assets">Real assets</Link>
        <Link href="/stats">Stats</Link>
        <Link href="/transparency">Transparency</Link>
        <Link href="/status">Status</Link>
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

/**
 * The badge's colour, from the score alone, one set of bands everywhere (Neon, 18 Dec: a 90 in amber read as danger):
 * 85 and up sky, 50 to 84 amber, under 50 red. Each signal keeps its own level in the breakdown.
 */
export function scoreTone(score: number): 'ok' | 'caution' | 'warning' {
  return score >= 85 ? 'ok' : score >= 50 ? 'caution' : 'warning'
}

/** Score badge: the number is a count of signals over their thresholds, never a verdict. */
export function ScoreBadge({ score, level }: { score: number; level: TokenView['safety']['level'] }) {
  const tone = scoreTone(score)
  return (
    <span className={`score score-${tone}`} data-level={level} title="Safety score: 100 minus 10 per caution and 25 per warning. Open the token for each signal." aria-label={`Safety score ${score} of 100`}>
      {score}
    </span>
  )
}

export const LEVEL_WORD = { ok: 'fine', caution: 'caution', warning: 'warning' } as const

/**
 * The token header's safety badge: the score and one pip per signal, coloured by that signal's level
 * (Neon, phase 2). The Safety panel lists the readings; this is the at-a-glance version.
 */
export function SafeBadge({ safety, stage }: { safety: TokenView['safety']; stage: TokenView['stage'] }) {
  if (stage === 'window') {
    return (
      <span className="hbadge hb-wait" title="The safety score appears when the Window closes: until then nobody holds a token.">
        SAFE <b>…</b>
      </span>
    )
  }
  const tone = scoreTone(safety.score)
  const readout = safety.signals.map((s) => `${LABEL[s.code]}: ${LEVEL_WORD[s.level]}`).join(' · ')
  return (
    <span className={`hbadge hb-safe hb-${tone}`} title={`Safety score ${safety.score}/100: 100 minus 10 per caution and 25 per warning. ${readout}`} aria-label={`Safety score ${safety.score} of 100. ${readout}`}>
      <span className="pips" aria-hidden>
        {safety.signals.map((s) => (
          <i key={s.code} data-level={s.level} />
        ))}
      </span>
      SAFE{' '}
      <b className="tnum">
        {safety.score}
        <small>/100</small>
      </b>
    </span>
  )
}

/** Where the launch stands: the Window with its seconds, the curve with its fill, or graduated. */
export function StageBadge({ stage, progress, secondsLeft }: { stage: TokenView['stage']; progress: number; secondsLeft: number }) {
  if (stage === 'window') {
    return <WindowBadge secondsLeft={secondsLeft} />
  }
  if (stage === 'graduated') {
    return (
      <span className="hbadge" title="The curve filled: the token trades on its Tinyman v2 pool, liquidity permanently locked.">
        <Icon name="graduated" size={14} />
        GRADUATED
      </span>
    )
  }
  return (
    <span className="hbadge hb-curve" title="How much of the bonding curve is filled; at 100% the token graduates to Tinyman." style={{ '--fill': `${Math.min(100, Math.max(0, progress))}%` } as React.CSSProperties}>
      <Icon name="curve" size={14} />
      CURVE <b className="tnum">{Math.round(progress)}%</b>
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

export const LABEL: Record<SignalView['code'], string> = {
  bundle: 'Bundled wallets',
  top10: 'Top 10 holders',
  creator: 'Creator holds',
  serialLauncher: "Creator's launches, 24h",
}
export const WHY: Record<SignalView['code'], string> = {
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

/**
 * One compact state for a feed that has no rows to show (Neon, 18 Dec): fixed-height skeleton lines while it loads,
 * a short line with a status dot when the API cannot be reached, so a panel never collapses into raw text and black.
 */
export function FeedState({ state, what, rows = 4, onRetry }: { state: 'loading' | 'failed'; what: string; rows?: number; onRetry?: () => void }) {
  if (state === 'loading') {
    return (
      <div className="feed-state is-loading" role="status" aria-label={`Loading ${what}`}>
        {Array.from({ length: rows }, (_, i) => (
          <span key={i} className="feed-skel" />
        ))}
      </div>
    )
  }
  return (
    <div className="feed-state is-failed" role="alert">
      <p>
        <span className="feed-dot" aria-hidden />
        {what[0]?.toUpperCase()}
        {what.slice(1)} delayed · reconnecting
      </p>
      {onRetry && (
        <button type="button" className="btn btn-sm btn-soft" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  )
}
