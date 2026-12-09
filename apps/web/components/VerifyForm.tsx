'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useSession } from '@/lib/useSession'
import { type MyLaunch, type VerifyRequest, verify } from '@/lib/verify'
import { useWallet, useWalletPreload } from '@/lib/wallet'
import { ConnectButton } from './Wallet'

type Field = 'project' | 'summary' | 'utility' | 'website' | 'github' | 'demo' | 'docs' | 'x' | 'telegram' | 'team' | 'teamWallets' | 'tokenomics' | 'contact' | 'timezone'
const EMPTY: Record<Field, string> = { project: '', summary: '', utility: '', website: '', github: '', demo: '', docs: '', x: '', telegram: '', team: '', teamWallets: '', tokenomics: '', contact: '', timezone: '' }

const STATUS: Record<VerifyRequest['status'], string> = { pending: 'Waiting for review', approved: 'Verified', rejected: 'Not verified' }

/** The "Verify your project" form: the creator's wallet signs in (no transaction), picks one of its tokens and tells us about it. */
export function VerifyForm() {
  useWalletPreload()
  const { activeAddress } = useWallet()
  const session = useSession()
  const [launches, setLaunches] = useState<MyLaunch[] | null>(null)
  const [mine, setMine] = useState<VerifyRequest[]>([])
  const [token, setToken] = useState('')
  const [f, setF] = useState(EMPTY)
  const [teamPublic, setTeamPublic] = useState(false)
  const [kycCall, setKycCall] = useState(false)
  const [agree, setAgree] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sent, setSent] = useState<string | null>(null)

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
    verify.mine().then((r) => setMine(r.requests)).catch(() => undefined)
  }, [session.address, sent])

  if (!activeAddress) {
    return (
      <div className="panel">
        <p className="fine">Connect the wallet that launched your token. Signing in is a message, not a transaction.</p>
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

  const set = (k: Field) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF((o) => ({ ...o, [k]: e.target.value }))
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      if (!session.address && !(await session.signIn())) throw new Error(session.error ?? 'Sign in with your wallet to send the request (no transaction).')
      const [factoryAppId, launchId] = token.split(':') as [string, string]
      const opt = (v: string) => (v.trim() === '' ? undefined : v.trim())
      const r = await verify.send({
        factoryAppId,
        launchId,
        project: f.project,
        summary: f.summary,
        utility: f.utility,
        website: opt(f.website),
        github: opt(f.github),
        demo: opt(f.demo),
        docs: opt(f.docs),
        x: opt(f.x),
        telegram: opt(f.telegram),
        team: f.team,
        teamPublic,
        teamWallets: opt(f.teamWallets),
        tokenomics: opt(f.tokenomics),
        contact: f.contact,
        kycCall,
        timezone: opt(f.timezone),
        agree: true,
      })
      setSent(r.request.id)
      setF(EMPTY)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The request could not be sent. Try again in a moment.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {mine.length > 0 && (
        <section className="panel" aria-labelledby="mine-title">
          <div className="panel-head">
            <h2 id="mine-title">Your requests</h2>
          </div>
          <ul className="verify-mine">
            {mine.map((r) => (
              <li key={r.id}>
                <b>{r.project}</b> <span className={`tag ${r.status}`}>{STATUS[r.status]}</span>
                {r.reviewNote ? <p className="fine">{r.reviewNote}</p> : null}
              </li>
            ))}
          </ul>
        </section>
      )}

      {sent ? (
        <p className="panel">
          Request sent ✅ We read every one and reply on the contact you gave us, usually within a few days. You can follow its status above.
        </p>
      ) : (
        <form className="launch-form verify-form" onSubmit={submit}>
          <fieldset className="launch-links">
            <legend>The token</legend>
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
              In one line
              <input value={f.summary} onChange={set('summary')} maxLength={280} required placeholder="What the project is, in one sentence" />
            </label>
            <label>
              What the token does
              <textarea value={f.utility} onChange={set('utility')} maxLength={1500} required rows={4} placeholder="Its job in your product: access, payments, rewards, a game… Be concrete." />
            </label>
          </fieldset>

          <fieldset className="launch-links">
            <legend>Links</legend>
            <p className="fine">At least one of the website, GitHub or a demo.</p>
            <label>
              Website
              <input value={f.website} onChange={set('website')} placeholder="https://" inputMode="url" />
            </label>
            <label>
              GitHub
              <input value={f.github} onChange={set('github')} placeholder="https://github.com/your-org" inputMode="url" />
            </label>
            <label>
              Demo
              <input value={f.demo} onChange={set('demo')} placeholder="A live link or a video of it working" inputMode="url" />
            </label>
            <label>
              Docs
              <input value={f.docs} onChange={set('docs')} placeholder="Optional" inputMode="url" />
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
            <legend>Team and tokens</legend>
            <label>
              The team
              <textarea value={f.team} onChange={set('team')} maxLength={1500} required rows={3} placeholder="Who builds it, their roles and handles" />
            </label>
            <label className="check">
              <input type="checkbox" checked={teamPublic} onChange={(e) => setTeamPublic(e.target.checked)} /> The team is public (doxxed)
            </label>
            <label>
              Team wallets
              <textarea value={f.teamWallets} onChange={set('teamWallets')} maxLength={1500} rows={2} placeholder="Every address the team holds the token in" />
            </label>
            <label>
              Tokenomics and locks
              <textarea value={f.tokenomics} onChange={set('tokenomics')} maxLength={1500} rows={2} placeholder="Who holds what, vesting, what you lock and until when" />
            </label>
          </fieldset>

          <fieldset className="launch-links">
            <legend>Identity check</legend>
            <label className="check">
              <input type="checkbox" checked={kycCall} onChange={(e) => setKycCall(e.target.checked)} /> The project lead agrees to a short video call with the Qwoop team
            </label>
            <p className="fine">On the call the lead shows their face and an ID. We don&apos;t record it and we never ask for a copy of any document.</p>
            <label>
              How we reach you
              <input value={f.contact} onChange={set('contact')} maxLength={120} required placeholder="Telegram @handle or an email" />
            </label>
            <label>
              Time zone
              <input value={f.timezone} onChange={set('timezone')} maxLength={60} placeholder="For the call, e.g. UTC+2" />
            </label>
          </fieldset>

          <label className="check">
            <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} required /> Everything above is true. I understand the Qwoop badge can be removed, and that verification is not a promise about the token&apos;s price.
          </label>

          {error ? (
            <p className="fine dn" role="alert">
              {error}
            </p>
          ) : null}
          <button className="btn btn-brand wide" type="submit" disabled={busy || !agree}>
            {busy ? (session.busy ? 'Signing in…' : 'Sending…') : 'Send for review'}
          </button>
        </form>
      )}
    </>
  )
}
