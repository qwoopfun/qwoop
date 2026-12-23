import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { AssetParams, SignerEvidence } from '../src/chain-reader.js'
import { managerFact, normalizeName } from '../src/facts/level1.js'
import { type LpHolder, type LpHolderKind, lpLockFact, type PoolReading, tinymanV11PoolAddress, tinymanV11PoolProgram, tinymanV2PoolAddress } from '../src/facts/liquidity.js'
import { roleAccountsFact } from '../src/facts/roles.js'
import { bps, reserveFact, supplyFact, type Top10Application, top10Fact, withCustody } from '../src/facts/supply.js'
import { ROUND_TIMES } from '../src/round-times.js'
import { roundTime } from '../src/time.js'

const ADDR = (n: number) => `A${n.toString().padStart(57, '0')}`

const params = (over: Partial<AssetParams> = {}): AssetParams => ({
  creator: ADDR(0),
  total: 1_000_000n,
  decimals: 0,
  defaultFrozen: false,
  name: 'T',
  nameB64: null,
  unitName: 'T',
  unitNameB64: null,
  url: null,
  metadataHash: null,
  manager: null,
  reserve: null,
  freeze: null,
  clawback: null,
  ...over,
})

describe('bps', () => {
  it('floors and stays within 0..10000', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -10n, max: 10n ** 20n }), fc.bigInt({ min: -10n, max: 10n ** 20n }), (p, w) => {
        const v = bps(p, w)
        expect(Number.isInteger(v) && v >= 0 && v <= 10_000).toBe(true)
        if (w > 0n && p > 0n && p <= w) expect(v).toBe(Number((p * 10_000n) / w))
      }),
    )
  })
})

const holding = fc.record({ address: fc.integer({ min: 1, max: 30 }).map(ADDR), amount: fc.bigInt({ min: 1n, max: 10n ** 15n }) })

describe('withCustody', () => {
  it('conserves the sum of wallets and custody', () => {
    fc.assert(
      fc.property(fc.array(holding, { maxLength: 40 }), fc.array(fc.array(holding, { maxLength: 6 }), { maxLength: 4 }), (hs, cs) => {
        const custody = cs.map((c) => ({ owners: new Map(c.map((x) => [x.address, x.amount])) }))
        const out = withCustody(hs, custody)
        const total = (xs: Iterable<bigint>) => [...xs].reduce((a, b) => a + b, 0n)
        expect(total(out.values())).toBe(total(hs.map((h) => h.amount)) + total(custody.flatMap((c) => [...c.owners.values()])))
      }),
    )
  })
})

describe('top10Fact', () => {
  it('never passes 100% and its error bound stays in range', () => {
    fc.assert(
      fc.property(fc.array(holding, { maxLength: 40 }), fc.bigInt({ min: 0n, max: 10n ** 12n }), fc.boolean(), (hs, minRead, truncated) => {
        const circulating = hs.reduce((a, h) => a + h.amount, 0n) + minRead
        if (circulating === 0n) return
        const f = top10Fact({ circulating, holders: hs, excluded: new Set([ADDR(1)]), custody: [], lockerBalances: new Map(), minRead, truncated, round: 1n })
        const v = f.value!
        expect(v.bps).toBeGreaterThanOrEqual(0)
        expect(v.bps).toBeLessThanOrEqual(10_000)
        expect(v.maxErrorBps).toBeGreaterThanOrEqual(0)
        expect(v.maxErrorBps).toBeLessThanOrEqual(10_000)
        expect(v.holders.length).toBeLessThanOrEqual(10)
        expect(v.holders.some((h) => h.address === ADDR(1))).toBe(false)
      }),
    )
  })

  it('an unverified immutable application stays in the level, reported beside it; a verified one is left out', () => {
    // one application with 60%, then eleven wallets of 3% each: the 11th refills the top 10
    const holders = [{ address: ADDR(2), amount: 6_000n }, ...Array.from({ length: 11 }, (_, k) => ({ address: ADDR(10 + k), amount: 300n }))]
    const at = (x: Partial<Top10Application>) =>
      top10Fact({
        circulating: 10_000n, holders, excluded: new Set(), custody: [], lockerBalances: new Map(), minRead: 0n, truncated: false, round: 1n,
        applications: new Map([[ADDR(2), { appId: 9n, updatable: false, deletable: false, canRekey: false, authAddr: null, verified: false, ...x }]]),
        applicationsChecked: true,
      })
    const fixed = at({})
    expect(fixed.value!.bps).toBe(8_700)
    expect(fixed.value!.inImmutableApplicationsBps).toBe(6_000)
    // refilled: ten wallets of 3%, not nine
    expect(fixed.value!.withoutImmutableApplicationsBps).toBe(3_000)
    // immutable code can still have an admin written into it: no lower level without a verified hash
    expect(fixed.level).toBe('attention')
    expect(fixed.value!.holders[0]!.application).toMatchObject({ appId: '9', canRekey: false, verified: false })
    // a verified hash can take it down to what the wallets alone give
    expect(at({ verified: true }).level).toBe('notice')
    expect(at({ verified: true }).value!.withoutImmutableApplicationsBps).toBe(3_000)
    // changeable, undecided, able to rekey, or already rekeyed: not even counted as immutable
    for (const x of [{ updatable: true }, { deletable: null }, { canRekey: true }, { canRekey: null }, { authAddr: ADDR(7) }, { authAddr: undefined }] as Partial<Top10Application>[]) {
      const f = at(x)
      expect(f.value!.inImmutableApplicationsBps).toBe(0)
      expect(f.level).toBe('attention')
    }
  })

  it('a verified immutable application can take the level down to info', () => {
    const holders = [{ address: ADDR(2), amount: 6_000n }, ...Array.from({ length: 11 }, (_, k) => ({ address: ADDR(10 + k), amount: 100n }))]
    const f = top10Fact({
      circulating: 10_000n, holders, excluded: new Set(), custody: [], lockerBalances: new Map(), minRead: 0n, truncated: false, round: 1n,
      applications: new Map([[ADDR(2), { appId: 9n, updatable: false, deletable: false, canRekey: false, authAddr: null, verified: true }]]),
      applicationsChecked: true,
    })
    expect(f.level).toBe('info')
  })

  it('what the reserve locked under its own name stays in the top 10', () => {
    const f = top10Fact({
      circulating: 10_000n, holders: [{ address: ADDR(3), amount: 1_000n }, { address: ADDR(4), amount: 9_000n }], excluded: new Set([ADDR(3), ADDR(4)]),
      custody: [{ locker: ADDR(4), owners: new Map([[ADDR(3), 3_000n]]) }], lockerBalances: new Map([[ADDR(4), 9_000n]]), minRead: 0n, truncated: false, round: 1n, reserve: ADDR(3),
    })
    expect(f.value!.holders).toEqual([{ address: ADDR(3), amount: '3000', bps: 3_000 }])
  })

  it('holders below the read threshold that could move the level leave it degraded', () => {
    const f = top10Fact({ circulating: 10_000n, holders: [{ address: ADDR(2), amount: 3_900n }], excluded: new Set(), custody: [], lockerBalances: new Map(), minRead: 100n, truncated: false, round: 1n })
    expect(f.level).toBe('notice')
    expect(f.degraded).toBe(true)
  })
})

describe('lpLockFact', () => {
  const pool = (issued: bigint): PoolReading => ({ protocol: 'tinyman_v2', address: ADDR(99), appId: 1n, lpAssetId: 7n, quoteAssetId: 0n, reserveToken: 1n, reserveQuote: 1n, issued })
  const kinds: LpHolderKind[] = ['burned_permanent', 'burned_revocable', 'kept_by_contract', 'time_locked', 'lock_expired', 'farm', 'contract_unclassified', 'wallet']
  const lpHolder = fc.record({
    address: fc.integer({ min: 1, max: 50 }).map(ADDR),
    amount: fc.bigInt({ min: 1n, max: 10n ** 12n }),
    kind: fc.constantFrom(...kinds),
    unlockAt: fc.option(fc.bigInt({ min: 0n, max: 10n ** 12n }), { nil: undefined }),
  })
  it('gives shares that add up to exactly 10000, or refuses', () => {
    fc.assert(
      fc.property(fc.array(lpHolder, { maxLength: 20 }), fc.bigInt({ min: 0n, max: 10n ** 12n }), fc.boolean(), (hs, slack, clawback) => {
        const holders: LpHolder[] = hs.map((h) => ({ ...h, ...(h.kind === 'time_locked' ? {} : { unlockAt: undefined }) }))
        const external = holders.reduce((a, h) => a + h.amount, 0n) + slack
        const lpTotal = 10n ** 15n
        const f = lpLockFact({
          pool: pool(external + 1000n),
          lpParams: params({ total: lpTotal, clawback: clawback ? ADDR(5) : null }),
          lpTotal,
          poolLpBalance: lpTotal - external,
          minimumLocked: 1000n,
          holders,
          now: 1_800_000_000n,
          round: 1n,
          truncated: false,
        })
        if (f.status !== 'ok') return
        const b = f.value!.bps
        expect(Object.values(b).reduce((a, x) => a + x, 0)).toBe(10_000)
        expect(Object.values(b).every((x) => x >= 0 && x <= 10_000)).toBe(true)
        // a clawback on the LP makes every burn revocable
        if (clawback) expect(b.burnedPermanent + b.keptByContract).toBe(0)
      }),
    )
  })
  it('Tinyman v1.1: LP the pool holds for its users to redeem is theirs (unlocked), what is sent above it unclassified', () => {
    const lpTotal = 10n ** 9n
    const external = 6_000n
    const f = lpLockFact({
      // issued 10000: 6000 outside, 3000 owed to users in the pool, 1000 sent into it
      pool: { ...pool(10_000n), protocol: 'tinyman_v1_1', owedInPool: 3_000n },
      lpParams: params({ total: lpTotal }),
      lpTotal,
      poolLpBalance: lpTotal - external,
      minimumLocked: 0n,
      holders: [{ address: ADDR(1), amount: 6_000n, kind: 'time_locked', unlockAt: 2_000_000_000n }],
      now: 1_800_000_000n,
      round: 1n,
      truncated: false,
    })
    expect(f.status).toBe('ok')
    expect(f.value!.lockedInPool).toBe('1000')
    expect(f.value!.bps).toMatchObject({ timeLocked: 6_000, smartContractUnclassified: 1_000, burnedPermanent: 0, unlocked: 3_000 })
  })
  it('Tinyman v1.1: holders said to hold more than exists outside the pool is a bad read, even with owed LP in the base', () => {
    // 5000 outside, 4000 owed in the pool; a stale list says 7000 are time-locked outside
    const f = lpLockFact({
      pool: { ...pool(9_000n), protocol: 'tinyman_v1_1', owedInPool: 4_000n },
      lpParams: params(),
      lpTotal: 10n ** 9n,
      poolLpBalance: 10n ** 9n - 5_000n,
      minimumLocked: 0n,
      holders: [{ address: ADDR(1), amount: 7_000n, kind: 'time_locked', unlockAt: 2_000_000_000n }],
      now: 1n,
      round: 1n,
      truncated: false,
    })
    expect(f.status).toBe('unavailable')
  })
  it('Tinyman v1.1: with owed LP in the pool, no one wallet is named the largest (any user may own all of it)', () => {
    const lpTotal = 10n ** 9n
    const f = lpLockFact({
      pool: { ...pool(10_000n), protocol: 'tinyman_v1_1', owedInPool: 2_000n },
      lpParams: params({ total: lpTotal }),
      lpTotal,
      poolLpBalance: lpTotal - 8_000n,
      minimumLocked: 0n,
      holders: [{ address: ADDR(2), amount: 8_000n, kind: 'wallet' }],
      now: 1n,
      round: 1n,
      truncated: false,
    })
    expect(f.status).toBe('ok')
    expect(f.value!.largestWallet).toBeNull()
  })
  it('Tinyman v1.1: nothing outside the pool, only owed LP: all of it free to withdraw', () => {
    const lpTotal = 10n ** 9n
    const f = lpLockFact({
      pool: { ...pool(3_000n), protocol: 'tinyman_v1_1', owedInPool: 3_000n },
      lpParams: params({ total: lpTotal }),
      lpTotal,
      poolLpBalance: lpTotal,
      minimumLocked: 0n,
      holders: [],
      now: 1n,
      round: 1n,
      truncated: false,
    })
    expect(f.status).toBe('ok')
    expect(f.value!.bps.unlocked).toBe(10_000)
  })
  it('Tinyman v1.1: more owed than issued is a bad read, not a share', () => {
    const f = lpLockFact({
      pool: { ...pool(5_000n), protocol: 'tinyman_v1_1', owedInPool: 3_000n },
      lpParams: params(),
      lpTotal: 10_000n,
      poolLpBalance: 6_000n,
      minimumLocked: 0n,
      holders: [],
      now: 1n,
      round: 1n,
      truncated: false,
    })
    expect(f.status).toBe('unavailable')
  })
  it('refuses when more is classified than exists outside the pool', () => {
    const f = lpLockFact({
      pool: pool(2000n),
      lpParams: params(),
      lpTotal: 10_000n,
      poolLpBalance: 9_000n,
      minimumLocked: 1000n,
      holders: [{ address: ADDR(1), amount: 5_000n, kind: 'time_locked', unlockAt: 2_000_000_000n }],
      now: 1n,
      round: 1n,
      truncated: false,
    })
    expect(f.status).toBe('unavailable')
  })

  const now = 1_800_000_000n
  const day = 86_400n
  const lp = (holders: LpHolder[], o: { donated?: bigint; protocol?: PoolReading['protocol']; truncated?: boolean; clawback?: boolean } = {}) => {
    const external = holders.reduce((a, h) => a + h.amount, 0n)
    const lpTotal = 10n ** 9n
    return lpLockFact({
      pool: { ...pool(external + 1000n + (o.donated ?? 0n)), protocol: o.protocol ?? 'tinyman_v2' },
      lpParams: params({ total: lpTotal, clawback: o.clawback ? ADDR(5) : null }),
      lpTotal,
      poolLpBalance: lpTotal - external,
      minimumLocked: 1000n,
      holders,
      now,
      round: 1n,
      truncated: o.truncated ?? false,
    })
  }

  it('a speck of LP locked for a day does not move a pool that is almost all burned', () => {
    const f = lp([
      { address: ADDR(1), amount: 9_999n, kind: 'burned_permanent' },
      { address: ADDR(2), amount: 1n, kind: 'time_locked', unlockAt: now + day },
    ])
    expect(f.level).toBe('info')
  })

  it('an unlock soon matters when what stays locked past it is under the threshold', () => {
    const f = lp([
      { address: ADDR(1), amount: 6_000n, kind: 'time_locked', unlockAt: now + day },
      { address: ADDR(2), amount: 4_000n, kind: 'wallet' },
    ])
    expect(f.value!.bps.timeLocked).toBe(6_000)
    expect(f.level).toBe('notice')
  })

  it('adds up what one owner can withdraw: its own LP and its expired locks', () => {
    const holders: LpHolder[] = [
      { address: ADDR(3), amount: 3_000n, kind: 'wallet' },
      { address: ADDR(8), amount: 2_500n, kind: 'lock_expired', owner: ADDR(3) },
      { address: ADDR(4), amount: 4_500n, kind: 'wallet' },
    ]
    expect(lp(holders).value!.largestWallet).toEqual({ address: ADDR(3), bps: 5_500 })
    // the indexer does not sort by balance: a cut list does not know its largest
    expect(lp(holders, { truncated: true }).value!.largestWallet).toBeNull()
  })

  it('every issued LP back in the pool: burned on Tinyman v2, revocable with a clawback, unclassified on Pact', () => {
    expect(lp([], { donated: 5_000n }).value!.bps).toMatchObject({ burnedPermanent: 10_000, unlocked: 0 })
    expect(lp([], { donated: 5_000n }).level).toBe('info')
    expect(lp([], { donated: 5_000n, clawback: true }).value!.bps).toMatchObject({ burnedPermanent: 0, burnedRevocable: 10_000 })
    expect(lp([], { donated: 5_000n, protocol: 'pact' }).value!.bps).toMatchObject({ smartContractUnclassified: 10_000 })
    expect(lp([], { donated: 5_000n, protocol: 'pact' }).level).toBe('notice')
    // nothing outside the pool and nothing donated: no LP to judge
    expect(lp([]).status).toBe('not_applicable')
  })

  it('a time lock whose end is not known is not counted as lasting', () => {
    const f = lp([
      { address: ADDR(1), amount: 4_000n, kind: 'time_locked', unlockAt: now + day },
      { address: ADDR(2), amount: 6_000n, kind: 'time_locked' },
    ])
    expect(f.level).toBe('notice')
  })

  it('an expired lock with no owner named is no one\'s wallet', () => {
    const f = lp([
      { address: ADDR(8), amount: 9_000n, kind: 'lock_expired' },
      { address: ADDR(4), amount: 1_000n, kind: 'wallet' },
    ])
    expect(f.value!.largestWallet).toEqual({ address: ADDR(4), bps: 1_000 })
  })

  it('LP sent into a Tinyman v2 pool is burned; into a Pact pool it stays unclassified', () => {
    const holders: LpHolder[] = [{ address: ADDR(3), amount: 5_000n, kind: 'wallet' }]
    expect(lp(holders, { donated: 5_000n }).value!.bps).toMatchObject({ burnedPermanent: 5_000, unlocked: 5_000 })
    expect(lp(holders, { donated: 5_000n, protocol: 'pact' }).value!.bps).toMatchObject({ burnedPermanent: 0, smartContractUnclassified: 5_000, unlocked: 5_000 })
  })
})

describe('roleAccountsFact', () => {
  const apps = new Map()
  const ev = (signer: SignerEvidence['signer']): SignerEvidence => ({ signer, round: 1n, txId: `TX${signer}` })
  const acct = (address: string, authAddr: string | null) => ({ address, amount: 0n, authAddr, assets: [], createdApps: [], appsLocalState: [], round: 1n })

  it('takes a rekeyed role signer from its auth account, one step only', () => {
    const p = params({ manager: ADDR(1) })
    const accounts = new Map([
      [ADDR(1), acct(ADDR(1), ADDR(2))],
      [ADDR(0), acct(ADDR(0), null)],
    ])
    const signers = new Map([
      [ADDR(2), ev('msig')],
      [ADDR(0), ev('sig')],
    ])
    const { accounts: out, fact } = roleAccountsFact({ params: p, accounts, signers, apps, round: 1n })
    expect(out.find((a) => a.role === 'manager')).toMatchObject({ address: ADDR(1), authAddr: ADDR(2), signer: 'msig' })
    expect(out.find((a) => a.role === 'auth')).toMatchObject({ address: ADDR(2), signer: 'msig' })
    // a rekey alone is reported, not weighed
    expect(fact.level).toBe('info')
    expect(fact.degraded).toBe(false)
  })

  it('weighs a power role held through a mutable application', () => {
    const app = { appId: 9n, creator: ADDR(3), approvalProgram: new Uint8Array([0x0a, 0x81, 0x01]), clearStateProgram: new Uint8Array([0x0a, 0x81, 0x01]), globalState: {}, deleted: false, round: 1n }
    const accounts = new Map([[ADDR(1), acct(ADDR(1), null)]])
    const signers = new Map([[ADDR(1), { signer: 'app' as const, appId: 9n, round: 1n }]])
    const level = (p: AssetParams) => roleAccountsFact({ params: p, accounts, signers, apps: new Map([['9', app]]), round: 1n }).fact.level
    // `int 1` approves every call, update and delete included
    expect(level(params({ manager: ADDR(1), clawback: ADDR(1) }))).toBe('attention')
    // a manager that can still hand out a freeze reaches holders
    expect(level(params({ manager: ADDR(1), freeze: ADDR(5) }))).toBe('attention')
    // with freeze and clawback gone for good it can only move the manager and reserve
    expect(level(params({ manager: ADDR(1), freeze: null, clawback: null }))).toBe('notice')
  })

  it('an ARC-19 URL built on the reserve lets the manager rewrite metadata: attention', () => {
    const app = { appId: 9n, creator: ADDR(3), approvalProgram: new Uint8Array([0x0a, 0x81, 0x01]), clearStateProgram: new Uint8Array([0x0a, 0x81, 0x01]), globalState: {}, deleted: false, round: 1n }
    const accounts = new Map([[ADDR(1), acct(ADDR(1), null)]])
    const signers = new Map([[ADDR(1), { signer: 'app' as const, appId: 9n, round: 1n }]])
    const url = 'template-ipfs://{ipfscid:1:raw:reserve:sha2-256}'
    const level = (reserve: string | null) => roleAccountsFact({ params: params({ manager: ADDR(1), reserve, url }), accounts, signers, apps: new Map([['9', app]]), round: 1n, arc19OnReserve: true }).fact.level
    expect(level(ADDR(6))).toBe('attention')
    // an emptied reserve stays empty: the manager cannot point it anywhere, so the metadata is fixed
    expect(level(null)).toBe('notice')
  })

  it('ARC-69 metadata the manager can rewrite: a changeable application as manager reaches holders', () => {
    const app = { appId: 9n, creator: ADDR(3), approvalProgram: new Uint8Array([0x0a, 0x81, 0x01]), clearStateProgram: new Uint8Array([0x0a, 0x81, 0x01]), globalState: {}, deleted: false, round: 1n }
    const accounts = new Map([[ADDR(1), acct(ADDR(1), null)]])
    const signers = new Map([[ADDR(1), { signer: 'app' as const, appId: 9n, round: 1n }]])
    const level = (arc69Manager: boolean) => roleAccountsFact({ params: params({ manager: ADDR(1) }), accounts, signers, apps: new Map([['9', app]]), round: 1n, arc69Manager }).fact.level
    expect(level(true)).toBe('attention')
    expect(level(false)).toBe('notice')
  })

  it('the manager fact and roleAccounts never disagree: an attention manager held by a changeable application is attention here too', () => {
    const app = { appId: 9n, creator: ADDR(3), approvalProgram: new Uint8Array([0x0a, 0x81, 0x01]), clearStateProgram: new Uint8Array([0x0a, 0x81, 0x01]), globalState: {}, deleted: false, round: 1n }
    const accounts = new Map([[ADDR(1), acct(ADDR(1), null)]])
    const signers = new Map([[ADDR(1), { signer: 'app' as const, appId: 9n, round: 1n }]])
    for (const freeze of [null, ADDR(5)]) for (const clawback of [null, ADDR(6)]) for (const reserve of [null, ADDR(7)]) {
      const p = params({ manager: ADDR(1), freeze, clawback, reserve })
      const m = managerFact('1', { params: p, round: 1n } as never).level
      const r = roleAccountsFact({ params: p, accounts, signers, apps: new Map([['9', app]]), round: 1n }).fact.level
      if (m === 'attention') expect(r).toBe('attention')
      else expect(r).toBe('notice')
    }
  })

  it('a power role still unknown after an incomplete look at the creator\'s applications is unsure', () => {
    const accounts = new Map([[ADDR(1), acct(ADDR(1), null)]])
    const signers = new Map([[ADDR(1), { signer: 'unknown' as const, round: 1n }]])
    const f = (unresolved: boolean) => roleAccountsFact({ params: params({ clawback: ADDR(1) }), accounts, signers, apps: new Map(), round: 1n, unresolved }).fact.degraded
    // (the replayed USDC scan shows the other side: the same scan with every read answered is sure)
    expect(f(true)).toBe(true)
  })

  it('an application that cannot be updated or deleted but can rekey its account weighs like a changeable one', () => {
    // approves only NoOp, then an itxn_field RekeyTo (unreachable, still counted)
    const app = { appId: 9n, creator: ADDR(3), approvalProgram: new Uint8Array([0x06, 0x31, 0x19, 0x14, 0x43, 0xb2, 0x20]), clearStateProgram: new Uint8Array([0x06, 0x81, 0x01]), globalState: {}, deleted: false, round: 1n }
    const accounts = new Map([[ADDR(1), acct(ADDR(1), null)]])
    const signers = new Map([[ADDR(1), { signer: 'app' as const, appId: 9n, round: 1n }]])
    const { fact, accounts: out } = roleAccountsFact({ params: params({ clawback: ADDR(1) }), accounts, signers, apps: new Map([['9', app]]), round: 1n })
    expect(out.find((x) => x.role === 'clawback')?.appVerification).toMatchObject({ updatable: false, deletable: false, canRekey: true })
    expect(fact.level).toBe('attention')
  })

  it('a role whose signer could not be read is degraded, not info', () => {
    const accounts = new Map([[ADDR(1), acct(ADDR(1), null)]])
    const { fact } = roleAccountsFact({ params: params({ manager: ADDR(1) }), accounts, signers: new Map(), apps, round: 1n })
    expect(fact.degraded).toBe(true)
  })
})

describe('normalizeName', () => {
  it('folds width, case, punctuation and the curated confusables', () => {
    expect(normalizeName('ＵＳＤＣ')).toBe(normalizeName('usdc'))
    expect(normalizeName('U.S.D.C')).toBe(normalizeName('USDC'))
    expect(normalizeName('UЅDС')).toBe(normalizeName('USDC'))
  })
  it('is idempotent', () => {
    fc.assert(fc.property(fc.string({ maxLength: 30 }), (s) => {
        expect(normalizeName(normalizeName(s))).toBe(normalizeName(s))
      }),
    )
  })
})

describe('roundTime', () => {
  it('returns every anchor exactly and never runs backwards', () => {
    for (const [r, t] of ROUND_TIMES) expect(roundTime(BigInt(r)).getTime()).toBe(t * 1000)
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 80_000_000 }), fc.integer({ min: 0, max: 5_000_000 }), (a, d) => {
        expect(roundTime(BigInt(a + d)).getTime() >= roundTime(BigInt(a)).getTime()).toBe(true)
      }),
    )
  })
  it('extrapolates from the scan clock past the last anchor', () => {
    const [r, t] = ROUND_TIMES[ROUND_TIMES.length - 1]!
    const latest = { round: BigInt(r + 1000), at: new Date((t + 2800) * 1000) }
    expect(roundTime(BigInt(r + 1000), latest).getTime()).toBe(latest.at.getTime())
    expect(roundTime(BigInt(r + 500), latest).getTime()).toBe((t + 1400) * 1000)
  })
})

describe('reserve and supply', () => {
  const ctx = { arc19OnReserve: false, isBurn: false, isLocker: false, isPool: false, knownIssuer: false, round: 1n }
  it('an emptied reserve cannot be moved again, whatever the manager', () => {
    expect(reserveFact('1', params({ manager: ADDR(1), reserve: null }), 0n, ctx).value!.managerCanMove).toBe(false)
    expect(reserveFact('1', params({ manager: ADDR(1), reserve: ADDR(2) }), 0n, ctx).value!.managerCanMove).toBe(true)
    expect(reserveFact('1', params({ manager: null, reserve: ADDR(2) }), 0n, ctx).value!.managerCanMove).toBe(false)
  })
  it('a reserve on a pool or a locker keeps its balance in circulation, and both facts show the same balance', () => {
    const p = params({ total: 1_000n, reserve: ADDR(2) })
    const usual = supplyFact('1', { params: p, reserveBalance: 400n, burns: [], round: 1n }).value!
    const kept = supplyFact('1', { params: p, reserveBalance: 400n, reserveInCirculation: true, burns: [], round: 1n }).value!
    expect(usual).toMatchObject({ reserveBalance: '400', reserveInCirculation: false, circulatingSupply: '600' })
    expect(kept).toMatchObject({ reserveBalance: '400', reserveInCirculation: true, circulatingSupply: '1000' })
    expect(reserveFact('1', p, 400n, { ...ctx, isPool: true }).value).toMatchObject({ role: 'dex_pool', balance: '400' })
  })
  it('tokens in a BurnVault are burned for good only when no clawback can take them back', () => {
    const burns = [{ address: ADDR(7), amount: 300n, registryId: 'qwoop-burn-vault' }]
    const plain = supplyFact('1', { params: params({ total: 1_000n }), reserveBalance: 0n, burns, round: 1n }).value!
    const clawed = supplyFact('1', { params: params({ total: 1_000n, clawback: ADDR(5) }), reserveBalance: 0n, burns, round: 1n }).value!
    expect(plain).toMatchObject({ burnedPermanent: '300', burnedRevocable: '0', circulatingSupply: '700' })
    // a clawback can pull them out of the vault: still counted, as revocable, and still in circulation
    expect(clawed).toMatchObject({ burnedPermanent: '0', burnedRevocable: '300', circulatingSupply: '1000' })
  })
  it('the reserve that is also a burn place is counted once', () => {
    const p = params({ total: 1_000n, reserve: ADDR(7) })
    const v = supplyFact('1', { params: p, reserveBalance: 300n, burns: [{ address: ADDR(7), amount: 300n, registryId: 'qwoop-burn-vault' }], round: 1n }).value!
    expect(v).toMatchObject({ burnedPermanent: '300', circulatingSupply: '700' })
  })
})

describe('Tinyman pool addresses', () => {
  // pools read on mainnet on 21 Dec 2026
  it('v2: USDC/ALGO', () => {
    expect(tinymanV2PoolAddress(1002541853n, 31566704n, 0n)).toBe('2PIFZW53RHCSFSYMCFUBW4XOCXOMB7XOYQSQ6KGT3KVGJTL4HM6COZRNMM')
  })
  it('v1.1: an asset pair and an ALGO pair (a one-byte varint), in either order', () => {
    expect(tinymanV11PoolAddress(552635992n, 577324308n, 378382099n)).toBe('DJCEEF5CC4AM7M4XKEBNUYVQBJO3QFMFXHPHTNY4NAVGFMATO2O7UYIBJI')
    expect(tinymanV11PoolAddress(552635992n, 378382099n, 577324308n)).toBe('DJCEEF5CC4AM7M4XKEBNUYVQBJO3QFMFXHPHTNY4NAVGFMATO2O7UYIBJI')
    expect(tinymanV11PoolAddress(552635992n, 31566704n, 0n)).toBe('FPOU46NBKTWUZCNMNQNXRWNW3SMPOOK4ZJIN5WSILCWP662ANJLTXVRUKA')
    expect(tinymanV11PoolAddress(552635992n, 0n, 756578163n)).toBe('OJ7PTBMPFI4RIH4SRIW2KP3IX4YHVJGCFK5LUPGGNG6WAZNYB2RUGEUGNM')
  })
  it('v1.1: refuses what cannot be a pool', () => {
    expect(() => tinymanV11PoolProgram(552635992n, 5n, 5n)).toThrow(RangeError)
    expect(() => tinymanV11PoolProgram(552635992n, -1n, 5n)).toThrow(RangeError)
    expect(() => tinymanV11PoolProgram(0n, 1n, 5n)).toThrow(RangeError)
  })
  it('v1.1: the program grows and shrinks with its varints', () => {
    expect(tinymanV11PoolProgram(552635992n, 577324308n, 378382099n).length).toBe(866)
    expect(tinymanV11PoolProgram(552635992n, 31566704n, 0n).length).toBe(866 - 4 - 1)
  })
})
