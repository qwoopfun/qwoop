'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { API, ApiError } from '@/lib/api'
import { FIRST_VOTE, VOTE_ASSET, voteWeight } from '@/lib/firstVote'
import { useFirstVote } from '@/lib/useFirstVote'
import { shortAddress } from '@/lib/format'
import {
  type GovConfig,
  KIND_LABEL,
  type MyPower,
  type Proposal,
  type ProposalKind,
  type ProposalRequest,
  type SnapshotWallet,
  type Vote,
  bpsPct,
  fmtPower,
  governance,
  pct,
  utcDate,
} from '@/lib/governance'
import { useSession } from '@/lib/useSession'
import { ensureWallet, useWallet, useWalletPreload } from '@/lib/wallet'
import { ConnectButton } from './Wallet'

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
const left = (s: number) => {
  const d = s - Date.now() / 1000
  if (d <= 0) return 'ended'
  const days = Math.floor(d / 86_400)
  const h = Math.floor((d % 86_400) / 3_600)
  return days > 0 ? `${days}d ${h}h left` : `${h}h left`
}

/** The rules as the API serves them, with the decided values as a fallback. */
function rulesOf(cfg: GovConfig) {
  const k = cfg.kinds
  return {
    minDays: cfg.power?.minDaysLeft ?? 30,
    fullDays: cfg.power?.fullDaysLeft ?? 360,
    warmMin: cfg.power?.warmupMinDays ?? 1,
    warmFull: cfg.power?.warmupFullDays ?? 14,
    poll: k?.poll.quorumBps ?? 500,
    std: k?.standard.quorumBps ?? 1_000,
    stdPass: k?.standard.passBps ?? 5_000,
    crit: k?.critical.quorumBps ?? 2_000,
    critPass: k?.critical.passBps ?? 6_670,
    critLock: k?.critical.lockDaysPastEnd ?? 30,
    critCool: k?.critical.coolingOffDays ?? 7,
    maxOpen: cfg.maxActiveProposals ?? 5,
  }
}

/** The rules in full, folded: what a lock is worth, what passes, who can post. From the config. Plain about what they cannot do. */
function Rules({ cfg }: { cfg: GovConfig }) {
  const r = rulesOf(cfg)
  const min = cfg.proposals?.minLocked
  const share = bpsPct(cfg.proposals?.minLockedBps ?? 100)
  return (
    <section aria-labelledby="rules-title">
      <h2 id="rules-title" className="mp-h">
        The rules in full
      </h2>
      <div className="mp-faq">
        <details>
          <summary>How much vote power does a lock have?</summary>
          <ul className="mp-list">
            <li>
              <b>Time left.</b> With {r.minDays} days or less left when a vote opens, a lock has no power. Above that, it grows evenly up to the full amount at {r.fullDays} days.
            </li>
            <li>
              <b>Age.</b> A new lock has no power in its first {r.warmMin === 1 ? 'day' : `${r.warmMin} days`}, then grows evenly until it is {r.warmFull} days old. Locking right before a vote gives little or no power.
            </li>
            <li>
              <b>Still locked at the end.</b> Only locks that run past the end of the vote count. For a critical proposal, {r.critLock} days past the end.
            </li>
            <li>
              <b>No bonus for splitting.</b> Two locks with the same dates count the same as one lock of the same total.
            </li>
          </ul>
        </details>
        <details>
          <summary>What does it take to pass?</summary>
          <div className="mp-scroll">
            <table className="gov-kinds">
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col">Needed to win</th>
                  <th scope="col">Minimum turnout</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Poll</th>
                  <td>The option with the most vote power. A tie has no winner</td>
                  <td>{bpsPct(r.poll)}</td>
                </tr>
                <tr>
                  <th scope="row">Standard</th>
                  <td>More than {bpsPct(r.stdPass)} For</td>
                  <td>{bpsPct(r.std)}</td>
                </tr>
                <tr>
                  <th scope="row">Critical</th>
                  <td>
                    At least {bpsPct(r.critPass)} For, carried out at least {r.critCool} days later
                  </td>
                  <td>{bpsPct(r.crit)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="fine">Turnout is all vote power cast, Abstain included, out of all eligible vote power when the vote opened. For is measured against For plus Against.</p>
        </details>
        <details>
          <summary>Who can post a proposal?</summary>
          <ul className="mp-list">
            <li>
              <b>The Qwoop team.</b> Its proposals open right away.
            </li>
            <li>
              <b>Any wallet with {min ? `${fmtPower(min)} $QWOOP` : `${share} of the supply`} locked</b>
              {min ? ` (${share} of the supply)` : ''} past the end of the vote. The team reviews it first; if we reject it, we post the reason on this page.
            </li>
            <li>
              <b>Limits.</b> One proposal per wallet per day, and at most {r.maxOpen} open at a time.
            </li>
          </ul>
        </details>
        <details>
          <summary>Can someone cheat?</summary>
          <p className="fine">
            Voting needs no ID, so nothing can stop one holder from using several wallets. It gives them no extra vote power: power follows the amount and the time locked, not the number of wallets. New locks start slow, big decisions need more turnout and a bigger majority, and every
            proposal shows how concentrated its votes are. The list of eligible wallets and every signed vote are public, so anyone can recount.
          </p>
        </details>
      </div>
    </section>
  )
}

/** Voting in three steps, for someone who has never locked anything. */
function HowTo({ cfg }: { cfg: GovConfig }) {
  const r = rulesOf(cfg)
  return (
    <ol className="mh-steps" aria-label="How voting works">
      <li>
        <b>Lock $QWOOP</b>
        <span>For more than {r.minDays} days. Longer locks count more. After the unlock date, only your wallet can withdraw it.</span>
      </li>
      <li>
        <b>Vote</b>
        <span>A free signature in your wallet. Nothing is sent and nothing is paid.</span>
      </li>
      <li>
        <b>We carry out what passes</b>
        <span>Within what the contracts allow, and we post the proof. Anyone can recount the votes.</span>
      </li>
    </ol>
  )
}

const MONTHS = [2, 3, 6, 12] as const

/** What an amount locked for some months is worth in a vote: the API's own formula (lib/firstVote voteWeight). */
function PowerCalc({ fullAge }: { fullAge: number }) {
  const [amount, setAmount] = useState('1000000')
  const [months, setMonths] = useState<number>(6)
  const n = Number(amount.replace(/[^0-9.]/g, '')) || 0
  const day = 86_400
  const w = voteWeight({ unlockAt: months * 30 * day, lockedAt: 0 }, fullAge * day)
  return (
    <section className="panel gov-calc" aria-labelledby="calc-title">
      <h2 id="calc-title">How much vote power would a lock give?</h2>
      <label>
        <span className="fine">$QWOOP to lock</span>
        <input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, '').slice(0, 10))} />
      </label>
      <div className="preset-row" role="group" aria-label="Lock for">
        {MONTHS.map((m) => (
          <button key={m} type="button" className={m === months ? 'on' : ''} aria-pressed={m === months} onClick={() => setMonths(m)}>
            {m} mo
          </button>
        ))}
      </div>
      <p className="mp-big tnum" aria-live="polite">
        {Math.floor(n * w.total).toLocaleString('en-US')}
      </p>
      <p className="fine">
        vote power, {(w.total * 100).toFixed(0)}% of the amount, in a vote that opens {fullAge} days after you lock. It shrinks as the unlock date gets closer; extending the lock raises it again.
      </p>
    </section>
  )
}

/** What happened to the proposals this wallet submitted: only its author sees them. */
function MyRequests({ items }: { items: ProposalRequest[] }) {
  if (items.length === 0) return null
  return (
    <section className="panel" aria-labelledby="mine-title">
      <div className="panel-head">
        <h2 id="mine-title">Your submitted proposals</h2>
      </div>
      <ul className="comp-list">
        {items.map((r) => (
          <li key={r.id}>
            <div className="comp-row">
              <b>{r.title}</b>
              <span className={`tag ${r.status === 'approved' ? 'finalist' : r.status === 'rejected' ? 'out' : ''}`}>
                {r.status === 'pending' ? 'Pending review' : r.status === 'approved' ? 'Approved' : 'Rejected'}
              </span>
            </div>
            <p className="fine">
              {r.status === 'pending' && `${KIND_LABEL[r.kind]}, ${r.days} days. Only you can see it. The vote opens, for ${r.days} days, when the team approves it.`}
              {r.status === 'rejected' && <>Rejected: {r.rejectReason}</>}
              {r.status === 'approved' && r.proposalId && (
                <>
                  Approved: <Link href={`/vote/${r.proposalId}`}>the vote is open</Link>.
                </>
              )}
            </p>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** The first vote, before it opens: its question, when it starts and until when a lock still counts. */
function FirstVote() {
  // read in the browser, for the connected wallet's own locks: the page itself is static
  const note = useFirstVote(useWallet().activeAddress)
  if (note === undefined) return <p className="empty">Loading…</p>
  if (note === null) return <p className="empty none" data-glyph="ballot">No open proposal right now. When one opens, it appears here first.</p>
  return (
    <section className="panel pv-first" aria-labelledby="first-title">
      <p className="mh-kicker">24 Dec, 16:00 UTC · {FIRST_VOTE.days} days · poll</p>
      <h3 id="first-title">{FIRST_VOTE.question}</h3>
      <ol className="pv-opts">
        {FIRST_VOTE.options.map((o) => (
          <li key={o}>{o}</li>
        ))}
      </ol>
      <p className="pv-first-n">
        <b>{note.title}.</b> {note.text}
      </p>
      {note.act && (
        <Link className="btn btn-sm btn-brand" href="/m/3802719869#locks">
          {note.act}
        </Link>
      )}
    </section>
  )
}

/** /vote: the rules, your power, the proposals, who posts, your submissions and the form. */
export function VoteHome() {
  useWalletPreload()
  const { activeAddress } = useWallet()
  const [cfg, setCfg] = useState<GovConfig | null>(null)
  const [list, setList] = useState<Proposal[] | null>(null)
  const [mine, setMine] = useState<MyPower | null>(null)
  const [requests, setRequests] = useState<ProposalRequest[]>([])
  const [rev, setRev] = useState(0)
  const session = useSession()

  useEffect(() => {
    governance
      .config()
      .then(setCfg)
      .catch(() => setCfg({ enabled: false }))
  }, [])
  useEffect(() => {
    if (!cfg?.enabled) return
    governance
      .list()
      .then((r) => setList(r.proposals ?? []))
      .catch(() => setList([]))
  }, [cfg?.enabled, rev])
  useEffect(() => {
    if (!cfg?.enabled || !activeAddress) return setMine(null)
    governance
      .power(activeAddress)
      .then(setMine)
      .catch(() => setMine(null))
  }, [cfg?.enabled, activeAddress, rev])
  // a wallet's own submissions, with the session (only its author sees them)
  useEffect(() => {
    if (!cfg?.enabled || !session.address) return setRequests([])
    governance
      .mine()
      .then((r) => setRequests(r.requests ?? []))
      .catch(() => setRequests([]))
  }, [cfg?.enabled, session.address, rev])

  if (cfg === null) return <p className="empty">Loading…</p>
  if (!cfg.enabled)
    return (
      <>
        <section className="panel">
          <div className="panel-head">
            <h2>Not live yet</h2>
          </div>
          <p className="fine">
            Voting opens after QwoopLocker goes live on mainnet. There&apos;s nothing to sign, lock or verify yet: when it opens, we post it first on our Telegram and X.
          </p>
        </section>
        <Rules cfg={cfg} />
      </>
    )

  const open = (list ?? []).filter((p) => p.open)
  const closed = (list ?? []).filter((p) => !p.open)
  return (
    <div className="mp-grid">
      <div className="mp-main">
        <section aria-labelledby="open-title">
          <h2 id="open-title" className="mp-h">
            {open.length > 0 ? 'Open now' : 'Next vote'}
          </h2>
          {list === null ? (
            <p className="empty">Loading…</p>
          ) : open.length > 0 ? (
            <ProposalList items={open} />
          ) : closed.length === 0 ? (
            <FirstVote />
          ) : (
            <p className="empty none" data-glyph="ballot">
              Nothing to vote on right now. When a proposal opens, it appears here first.
            </p>
          )}
        </section>
        {session.address && <MyRequests items={requests} />}
        {mine?.canPropose && <ProposeForm cfg={cfg} team={mine.team} onSent={() => setRev((r) => r + 1)} />}
        <HowTo cfg={cfg} />
        {closed.length > 0 && (
          <section aria-labelledby="ended-title">
            <h2 id="ended-title" className="mp-h">
              Ended
            </h2>
            <ProposalList items={closed} />
          </section>
        )}
        <Rules cfg={cfg} />
      </div>
      <aside className="mp-side">
        <section className="panel" aria-labelledby="power-title">
          <h2 id="power-title">Your vote power</h2>
          {!activeAddress ? (
            <>
              <p className="fine">Connect your wallet to see your vote power.</p>
              <ConnectButton />
            </>
          ) : mine === null ? (
            <p className="fine">Reading your locks…</p>
          ) : (
            <>
              <p className="mp-big tnum">{fmtPower(mine.power)}</p>
              <p className="fine">
                {mine.locks.length === 0
                  ? 'None of this wallet’s $QWOOP would count in a vote that opens now. It takes a lock at least a day old, with over 30 days left.'
                  : `From ${mine.locks.length} lock${mine.locks.length === 1 ? '' : 's'}, in a ${mine.days}-day vote that opens now.`}
              </p>
              <Link href={`/m/${VOTE_ASSET}#locks`} className="btn btn-soft wide">
                Lock or extend
              </Link>
            </>
          )}
        </section>
        <PowerCalc fullAge={rulesOf(cfg).warmFull} />
      </aside>
    </div>
  )
}

/** The result in a few words: the standing while open, the result once ended. */
function resultText(p: Proposal): string {
  const r = p.result
  if (BigInt(p.votedPower) === 0n) return 'no votes yet'
  if (r.status === 'no-quorum') return `under the ${bpsPct(p.quorumBps)} quorum`
  if (r.status === 'tie') return r.final ? 'tied: no winner' : 'tied'
  if (r.status === 'winner') return `${r.final ? 'result' : 'leading'}: ${p.options[r.winner ?? 0]?.label ?? ''}`
  if (r.status === 'passed') return r.final ? 'passed' : 'passing'
  return r.final ? 'did not pass' : 'not passing'
}

function ProposalList({ items }: { items: Proposal[] }) {
  return (
    <ul className="comp-list">
      {items.map((p) => {
        return (
          <li key={p.id} className="panel">
            <div className="comp-row">
              <Link href={`/vote/${p.id}`}>
                <b>{p.title}</b>
              </Link>
              <span className={`tag ${p.open ? 'finalist' : 'out'}`}>{p.open ? left(p.endsAt) : 'Ended'}</span>
            </div>
            <p className="fine">
              {KIND_LABEL[p.kind]} · {pct(p.votedPower, p.totalPower)} of the power has voted · <b>{resultText(p)}</b> · by{' '}
              <Link href={`/u/${p.author}`}>{shortAddress(p.author)}</Link>
            </p>
          </li>
        )
      })}
    </ul>
  )
}

function ProposeForm({ cfg, team, onSent }: { cfg: GovConfig; team: boolean; onSent: () => void }) {
  const session = useSession()
  const r = rulesOf(cfg)
  const [kind, setKind] = useState<ProposalKind>('poll')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [options, setOptions] = useState(['', ''])
  const [days, setDays] = useState(7)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sent, setSent] = useState<{ status: 'open'; id: string } | { status: 'pending' } | null>(null)
  const min = cfg.days?.min ?? 3
  const max = cfg.days?.max ?? 14

  if (sent?.status === 'open')
    return (
      <p className="panel">
        Posted. <Link href={`/vote/${sent.id}`}>See your proposal</Link>. The snapshot of everyone&apos;s power was taken now.
      </p>
    )
  if (sent?.status === 'pending')
    return (
      <p className="panel">
        Sent for review. Only you can see it for now, under &ldquo;Your submitted proposals&rdquo;. If the team approves it, the vote opens then, with the snapshot of
        everyone&apos;s power taken at that moment; if not, you see the reason there.
      </p>
    )
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const res = await governance.propose({ kind, title, body, ...(kind === 'poll' ? { options: options.map((o) => o.trim()).filter((o) => o !== '') } : {}), days })
      setSent(res.status === 'open' ? { status: 'open', id: res.id } : { status: 'pending' })
      onSent()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="panel" aria-labelledby="propose-title">
      <div className="panel-head">
        <h2 id="propose-title">{team ? 'Post a proposal' : 'Submit a proposal for review'}</h2>
      </div>
      {!session.address ? (
        <>
          <p className="fine">Sign in with your wallet to post. Signing in is a message, not a transaction.</p>
          <button type="button" className="btn btn-brand wide" onClick={() => void session.signIn()} disabled={session.busy}>
            {session.busy ? 'Check your wallet…' : 'Sign in'}
          </button>
          {session.error && <p className="fine dn">{session.error}</p>}
        </>
      ) : (
        <form className="launch-form verify-form" onSubmit={submit}>
          <label>
            Kind
            <select value={kind} onChange={(e) => setKind(e.target.value as ProposalKind)}>
              <option value="poll">Poll: 2 to 5 options, the most power wins (quorum {bpsPct(r.poll)})</option>
              <option value="standard">
                Standard: For / Against / Abstain, more than {bpsPct(r.stdPass)} (quorum {bpsPct(r.std)})
              </option>
              <option value="critical">
                Critical: For / Against / Abstain, at least {bpsPct(r.critPass)} (quorum {bpsPct(r.crit)})
              </option>
            </select>
          </label>
          <label>
            Title
            <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} required placeholder="Which verified project do we back this month?" />
          </label>
          <label>
            What and why
            <textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={2_000} rows={5} required />
          </label>
          {kind === 'poll' ? (
            <>
              {options.map((o, i) => (
                <label key={i}>
                  Option {i + 1}
                  <input value={o} maxLength={80} required={i < 2} onChange={(e) => setOptions((a) => a.map((x, j) => (j === i ? e.target.value : x)))} />
                </label>
              ))}
              {options.length < 5 && (
                <button type="button" className="btn" onClick={() => setOptions((a) => [...a, ''])}>
                  Add an option
                </button>
              )}
            </>
          ) : (
            <p className="fine">
              The ballot is For, Against and Abstain. Abstain counts toward the quorum, not toward the majority.
              {kind === 'critical'
                ? ` Only locks that stay locked ${r.critLock} days past the end count, and if it passes it is carried out no earlier than ${r.critCool} days after the vote ends.`
                : ''}
            </p>
          )}
          <label>
            Length: {days} days
            <input type="range" min={min} max={max} value={days} onChange={(e) => setDays(Number(e.target.value))} />
          </label>
          <p className="fine">
            Only locks that stay locked past the end of the vote count. One proposal per wallet per day, and at most {r.maxOpen} open at a time.
            {team ? '' : ' The team reviews it before the vote opens; the length counts from the approval.'}
          </p>
          <button type="submit" className="btn btn-brand wide" disabled={busy}>
            {busy ? 'Sending…' : team ? 'Post the proposal' : 'Submit for review'}
          </button>
          {error && <p className="fine dn">{error}</p>}
        </form>
      )}
    </section>
  )
}

/** /vote/[id]: the proposal, its results, your vote, the snapshot and every signed vote. */
export function ProposalView({ id }: { id: string }) {
  useWalletPreload()
  const { activeAddress } = useWallet()
  const [p, setP] = useState<Proposal | null | 'missing'>(null)
  const [snap, setSnap] = useState<SnapshotWallet[]>([])
  const [votes, setVotes] = useState<Vote[]>([])
  const [busy, setBusy] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [rev, setRev] = useState(0)

  useEffect(() => {
    governance
      .get(id)
      .then((r) => setP(r.proposal ?? 'missing'))
      .catch(() => setP('missing'))
    governance
      .snapshot(id)
      .then((r) => setSnap(r.wallets))
      .catch(() => setSnap([]))
    governance
      .votes(id)
      .then((r) => setVotes(r.votes))
      .catch(() => setVotes([]))
  }, [id, rev])

  const vote = useCallback(
    async (option: number, label: string) => {
      setBusy(option)
      setError(null)
      try {
        const [{ checkVote, shownProposalHash }, wallet] = await Promise.all([import('@/lib/voteGuard'), ensureWallet()])
        const me = wallet.activeAddress
        if (!me) throw new Error('Connect a wallet first.')
        if (p === null || p === 'missing') throw new Error('The proposal is still loading.')
        // the hash the vote signs, from the proposal and snapshot shown on this page
        const hash = shownProposalHash(p, snap)
        const r = await governance.voteTxn(id, me, option)
        const blob = b64(r.txn)
        // checked before the wallet sees it
        checkVote(blob, me, id, option, label, r.at, hash)
        const signed = await wallet.signTransactions([blob], [0])
        const got = signed[0] as Uint8Array | string | number[] | null | undefined
        if (!got || got.length === 0) throw new Error('The wallet did not sign.')
        const bytes = typeof got === 'string' ? b64(got) : got instanceof Uint8Array ? got : Uint8Array.from(got)
        await governance.vote(id, { address: me, option, at: r.at, signedTxn: toB64(bytes) })
        setRev((x) => x + 1)
      } catch (e) {
        // the API's own words (a Falcon vote refused, the vote ended...), never a guess from them
        if (e instanceof ApiError) setError(e.message || `The vote was refused (error ${e.status}).`)
        else {
          const m = (e as Error).message ?? ''
          setError(/4001|reject|cancel|closed/i.test(m) ? 'You cancelled in the wallet.' : m || 'Could not vote. Try again.')
        }
      } finally {
        setBusy(null)
      }
    },
    [id, p, snap],
  )

  if (p === null) return <p className="empty">Loading…</p>
  if (p === 'missing') return <p className="empty">This proposal doesn&apos;t exist or was taken down.</p>
  const mineInSnap = activeAddress ? snap.find((w) => w.address === activeAddress) : undefined
  const myVote = activeAddress ? votes.find((v) => v.voter === activeAddress) : undefined
  const voted = BigInt(p.votedPower)
  return (
    <>
      <header className="page-head">
        <h1>{p.title}</h1>
      </header>
      <p className="fine">
        {KIND_LABEL[p.kind]} proposal by <Link href={`/u/${p.author}`}>{shortAddress(p.author)}</Link> ·{' '}
        {p.open ? `${left(p.endsAt)}, ends ${utcDate(p.endsAt)}` : `ended ${utcDate(p.endsAt)}`} · snapshot at round {p.snapshotRound}
      </p>
      <section className="panel">
        <p className="gov-body">{p.body}</p>
      </section>

      <section className="panel" aria-labelledby="ballot-title">
        <div className="panel-head">
          <h2 id="ballot-title">{p.open ? 'Vote' : 'Result'}</h2>
        </div>
        <ul className="gov-options">
          {p.options.map((o, i) => {
            const share = voted === 0n ? 0 : Number((BigInt(o.power) * 1_000n) / voted) / 10
            return (
              <li key={i} className={myVote?.option === i ? 'mine' : ''}>
                <div className="gov-bar" style={{ width: `${share}%` }} aria-hidden="true" />
                <span className="gov-label">
                  {o.label}
                  {myVote?.option === i ? ' · your vote' : ''}
                </span>
                <span className="gov-num">
                  {share}% · {fmtPower(o.power)} · {o.votes} vote{o.votes === 1 ? '' : 's'}
                </span>
                {p.open && mineInSnap && (
                  <button type="button" className="btn" disabled={busy !== null || myVote?.option === i} onClick={() => void vote(i, o.label)}>
                    {busy === i ? 'Check your wallet…' : myVote ? 'Switch' : 'Vote'}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
        {error && <p className="fine dn">{error}</p>}
        {p.open && !activeAddress && <ConnectButton />}
        {p.open && activeAddress && !mineInSnap && (
          <p className="fine">This wallet had no $QWOOP locked past the end of this vote when it opened, so it can&apos;t vote on it. Locks made now count for the next proposal.</p>
        )}
        {p.open && mineInSnap && (
          <p className="fine">
            Your power here: <b>{fmtPower(mineInSnap.power)}</b>. Voting is a signature, not a transaction: free, nothing is sent. You can switch until the end.
          </p>
        )}
        <p className="fine">
          {pct(p.votedPower, p.totalPower)} of the {fmtPower(p.totalPower)} power in the snapshot has voted; the quorum is {bpsPct(p.quorumBps)}
          {p.result.quorumReached ? ' (reached)' : ''}.{' '}
          {p.kind === 'poll'
            ? 'The option with the most power wins; a tie means no winner.'
            : `It passes with ${p.kind === 'standard' ? 'more than' : 'at least'} ${bpsPct(p.passBps ?? 0)} of For + Against${
                p.result.forBps === null ? '' : ` (now ${bpsPct(p.result.forBps)})`
              }; Abstain counts only toward the quorum.`}{' '}
          {p.open ? 'Standing now' : 'Result'}: <b>{resultText(p)}</b>.
        </p>
        {p.kind === 'critical' && p.result.implementNotBefore !== null && (
          <p className="fine">
            Critical: only locks that stay locked until {utcDate(p.minUnlockAt)} count, and if it passes it is carried out no earlier than{' '}
            {utcDate(p.result.implementNotBefore)}. Votes are advisory: the team carries out the result and posts the proof.
          </p>
        )}
        {p.outcome && (
          <p className="fine">
            Done: {p.outcome.note}{' '}
            {p.outcome.txid ? (
              <a href={`https://explorer.perawallet.app/tx/${p.outcome.txid}`} target="_blank" rel="noreferrer">
                the transaction
              </a>
            ) : null}
          </p>
        )}
      </section>

      {p.transparency && <Card p={p} />}

      <section className="panel" aria-labelledby="snap-title">
        <div className="panel-head">
          <h2 id="snap-title">The snapshot ({snap.length} wallets)</h2>
        </div>
        <p className="fine">
          Every wallet&apos;s power when the proposal opened, from its QwoopLocker locks of $QWOOP made by round {p.snapshotRound} that stay locked until{' '}
          {utcDate(p.minUnlockAt)}: amount × lock time left, after the warm-up. The signed
          votes are public too (
          <a href={`${API}/v1/proposals/${p.id}/votes`} target="_blank" rel="noreferrer">
            raw data
          </a>
          ), so anyone can recount from the chain.
        </p>
        <table className="gov-table">
          <thead>
            <tr>
              <th>Wallet</th>
              <th>Locks</th>
              <th>Power</th>
              <th>Voted</th>
            </tr>
          </thead>
          <tbody>
            {snap.slice(0, 50).map((w) => {
              const v = votes.find((x) => x.voter === w.address)
              return (
                <tr key={w.address}>
                  <td>
                    <Link href={`/u/${w.address}`}>{shortAddress(w.address)}</Link>
                  </td>
                  <td>{w.locks.length}</td>
                  <td>{fmtPower(w.power)}</td>
                  <td>{v ? p.options[v.option]?.label : '–'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </section>
      <p className="fine">
        <Link href="/vote">All proposals</Link>
      </p>
    </>
  )
}

/** The transparency card: how concentrated the vote is, from public data only (no guessing who owns which wallet). */
function Card({ p }: { p: Proposal }) {
  const t = p.transparency!
  return (
    <section className="panel" aria-labelledby="card-title">
      <div className="panel-head">
        <h2 id="card-title">Who voted</h2>
      </div>
      <table className="gov-table">
        <thead>
          <tr>
            <th>Option</th>
            <th>Power</th>
            <th>Wallets</th>
            <th>Avg lock left</th>
          </tr>
        </thead>
        <tbody>
          {p.options.map((o, i) => {
            const c = t.options[i]
            return (
              <tr key={i}>
                <td>{o.label}</td>
                <td>{fmtPower(c?.power ?? '0')}</td>
                <td>{c?.wallets ?? 0}</td>
                <td>{c?.avgLockDaysLeft == null ? '–' : `${c.avgLockDaysLeft} days`}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <p className="fine">
        {t.voters} of {t.eligibleWallets} wallets with power voted. Largest voter: <b>{bpsPct(t.top1Bps)}</b> of the voted power, largest 3: <b>{bpsPct(t.top3Bps)}</b>.
        Nakamoto coefficient: <b>{t.nakamoto}</b> (the fewest wallets holding more than half the voted power). One person can hold several wallets, so read these as a
        floor on concentration, not a ceiling. &ldquo;Avg lock left&rdquo; is weighted by power, at the snapshot.
      </p>
    </section>
  )
}
