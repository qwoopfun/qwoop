import Link from 'next/link'
import type { ReactNode } from 'react'
import { fmtBps } from '@/lib/format'
import { type StatsResponse, algoOf, changeWords, fmtInt, fmtMicro, fmtQwoop } from '@/lib/stats'

interface WidgetProps {
  readonly label: string
  /** The number; null shows `none` instead (a missing number says why, never "0" or "-"). */
  readonly value: string | null
  readonly none: string
  readonly sub?: ReactNode
  readonly change: ReturnType<typeof changeWords>
  readonly link: { href: string; text: string } | { onClick: () => void; text: string }
}

function Widget({ label, value, none, sub, change, link }: WidgetProps) {
  return (
    <article className="st-w">
      <h3>{label}</h3>
      {value !== null ? <p className="st-w-v tnum">{value}</p> : <p className="st-w-none">{none}</p>}
      {sub && <p className="fine">{sub}</p>}
      {change && <p className={`st-w-c ${change.tone}`}>{change.text}</p>}
      {'href' in link ? (
        <Link href={link.href} className="st-w-link">
          {link.text} <span aria-hidden="true">→</span>
        </Link>
      ) : (
        <button type="button" className="st-w-link" onClick={link.onClick}>
          {link.text} <span aria-hidden="true">→</span>
        </button>
      )}
    </article>
  )
}

/**
 * The period's numbers, each with its comparison in words and a way to the list behind it. Counts
 * are whole numbers; only ALGO and percentages carry decimals.
 */
export function StatsWidgets({ data, onTrades }: { readonly data: StatsResponse; readonly onTrades: () => void }) {
  const c = data.totals.current
  const p = data.totals.compare
  const label = data.compare?.label ?? null
  const running = new Date(data.period.until).getTime() < new Date(data.period.to).getTime()
  const yet = running ? ' yet' : ''
  const where = `in ${data.period.label}`
  const algo = (m: string) => (BigInt(m) > 0n ? fmtMicro(m) : null)
  const count = (n: number) => (n > 0 ? fmtInt(n) : null)
  const vs = (cur: number, prev: number | undefined) => changeWords(cur, prev ?? null, label)

  return (
    <section className="st-widgets" aria-label="The period's numbers">
      <Widget
        label="Volume"
        value={algo(c.volume)}
        none={`No trades${yet} ${where}`}
        sub={`Curve ${fmtMicro(c.volumeCurve)} · Pool ${fmtMicro(c.volumePool)} · Windows ${fmtMicro(c.volumeWindow)}`}
        change={vs(algoOf(c.volume), p ? algoOf(p.volume) : undefined)}
        link={{ href: '/coins?sort=top', text: 'Top coins' }}
      />
      <Widget
        label="Trades"
        value={count(c.trades)}
        none={`No trades${yet} ${where}`}
        sub={
          c.traders > 0
            ? `by ${fmtInt(c.traders)} ${c.traders === 1 ? 'wallet' : 'wallets'} (buys, sells and Window deposits)` +
              ((c.falconTraders ?? 0) > 0 ? ` · ${fmtInt(c.falconTraders ?? 0)} with Falcon-1024 accounts` : '')
            : undefined
        }
        change={vs(c.trades, p?.trades)}
        link={{ onClick: onTrades, text: 'Largest trades of the period' }}
      />
      <Widget label="Launches" value={count(c.launches)} none={`No launches${yet} ${where}`} change={vs(c.launches, p?.launches)} link={{ href: '/coins?sort=new', text: 'New coins' }} />
      <Widget
        label="Graduations"
        value={count(c.graduations)}
        none={`No graduations${yet} ${where}`}
        sub={c.graduatedOfLaunchedBps !== null ? `${fmtBps(c.graduatedOfLaunchedBps)} of this period's launches have graduated so far` : 'No launches in this period, so no graduation rate'}
        change={vs(c.graduations, p?.graduations)}
        link={{ href: '/coins?sort=graduated', text: 'Graduated coins' }}
      />
      {c.bondedOfLaunchedBps !== undefined && (
        <Widget
          label="Bond rate"
          value={c.bondedOfLaunchedBps !== null ? fmtBps(c.bondedOfLaunchedBps) : null}
          none={`No launches${yet} ${where}, so no bond rate`}
          sub={
            c.bondedOfLaunchedBps !== null
              ? `${fmtInt(c.bonded ?? 0)} of ${fmtInt(c.launches)} launches filled their curve so far. On average they got to ${fmtBps(c.peakProgressAvgBps ?? 0)} of it at their highest; ${fmtInt(c.reachedHalf ?? 0)} reached half.`
              : undefined
          }
          // a rate's change in percent of itself reads wrong (2% to 4% is not "+100%"): the comparison says it in points
          change={p && p.bondedOfLaunchedBps != null && c.bondedOfLaunchedBps !== null && label ? { text: `${fmtBps(p.bondedOfLaunchedBps)} in ${label}`, tone: 'mut' } : null}
          link={{ href: '/coins?sort=graduating', text: 'Coins closest to bonding' }}
        />
      )}
      <Widget
        label="Window deposits"
        value={algo(c.windowDeposits)}
        none={`No Window deposits${yet} ${where}`}
        sub={c.windowDepositors > 0 ? `from ${fmtInt(c.windowDepositors)} ${c.windowDepositors === 1 ? 'wallet' : 'wallets'}; a Window's depositors all pay the same price` : undefined}
        change={vs(algoOf(c.windowDeposits), p ? algoOf(p.windowDeposits) : undefined)}
        link={{ href: '/coins?sort=window', text: 'Open Windows' }}
      />
      <Widget
        label="Fees to creators"
        value={algo(c.feesToCreators)}
        none={`No creator fees${yet} ${where}`}
        sub="The creator's share of every trade, plus their share of the locked pool's fees"
        change={vs(algoOf(c.feesToCreators), p ? algoOf(p.feesToCreators) : undefined)}
        link={{ href: '/coins?sort=top', text: 'Coins by volume' }}
      />
      <Widget
        label="Platform fees and buyback"
        value={algo(c.feesToPlatform)}
        none={`No platform fees${yet} ${where}`}
        sub={
          c.buybackPokes > 0
            ? `${fmtMicro(c.sweptToBuyback)} swept to the buyback; ${fmtInt(c.buybackPokes)} ${c.buybackPokes === 1 ? 'run' : 'runs'} spent ${fmtMicro(c.buybackSpent)} and burned ${fmtQwoop(c.qwoopBurned)}`
            : `${BigInt(c.sweptToBuyback) > 0n ? `${fmtMicro(c.sweptToBuyback)} swept to the buyback. ` : ''}No buyback runs${yet} ${where}`
        }
        change={vs(algoOf(c.feesToPlatform), p ? algoOf(p.feesToPlatform) : undefined)}
        link={{ href: '#verify', text: 'Check the buyback app' }}
      />
      <Widget
        label="Cashback paid"
        value={algo(c.cashbackPaid)}
        none={`No cashback claimed${yet} ${where}`}
        sub={`${c.cashbackClaims > 0 ? `${fmtInt(c.cashbackClaims)} ${c.cashbackClaims === 1 ? 'claim' : 'claims'}. ` : ''}${BigInt(c.cashbackPosted) > 0n ? `${fmtMicro(c.cashbackPosted)} posted for the weeks that end in this period` : `No cashback posted for weeks that end in this period${yet}`}`}
        change={vs(algoOf(c.cashbackPaid), p ? algoOf(p.cashbackPaid) : undefined)}
        link={{ href: '/me', text: 'Your cashback' }}
      />
    </section>
  )
}
