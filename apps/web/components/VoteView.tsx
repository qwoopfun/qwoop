'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { API, ApiError } from '@/lib/api'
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

/** How vote power works and what protects a vote, from the config. Plain about what it cannot do. */
function Rules({ cfg }: { cfg: GovConfig }) {
  const r = rulesOf(cfg)
  return (
    <section className="panel" aria-labelledby="rules-title">
      <div className="panel-head">
        <h2 id="rules-title">The rules</h2>
      </div>
      <dl className="pv-rules">
        <div>
          <dt>Power</dt>
          <dd>
            Locked amount × lock time left. Under {r.minDays} days left: no power. From {r.minDays} days it grows in a straight line, to the full amount at {r.fullDays}{' '}
            days (12 months) or more left.
          </dd>
        </div>
        <div>
          <dt>No splitting bonus</dt>
          <dd>No steps, no bonus for splitting: two locks count exactly what one lock of the same total counts.</dd>
        </div>
        <div>
          <dt>{r.warmFull}-day warm-up</dt>
          <dd>
            A new lock has no power in its first {r.warmMin === 1 ? 'day' : `${r.warmMin} days`}, then grows evenly to full power at {r.warmFull} days old. Locking
            right before a vote does not buy it.
          </dd>
        </div>
        <div>
          <dt>Locked past the end</dt>
          <dd>Only locks that stay locked past the end of the vote count (critical proposals: {r.critLock} days past the end).</dd>
        </div>
        <div>
          <dt>Poll</dt>
          <dd>
            2 to 5 options, the most power wins (a tie means no winner), quorum {bpsPct(r.poll)}.
          </dd>
        </div>
        <div>
          <dt>Standard</dt>
          <dd>
            For / Against / Abstain, passes with more than {bpsPct(r.stdPass)} of For + Against, quorum {bpsPct(r.std)}.
          </dd>
        </div>
        <div>
          <dt>Critical</dt>
          <dd>
            Passes with at least {bpsPct(r.critPass)} of For + Against, quorum {bpsPct(r.crit)}, and waits {r.critCool} days after the vote before it is carried out.
          </dd>
        </div>
        <div>
          <dt>Quorum</dt>
          <dd>
            The power that voted, Abstain included, as a share of all the power in the proposal&apos;s snapshot. At most {r.maxOpen} proposals are open at a time.
          </dd>
        </div>
        <div>
          <dt>Voting</dt>
          <dd>
            Every wallet with power when a proposal opens can vote on it. A vote is a signature from your wallet: free, nothing is sent, standard and Falcon accounts
            alike.
          </dd>
        </div>
        <div>
          <dt>Public</dt>
          <dd>The snapshot and every signed vote are public, so anyone can recount a result from the chain. What wins gets done, and we post the proof.</dd>
        </div>
      </dl>
      <p className="fine">
        Voting needs no KYC, so nothing can technically stop one holder from spreading tokens across several wallets. What the rules do instead: power follows the
        amount locked and how long it stays locked, new locks warm up, bigger decisions need more turnout and a bigger majority, and every proposal shows in full how
        concentrated its vote is.
      </p>
    </section>
  )
}

/** The rules in numbers, one block of tiles: when a lock starts and stops counting, the warm-up, how many proposals are open. */
function RuleTiles({ cfg, open }: { cfg: GovConfig; open: number | null }) {
  const r = rulesOf(cfg)
  return (
    <dl className="pv-tiles" aria-label="Governance at a glance">
      <div className="pv-tile">
        <dt>Power from</dt>
        <dd>{r.minDays} days</dd>
        <dd className="pv-note">of lock time left</dd>
      </div>
      <div className="pv-tile">
        <dt>Full power at</dt>
        <dd>{r.fullDays}+ days</dd>
        <dd className="pv-note">of lock time left</dd>
      </div>
      <div className="pv-tile">
        <dt>Warm-up</dt>
        <dd>{r.warmFull} days</dd>
        <dd className="pv-note">for a new lock</dd>
      </div>
      <div className="pv-tile">
        <dt>Open proposals</dt>
        <dd>{open === null ? '…' : `${open} of ${r.maxOpen}`}</dd>
        <dd className="pv-note">at most {r.maxOpen} at a time</dd>
      </div>
    </dl>
  )
}

/** Who posts proposals (17 Dec): the team directly; anyone else with 1% of the supply locked, after the team's review. */
function WhoPosts({ cfg, mine }: { cfg: GovConfig; mine: MyPower | null }) {
  const min = cfg.proposals?.minLocked
  const share = bpsPct(cfg.proposals?.minLockedBps ?? 100)
  return (
    <section className="panel" aria-labelledby="who-title">
      <div className="panel-head">
        <h2 id="who-title">Who posts proposals</h2>
      </div>
      <dl className="pv-rules">
        <div>
          <dt>The Qwoop team</dt>
          <dd>Posts proposals, and they open at once.</dd>
        </div>
        <div>
          <dt>Any other wallet</dt>
          <dd>
            Can submit one if it has at least{' '}
            {min ? (
              <>
                <b>{fmtPower(min)} $QWOOP</b> ({share} of the supply)
              </>
            ) : (
              `${share} of the $QWOOP supply`
            )}{' '}
            locked in QwoopLocker until after the vote would end (30 days more for a critical one). The team reviews it first. If it is approved, the vote opens then,
            with the snapshot taken at that moment; if not, you see the reason on this page. Until then nobody else sees it.
          </dd>
        </div>
        <div>
          <dt>Limits</dt>
          <dd>One proposal per wallet per day. Voting is open to every wallet with power, whoever posted the proposal.</dd>
        </div>
      </dl>
      {mine && !mine.team && (
        <p className="fine">
          This wallet has {fmtPower(mine.locked)} $QWOOP locked past the end of a {mine.days}-day vote{min ? ` (needs ${fmtPower(min)})` : ''}.
        </p>
      )}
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
    <>
      <RuleTiles cfg={cfg} open={list === null ? null : open.length} />
      <section className="panel" aria-labelledby="power-title">
        <div className="panel-head">
          <h2 id="power-title">Your vote power</h2>
        </div>
        {!activeAddress ? (
          <>
            <p className="fine">Connect your wallet to see the $QWOOP you have locked and the power it gives you.</p>
            <ConnectButton />
          </>
        ) : mine === null ? (
          <p className="empty">Reading your locks…</p>
        ) : (
          <>
            <p className="gov-power">{fmtPower(mine.power)}</p>
            <p className="fine">
              For a standard vote that opens now and lasts {mine.days} days, from {mine.locks.length} lock{mine.locks.length === 1 ? '' : 's'} (a critical vote
              counts only locks that run 30 days past its end).{' '}
              {cfg.assetId ? <Link href={`/t/${cfg.assetId}`}>Lock $QWOOP to vote</Link> : null}. A lock always comes back to your wallet when it ends; nobody,
              Qwoop included, can move it before.
            </p>
          </>
        )}
      </section>

      <h2 className="pv-h2">Open proposals</h2>
      {list === null ? <p className="empty">Loading…</p> : open.length === 0 ? <p className="empty none" data-glyph="ballot">No open proposal right now. When one opens, it shows here first.</p> : <ProposalList items={open} />}

      <Rules cfg={cfg} />
      <WhoPosts cfg={cfg} mine={mine} />
      {session.address && <MyRequests items={requests} />}
      {mine?.canPropose && <ProposeForm cfg={cfg} team={mine.team} onSent={() => setRev((r) => r + 1)} />}

      {closed.length > 0 && (
        <>
          <h2 className="pv-h2">Ended</h2>
          <ProposalList items={closed} />
        </>
      )}
    </>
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
