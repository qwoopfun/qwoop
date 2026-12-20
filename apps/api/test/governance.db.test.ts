import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { falcon1024 } from '@algorandfoundation/falcon-wasm'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { DAY_SECONDS, MAX_ACTIVE_PROPOSALS, type WalletPower, voteNote } from '@qwoop/market'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'
import { type ChainReader, GOV_MAX_INDEXER_LAG_ROUNDS, approveRequest, insertSnapshotPower, openCount, pendingRequests, rejectRequest, requestById, snapshotLocks } from '../src/governance.js'
import { runReview } from '../src/govReview.js'
import { createSession, ed25519Verify } from '../src/session.js'
import { signatureCheck } from '../src/signature.js'

/** Governance (11 Dec): proposals, the snapshot and signed votes, against a throwaway Postgres and a stub algod. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const LOCKER = 77n
const QWOOP = 3_802_719_869n
const GENESIS = new Uint8Array(32).fill(7)
const DOMAIN = 'qwoop.test'
const Q = 1_000_000n // one QWOOP in base units
/** The vote token's total supply: 1,000,000,000 QWOOP, so 1% (what a submission needs locked) is 10,000,000. */
const SUPPLY = 1_000_000_000n * Q
const MIN_LOCKED = SUPPLY / 100n

const whale = algosdk.generateAccount()
const bob = algosdk.generateAccount()
const carol = algosdk.generateAccount()
const nobody = algosdk.generateAccount()
const dave = algosdk.generateAccount()
const erin = algosdk.generateAccount()
const frank = algosdk.generateAccount()
const fresh = algosdk.generateAccount()
const A = whale.addr.toString()
const B = bob.addr.toString()
const C = carol.addr.toString()
const Dv = dave.addr.toString()
const E = erin.addr.toString()
const F = frank.addr.toString()
const G = fresh.addr.toString()
/** The team's wallets in this file (QWOOP_GOV_TEAM): their proposals open at once. C and G are not in it. */
const TEAM = [A, B, E, F]

/** Wallets the review and Falcon tests add (their own IPs for the per-IP rate limit). */
const extraWallets: string[] = []

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-governance-test' })
let db: QwoopDb
let app: FastifyInstance
const cookie: Record<string, string> = {}
const rekeyed = new Map<string, string>()

/** The chain as the stub algod shows it: its last round and that block's time (unix seconds). */
const chain = { tip: 1_000n, blockTime: Math.floor(Date.now() / 1000) - 100, down: false }

/**
 * algod as the governance routes use it: the node's last round and a block's time (the snapshot clock),
 * suggested params and account lookups (404 = never funded).
 */
const algodStub = {
  status: () => ({
    do: async () => {
      if (chain.down) throw new Error('node down')
      return { lastRound: chain.tip }
    },
  }),
  block: () => ({ headerOnly: () => ({ do: async () => ({ block: { header: { timestamp: BigInt(chain.blockTime) } } }) }) }),
  getTransactionParams: () => ({ do: async () => ({ fee: 0n, minFee: 1_000n, firstValid: 1_000n, lastValid: 2_000n, genesisID: 'test-v1', genesisHash: GENESIS, flatFee: false }) }),
  accountInformation: (a: string | algosdk.Address) => ({
    do: async () => {
      const auth = rekeyed.get(a.toString())
      if (auth === undefined) throw Object.assign(new Error('not found'), { status: 404 })
      return { authAddr: algosdk.Address.fromString(auth) }
    },
  }),
}

const now = () => Math.floor(Date.now() / 1000)
const day = (n: number) => new Date((now() + n * DAY_SECONDS) * 1000)
/** A time relative to the stub chain's block time: the snapshot time of the proposals below. */
const chainAt = (seconds: number) => new Date((chain.blockTime + seconds) * 1000)
let nextLock = 0n
const lockRow = (owner: string, amount: bigint, unlockInDays: number, o: Record<string, unknown> = {}) => ({
  locker_app_id: LOCKER,
  lock_id: nextLock++,
  owner,
  asset_id: QWOOP,
  amount: amount.toString(),
  unlock_at: day(unlockInDays),
  // 30 days old: past the 14-day warm-up
  created_at: day(-30),
  lock_txid: `T${nextLock}`,
  lock_round: 900n,
  ...o,
})

/** Each signed-in wallet posts from its own address, so the per-IP rate limit of POST /v1/proposals (10 an hour) is per wallet here. */
const ipOf = (who?: string) => (who === undefined ? '127.0.0.1' : `10.0.${[A, B, C, E, F, G, ...extraWallets].indexOf(who) + 1}.1`)
const post = (url: string, body: unknown, who?: string) =>
  app.inject({ method: 'POST', url, remoteAddress: ipOf(who), headers: { ...(who ? { cookie: cookie[who] } : {}), origin: ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify(body) })
const get = (url: string, who?: string) => app.inject({ method: 'GET', url, headers: who ? { cookie: cookie[who] } : {} })

const proposal = (o: Record<string, unknown> = {}) => ({ kind: 'poll', title: 'Which verified project do we back this month?', body: 'Pick one; the team posts on X and TG for the winner.', options: ['AlgoShield', 'QUESTLY', 'Hold the Lattice'], days: 7, ...o })

/** A vote transaction with any note, signed by `voter`: what a forged or tampered request would carry. */
function signedNote(voter: algosdk.Account, note: string): string {
  const t = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: voter.addr,
    receiver: voter.addr,
    amount: 0,
    note: new TextEncoder().encode(note),
    suggestedParams: { fee: 0n, flatFee: true, minFee: 1_000n, firstValid: 1_000n, lastValid: 2_000n, genesisID: 'test-v1', genesisHash: GENESIS },
  })
  return Buffer.from(t.signTxn(voter.sk)).toString('base64')
}

/** Asks for the vote transaction, signs it with `key`, sends it back. */
async function vote(id: string, voter: algosdk.Account, option: number, key: algosdk.Account = voter, tweak?: (b: { at: number; signedTxn: string; option: number }) => void) {
  const r = await post(`/v1/proposals/${id}/vote/txn`, { address: voter.addr.toString(), option })
  if (r.statusCode !== 200) return r
  const { txn, at } = r.json() as { txn: string; at: number }
  const t = algosdk.decodeUnsignedTransaction(Buffer.from(txn, 'base64'))
  const body = { address: voter.addr.toString(), option, at, signedTxn: Buffer.from(t.signTxn(key.sk)).toString('base64') }
  tweak?.(body)
  return post(`/v1/proposals/${id}/vote`, body)
}

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  await db.insertInto('indexer_state').values({ name: 'main', last_round: 1_000n, updated_at: new Date() }).execute()
  await db
    .insertInto('locks')
    .values([
      lockRow(A, 5_000_000n * Q, 400), // over 360 days left, 30 days old: 1x
      lockRow(B, 3_000_000n * Q, 400, { created_at: chainAt(-7 * DAY_SECONDS) }), // 7 days old at the snapshot: 0.5x, 1,500,000
      lockRow(B, 9_000_000n * Q, 5), // ends before any vote: never counts
      lockRow(C, 100_000n * Q, 400), // under the proposal threshold
      lockRow(C, 50_000_000n * Q, 400, { lock_round: 1_500n }), // past the indexed round: after the snapshot
      lockRow(C, 7_000_000n * Q, 400, { withdrawn_at: new Date(), withdraw_round: 990n }), // withdrawn by the snapshot's round
      lockRow(C, 8_000_000n * Q, 400, { asset_id: 42n }), // another token
      lockRow(C, 8_000_000n * Q, 400, { locker_app_id: 78n }), // another locker
      lockRow(G, 40_000_000n * Q, 400, { created_at: chainAt(-600) }), // 10 minutes old at the snapshot: no power yet
    ])
    .execute()
  for (const who of [A, B, C, E, F, G]) cookie[who] = `qwoop_session=${(await createSession(db, who, 'test', Buffer.alloc(32))).token}`
  const algorand = AlgorandClient.defaultLocalNet()
  // the vote routes read suggested params and account lookups: stubbed, no LocalNet needed
  Object.assign(algorand.client.algod, algodStub)
  app = await buildApp({
    db,
    algorand,
    config: {
      origins: [ORIGIN],
      domain: DOMAIN,
      genesisHash: Buffer.from(GENESIS).toString('base64'),
      factoryAppIds: [7n],
      buybackAppId: 2n,
      tinymanAppId: 9n,
      lockerAppId: LOCKER,
      qwoopAssetId: QWOOP,
      governanceSupply: SUPPLY,
      govTeam: TEAM,
      secureCookies: false,
      ipSalt: 'test-salt',
      readCacheMs: 0,
    },
  })
}, 60_000)

afterAll(async () => {
  vi.useRealTimers()
  await app?.close()
  await pool.end()
})

let id = ''

describe('vote power', () => {
  it('shows the rules', async () => {
    const r = (await get('/v1/governance/config')).json()
    expect(r).toMatchObject({
      enabled: true,
      assetId: QWOOP.toString(),
      proposals: { minLockedBps: 100, minLocked: MIN_LOCKED.toString(), supply: SUPPLY.toString(), review: true },
      maxActiveProposals: MAX_ACTIVE_PROPOSALS,
      power: { minDaysLeft: 30, fullDaysLeft: 360, warmupMinDays: 1, warmupFullDays: 14 },
      kinds: {
        poll: { quorumBps: 500, passBps: null, options: { min: 2, max: 5 } },
        standard: { quorumBps: 1_000, passBps: 5_000, passStrict: true, options: ['For', 'Against', 'Abstain'], lockDaysPastEnd: 0, coolingOffDays: 0 },
        critical: { quorumBps: 2_000, passBps: 6_670, passStrict: false, options: ['For', 'Against', 'Abstain'], lockDaysPastEnd: 30, coolingOffDays: 7 },
      },
    })
    // no per-wallet cap anywhere
    expect(JSON.stringify(r)).not.toMatch(/cap/i)
  })
  it('counts only locks of $QWOOP in our locker that outlive the vote, by the time they have left and their age', async () => {
    // a team wallet posts whatever it has locked
    expect((await get(`/v1/governance/power/${A}`)).json()).toMatchObject({ power: (5_000_000n * Q).toString(), locked: (5_000_000n * Q).toString(), team: true, canPropose: true })
    const b = (await get(`/v1/governance/power/${B}`)).json()
    // 7 days and a little old now: a little over half its amount
    expect(BigInt(b.power)).toBeGreaterThanOrEqual(1_500_000n * Q)
    expect(BigInt(b.power)).toBeLessThan(1_510_000n * Q)
    expect(b.canPropose).toBe(true)
    expect(b.locks).toHaveLength(1)
    expect(b.locks[0]).toMatchObject({ durationPpm: 1_000_000 })
    expect(b.locks[0].warmupPpm).toBeGreaterThanOrEqual(500_000)
    // outside the team, 100,000 locked is under the 1% (10M) a submission needs
    expect((await get(`/v1/governance/power/${C}`)).json()).toMatchObject({ power: (100_000n * Q).toString(), locked: (100_000n * Q).toString(), team: false, canPropose: false })
    // a lock made 10 minutes ago has no power yet, but its raw amount (40M, over 1%) lets it submit for review
    expect((await get(`/v1/governance/power/${G}`)).json()).toMatchObject({ power: '0', locked: (40_000_000n * Q).toString(), team: false, canPropose: true, locks: [] })
  })
})

describe('proposals', () => {
  it('needs a session, a team wallet or 1% of the supply locked, and a clean ballot', async () => {
    expect((await post('/v1/proposals', proposal())).statusCode).toBe(401)
    // C has 100,000 locked: the 50M after the indexed round, the 7M withdrawn by it and the locks of
    // another token or locker do not count
    const low = await post('/v1/proposals', proposal(), C)
    expect(low.statusCode).toBe(403)
    expect(low.json()).toMatchObject({ error: 'not_enough_locked', locked: (100_000n * Q).toString(), minLocked: MIN_LOCKED.toString() })
    expect(low.json().message).toMatch(/10,000,000 \$QWOOP \(1% of the supply\)/)
    expect((await post('/v1/proposals', proposal({ options: ['Only one'] }), A)).statusCode).toBe(400)
    expect((await post('/v1/proposals', proposal({ options: ['Yes', 'yes'] }), A)).statusCode).toBe(400)
    expect((await post('/v1/proposals', proposal({ days: 30 }), A)).statusCode).toBe(400)
    expect((await post('/v1/proposals', proposal({ title: 'ok' }), A)).statusCode).toBe(400)
    expect((await post('/v1/proposals', proposal({ kind: 'binding' }), C)).statusCode).toBe(400)
    expect((await post('/v1/proposals', proposal({ kind: undefined }), C)).statusCode).toBe(400)
    // 40M QWOOP locked 10 minutes before: no power yet, but 4% of the supply locked, so it waits for review
    const g = await post('/v1/proposals', proposal(), G)
    expect(g.statusCode).toBe(202)
    expect(g.json()).toMatchObject({ status: 'pending', kind: 'poll', days: 7 })
    expect((await get('/v1/proposals')).json().proposals).toHaveLength(0)
  })

  it('does not open while the indexer trails the chain', async () => {
    chain.tip = 1_000n + GOV_MAX_INDEXER_LAG_ROUNDS + 1n
    const r = await post('/v1/proposals', proposal(), A)
    expect(r.statusCode).toBe(503)
    expect(r.json().error).toBe('indexer_behind')
    chain.tip = 1_002n
    // nor while the node cannot be read: there is no chain time to snapshot at
    chain.down = true
    const down = await post('/v1/proposals', proposal(), A)
    expect(down.statusCode).toBe(503)
    expect(down.json().error).toBe('busy')
    chain.down = false
  })

  it('opens with a snapshot anyone can recount; every wallet counts in full (no cap)', async () => {
    const r = await post('/v1/proposals', proposal(), A)
    expect(r.statusCode).toBe(200)
    id = r.json().id
    // the snapshot's round and time are the chain's (the indexed round, its block time), not the server clock
    expect(r.json()).toMatchObject({ snapshotRound: '1000', snapshotAt: chain.blockTime, endsAt: chain.blockTime + 7 * DAY_SECONDS, wallets: 3 })
    expect(r.json().hash).toMatch(/^[0-9a-f]{64}$/)
    const s = (await get(`/v1/proposals/${id}/snapshot`)).json()
    const total = 5_000_000n * Q + 1_500_000n * Q + 100_000n * Q
    expect(s).toMatchObject({ kind: 'poll', snapshotAt: chain.blockTime, minUnlockAt: chain.blockTime + 7 * DAY_SECONDS, totalPower: total.toString(), hash: r.json().hash })
    expect(s.snapshotHash).toMatch(/^[0-9a-f]{64}$/)
    expect(s.wallets).toHaveLength(3)
    expect(s.wallets.map((x: { address: string }) => x.address)).toEqual([A, B, C])
    const w = Object.fromEntries(s.wallets.map((x: { address: string; power: string }) => [x.address, x]))
    expect(w[A]).toEqual({ address: A, power: (5_000_000n * Q).toString(), locks: [expect.objectContaining({ durationPpm: 1_000_000, warmupPpm: 1_000_000 })] })
    // 7 days old at the snapshot, to the second: exactly half
    expect(w[B].power).toBe((1_500_000n * Q).toString())
    expect(w[B].locks).toEqual([expect.objectContaining({ amount: (3_000_000n * Q).toString(), lockedAt: chain.blockTime - 7 * DAY_SECONDS, durationPpm: 1_000_000, warmupPpm: 500_000, power: (1_500_000n * Q).toString() })])
    expect(w[C].power).toBe((100_000n * Q).toString())
    expect(w[G]).toBeUndefined()
    const p = (await get(`/v1/proposals/${id}`)).json().proposal
    expect(p).toMatchObject({ kind: 'poll', quorumBps: 500, passBps: null, totalPower: total.toString(), result: { final: false, status: 'no-quorum', winner: null, quorumReached: false } })
  })

  it('one proposal per wallet per day', async () => {
    const r = await post('/v1/proposals', proposal({ title: 'A second one today' }), A)
    expect(r.statusCode).toBe(429)
  })

  it('lists it with empty results', async () => {
    expect((await get('/v1/proposals?state=open')).json().proposals[0].transparency).toBeUndefined()
    const l = (await get('/v1/proposals?state=open')).json()
    expect(l.proposals).toHaveLength(1)
    expect(l.proposals[0]).toMatchObject({ id, open: true, votedPower: '0' })
    expect(l.proposals[0].options.map((o: { label: string }) => o.label)).toEqual(['AlgoShield', 'QUESTLY', 'Hold the Lattice'])
  })
})

describe('signed votes', () => {
  it('only wallets in the snapshot vote, on the ballot\'s options', async () => {
    expect((await vote(id, nobody, 0)).statusCode).toBe(403)
    expect((await vote(id, bob, 4)).statusCode).toBe(400)
  })

  it('takes a signed vote, counts its power and publishes the signature', async () => {
    const r = await vote(id, bob, 1)
    expect(r.statusCode).toBe(200)
    const p = (await get(`/v1/proposals/${id}`)).json().proposal
    expect(p.options[1]).toMatchObject({ votes: 1 })
    expect(BigInt(p.votedPower)).toBeGreaterThan(0n)
    const v = (await get(`/v1/proposals/${id}/votes`)).json().votes
    expect(v).toHaveLength(1)
    // anyone can check it: the note and the signature over the transaction
    const st = algosdk.decodeSignedTransaction(Buffer.from(v[0].signedTxn, 'base64'))
    expect(new TextDecoder().decode(st.txn.note)).toBe(voteNote(DOMAIN, BigInt(id), 1, 'QUESTLY', B, v[0].at, p.hash))
    expect(ed25519Verify(algosdk.decodeAddress(v[0].signer).publicKey, st.txn.bytesToSign(), st.sig!)).toBe(true)
  })

  it('refuses a vote signed by another key, one whose note names another option, and a stale one', async () => {
    expect((await vote(id, carol, 0, nobody)).json().error).toBe('signature_invalid')
    const swapped = await vote(id, carol, 0, carol, (b) => {
      b.option = 2
    })
    expect(swapped.json()).toMatchObject({ error: 'vote_txn_mismatch', failed: ['note'] })
    const stale = await vote(id, carol, 0, carol, (b) => {
      b.at -= 3_600
    })
    expect(stale.json().error).toBe('vote_expired')
  })

  it('signs the proposal hash: a vote over another hash is refused, and the proposal cannot change under it', async () => {
    const p = (await get(`/v1/proposals/${id}`)).json().proposal
    expect(p.hash).toMatch(/^[0-9a-f]{64}$/)
    const at = now()
    const forged = await post(`/v1/proposals/${id}/vote`, { address: C, option: 0, at, signedTxn: signedNote(carol, voteNote(DOMAIN, BigInt(id), 0, 'AlgoShield', C, at, '0'.repeat(64))) })
    expect(forged.statusCode).toBe(401)
    expect(forged.json()).toMatchObject({ error: 'vote_txn_mismatch', failed: ['note'] })
    // the database refuses any change to what was voted on, the owner included; hiding stays possible
    await expect(db.updateTable('proposals').set({ title: 'Which project do we drop this month?' }).where('id', '=', BigInt(id)).execute()).rejects.toThrow(/never change/)
    await expect(db.updateTable('proposals').set({ ends_at: day(30) }).where('id', '=', BigInt(id)).execute()).rejects.toThrow(/never change/)
    await expect(db.updateTable('proposal_power').set({ power: '1' }).where('proposal_id', '=', BigInt(id)).execute()).rejects.toThrow(/never changes/)
    // and if a row were changed behind the database's back (triggers off), the API checks the hash again
    const c = await pool.connect()
    try {
      await c.query(`set session_replication_role = replica`)
      await c.query(`update qwoop.proposals set body = 'Pick one; the team does nothing.' where id = $1`, [id])
      const changed = await vote(id, carol, 0)
      expect(changed.statusCode).toBe(409)
      expect(changed.json().error).toBe('proposal_changed')
      await c.query(`update qwoop.proposals set body = $2 where id = $1`, [id, p.body])
    } finally {
      await c.query(`reset session_replication_role`)
      c.release()
    }
  })

  it('takes the key a rekeyed wallet signs with', async () => {
    rekeyed.set(C, B)
    expect((await vote(id, carol, 0, carol)).json().error).toBe('signature_invalid')
    expect((await vote(id, carol, 0, bob)).statusCode).toBe(200)
    rekeyed.delete(C)
  })

  it('a newer vote replaces the old one; replaying the old signature does not', async () => {
    const before = (await get(`/v1/proposals/${id}/votes`)).json().votes.find((x: { voter: string }) => x.voter === B)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5_000 })
    expect((await vote(id, bob, 2)).statusCode).toBe(200)
    const replay = await post(`/v1/proposals/${id}/vote`, { address: B, option: before.option, at: before.at, signedTxn: before.signedTxn })
    expect(replay.statusCode).toBe(409)
    const p = (await get(`/v1/proposals/${id}`)).json().proposal
    expect(p.options.map((o: { votes: number }) => o.votes)).toEqual([1, 0, 1])
  })

  it('refuses a vote dated after the end, even inside the clock skew', async () => {
    const p = (await get(`/v1/proposals/${id}`)).json().proposal
    vi.useFakeTimers({ toFake: ['Date'], now: (p.endsAt - 30) * 1_000 })
    const at = p.endsAt + 10 // 40 s from the server's clock: inside VOTE_CLOCK_SKEW_SECONDS, but after the end
    const late = await post(`/v1/proposals/${id}/vote`, { address: A, option: 0, at, signedTxn: signedNote(whale, voteNote(DOMAIN, BigInt(id), 0, 'AlgoShield', A, at, p.hash)) })
    expect(late.statusCode).toBe(410)
    expect(late.json().error).toBe('signed_after_end')
    // the database refuses it on its own as well
    await expect(
      db.insertInto('proposal_votes').values({ proposal_id: BigInt(id), voter: A, option: 0, power: '1', signed_at: BigInt(p.endsAt), signer: A, signed_txn: 'x', proposal_hash: p.hash }).execute(),
    ).rejects.toThrow(/outside the vote/)
    await expect(
      db.insertInto('proposal_votes').values({ proposal_id: BigInt(id), voter: A, option: 0, power: '1', signed_at: BigInt(p.snapshotAt - 1), signer: A, signed_txn: 'x', proposal_hash: p.hash }).execute(),
    ).rejects.toThrow(/outside the vote/)
    await expect(
      db.insertInto('proposal_votes').values({ proposal_id: BigInt(id), voter: A, option: 0, power: '1', signed_at: BigInt(p.endsAt - 60), signer: A, signed_txn: 'x', proposal_hash: 'f'.repeat(64) }).execute(),
    ).rejects.toThrow(/hash/)
    // a vote dated before the end still counts
    expect((await vote(id, whale, 0)).statusCode).toBe(200)
  })

  it('closes when the vote ends, and a hidden proposal is gone', async () => {
    vi.setSystemTime(Date.now() + 8 * DAY_SECONDS * 1000)
    expect((await vote(id, whale, 0)).statusCode).toBe(410)
    expect((await get('/v1/proposals?state=closed')).json().proposals).toHaveLength(1)
    vi.useRealTimers()
    await db.updateTable('proposals').set({ hidden_at: new Date(), hidden_reason: 'test' }).where('id', '=', BigInt(id)).execute()
    expect((await get(`/v1/proposals/${id}`)).statusCode).toBe(404)
    expect((await get('/v1/proposals')).json().proposals).toHaveLength(0)
  })
})

const H = 'a'.repeat(64)
/** A proposal row written straight to the database (the API's columns), open for 3 days from now. */
const proposalSql = `insert into qwoop.proposals (locker_app_id, asset_id, author, kind, quorum_bps, pass_bps, title, body, options, snapshot_round, snapshot_at, ends_at, total_power, snapshot_hash, content_hash)
  values (77, 1, $1, 'poll', 500, null, 'Role test', 'x', array['a','b'], 1, now() - interval '1 minute', now() + interval '3 days', 1, '${H}', '${H}') returning id`

/** Runs `f` as qwoop_api in a transaction that is rolled back; returns the error message, or 'allowed'. */
async function asApi(f: (c: import('pg').PoolClient) => Promise<unknown>): Promise<string> {
  const c = await pool.connect()
  try {
    await c.query('begin')
    await c.query('set local role qwoop_api')
    await f(c)
    return 'allowed'
  } catch (e) {
    return (e as Error).message
  } finally {
    await c.query('rollback')
    c.release()
  }
}

describe('kinds, the open-proposal limit and the transparency card', () => {
  let crit = ''
  type W = { address: string; power: string }
  beforeAll(async () => {
    await db
      .insertInto('locks')
      .values([
        lockRow(Dv, 1_000n * Q, 36), // 36 days left: counts in a 7-day standard vote, not in a critical one (it needs 37)
        lockRow(E, 2_000_000n * Q, 400),
        lockRow(F, 2_000_000n * Q, 400),
      ])
      .execute()
  })

  it('a critical proposal has the fixed ballot and its thresholds, and counts only locks that run 30 days past its end', async () => {
    const r = await post('/v1/proposals', { kind: 'critical', title: 'Move the treasury DCA to weekly buys?', body: 'Critical: it changes how the treasury buys.', options: ['ignored', 'too'], days: 7 }, B)
    expect(r.statusCode).toBe(200)
    crit = r.json().id
    const p = (await get(`/v1/proposals/${crit}`)).json().proposal
    const endsAt = chain.blockTime + 7 * DAY_SECONDS
    expect(p).toMatchObject({ kind: 'critical', quorumBps: 2_000, passBps: 6_670, endsAt, minUnlockAt: endsAt + 30 * DAY_SECONDS, result: { status: 'no-quorum', implementNotBefore: endsAt + 7 * DAY_SECONDS } })
    expect(p.options.map((o: { label: string }) => o.label)).toEqual(['For', 'Against', 'Abstain'])
    const s = (await get(`/v1/proposals/${crit}/snapshot`)).json()
    expect(s.wallets.map((w: W) => w.address).sort()).toEqual([A, B, C, E, F].sort())
    expect(s.totalPower).toBe((5_000_000n * Q + 1_500_000n * Q + 100_000n * Q + 4_000_000n * Q).toString())
  })

  it('a standard proposal counts the lock the critical one leaves out, by its time left', async () => {
    const r = await post('/v1/proposals', { kind: 'standard', title: 'List QUESTLY on the home page?', body: 'Standard: For, Against or Abstain.', days: 7 }, E)
    expect(r.statusCode).toBe(200)
    const s = (await get(`/v1/proposals/${r.json().id}/snapshot`)).json()
    const d = s.wallets.find((w: W) => w.address === Dv)
    // a little over 36 days left: a little over 6/330 of 1,000 QWOOP (18.18)
    expect(BigInt(d.power)).toBeGreaterThan(18_180_000n)
    expect(BigInt(d.power)).toBeLessThan(18_200_000n)
    expect((await get(`/v1/proposals/${r.json().id}`)).json().proposal).toMatchObject({ kind: 'standard', quorumBps: 1_000, passBps: 5_000, result: { implementNotBefore: null } })
  })

  it(`opens at most ${MAX_ACTIVE_PROPOSALS} proposals at a time for the token`, async () => {
    // 2 open now (the critical and the standard ones); 3 more written straight to the database
    const ours = proposalSql.replace('values (77, 1,', `values (77, ${QWOOP},`)
    const extra: string[] = []
    for (let i = 0; i < 3; i++) extra.push((await pool.query(ours, [C])).rows[0].id)
    const r = await post('/v1/proposals', proposal({ title: 'A sixth open proposal' }), F)
    expect(r.statusCode).toBe(409)
    expect(r.json()).toMatchObject({ error: 'too_many_open' })
    expect(r.json().message).toMatch(/5 open proposals/)
    // a hidden one does not count
    await db.updateTable('proposals').set({ hidden_at: new Date(), hidden_reason: 'test' }).where('id', '=', BigInt(extra[0]!)).execute()
    expect((await post('/v1/proposals', proposal({ title: 'A fifth open proposal' }), F)).statusCode).toBe(200)
    await db.updateTable('proposals').set({ hidden_at: new Date(), hidden_reason: 'test' }).where('id', 'in', extra.slice(1).map(BigInt)).execute()
  })

  it('shows the transparency card: per option power, wallets and lock time left; top shares; Nakamoto', async () => {
    expect((await vote(crit, whale, 0)).statusCode).toBe(200) // For, 5,000,000
    expect((await vote(crit, bob, 1)).statusCode).toBe(200) // Against, 1,500,000
    expect((await vote(crit, carol, 2)).statusCode).toBe(200) // Abstain, 100,000
    const p = (await get(`/v1/proposals/${crit}`)).json().proposal
    // 6.6M of 10.6M voted (over the 20% quorum); For is 5 / 6.5 of For + Against (over 66.7%)
    expect(p.result).toMatchObject({ final: false, status: 'passed', quorumReached: true, turnoutBps: 6_226, forBps: 7_692 })
    const t = p.transparency
    expect(t).toMatchObject({ eligibleWallets: 5, voters: 3, votedPower: (6_600_000n * Q).toString(), top1Bps: 7_575, top3Bps: 10_000, nakamoto: 1 })
    expect(t.options.map((o: { power: string; wallets: number }) => [o.power, o.wallets])).toEqual([
      [(5_000_000n * Q).toString(), 1],
      [(1_500_000n * Q).toString(), 1],
      [(100_000n * Q).toString(), 1],
    ])
    for (const o of t.options) expect(o.avgLockDaysLeft).toBeCloseTo(400, 0)
    // nothing about a cap
    expect(JSON.stringify(p)).not.toMatch(/cap/i)
  })

  it('the snapshot query counts a lock withdrawn after the snapshot\'s round, so a recount gives the same snapshot', async () => {
    const T = 555n
    const at = (round: bigint | null) => ({ asset_id: T, withdrawn_at: round === null ? null : new Date(), withdraw_round: round })
    await db
      .insertInto('locks')
      .values([lockRow(A, 10n * Q, 400, at(null)), lockRow(B, 20n * Q, 400, at(1_500n)), lockRow(C, 30n * Q, 400, at(1_000n)), lockRow(E, 40n * Q, 400, at(990n))])
      .execute()
    const owners = async (round: bigint) =>
      (await snapshotLocks(db, { lockerAppId: LOCKER, assetId: T, round, minUnlockAt: now() + 7 * DAY_SECONDS })).map((l) => l.owner).sort()
    // at round 1000: the lock withdrawn at 1500 was still locked; the ones withdrawn at 1000 and 990 were not
    expect(await owners(1_000n)).toEqual([A, B].sort())
    expect(await owners(2_000n)).toEqual([A])
    expect((await snapshotLocks(db, { lockerAppId: LOCKER, assetId: T, round: 1_000n, minUnlockAt: now() + 7 * DAY_SECONDS })).every((l) => l.withdrawnAt === null)).toBe(true)
  })

  it('the database keeps a kind and its rules together', async () => {
    const std = proposalSql.replace(`'poll', 500, null,`, `'standard', 1000, 5000,`)
    await expect(pool.query(std, [A])).rejects.toThrow(/proposals_kind_rules/)
    await expect(pool.query(std.replace(`array['a','b']`, `array['For','Against','Abstain']`), [A])).resolves.toBeDefined()
    await expect(pool.query(proposalSql.replace(`'poll', 500, null,`, `'poll', 500, 5000,`), [A])).rejects.toThrow(/proposals_kind_rules/)
    await expect(pool.query(proposalSql.replace(`'poll', 500, null,`, `'binding', 500, null,`), [A])).rejects.toThrow(/check/)
  })
})

describe('the api role', () => {
  let old = ''
  beforeAll(async () => {
    // a proposal opened in an earlier transaction, with one wallet and its vote
    const c = await pool.connect()
    try {
      old = (await c.query(proposalSql, [A])).rows[0].id
      await c.query(`insert into qwoop.proposal_power (proposal_id, owner, power, locks) values ($1, $2, 1, '[]'), ($1, $3, 1, '[]')`, [old, A, B])
      await c.query(`insert into qwoop.proposal_votes (proposal_id, voter, option, power, signed_at, signer, signed_txn, proposal_hash) values ($1, $2, 0, 1, extract(epoch from now())::bigint, $2, 'x', '${H}')`, [old, A])
    } finally {
      c.release()
    }
  })

  it('writes a proposal, its snapshot and a vote in one go (identity column included) under RLS', async () => {
    expect(
      await asApi(async (c) => {
        const p = await c.query(proposalSql, [A])
        await c.query(`insert into qwoop.proposal_power (proposal_id, owner, power, locks) values ($1, $2, 1, '[]')`, [p.rows[0].id, A])
        await c.query(`insert into qwoop.proposal_votes (proposal_id, voter, option, power, signed_at, signer, signed_txn, proposal_hash) values ($1, $2, 0, 1, extract(epoch from now())::bigint, $2, 'x', '${H}')`, [p.rows[0].id, A])
      }),
    ).toBe('allowed')
  })

  it('changes a vote, never its power', async () => {
    expect(await asApi((c) => c.query(`update qwoop.proposal_votes set option = 1, signed_at = signed_at + 1, updated_at = now() where proposal_id = $1`, [old]))).toBe('allowed')
    expect(await asApi((c) => c.query(`update qwoop.proposal_votes set power = 2 where proposal_id = $1`, [old]))).toMatch(/permission denied/)
  })

  it('never updates a proposal or its snapshot, nor adds power to a proposal already open', async () => {
    expect(await asApi((c) => c.query(`update qwoop.proposals set title = 'Changed' where id = $1`, [old]))).toMatch(/permission denied/)
    expect(await asApi((c) => c.query(`update qwoop.proposals set hidden_at = now() where id = $1`, [old]))).toMatch(/permission denied/)
    expect(await asApi((c) => c.query(`update qwoop.proposal_power set power = 1 where proposal_id = $1`, [old]))).toMatch(/permission denied/)
    expect(await asApi((c) => c.query(`delete from qwoop.proposal_votes where proposal_id = $1`, [old]))).toMatch(/permission denied/)
    expect(await asApi((c) => c.query(`insert into qwoop.proposal_power (proposal_id, owner, power, locks) values ($1, $2, 5, '[]')`, [old, B]))).toMatch(/row-level security/)
  })

  it('writes only a fresh, visible proposal with its hashes, and votes only while it is open', async () => {
    const hidden = proposalSql.replace('(locker_app_id,', '(hidden_at, locker_app_id,').replace('values (77,', 'values (now(), 77,')
    expect(await asApi((c) => c.query(hidden, [A]))).toMatch(/row-level security/)
    const noHash = proposalSql.replace(`'${H}') returning`, 'null) returning')
    expect(await asApi((c) => c.query(noHash, [A]))).toMatch(/row-level security/)
    const ended = proposalSql.replace(`now() + interval '3 days'`, `now() - interval '1 second'`).replace(`now() - interval '1 minute'`, `now() - interval '2 days'`)
    expect(await asApi((c) => c.query(ended, [A]))).toMatch(/row-level security/)
    // a proposal whose end has passed takes no vote from the API, whatever the vote says
    const c = await pool.connect()
    try {
      await c.query(`set session_replication_role = replica`)
      await c.query(`update qwoop.proposals set ends_at = now() - interval '1 second' where id = $1`, [old])
    } finally {
      await c.query(`reset session_replication_role`)
      c.release()
    }
    // an update sees no row of a closed proposal; an insert is refused
    expect(
      await asApi(async (c2) => {
        const r = await c2.query(`update qwoop.proposal_votes set option = 1 where proposal_id = $1`, [old])
        if (r.rowCount !== 0) throw new Error(`updated ${r.rowCount} rows`)
      }),
    ).toBe('allowed')
    const late = `insert into qwoop.proposal_votes (proposal_id, voter, option, power, signed_at, signer, signed_txn, proposal_hash) values ($1, $2, 0, 1, extract(epoch from now())::bigint - 30, $2, 'x', '${H}')`
    expect(await asApi((c2) => c2.query(late, [old, B]))).toMatch(/row-level security/)
  })
})

describe('the snapshot is written in chunks, in one transaction', () => {
  const wallets = (n: number, bad = false): WalletPower[] =>
    Array.from({ length: n }, (_, i) => {
      const v = bad && i === n - 1 ? 0n : BigInt(i + 1)
      return { owner: algosdk.generateAccount().addr.toString(), power: v, locks: [{ lockId: BigInt(i), amount: v, lockedAt: 0, unlockAt: 1, durationPpm: 1_000_000, warmupPpm: 1_000_000, power: v }] }
    })

  it('runs one INSERT per chunk and writes every wallet', async () => {
    const pid = BigInt((await pool.query(proposalSql, [A])).rows[0].id)
    const n = await db.transaction().execute((tx) => insertSnapshotPower(tx, pid, wallets(5), 2))
    expect(n).toBe(3)
    expect((await db.selectFrom('proposal_power').select('owner').where('proposal_id', '=', pid).execute()).length).toBe(5)
  })

  it('a failed chunk leaves nothing behind', async () => {
    const pid = BigInt((await pool.query(proposalSql, [A])).rows[0].id)
    await expect(db.transaction().execute((tx) => insertSnapshotPower(tx, pid, wallets(5, true), 2))).rejects.toThrow(/check/)
    expect((await db.selectFrom('proposal_power').select('owner').where('proposal_id', '=', pid).execute()).length).toBe(0)
  })
})

describe('governance switched off at start (a clawback on the vote token)', () => {
  it('answers enabled: false', async () => {
    const off = await buildApp({
      db,
      algorand: AlgorandClient.defaultLocalNet(),
      config: {
        origins: [ORIGIN],
        domain: DOMAIN,
        genesisHash: Buffer.from(GENESIS).toString('base64'),
        factoryAppIds: [7n],
        buybackAppId: 2n,
        tinymanAppId: 9n,
        lockerAppId: LOCKER,
        qwoopAssetId: QWOOP,
        governanceOffReason: 'clawback',
        secureCookies: false,
        ipSalt: 'test-salt',
        readCacheMs: 0,
      },
    })
    try {
      expect((await off.inject({ method: 'GET', url: '/v1/governance/config' })).json()).toEqual({ enabled: false })
      expect((await off.inject({ method: 'GET', url: '/v1/proposals' })).json()).toEqual({ enabled: false })
    } finally {
      await off.close()
    }
  })
})

/**
 * 17 Dec: governance only for $QWOOP; the team's proposals open at once; anyone else submits one with
 * 1% of the supply locked past the end, and it waits, unseen, for the team's review (approve: the vote
 * opens with its snapshot at the approval; reject: the author sees the reason). Falcon accounts vote.
 */
describe('team proposals, the review queue and Falcon votes', () => {
  const lead = algosdk.generateAccount() // a team wallet that has not posted today
  const holder = algosdk.generateAccount() // 12M locked for 400 days: over 1%
  const small = algosdk.generateAccount() // 9,999,999 locked: just under 1%
  const short = algosdk.generateAccount() // 20M ending in 5 days + 1M for 400: only the 1M runs past a 7-day vote
  const mid = algosdk.generateAccount() // 12M ending in 20 days: enough for a 7-day poll, not for a critical vote
  const quitter = algosdk.generateAccount() // 15M locked, withdrawn before the approval
  const late = algosdk.generateAccount() // locks after the submission, before the approval
  const falconKey = falcon1024.generateKey()
  const falconSigner = (sendingAddress?: algosdk.Address) =>
    algosdk.addressWithSignersFromRawFalcon1024Signer({ falcon1024PublicKey: falconKey.publicKey, falcon1024Signer: async (m: Uint8Array) => falcon1024.signCompressed(falconKey.privateKey, m) }, sendingAddress)
  const falc = falconSigner() // a native Falcon account (Pera Quantum)
  const upgraded = algosdk.generateAccount() // an ed25519 account rekeyed to the Falcon key
  const L = lead.addr.toString()
  const H1 = holder.addr.toString()
  const S = small.addr.toString()
  const SH = short.addr.toString()
  const M = mid.addr.toString()
  const QU = quitter.addr.toString()
  const LA = late.addr.toString()
  const FA = falc.address.toString()
  const UP = upgraded.addr.toString()
  const scope = { lockerAppId: LOCKER, assetId: QWOOP }
  // the review runs outside the app (scripts/gov-review.ts), on the same stub chain
  const chainReader = algodStub as unknown as ChainReader
  let teamId = ''
  let requestId = ''

  /** Asks for the vote transaction and signs it with a Falcon key; `tamper` flips a bit of the signature. */
  async function falconVote(id: string, voter: string, option: number, acct: ReturnType<typeof falconSigner>, tamper = false) {
    const r = await post(`/v1/proposals/${id}/vote/txn`, { address: voter, option })
    if (r.statusCode !== 200) return r
    const { txn, at } = r.json() as { txn: string; at: number }
    const [blob] = await acct.txnSigner([algosdk.decodeUnsignedTransaction(Buffer.from(txn, 'base64'))], [0])
    let signed = blob!
    if (tamper) {
      const st = algosdk.decodeSignedTransaction(signed)
      const sig = new Uint8Array(st.pqsig!.sig)
      sig[40] = sig[40]! ^ 1
      signed = algosdk.encodeMsgpack(new algosdk.SignedTransaction({ txn: st.txn, pqsig: { ...st.pqsig!, sig } }))
    }
    return post(`/v1/proposals/${id}/vote`, { address: voter, option, at, signedTxn: Buffer.from(signed).toString('base64') })
  }

  beforeAll(async () => {
    vi.useRealTimers()
    chain.blockTime = now() - 100
    extraWallets.push(L, H1, S, SH, M, QU, LA, FA, UP)
    // the earlier tests leave proposals open: hide them, so the open-proposal limit starts from 0
    await db.updateTable('proposals').set({ hidden_at: new Date(), hidden_reason: 'test reset' }).where('hidden_at', 'is', null).execute()
    await db
      .insertInto('locks')
      .values([
        lockRow(H1, 12_000_000n * Q, 400),
        lockRow(S, MIN_LOCKED - 1n, 400),
        lockRow(SH, 20_000_000n * Q, 5),
        lockRow(SH, 1_000_000n * Q, 400),
        lockRow(M, 12_000_000n * Q, 20),
        lockRow(QU, 15_000_000n * Q, 400),
        lockRow(FA, 2_000_000n * Q, 400),
        lockRow(UP, 1_000_000n * Q, 400),
      ])
      .execute()
    for (const who of [L, H1, S, SH, M, QU, LA, FA, UP]) cookie[who] = `qwoop_session=${(await createSession(db, who, 'test', Buffer.alloc(32))).token}`
    // the app reads the team at build: a second app with the lead in it, on the same database
    await app.close()
    const algorand = AlgorandClient.defaultLocalNet()
    Object.assign(algorand.client.algod, algodStub)
    app = await buildApp({
      db,
      algorand,
      config: {
        origins: [ORIGIN],
        domain: DOMAIN,
        genesisHash: Buffer.from(GENESIS).toString('base64'),
        factoryAppIds: [7n],
        buybackAppId: 2n,
        tinymanAppId: 9n,
        lockerAppId: LOCKER,
        qwoopAssetId: QWOOP,
        governanceSupply: SUPPLY,
        govTeam: [...TEAM, L],
        secureCookies: false,
        ipSalt: 'test-salt',
        readCacheMs: 0,
      },
    })
  })

  it('refuses a proposal for any token other than $QWOOP', async () => {
    const r = await post('/v1/proposals', { ...proposal(), assetId: '729843592' }, L)
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ error: 'asset_not_governed', message: 'Proposals are only for $QWOOP for now.' })
    // the review queue takes none either
    expect((await post('/v1/proposals', { ...proposal(), assetId: 42 }, H1)).json().error).toBe('asset_not_governed')
    expect(await pendingRequests(db, scope)).toHaveLength(1) // G's, from earlier
  })

  it('a team proposal opens at once, with its snapshot', async () => {
    const r = await post('/v1/proposals', { ...proposal({ title: 'Which project do we back in January?' }), assetId: QWOOP.toString() }, L)
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ status: 'open', snapshotAt: chain.blockTime, endsAt: chain.blockTime + 7 * DAY_SECONDS })
    teamId = r.json().id
    const listed = (await get('/v1/proposals?state=open')).json().proposals
    expect(listed.map((p: { id: string }) => p.id)).toEqual([teamId])
    const s = (await get(`/v1/proposals/${teamId}/snapshot`)).json()
    expect(s.wallets.map((w: { address: string }) => w.address)).toEqual(expect.arrayContaining([FA, UP, H1]))
  })

  it('outside the team, under 1% locked past the end is refused, and a lock ending before the end does not count', async () => {
    const s = await post('/v1/proposals', proposal(), S)
    expect(s.statusCode).toBe(403)
    expect(s.json()).toMatchObject({ error: 'not_enough_locked', locked: (MIN_LOCKED - 1n).toString() })
    const sh = await post('/v1/proposals', proposal(), SH)
    expect(sh.statusCode).toBe(403)
    // the 20M ends in 5 days, before a 7-day vote would: only the 1M counts
    expect(sh.json()).toMatchObject({ error: 'not_enough_locked', locked: (1_000_000n * Q).toString() })
    // 12M ending in 20 days: not 30 days past a critical vote's end; enough for a poll
    const crit = await post('/v1/proposals', { kind: 'critical', title: 'Change the treasury rules?', body: 'Critical.', days: 7 }, M)
    expect(crit.statusCode).toBe(403)
    expect(crit.json()).toMatchObject({ error: 'not_enough_locked', locked: '0' })
    expect(crit.json().message).toMatch(/plus 30 days for a critical one/)
    expect((await post('/v1/proposals', proposal({ title: 'A poll from a 20-day lock' }), M)).statusCode).toBe(202)
  })

  it('with 1% locked, a proposal waits for review: invisible to others, shown to its author', async () => {
    const r = await post('/v1/proposals', proposal({ title: 'Burn the next treasury buy?', options: ['Burn it', 'Keep it'] }), H1)
    expect(r.statusCode).toBe(202)
    expect(r.json()).toMatchObject({ status: 'pending' })
    requestId = r.json().requestId
    // not public: not in the list, not counted as open, no snapshot
    const all = (await get('/v1/proposals')).json().proposals
    expect(all.map((p: { title: string }) => p.title)).not.toContain('Burn the next treasury buy?')
    expect(await openCount(db, QWOOP)).toBe(1)
    // its author sees it with its status; another wallet and no session do not
    const mine = (await get('/v1/proposals/mine', H1)).json()
    expect(mine.requests).toEqual([expect.objectContaining({ id: requestId, status: 'pending', title: 'Burn the next treasury buy?', options: ['Burn it', 'Keep it'], rejectReason: null, proposalId: null })])
    expect((await get('/v1/proposals/mine', L)).json().requests).toEqual([])
    expect((await get('/v1/proposals/mine')).statusCode).toBe(401)
    // one a day, requests included
    expect((await post('/v1/proposals', proposal({ title: 'And another one' }), H1)).statusCode).toBe(429)
  })

  it('approve: the vote opens at the approval, with the snapshot taken then and the length the author chose', async () => {
    // a lock made after the submission (by the approval's round) is in the approval's snapshot
    await db.insertInto('locks').values(lockRow(LA, 3_000_000n * Q, 400)).execute()
    chain.blockTime = now() - 20
    const r = await approveRequest(db, chainReader, scope, BigInt(requestId), MIN_LOCKED)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r).toMatchObject({ kind: 'poll', snapshotAt: chain.blockTime, endsAt: chain.blockTime + 7 * DAY_SECONDS, snapshotRound: 1_000n })
    const p = (await get(`/v1/proposals/${r.id}`)).json().proposal
    expect(p).toMatchObject({ author: H1, title: 'Burn the next treasury buy?', snapshotAt: chain.blockTime, endsAt: chain.blockTime + 7 * DAY_SECONDS, open: true })
    const s = (await get(`/v1/proposals/${r.id}/snapshot`)).json()
    expect(s.wallets.map((w: { address: string }) => w.address)).toEqual(expect.arrayContaining([H1, LA]))
    // the author sees it approved, with the proposal it opened; it can be voted on
    expect((await get('/v1/proposals/mine', H1)).json().requests[0]).toMatchObject({ status: 'approved', proposalId: r.id.toString() })
    expect((await vote(r.id.toString(), holder, 0)).statusCode).toBe(200)
    // decided once
    expect(await approveRequest(db, chainReader, scope, BigInt(requestId), MIN_LOCKED)).toMatchObject({ ok: false, error: 'not_pending' })
    expect(await rejectRequest(db, scope, BigInt(requestId), 'late')).toMatchObject({ ok: false, error: 'not_pending' })
  })

  it('approve is refused when the author withdrew the lock in the meantime; reject shows its reason to the author', async () => {
    const sub = await post('/v1/proposals', proposal({ title: 'List my token on the home page?' }), QU)
    expect(sub.statusCode).toBe(202)
    const qid = BigInt(sub.json().requestId)
    await db.updateTable('locks').set({ withdrawn_at: new Date(), withdraw_round: 999n }).where('owner', '=', QU).execute()
    const before = await openCount(db, QWOOP)
    const r = await approveRequest(db, chainReader, scope, qid, MIN_LOCKED)
    expect(r).toMatchObject({ ok: false, status: 403, error: 'not_enough_locked', locked: 0n })
    // nothing opened, the request is still pending
    expect(await openCount(db, QWOOP)).toBe(before)
    expect((await requestById(db, scope, qid))?.status).toBe('pending')
    expect(await rejectRequest(db, scope, qid, '')).toMatchObject({ ok: false, error: 'bad_request' })
    expect(await rejectRequest(db, scope, qid, 'The lock behind it was withdrawn; promotion requests go through /verify.')).toEqual({ ok: true })
    const mine = (await get('/v1/proposals/mine', QU)).json().requests
    expect(mine[0]).toMatchObject({ status: 'rejected', rejectReason: 'The lock behind it was withdrawn; promotion requests go through /verify.', proposalId: null })
    expect(await approveRequest(db, chainReader, scope, qid, MIN_LOCKED)).toMatchObject({ ok: false, error: 'not_pending' })
    expect(await approveRequest(db, chainReader, scope, 999_999n, MIN_LOCKED)).toMatchObject({ ok: false, error: 'not_found' })
  })

  it('the database keeps a request as submitted and its decision final', async () => {
    const [m] = await pendingRequests(db, scope).then((rs) => rs.filter((r) => r.author === M))
    expect(m).toBeDefined()
    await expect(db.updateTable('proposal_requests').set({ title: 'Changed while waiting' }).where('id', '=', BigInt(m!.id)).execute()).rejects.toThrow(/never changes/)
    // an approval must name the proposal that opened from this very request
    await expect(
      db.updateTable('proposal_requests').set({ status: 'approved', proposal_id: BigInt(teamId), reviewed_at: new Date() }).where('id', '=', BigInt(m!.id)).execute(),
    ).rejects.toThrow(/not this request/)
    // the API login writes a request only as pending, and only its decision afterwards
    expect(await asApi((c) => c.query(`update qwoop.proposal_requests set locked = 1 where id = $1`, [m!.id]))).toMatch(/permission denied/)
    expect(await asApi((c) => c.query(`delete from qwoop.proposal_requests where id = $1`, [m!.id]))).toMatch(/permission denied/)
    const ins = `insert into qwoop.proposal_requests (locker_app_id, asset_id, author, kind, title, body, options, days, locked, status, reject_reason, reviewed_at) values (77, ${QWOOP}, $1, 'poll', 'Pre-approved', 'x', array['a','b'], 7, 0, 'rejected', 'no', now())`
    expect(await asApi((c) => c.query(ins, [S]))).toMatch(/row-level security/)
    expect(await asApi((c) => c.query(`update qwoop.proposal_requests set status = 'rejected', reject_reason = 'test', reviewed_at = now() where id = $1`, [m!.id]))).toBe('allowed')
  })

  it('the review command lists, shows, rejects and posts for the team', async () => {
    const deps = { db, algod: chainReader, scope, minLocked: MIN_LOCKED, team: [L], readFile: async () => JSON.stringify({ kind: 'standard', title: 'Weekly treasury DCA?', body: 'Standard vote.', days: 5 }) }
    const list = await runReview(['list'], deps)
    expect(list.code).toBe(0)
    expect(list.lines.join('\n')).toMatch(/\[pending\] poll, 7 days: A poll from a 20-day lock/)
    const mReq = (await pendingRequests(db, scope)).find((r) => r.author === M)!
    const show = await runReview(['show', mReq.id], deps)
    expect(show.lines.join('\n')).toMatch(/needs 10,000,000\): approve would open it/)
    expect((await runReview(['reject', mReq.id, 'Duplicate', 'of', '#1'], deps)).lines).toEqual([`Request ${mReq.id} rejected: Duplicate of #1`])
    expect((await runReview(['approve', 'x'], deps)).code).toBe(1)
    expect((await runReview(['nope'], deps)).lines[0]).toMatch(/^usage:/)
    const posted = await runReview(['propose', 'proposal.json'], deps)
    expect(posted.code).toBe(0)
    expect(posted.lines[0]).toMatch(/^Team proposal posted: proposal \d+ is open, standard/)
    // only a team wallet authors one
    const other = await runReview(['propose', 'p.json'], { ...deps, readFile: async () => JSON.stringify({ author: H1, kind: 'poll', title: 'Not ours', body: 'x', options: ['a', 'b'], days: 3 }) })
    expect(other).toEqual({ code: 1, lines: ['The author must be a team wallet (QWOOP_GOV_TEAM).'] })
  })

  it('a Falcon account votes; a tampered Falcon signature is refused', async () => {
    const bad = await falconVote(teamId, FA, 1, falc, true)
    expect(bad.statusCode).toBe(401)
    expect(bad.json()).toMatchObject({ error: 'signature_invalid' })
    expect(bad.json().message).toBeTruthy()
    const ok = await falconVote(teamId, FA, 1, falc)
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ ok: true, option: 1, power: (2_000_000n * Q).toString() })
    const v = (await get(`/v1/proposals/${teamId}/votes`)).json().votes.find((x: { voter: string }) => x.voter === FA)
    // longer than the old 4,000-character limit, and anyone can check it the same way
    expect(v.signedTxn.length).toBeGreaterThan(4_000)
    expect(v.signedTxn.length).toBeLessThan(6_000)
    expect(v.signer).toBe(FA)
    expect(signatureCheck(algosdk.decodeSignedTransaction(Buffer.from(v.signedTxn, 'base64')), algosdk.Address.fromString(FA))).toBe('ok')
  })

  it('a Falcon vote with the fee Pera adds is taken and published only after its last valid round', async () => {
    // what the phone does since 19 Dec: the wallet sets a fee on what a Falcon account signs
    const withFee = async (fee: bigint, acct: ReturnType<typeof falconSigner> | null, voter: string, option: number) => {
      const r = await post(`/v1/proposals/${teamId}/vote/txn`, { address: voter, option })
      expect(r.statusCode).toBe(200)
      const { txn, at } = r.json() as { txn: string; at: number }
      const t = algosdk.decodeUnsignedTransaction(Buffer.from(txn, 'base64'))
      t.fee = fee
      const signed = acct ? (await acct.txnSigner([t], [0]))[0]! : t.signTxn(holder.sk)
      return { res: await post(`/v1/proposals/${teamId}/vote`, { address: voter, option, at, signedTxn: Buffer.from(signed).toString('base64') }), lastValid: t.lastValid }
    }
    // the previous test's vote from the same account: a new one must be signed later than it, and on a fast
    // runner both land in the same second (409 newer_vote), so this test starts without it
    await db.deleteFrom('proposal_votes').where('proposal_id', '=', teamId).where('voter', '=', FA).execute()
    // over the 0.01 ALGO cap: refused, on the fee alone
    expect((await withFee(10_001n, falc, FA, 2)).res.json()).toMatchObject({ error: 'vote_txn_mismatch', failed: ['fee'] })
    // an ed25519 signature never carries a fee (the holder is in the snapshot)
    expect((await withFee(3_000n, null, H1, 0)).res.json()).toMatchObject({ error: 'vote_txn_mismatch', failed: ['fee'] })
    // Pera's 3,000 microALGO on a Falcon signature: taken, and its power counted
    const { res, lastValid } = await withFee(3_000n, falc, FA, 2)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ok: true, option: 2, power: (2_000_000n * Q).toString() })
    const shown = async () => (await get(`/v1/proposals/${teamId}/votes`)).json().votes.find((x: { voter: string }) => x.voter === FA)
    const before = await db.selectFrom('indexer_state').select('last_round').where('name', '=', 'main').executeTakeFirstOrThrow()
    try {
      // while it could still enter a block, the vote counts but its signed transaction is not public
      await db.updateTable('indexer_state').set({ last_round: lastValid }).where('name', '=', 'main').execute()
      expect(await shown()).toMatchObject({ option: 2, signedTxn: null })
      await db.updateTable('indexer_state').set({ last_round: lastValid + 1n }).where('name', '=', 'main').execute()
      const v = await shown()
      expect(v.signedTxn).toBeTruthy()
      expect(algosdk.decodeSignedTransaction(Buffer.from(v.signedTxn, 'base64')).txn.fee).toBe(3_000n)
      expect(signatureCheck(algosdk.decodeSignedTransaction(Buffer.from(v.signedTxn, 'base64')), algosdk.Address.fromString(FA))).toBe('ok')
    } finally {
      await db.updateTable('indexer_state').set({ last_round: before.last_round }).where('name', '=', 'main').execute()
    }
  })

  it('an account rekeyed to a Falcon key votes with that key, and only with it', async () => {
    const falconAddr = falc.address.toString()
    rekeyed.set(UP, falconAddr)
    try {
      // its old ed25519 key no longer signs for it
      expect((await vote(teamId, upgraded, 0)).json().error).toBe('signature_invalid')
      const r = await falconVote(teamId, UP, 0, falconSigner(upgraded.addr))
      expect(r.statusCode).toBe(200)
      const v = (await get(`/v1/proposals/${teamId}/votes`)).json().votes.find((x: { voter: string }) => x.voter === UP)
      expect(v.signer).toBe(falconAddr)
    } finally {
      rekeyed.delete(UP)
    }
    // without the rekey, a Falcon key cannot vote for an ed25519 account
    expect((await falconVote(teamId, UP, 2, falconSigner(upgraded.addr))).json().error).toBe('signature_invalid')
  })
})
