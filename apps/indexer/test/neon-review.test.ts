import { createHash } from 'node:crypto'
import type { QwoopDb } from '@qwoop/db'
import type { RewardsGlobals } from '@qwoop/market'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { reconcileNext, rootPostedOf } from '../src/cashback.js'
import { QwoopIndexer } from '../src/indexer.js'
import { capWatermark, scanApps } from '../src/scan.js'

// The indexer findings of the Neon review of 16 Dec (review notes of 16 Dec): I1 and I3.

/** An indexer client whose health check answers the rounds given, one per call (the last one repeats). */
function health(...rounds: number[]): algosdk.Indexer {
  let i = 0
  return { makeHealthCheck: () => ({ do: async () => ({ round: rounds[Math.min(i++, rounds.length - 1)] }) }) } as unknown as algosdk.Indexer
}
const indexerWith = (idx: algosdk.Indexer, o: { rescanRounds?: number; maxIndexerRoundsToSync?: number; tipLagRounds?: number } = {}) =>
  new QwoopIndexer({ db: {} as QwoopDb, algod: {} as algosdk.Algodv2, indexer: idx, apps: { factories: [1n], buyback: 2n }, startRound: 1n, ...o })

describe('I1: the watermark never passes what the searches could see, and never goes back', () => {
  it('refuses at startup a catch-up chunk no larger than the rescan', () => {
    expect(() => indexerWith(health(1), { maxIndexerRoundsToSync: 8, rescanRounds: 8 })).toThrow(/must be more than rescanRounds/)
    expect(() => indexerWith(health(1), { maxIndexerRoundsToSync: 5, rescanRounds: 8 })).toThrow(/must be more than rescanRounds/)
    expect(() => indexerWith(health(1), { maxIndexerRoundsToSync: 9, rescanRounds: 8 })).not.toThrow()
    expect(() => indexerWith(health(1))).not.toThrow()
  })

  it('caps every indexer at the lowest current-round of its answers, never below the stored watermark (scan.ts)', () => {
    expect(capWatermark(900n, 1_000n, 990n)).toBe(990n)
    expect(capWatermark(900n, 1_000n, 1_200n)).toBe(1_000n)
    expect(capWatermark(900n, 1_000n, null)).toBe(1_000n)
    expect(capWatermark(900n, 1_000n, 880n)).toBe(900n)
    // no second health check after the searches: the answers' own current-round is the bound
    // (a health check can land on yet another node; it adds nothing the answers do not already say)
    expect(capWatermark(900n, 850n, null)).toBe(900n)
  })

  it('records the current-round of every page of every search of a pass', async () => {
    // two apps; app 1 has two pages (then an empty one), app 2 one page (then an empty one)
    const answers = new Map<bigint, bigint[]>([[1n, [1_005n, 998n, 1_003n]], [2n, [1_002n, 1_001n]]])
    const builder = () => {
      let app = 0n
      let page = 0
      const b = {
        applicationID: (a: bigint) => ((app = a), b),
        minRound: () => b,
        maxRound: () => b,
        limit: () => b,
        nextToken: (t: string) => ((page = Number(t)), b),
        do: async () => {
          const rounds = answers.get(app)!
          const last = page >= rounds.length - 1
          const tx = new algosdk.indexerModels.Transaction({ id: `T${app}-${page}`, sender: algosdk.Address.zeroAddress(), fee: 0n, firstValid: 0n, lastValid: 0n, confirmedRound: 10n, intraRoundOffset: page, txType: 'appl', applicationTransaction: new algosdk.indexerModels.TransactionApplication({ applicationId: app, onCompletion: 'noop' }) })
          return { currentRound: rounds[page], transactions: last ? [] : [tx], ...(last ? {} : { nextToken: String(page + 1) }) }
        },
      }
      return b
    }
    const raw = { searchForTransactions: builder } as unknown as algosdk.Indexer
    const r = await scanApps(raw, [{ appId: 1n }, { appId: 2n }], 1n, 2_000n)
    expect(r.upTo).toBe(998n)
    expect(r.requests).toBe(5)
    expect(r.txns.map((t) => t.id)).toEqual(['T1-0', 'T2-0', 'T1-1'])
  })
})

const root = (b: number) => new Uint8Array(32).fill(b)
const globals = (o: Partial<RewardsGlobals>): RewardsGlobals => ({
  buyback: '',
  poster: '',
  guardian: '',
  epoch: 0n,
  liveRoot: new Uint8Array(32),
  liveTotal: 0n,
  liveSince: 0n,
  pendingRoot: new Uint8Array(32),
  pendingTotal: 0n,
  pendingAt: 0n,
  claimedTotal: 0n,
  toBuybackTotal: 0n,
  ...o,
})

describe('I3: a read from a node behind the post never cancels the week', () => {
  const ours = root(7)
  const posted = { state: 'posted' as const, root: ours, chainEpoch: 5n }

  it('a read that does not show our post yet (an older epoch) decides nothing', () => {
    // the lagging node still has the previous week live and nothing waiting
    expect(reconcileNext(posted, globals({ epoch: 4n, liveRoot: root(3) }))).toBeNull()
  })

  it('a read that shows our epoch, with our root neither waiting nor live: cancelled by the guardian', () => {
    expect(reconcileNext(posted, globals({ epoch: 5n, liveRoot: root(3) }))).toBe('cancelled')
    expect(reconcileNext(posted, globals({ epoch: 6n, pendingAt: 1n, pendingRoot: root(9) }))).toBe('cancelled')
  })

  it('without our epoch, it waits for a read that shows the root, which fills the epoch in', () => {
    const unknown = { ...posted, chainEpoch: null }
    expect(reconcileNext(unknown, globals({ epoch: 9n }))).toBeNull()
    expect(reconcileNext(unknown, globals({ epoch: 5n, pendingAt: 100n, pendingRoot: ours }))).toBe('posted')
    // known and waiting: nothing to do
    expect(reconcileNext(posted, globals({ epoch: 5n, pendingAt: 100n, pendingRoot: ours }))).toBeNull()
  })

  it('live, and the other states as before', () => {
    expect(reconcileNext(posted, globals({ epoch: 5n, liveRoot: ours }))).toBe('live')
    expect(reconcileNext({ state: 'built', root: ours, chainEpoch: null }, globals({ epoch: 4n }))).toBe('failed')
    expect(reconcileNext({ state: 'built', root: ours, chainEpoch: null }, globals({ epoch: 5n, pendingAt: 1n, pendingRoot: ours }))).toBe('posted')
    expect(reconcileNext({ state: 'failed', root: ours, chainEpoch: null }, globals({ epoch: 5n }))).toBeNull()
  })

  it("reads the epoch and the go-live time from the post's own RootPosted event", () => {
    const selector = createHash('sha512-256').update('RootPosted(uint64,byte[],uint64,uint64,byte[],uint64)').digest().subarray(0, 4)
    const args = algosdk.ABIType.from('(uint64,byte[],uint64,uint64,byte[],uint64)')
    const event = (r: Uint8Array, epoch: bigint, liveAt: bigint) => Uint8Array.from([...selector, ...args.encode([epoch, r, 2_000_000n, 1n, new Uint8Array(32), liveAt])])
    const other = Uint8Array.from([1, 2, 3, 4, 5])
    expect(rootPostedOf([other, event(ours, 5n, 1_800_000_000n)], ours)).toEqual({ epoch: 5n, liveAt: 1_800_000_000n })
    // another root's event, or none at all
    expect(rootPostedOf([event(root(9), 5n, 1n)], ours)).toBeNull()
    expect(rootPostedOf([other], ours)).toBeNull()
    expect(rootPostedOf(undefined, ours)).toBeNull()
  })
})
