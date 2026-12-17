'use client'

import Link from 'next/link'
import { useId, useState } from 'react'
import { API, ApiError, type MarketToken, NETWORK, api } from '@/lib/api'
import { sized } from '@/lib/image'
import { tokenLabel, tokenWarnings } from '@/lib/market'
import { ALGOD } from '@/lib/nodes'
import { type MarketWatchAdd, social } from '@/lib/social'
import { useSession } from '@/lib/useSession'
import { IMPORT_MAX, looksLikeAddress, parseAssetIds } from '@/lib/vestige'
import { useWallet, useWalletPreload } from '@/lib/wallet'
import { Label } from './NotOfficial'
import { openWallet } from './Wallet'

/** The Market reads at most this many IDs a request. */
const CHUNK = 200
/** A wallet's holdings are read up to this many assets (five Market requests at most). */
const WALLET_MAX = 1_000

type Preview = { found: MarketToken[]; missing: string[]; bad: string[]; over: number; source: 'paste' | 'wallet' }

/** The tokens of `ids` the Market has a pool for, in the order asked, and the IDs it does not know. */
async function lookUp(ids: readonly string[]): Promise<{ found: MarketToken[]; missing: string[] }> {
  const byId = new Map<string, MarketToken>()
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK)
    const r = await api.marketTokens(new URLSearchParams({ ids: part.join(','), minLiquidity: '0', limit: String(CHUNK), sort: 'liquidity' }).toString())
    for (const t of r.tokens) if (!byId.has(t.assetId)) byId.set(t.assetId, t)
  }
  return { found: ids.flatMap((id) => byId.get(id) ?? []), missing: ids.filter((id) => !byId.has(id)) }
}

/** The asset IDs a wallet holds a balance of, read from a public node (not the Qwoop API). */
async function heldIds(address: string): Promise<string[]> {
  const node = ALGOD[NETWORK]
  if (node === undefined) throw new Error('Reading a wallet does not work on this network.')
  const r = await fetch(`${node}/v2/accounts/${address}?format=json`, { cache: 'no-store' })
  if (r.status === 400 || r.status === 404) throw new Error('The node did not accept that address. Check it and try again.')
  if (!r.ok) throw new Error('The node could not read this wallet right now. Paste the asset IDs instead.')
  const body = (await r.json()) as { assets?: { 'asset-id': number; amount: number }[] }
  return (body.assets ?? [])
    .filter((a) => a.amount > 0)
    .map((a) => String(a['asset-id']))
    .slice(0, WALLET_MAX)
}

function Avatar({ t }: { t: MarketToken }) {
  const [broken, setBroken] = useState(false)
  if (t.logo && !broken)
    // eslint-disable-next-line @next/next/no-img-element -- a WebP the API already sized
    return <img className="mk-ava mk-logo" src={sized(`${API}${t.logo}`, 28)} alt="" width={28} height={28} loading="lazy" decoding="async" onError={() => setBroken(true)} />
  const hue = Number(BigInt(t.assetId) % 360n)
  return (
    <span className="mk-ava" style={{ width: 28, height: 28, background: `hsl(${hue} 70% 42%)`, fontSize: 12 }} aria-hidden>
      {tokenLabel(t).replace(/^#/, '').charAt(0).toUpperCase() || '?'}
    </span>
  )
}

/** The short facts next to a token in the preview: the same words as on the Market. */
function Facts({ t }: { t: MarketToken }) {
  if (t.qwoop) return <span className="badge">Qwoop</span>
  const w = tokenWarnings(t.flags)
  return (
    <>
      {t.verified && <span className="mk-flag ok">✓ Verified</span>}
      {w.length === 0 ? <span className="mk-flag ok">No admin keys</span> : w.map((x) => <span key={x.code} className={`mk-flag ${x.code === 'manager' || x.code === 'unknown' ? 'caution' : 'warn'}`} title={x.long}>{x.short}</span>)}
    </>
  )
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * The watchlist import on /vestige: paste asset IDs or Vestige links (or read what a wallet holds),
 * see which tokens the Market has, then save them to the signed-in wallet's Market watchlist. Saving
 * needs the wallet sign-in (a signature, no transaction); nothing is saved before the reader presses Add.
 */
export function VestigeImport() {
  useWalletPreload()
  const { activeAddress } = useWallet()
  const session = useSession()
  const pasteId = useId()
  const walletId = useId()
  const [text, setText] = useState('')
  const [address, setAddress] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<MarketWatchAdd | null>(null)

  async function show(ids: string[], extra: Pick<Preview, 'bad' | 'over' | 'source'>) {
    setLoading(true)
    setError(null)
    setSaved(null)
    try {
      const { found, missing } = await lookUp(ids)
      setPreview({ found: found.slice(0, IMPORT_MAX), missing, ...extra, over: extra.over + Math.max(0, found.length - IMPORT_MAX) })
    } catch {
      setError("Can't reach the Qwoop API right now. Try again in a moment.")
    } finally {
      setLoading(false)
    }
  }

  function fromPaste(e: React.FormEvent) {
    e.preventDefault()
    const p = parseAssetIds(text)
    if (p.ids.length === 0) {
      setPreview(null)
      setError(p.bad.length > 0 ? 'None of that is an asset ID or a Vestige asset link. An asset ID is a number, like 31566704.' : 'Paste at least one asset ID or Vestige link.')
      return
    }
    void show(p.ids, { bad: p.bad, over: p.over, source: 'paste' })
  }

  async function fromWallet(e: React.FormEvent) {
    e.preventDefault()
    const a = address.trim()
    if (!looksLikeAddress(a)) {
      setError('That is not an Algorand address (58 capital letters and digits 2 to 7).')
      return
    }
    setLoading(true)
    setError(null)
    try {
      const ids = await heldIds(a)
      if (ids.length === 0) {
        setPreview(null)
        setError('This wallet holds no tokens right now.')
        setLoading(false)
        return
      }
      await show(ids, { bad: [], over: 0, source: 'wallet' })
    } catch (err) {
      setError((err as Error).message)
      setLoading(false)
    }
  }

  async function save() {
    if (preview === null || preview.found.length === 0) return
    setSaving(true)
    setError(null)
    try {
      setSaved(await social.marketWatchAdd(preview.found.map((t) => t.assetId)))
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? 'Your sign-in expired. Sign in again, then press Add.' : (err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const signedIn = session.address !== null
  const n = preview?.found.length ?? 0
  return (
    <section className="vi panel" aria-labelledby="vi-title">
      <h2 id="vi-title">Bring your watchlist</h2>
      <p className="vi-lead">Paste the asset IDs or Vestige links you follow, one per line or separated by commas. You see the tokens first; nothing is saved until you press Add.</p>

      <form onSubmit={fromPaste} className="vi-form">
        <label htmlFor={pasteId} className="sr-only">
          Asset IDs or Vestige links
        </label>
        <textarea
          id={pasteId}
          className="vi-text"
          rows={4}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={'31566704\nhttps://vestige.fi/asset/386192725'}
          spellCheck={false}
          autoComplete="off"
          maxLength={20_000}
        />
        <button type="submit" className="btn btn-brand" disabled={loading}>
          {loading ? 'Looking up…' : 'Preview'}
        </button>
      </form>

      {ALGOD[NETWORK] !== undefined && (
        <form onSubmit={(e) => void fromWallet(e)} className="vi-form vi-wallet">
          <label htmlFor={walletId}>Or start from the tokens a wallet holds</label>
          <div className="vj-row">
            <div className="mk-search vj-field">
              <input id={walletId} value={address} onChange={(e) => setAddress(e.target.value.trim())} placeholder="Algorand address" autoComplete="off" spellCheck={false} maxLength={58} />
            </div>
            <button type="submit" className="btn" disabled={loading}>
              Read wallet
            </button>
          </div>
          <p className="vi-fine">Read from a public Algorand node in your browser. Any address works; nothing is signed.</p>
        </form>
      )}

      {error && (
        <p className="vj-err" role="alert">
          {error}
        </p>
      )}

      {preview !== null && (
        <div className="vi-preview" aria-live="polite">
          <p className="vi-count">
            <b>{n === 0 ? 'None of these tokens is on the Market.' : `${plural(n, 'token')} on the Market.`}</b>
            {preview.missing.length > 0 && ` ${plural(preview.missing.length, 'ID')} with no Tinyman v2 or Pact pool${preview.source === 'wallet' ? ' (NFTs and tokens nobody trades)' : ''}.`}
            {preview.over > 0 && ` ${plural(preview.over, 'more')} left out: ${IMPORT_MAX} at a time.`}
          </p>
          {preview.bad.length > 0 && <p className="vi-fine">Not read: {preview.bad.join(', ')}</p>}
          {n > 0 && (
            <ul className="vi-list">
              {preview.found.map((t, i) => (
                <li key={t.assetId} style={{ animationDelay: `${Math.min(i, 12) * 30}ms` }}>
                  <Avatar t={t} />
                  <span className="vi-name">
                    <Link href={t.qwoop ? `/t/${t.assetId}` : `/m/${t.assetId}`}>
                      <Label s={t.name?.trim() || tokenLabel(t)} />
                    </Link>
                    <span className="vi-meta">
                      <span className="ticker">
                        <Label s={tokenLabel(t)} />
                      </span>
                      <span className="fine num">{t.assetId}</span>
                      <Facts t={t} />
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          )}

          {n > 0 &&
            saved === null &&
            (!activeAddress ? (
              <div className="vi-act">
                <button type="button" className="btn btn-brand" onClick={openWallet}>
                  Connect a wallet to save
                </button>
              </div>
            ) : !signedIn ? (
              <div className="vi-act">
                <button type="button" className="btn btn-brand" onClick={() => void session.signIn()} disabled={session.busy || !session.loaded}>
                  {session.busy ? 'Check your wallet…' : 'Sign in to save (no transaction)'}
                </button>
                {session.error && <p className="vi-fine">{session.error}</p>}
              </div>
            ) : (
              <div className="vi-act">
                <button type="button" className="btn btn-brand" onClick={() => void save()} disabled={saving}>
                  {saving ? 'Saving…' : `Add ${plural(n, 'token')} to my watchlist`}
                </button>
              </div>
            ))}

          {saved !== null && (
            <div className="vi-done" role="status">
              <p>
                <b>{saved.added.length > 0 ? `Saved ${plural(saved.added.length, 'token')}.` : 'Nothing new to save.'}</b>
                {saved.already.length > 0 && ` ${saved.already.length} already on your watchlist.`}
                {saved.full.length > 0 && ` ${plural(saved.full.length, 'token')} did not fit: a watchlist holds ${saved.max}.`}
                {` Your watchlist has ${plural(saved.total, 'token')}.`}
              </p>
              <Link className="btn btn-brand" href="/market?kind=watchlist">
                Open my watchlist <span aria-hidden>→</span>
              </Link>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
