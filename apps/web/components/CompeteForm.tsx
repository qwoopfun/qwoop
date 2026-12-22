'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { type Category, type Entry, PRIZES, ROUND, competition, utc } from '@/lib/competition'
import { awardOf } from '@/lib/awards'
import { shortAddress } from '@/lib/format'
import { useSession } from '@/lib/useSession'
import { type MyLaunch, verify } from '@/lib/verify'
import { useWallet, useWalletPreload } from '@/lib/wallet'
import { Icon } from './Icon'
import { ConnectButton } from './Wallet'

type Field = 'project' | 'pitch' | 'demo' | 'xPost' | 'x' | 'telegram' | 'contact' | 'timezone'
const EMPTY: Record<Field, string> = { project: '', pitch: '', demo: '', xPost: '', x: '', telegram: '', contact: '', timezone: '' }

const STATUS: Record<Entry['status'], string> = { entered: 'Entered', finalist: 'Finalist', winner: 'Winner', out: 'Out' }

const statusOf = (e: Entry): Entry['status'] | null => (awardOf(e.assetId) !== undefined ? 'winner' : e.status === 'entered' && Date.now() >= ROUND.closesAt ? null : e.status)

/** The public list of entries in the open round: project, links and creator wallet (never the contact). */
export function CompetitionEntries({ refresh }: { refresh?: number }) {
  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    setFailed(false)
    competition
      .list()
      .then((r) => setEntries(r.entries))
      .catch(() => setFailed(true))
  }, [refresh])
  // a failed read is not an empty list: no empty-state glyph for it
  if (failed && entries === null) return <p className="empty">The entries could not be loaded. Try again in a minute.</p>
  if (entries === null) return <p className="empty">Loading the entries…</p>
  if (entries.length === 0) return <p className="empty none" data-glyph="list">No entries through the form yet. Be the first.</p>
  return (
    <ul className="comp-list">
      {entries.map((e) => (
        <li key={e.id} className="panel">
          <div className="comp-row">
            <b>{e.project}</b>
            <span className={`tag comp-${e.category}`}>{PRIZES[e.category].title}</span>
            {/* a paid prize (lib/awards.ts) says winner whatever the entry's own row says; "Entered" is news only while the round is open */}
            {statusOf(e) !== null && (
              <span className={`tag ${statusOf(e)}`}>
                {statusOf(e) === 'winner' && <Icon name="trophy" size={12} />}
                {STATUS[statusOf(e)!]}
              </span>
            )}
          </div>
          <p className="fine">
            <Link href={`/t/${e.assetId}`}>${e.ticker || e.assetId}</Link> · creator <Link href={`/u/${e.creator}`}>{shortAddress(e.creator)}</Link>
            {e.x ? (
              <>
                {' '}
                · <a href={`https://x.com/${e.x}`} rel="noreferrer">@{e.x}</a>
              </>
            ) : null}
            {e.telegram ? (
              <>
                {' '}
                · <a href={`https://t.me/${e.telegram}`} rel="noreferrer">t.me/{e.telegram}</a>
              </>
            ) : null}
          </p>
          <p>{e.pitch}</p>
          <p className="fine">
            {e.demo ? (
              <a href={e.demo} rel="noreferrer nofollow">
                Demo ↗
              </a>
            ) : null}
            {e.demo && e.xPost ? ' · ' : null}
            {e.xPost ? (
              <a href={e.xPost} rel="noreferrer nofollow">
                Post on X ↗
              </a>
            ) : null}
          </p>
        </li>
      ))}
    </ul>
  )
}

/** The entry form: the creator's wallet signs in (no transaction), picks one of its tokens and a category. */
export function CompeteForm({ onSent }: { onSent?: () => void }) {
  useWalletPreload()
  const { activeAddress } = useWallet()
  const session = useSession()
  const [launches, setLaunches] = useState<MyLaunch[] | null>(null)
  const [mine, setMine] = useState<Entry[]>([])
  const [token, setToken] = useState('')
  const [category, setCategory] = useState<Category>('utility')
  const [f, setF] = useState(EMPTY)
  const [callOk, setCallOk] = useState(false)
  const [agree, setAgree] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sent, setSent] = useState<string | null>(null)
  const closed = Date.now() >= ROUND.closesAt

  useEffect(() => {
    if (!activeAddress) return
    setLaunches(null)
    verify
      .launchesOf(activeAddress)
      .then((l) => {
        setLaunches(l)
        setToken((t) => t || (l[0] ? `${l[0].factoryAppId}:${l[0].launchId}` : ''))
      })
      .catch(() => setLaunches([]))
  }, [activeAddress])

  useEffect(() => {
    if (!session.address) return
    competition
      .mine()
      .then((r) => setMine(r.entries.filter((e) => e.round === ROUND.id)))
      .catch(() => undefined)
  }, [session.address, sent])

  if (closed) return <p className="panel">Entries closed on {utc(ROUND.closesAt)}. Results: {utc(ROUND.resultsAt)}.</p>
  if (!activeAddress) {
    return (
      <div className="panel">
        <p className="fine">Connect the wallet that launched your token. Signing in is a message, not a transaction, and it proves the wallet is yours.</p>
        <ConnectButton />
      </div>
    )
  }
  if (launches === null) return <p className="empty">Loading your tokens…</p>
  if (launches.length === 0)
    return (
      <p className="empty">
        This wallet hasn&apos;t launched a token on Qwoop. Connect the creator wallet, or <Link href="/launch">launch one</Link>.
      </p>
    )
  if (mine.length > 0)
    return (
      <p className="panel">
        You&apos;re in: <b>{mine[0]?.project}</b> is entered for {PRIZES[mine[0]?.category ?? 'utility'].title}. One entry per creator wallet. We&apos;ll reach
        you on the contact you gave us to book the call.
      </p>
    )

  const set = (k: Field) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF((o) => ({ ...o, [k]: e.target.value }))
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      if (!session.address && !(await session.signIn())) throw new Error(session.error ?? 'Sign in with your wallet to enter (no transaction).')
      const [factoryAppId, launchId] = token.split(':') as [string, string]
      const opt = (v: string) => (v.trim() === '' ? undefined : v.trim())
      const r = await competition.enter({
        factoryAppId,
        launchId,
        category,
        project: f.project,
        pitch: f.pitch,
        demo: opt(f.demo),
        xPost: opt(f.xPost),
        x: opt(f.x),
        telegram: opt(f.telegram),
        contact: f.contact,
        timezone: opt(f.timezone),
        call: true,
        agree: true,
      })
      setSent(r.entry.id)
      setF(EMPTY)
      onSent?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The entry could not be sent. Try again in a moment.')
    } finally {
      setBusy(false)
    }
  }

  if (sent) return <p className="panel">You&apos;re in. Your entry is on the list below. We&apos;ll reach you on the contact you gave us to book the 15-minute call.</p>

  return (
    <form className="launch-form verify-form" onSubmit={submit}>
      <fieldset className="launch-links">
        <legend>Your entry</legend>
        <label>
          Category
          <select value={category} onChange={(e) => setCategory(e.target.value as Category)}>
            <option value="utility">Best utility · 1,000 ALGO</option>
            <option value="meme">Best meme token · 500 ALGO</option>
          </select>
        </label>
        <label>
          Your token
          <select value={token} onChange={(e) => setToken(e.target.value)} required>
            {launches.map((l) => (
              <option key={`${l.factoryAppId}:${l.launchId}`} value={`${l.factoryAppId}:${l.launchId}`}>
                ${l.ticker} · {l.name} · ASA {l.assetId}
              </option>
            ))}
          </select>
        </label>
        <label>
          Project name
          <input value={f.project} onChange={set('project')} maxLength={60} required />
        </label>
        <label>
          {category === 'utility' ? 'What you built and what the token does in it' : 'The meme, and the community behind it'}
          <textarea value={f.pitch} onChange={set('pitch')} maxLength={600} required rows={4} placeholder="Be concrete: 20 to 600 characters." />
        </label>
        <label>
          {category === 'utility' ? 'Working product' : 'Site or art (optional)'}
          <input value={f.demo} onChange={set('demo')} placeholder={category === 'utility' ? 'A live link or a video of it working' : 'https://'} inputMode="url" required={category === 'utility'} />
        </label>
        <label>
          Your post on X
          <input value={f.xPost} onChange={set('xPost')} placeholder="Optional: the post where you quote us" inputMode="url" />
        </label>
        <label>
          X
          <input value={f.x} onChange={set('x')} placeholder="@handle" />
        </label>
        <label>
          Telegram
          <input value={f.telegram} onChange={set('telegram')} placeholder="t.me/yourgroup" />
        </label>
      </fieldset>

      <fieldset className="launch-links">
        <legend>The call</legend>
        <label className="check">
          <input type="checkbox" checked={callOk} onChange={(e) => setCallOk(e.target.checked)} required /> If I&apos;m a finalist, I do a 15-minute video call with the Qwoop team
        </label>
        <p className="fine">We don&apos;t record it and we never ask for a copy of any document. No call, no prize.</p>
        <label>
          How we reach you
          <input value={f.contact} onChange={set('contact')} maxLength={120} required placeholder="Telegram @handle or an email (stays private)" />
        </label>
        <label>
          Time zone
          <input value={f.timezone} onChange={set('timezone')} maxLength={60} placeholder="For the call, e.g. UTC+2" />
        </label>
      </fieldset>

      <label className="check">
        <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} required /> Everything above is true. I won&apos;t sell my own token (a creator sell takes the entry out), and the prize says
        nothing about any token&apos;s price.
      </label>
      <p className="fine">The list of entries is public: the project, its links and your creator wallet. Your contact and time zone stay with the team.</p>

      {error ? (
        <p className="fine dn" role="alert">
          {error}
        </p>
      ) : null}
      <button className="btn btn-brand wide" type="submit" disabled={busy || !agree || !callOk}>
        {busy ? (session.busy ? 'Signing in…' : 'Sending…') : 'Enter the competition'}
      </button>
    </form>
  )
}

/** The form and the public list together: the list reloads once an entry is sent. */
export function CompeteBody() {
  const [n, setN] = useState(0)
  const closed = Date.now() >= ROUND.closesAt
  return (
    <>
      {!closed && (
        <section aria-labelledby="enter-title">
          <h2 id="enter-title" className="mp-h">
            Enter
          </h2>
          <CompeteForm onSent={() => setN((x) => x + 1)} />
        </section>
      )}
      <section aria-labelledby="list-title">
        <h2 id="list-title" className="mp-h">
          {closed ? 'Everyone who entered' : 'Who’s in'}
        </h2>
        <CompetitionEntries refresh={n} />
      </section>
    </>
  )
}
