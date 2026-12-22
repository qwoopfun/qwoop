import type { Metadata } from 'next'
import Link from 'next/link'
import { AssetLogo } from '@/components/AssetLogo'
import { Icon } from '@/components/Icon'
import { fmtInt, fmtTokens, shortAddress } from '@/lib/format'
import { countStates, filterVaults, leftPct, leftTokens, ownerQuery, SNAPSHOT, sortVaults, unlockingWithin, type Vault, vaultAsset, type VaultState, vaultState, VAULTS } from '@/lib/vestigeVaults'
import './vaults.css'

const DESCRIPTION =
  'Every token vault created with Vestige, read from Algorand: what is left in each, who can claim it, when it next releases, and which ones are permanently burned. Search by token, owner or vault.'

type SearchParams = Promise<Record<string, string | string[] | undefined>>

/** A shared search link says what it shows: the token's vaults, or an owner's. */
export async function generateMetadata({ searchParams }: { searchParams: SearchParams }): Promise<Metadata> {
  const q = one((await searchParams).q).trim().slice(0, 64)
  const base: Metadata = { description: DESCRIPTION, alternates: { canonical: '/vestige/vaults' } }
  const owner = ownerQuery(q)
  if (owner) return { ...base, title: `Vestige vaults owned by ${shortAddress(owner)}` }
  if (/^\d+$/.test(q)) {
    const a = vaultAsset(q)
    if (a && VAULTS.some((v) => v.assetId === q)) return { ...base, title: `Vestige vaults for ${a.unit || a.name || `#${q}`}` }
  }
  return { ...base, title: 'Token vaults made on Vestige' }
}

const PER_PAGE = 50
const STATES: { id: VaultState | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'locked', label: 'Locked' },
  { id: 'claimable', label: 'Claimable' },
  { id: 'burned', label: 'Burned' },
  { id: 'empty', label: 'Empty' },
]
const EXPLORER = 'https://explorer.perawallet.app'
const KIND: Record<Vault['kind'], string> = { single: 'one release', interval: 'equal steps', halving: 'halving steps' }

const day = (s: number) => new Date(s * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
/** The tokens the API has a logo for; none when it does not answer: the rows then show a letter. */
async function withLogo(): Promise<ReadonlySet<string>> {
  const api = (process.env.NEXT_PUBLIC_QWOOP_API ?? '').replace(/\/$/, '')
  if (api === '') return new Set()
  try {
    const r = await fetch(`${api}/v1/market/logos`, { next: { revalidate: 3_600 }, signal: AbortSignal.timeout(3_000) })
    return new Set(r.ok ? ((await r.json()) as { assetIds: string[] }).assetIds : [])
  } catch {
    return new Set()
  }
}
/** The letter shown for a token without a logo. */
const mark = (name: string | undefined) => /[\p{L}\p{N}]/u.exec(name ?? '')?.[0].toUpperCase() ?? '?'
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? ''

function Status({ v, now }: { v: Vault; now: number }) {
  const s = vaultState(v, now)
  if (s === 'burned') return <span className="vv-st vv-burned">Permanently burned</span>
  if (s === 'empty') return <span className="vv-st vv-empty">Empty</span>
  if (s === 'claimable') return <span className="vv-st vv-claim">Claimable{v.nextRelease ? ` since ${day(v.nextRelease)}` : ''}</span>
  // a vault that releases in steps is not locked until then: only its next step is
  return <span className="vv-st vv-locked">{v.kind === 'single' ? 'Locked until' : 'Next release'} {day(v.nextRelease!)}</span>
}

function href(q: string, state: string, page: number) {
  const p = new URLSearchParams()
  if (q) p.set('q', q)
  if (state !== 'all') p.set('state', state)
  if (page > 1) p.set('page', String(page))
  const s = p.toString()
  return `/vestige/vaults${s ? `?${s}` : ''}`
}

/**
 * Vestige closes on 31 December 2026; its vaults are applications on Algorand and stay. Read from a
 * snapshot of the chain (the round is on the page), never from Vestige. Read-only: no transaction here.
 * A neutral page: no Vestige logo or styling.
 */
export default async function VaultsPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams
  const q = one(sp.q).trim().slice(0, 64)
  const stateParam = one(sp.state)
  const state = STATES.some((s) => s.id === stateParam) ? (stateParam as VaultState | 'all') : 'all'
  const now = Math.floor(Date.now() / 1000)

  const all = countStates(VAULTS, now)
  const soon = unlockingWithin(VAULTS, now, 30)
  // the pills count what the search found, the tiles above count every vault
  const matching = q ? filterVaults(VAULTS, { q }, now) : VAULTS
  const inSearch = countStates(matching, now)
  const owner = ownerQuery(q)
  const found = sortVaults(filterVaults(VAULTS, { q, state }, now), now)
  const pages = Math.max(1, Math.ceil(found.length / PER_PAGE))
  const page = Math.min(pages, Math.max(1, Number.parseInt(one(sp.page), 10) || 1))
  const shown = found.slice((page - 1) * PER_PAGE, page * PER_PAGE)
  const logos = await withLogo()

  return (
    <main className="wrap vv">
      <Link href="/vestige" className="back">
        ‹ Coming from Vestige
      </Link>
      <header className="pv-head vv-head">
        <p className="vv-kicker">Made on Vestige, still on Algorand</p>
        <h1 className="h-ico">
          <Icon name="lock" size={22} />
          Token vaults
        </h1>
        <p className="pv-sub">
          Vestige closes on 31 December 2026. The vaults made with it are applications on Algorand, and they stay: the tokens in them are still locked, still burned, or still waiting for their owner. Here is every one of them, read from
          the chain.
        </p>
      </header>

      <dl className="pv-tiles" aria-label="All vaults">
        <div className="pv-tile">
          <dt>Vaults</dt>
          <dd>{fmtInt(VAULTS.length)}</dd>
          <dd className="pv-note">{fmtInt(VAULTS.length - all.empty)} still hold tokens</dd>
        </div>
        <div className="pv-tile">
          <dt>Locked</dt>
          <dd>{fmtInt(all.locked)}</dd>
          <dd className="pv-note">{fmtInt(soon)} release in the next 30 days</dd>
        </div>
        <div className="pv-tile">
          <dt>Claimable now</dt>
          <dd>{fmtInt(all.claimable)}</dd>
          <dd className="pv-note">past their release, not yet claimed</dd>
        </div>
        <div className="pv-tile">
          <dt>Permanently burned</dt>
          <dd>{fmtInt(all.burned)}</dd>
          <dd className="pv-note">nobody can take these out</dd>
        </div>
      </dl>

      <form className="vv-search" action="/vestige/vaults" method="get" role="search">
        <label className="vv-q">
          <Icon name="search" size={16} />
          <span className="sr-only">Token, owner address or vault ID</span>
          <input name="q" defaultValue={q} placeholder="Token name, asset ID, owner address or vault ID" autoComplete="off" spellCheck={false} maxLength={64} />
        </label>
        {state !== 'all' && <input type="hidden" name="state" value={state} />}
        <button type="submit" className="btn">
          Search
        </button>
      </form>

      <nav className="vv-states" aria-label="Filter by state">
        {STATES.map((s) => (
          <Link key={s.id} href={href(q, s.id, 1)} className={s.id === state ? 'on' : undefined} aria-current={s.id === state ? 'page' : undefined}>
            {s.label}
            <span className="vv-n">{s.id === 'all' ? fmtInt(matching.length) : fmtInt(inSearch[s.id])}</span>
          </Link>
        ))}
      </nav>

      {owner && (
        <section className="panel vv-owner" aria-label="Owner">
          <p className="fine">Owner</p>
          <p className="vv-addr">{owner}</p>
          <p className="fine">
            {fmtInt(matching.length)} {matching.length === 1 ? 'vault' : 'vaults'} with this owner ·{' '}
            <a href={`${EXPLORER}/address/${owner}/`} target="_blank" rel="noopener noreferrer">
              the account on Pera Explorer ↗
            </a>
          </p>
        </section>
      )}

      <section className="panel vv-list" aria-label="Vaults">
        <div className="panel-head">
          <h2>
            {fmtInt(found.length)} {found.length === 1 ? 'vault' : 'vaults'}
            {q && <span className="vv-for"> for “{q}”</span>}
          </h2>
          {q && (
            <Link href={href('', state, 1)} className="vv-clear">
              Clear search
            </Link>
          )}
        </div>

        {found.length === 0 ? (
          <p className="empty none" data-glyph="list">
            No vault matches. Try an asset ID, a full owner address, or part of a token&apos;s name.
          </p>
        ) : (
          <div className="vv-table" role="table" aria-label="Vaults, locked ones first, soonest release first">
            <div className="vv-row vv-th" role="row">
              <span role="columnheader">Token</span>
              <span role="columnheader" className="r">
                Left in it
              </span>
              <span role="columnheader">State</span>
              <span role="columnheader">Owner</span>
              <span role="columnheader" className="r">
                Vault
              </span>
            </div>
            {shown.map((v) => {
              const a = vaultAsset(v.assetId)
              const pct = leftPct(v)
              const sub = [pct !== null && v.left > 0n && v.left < v.initial ? `${pct}% of what it was given` : null, v.kind !== 'single' && !v.burn && v.left > 0n ? KIND[v.kind] : null].filter(Boolean).join(' · ')
              return (
                <div key={v.appId} className="vv-row" role="row">
                  <span role="cell" className="vv-tok">
                    <AssetLogo assetId={logos.has(v.assetId) ? v.assetId : null} mark={mark(a?.unit || a?.name)} size={28} />
                    <div>
                      <Link href={`/asset/${v.assetId}`} title="Open on the Qwoop Market">
                        {a ? a.unit || a.name || `#${v.assetId}` : `#${v.assetId}`}
                      </Link>
                      <small>{a ? `${a.name || 'no name'} · ${v.assetId}` : `asset ${v.assetId}, deleted`}</small>
                    </div>
                  </span>
                  <span role="cell" className="r tnum">
                    {v.left === 0n ? '0' : fmtTokens(leftTokens(v))}
                    {sub && <small>{sub}</small>}
                  </span>
                  <span role="cell">
                    <Status v={v} now={now} />
                    <a className="vv-mob" href={`${EXPLORER}/application/${v.appId}/`} target="_blank" rel="noopener noreferrer" title="The vault on Pera Explorer">
                      vault {v.appId} ↗
                    </a>
                  </span>
                  <span role="cell" className="vv-own">
                    {v.owner ? (
                      <Link href={href(v.owner, 'all', 1)} title={v.owner}>
                        {shortAddress(v.owner)}
                      </Link>
                    ) : (
                      <span className="vv-none">no one</span>
                    )}
                  </span>
                  <span role="cell" className="r">
                    <a href={`${EXPLORER}/application/${v.appId}/`} target="_blank" rel="noopener noreferrer" title="The vault on Pera Explorer">
                      {v.appId} ↗
                    </a>
                  </span>
                </div>
              )
            })}
          </div>
        )}

        {pages > 1 && (
          <nav className="vv-pages" aria-label="Pages">
            {page > 1 ? <Link href={href(q, state, page - 1)}>‹ Previous</Link> : <span />}
            <span className="fine">
              Page {page} of {pages}
            </span>
            {page < pages ? <Link href={href(q, state, page + 1)}>Next ›</Link> : <span />}
          </nav>
        )}
      </section>

      <section className="vv-notes">
        <h2>How to read this</h2>
        <ul className="fine">
          <li>
            <b>Left in it</b> is what the vault was given minus what its owner has claimed. <b>Claimable</b> means the next release time has passed: for a vault that releases in steps, at least one step is
            free, not necessarily all that is left. Only the owner can claim, by calling the vault itself.
          </li>
          <li>
            Claiming never needed Vestige&apos;s website: the vault is an application on Algorand, and it keeps answering its owner after 31 December. This page shows vaults; it cannot claim for you.
          </li>
          <li>
            A <b>burn</b> vault has no owner (the zero address): the contract never releases its tokens, to anyone.
          </li>
          <li>
            Read from round {fmtInt(SNAPSHOT.round)} on ({new Date(SNAPSHOT.readAt).toUTCString()}), with the decoder of Qwoop&apos;s open-source risk scanner. A claim made since then shows on the explorer link of each vault. This page sends no
            transactions.
          </li>
          <li>Every token links to its chart on the Qwoop Market, where you can trade it from your own wallet.</li>
        </ul>
      </section>
    </main>
  )
}
