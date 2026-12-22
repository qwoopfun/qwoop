import { REAL_ASSETS, type RealKind, type RealStatus } from '@qwoop/market'
import type { Metadata } from 'next'
import Link from 'next/link'
import { AssetLogo } from '@/components/AssetLogo'
import { PageHero } from '@/components/PageHero'
import type { AssetUsed } from '@/lib/api'
import { useLines } from '@/lib/controlUse'
import { fmtCompact, fmtUsd } from '@/lib/format'
import './real.css'

export const metadata: Metadata = {
  title: 'Real assets on Algorand: dollars, euros, gold and shares',
  description: 'Which real-world assets are on Algorand, who issues each, how much is on the chain, whether the issuer still redeems it, and who can freeze it or take it back. With sources.',
  alternates: { canonical: '/real-assets' },
}
export const revalidate = 60

const API = (process.env.NEXT_PUBLIC_QWOOP_API ?? '').replace(/\/$/, '')

/** What GET /v1/real-assets reads from the chain for one asset. */
interface Chain {
  name: string
  unitName: string
  decimals: number
  circulating: string | null
  now: { manager: boolean; freeze: boolean; clawback: boolean; defaultFrozen: boolean }
  historyRead: boolean
  lastChange: string | null
  pool: { price: string; reserveAlgo: string | null } | null
  used: AssetUsed | null
}

async function read<T>(path: string): Promise<T | null> {
  if (API === '') return null
  try {
    const r = await fetch(`${API}${path}`, { next: { revalidate: 60 }, signal: AbortSignal.timeout(6_000) })
    return r.ok ? ((await r.json()) as T) : null
  } catch {
    return null
  }
}

const GROUPS: { title: string; kinds: RealKind[] }[] = [
  { title: 'Dollars', kinds: ['dollar'] },
  { title: 'Euros', kinds: ['euro'] },
  { title: 'Gold and silver', kinds: ['gold', 'silver'] },
  { title: 'Shares', kinds: ['share'] },
]
const MARK: Record<RealKind, string> = { dollar: '$', euro: '€', gold: 'Au', silver: 'Ag', share: 'Sh' }
const STATUS: Record<RealStatus, string> = { active: 'Active', ending: 'Being phased out', ended: 'No longer redeemed' }
const UNIT: Partial<Record<RealKind, string>> = { gold: 'g', silver: 'g', share: 'shares' }
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

/** Who can do what to a wallet that holds it, in one sentence. */
function powers(n: Chain['now']): string {
  const can = [n.freeze && 'freeze a wallet', n.clawback && 'take tokens back'].filter(Boolean)
  if (can.length > 0) return `The issuer can ${can.join(' and ')}.`
  return n.manager ? 'Nobody can freeze a wallet or take tokens back. A manager address is still set, but it cannot add freeze or clawback again.' : 'Nobody can freeze a wallet, take tokens back or change its control addresses.'
}

/**
 * /real-assets: every real-world asset on Algorand whose id we could confirm (packages/market/src/real.ts
 * holds the list, its rule and the sources), next to what the chain says about it now. Rendered on the
 * server, read again every minute. Without the API the list and its sources still show.
 */
export default async function RealAssetsPage() {
  const [d, rate] = await Promise.all([read<{ assets: { assetId: string; chain: Chain | null }[] }>('/v1/real-assets'), read<{ algoUsd: number | null }>('/v1/market/algo-usd')])
  const chainOf = new Map((d?.assets ?? []).map((a) => [a.assetId, a.chain]))
  const usd = rate?.algoUsd ?? null
  const all = REAL_ASSETS.map((a) => ({ ...a, assetId: a.id.toString(), chain: chainOf.get(a.id.toString()) ?? null }))
  const dollars = all.filter((a) => a.kind === 'dollar' && a.status === 'active').reduce((s, a) => s + Number(a.chain?.circulating ?? 0), 0)
  const frozen = all.reduce((s, a) => s + (a.chain?.used?.complete ? a.chain.used.walletsFrozenNow : 0), 0)
  const checked = all.map((a) => a.checkedOn).sort()[0]!
  return (
    <main className="wrap mp ra">
      <PageHero
        art="real"
        kicker="Real assets · Algorand"
        live={d !== null}
        title="Dollars, euros, gold and shares on Algorand"
        sub="Who issues each one, how much of it is on the chain, whether you can still redeem it, and who can freeze it or take it back."
        figures={[
          { k: 'Digital dollars', v: dollars > 0 ? `$${fmtCompact(dollars)}` : '—', note: 'on Algorand, from active issuers' },
          { k: 'Assets listed', v: String(all.length), note: 'each ID confirmed by a source' },
          { k: 'Ending or ended', v: String(all.filter((a) => a.status !== 'active').length), note: 'the issuer is leaving or has left' },
          { k: 'Wallets frozen now', v: d !== null ? frozen.toLocaleString('en-US') : '—', note: 'by issuers, across these assets' },
        ]}
      />
      <div className="mp-grid">
        <div className="mp-main">
          {GROUPS.map((g) => (
            <section key={g.title} aria-labelledby={`ra-${g.kinds[0]}`}>
              <h2 id={`ra-${g.kinds[0]}`} className="mp-h">
                {g.title}
              </h2>
              <ul className="ra-list">
                {all
                  .filter((a) => g.kinds.includes(a.kind))
                  .map((a) => {
                    const c = a.chain
                    const name = c?.unitName || a.assetId
                    const price = c?.pool && usd !== null ? Number(c.pool.price) * usd : null
                    return (
                      <li key={a.assetId} id={`asset-${a.assetId}`} className="panel ra-item">
                        <div className="ra-top">
                          <AssetLogo assetId={a.assetId} mark={MARK[a.kind]} />
                          <div className="ra-id">
                            <h3>
                              {name} <span className="mut">by {a.issuer}</span>
                            </h3>
                            <p className="fine">
                              Asset <span className="tnum">{a.assetId}</span>
                            </p>
                          </div>
                          <span className={`tag ra-${a.status}`}>{STATUS[a.status]}</span>
                        </div>
                        {a.note && <p className={`ra-note ra-n-${a.status}`}>{a.note}</p>}
                        <dl className="ra-facts">
                          <div>
                            <dt>One token</dt>
                            <dd>{a.stands}</dd>
                          </div>
                          <div>
                            <dt>On Algorand</dt>
                            <dd className="tnum">{c?.circulating ? `${Number(c.circulating).toLocaleString('en-US', { maximumFractionDigits: 0 })}${UNIT[a.kind] ? ` ${UNIT[a.kind]}` : ''}` : 'Being read'}</dd>
                          </div>
                          <div>
                            <dt>Price in its ALGO pool</dt>
                            <dd className="tnum">{price !== null ? fmtUsd(price) : 'No pool here'}</dd>
                          </div>
                        </dl>
                        {c && (
                          <div className="ra-ctl">
                            <p>
                              <b>{powers(c.now)}</b> {useLines(c.used, { decimals: c.decimals, unit: name, defaultFrozen: c.now.defaultFrozen }).join(' ')}
                            </p>
                            {c.historyRead && <p className="fine">{c.lastChange ? `Control last changed on ${day(c.lastChange)}.` : 'Control has not changed since creation.'}</p>}
                          </div>
                        )}
                        <p className="mp-links">
                          {c?.pool && <Link href={`/m/${a.assetId}`}>Chart and trades</Link>}
                          <a href={a.factsUrl} target="_blank" rel="noopener noreferrer">
                            What {a.issuer} says ↗
                          </a>
                          {a.idSource.url !== a.factsUrl && (
                            <a href={a.idSource.url} target="_blank" rel="noopener noreferrer">
                              ID from: {a.idSource.label} ↗
                            </a>
                          )}
                        </p>
                      </li>
                    )
                  })}
              </ul>
            </section>
          ))}
        </div>
        <aside className="mp-side">
          <section className="panel" aria-labelledby="ra-copy">
            <h2 id="ra-copy">Check the number, not the name</h2>
            <p className="fine">Anyone can make an asset called USDC or Gold and paste a real company&apos;s web address in it. The asset ID is the only part nobody can copy. Check it against the issuer&apos;s site before you buy or accept one.</p>
          </section>
          <section className="panel" aria-labelledby="ra-rule">
            <h2 id="ra-rule">How an asset gets listed</h2>
            <ul className="mp-list">
              <li>
                <b>Its ID is stated</b> by the issuer, or by a source we name when the issuer does not publish it.
              </li>
              <li>
                <b>What backs it</b> is the issuer&apos;s word. We link to it; we do not audit it.
              </li>
              <li>
                <b>Supply, freezes and control</b> are read from the chain, not from the issuer. Supply is the total minus what the asset&apos;s reserve address holds.
              </li>
            </ul>
            <p className="fine">The issuers&apos; pages were last read on {day(checked)}. A listing is not an endorsement, and nothing here is investment advice.</p>
          </section>
          <section className="panel" aria-labelledby="ra-miss">
            <h2 id="ra-miss">Something missing?</h2>
            <p className="fine">Some real assets on Algorand are not here because we found no page that states their ID. If you issue one, publish the ID on your site and tell us.</p>
            <a href="https://github.com/qwoopfun/qwoop/issues" className="btn btn-soft wide" target="_blank" rel="noopener noreferrer">
              Tell us on GitHub ↗
            </a>
            <p className="mp-links">
              <Link href="/docs/api">This list as an API</Link>
            </p>
          </section>
        </aside>
      </div>
    </main>
  )
}
