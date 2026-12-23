import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { applicationAddress } from '../src/lockers.js'
import { ReadFailed } from '../src/chain-reader.js'
import { createRestReader } from '../src/readers/rest.js'
import type { Fact, LpLockValue, RiskReport } from '../src/report.js'
import { registry } from '../src/registry.js'
import { scan } from '../src/scan.js'

// recorded from mainnet by scripts/record-scans.ts; replayed here without a network
const ALGOD = 'https://algod.test'
const INDEXER = 'https://indexer.test'
type Recorded = { now: string; responses: Record<string, string | null>; report: RiskReport }
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/scans.json', import.meta.url), 'utf8')) as Record<string, Recorded>

const misses: string[] = []
afterEach(() => {
  expect(misses.splice(0), 'reads not in the fixture: npm run record-scans').toEqual([])
})

function replay(rec: Recorded, fail?: (url: string) => number | null) {
  const asked: string[] = []
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = String(input)
    const key = url.replace(ALGOD, 'algod:').replace(INDEXER, 'indexer:')
    asked.push(key)
    const status = fail?.(key)
    if (status) return new Response('{}', { status })
    // the reader would turn a throw into a degraded fact: a miss is collected and checked instead
    if (!(key in rec.responses)) {
      misses.push(key)
      return new Response('{}', { status: 503 })
    }
    const body = rec.responses[key]!
    return body === null ? new Response('{"message":"not found"}', { status: 404 }) : new Response(body, { status: 200 })
  }
  return { reader: createRestReader({ algod: ALGOD, indexer: INDEXER, maxCalls: 25, maxMs: 30_000, fetch }), asked }
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)))
const fact = (r: RiskReport, code: string) => r.facts.find((f) => f.code === code) as Fact
const run = async (id: string, fail?: (url: string) => number | null) => {
  const rec = fixtures[id]!
  const { reader, asked } = replay(rec, fail)
  const report = (await scan(reader, id, { now: new Date(rec.now) }))!
  return { report: json(report) as RiskReport, asked, calls: reader.calls() }
}

describe('scan, replayed from mainnet', () => {
  for (const id of Object.keys(fixtures)) {
    it(`${id}: the same report from the same reads`, async () => {
      const a = await run(id)
      const b = await run(id)
      expect(a.report).toEqual(fixtures[id]!.report)
      expect(b.report).toEqual(a.report)
    })

    it(`${id}: holds the report's own rules`, async () => {
      const { report, calls } = await run(id)
      expect(calls).toBeLessThanOrEqual(25)
      const codes = report.facts.map((f) => f.code)
      expect(new Set(codes).size).toBe(codes.length)
      expect(codes.length).toBe(14)
      const level = (l: string) => report.facts.filter((f) => f.status === 'ok' && f.level === l).length
      expect(report.counts).toEqual({ attention: level('attention'), notice: level('notice') })
      for (const f of report.facts) {
        if (f.status === 'ok') expect(f.level).toBeDefined()
        else expect(f.value ?? null).toBeNull()
        const v = f.value as { bps?: unknown } | undefined
        if (typeof v?.bps === 'number') expect(v.bps >= 0 && v.bps <= 10_000).toBe(true)
      }
      const lp = fact(report, 'lpLock')
      if (lp.status === 'ok') expect(Object.values((lp.value as LpLockValue).bps).reduce((s, x) => s + x, 0)).toBe(10_000)
    })
  }

  it('$QWOOP: the LP its factory keeps is not free to withdraw, and only the verified program earns that', async () => {
    const ok = fact((await run('3802719869')).report, 'lpLock')
    const v = ok.value as LpLockValue
    expect(v.bps.keptByContract).toBe(9850)
    expect(v.bps.smartContractUnclassified).toBe(145)
    // the treasury's lock sits in the shared Locker: its end is not known without the list of locks
    expect(ok.degraded).toBe(true)
    // what is left is under the holder threshold: no one to name
    expect(v.largestWallet).toBeNull()
    expect(ok.evidence).toContainEqual({ kind: 'registry', ref: 'dex-factories.json#qwoop-factory' })

    // the same account behind another program, or one someone else can sign for, is just a contract
    const rec = fixtures['3802719869']!
    const swap = (find: (k: string) => boolean, edit: (b: string) => string) => ({ ...rec, responses: Object.fromEntries(Object.entries(rec.responses).map(([k, b]) => [k, find(k) && b ? edit(b) : b])) })
    const otherProgram = swap((k) => k === 'algod:/v2/applications/3802288143', (b) => b.replace(/"clear-state-program":\s*"[^"]*"/, '"clear-state-program":"CoEBQw=="'))
    const rekeyed = swap((k) => k.startsWith('algod:/v2/accounts/JDZGAZL') && k.endsWith('?exclude=all'), (b) => b.replace('{', '{"auth-addr":"5PDMJTSNPJT4DTQPKOYVZLXWFRV4JPRRPGSQRQSUAJXDVHRT2AJQLK2DRA",'))
    // who signs for a rekeyed account is looked up in its transactions, which the recording never needed
    for (const a of ['JDZGAZL644WP7MPSE3377YPFRSHKFTLOZF66KVHBCNFQE7NB4BV4AQCIW4', '5PDMJTSNPJT4DTQPKOYVZLXWFRV4JPRRPGSQRQSUAJXDVHRT2AJQLK2DRA']) rekeyed.responses[`indexer:/v2/transactions?address=${a}&address-role=sender&limit=20`] = '{"transactions":[]}'
    for (const changed of [otherProgram, rekeyed]) {
      expect(changed.responses).not.toEqual(rec.responses)
      const f = fact((await scan(replay(changed).reader, '3802719869', { now: new Date(rec.now) }))!, 'lpLock').value as LpLockValue
      expect(f.bps.keptByContract).toBe(0)
      expect(f.bps.smartContractUnclassified).toBe(9996)
    }
  })

  it('$QWOOP: burned share, LP pool, immutable factory creator', async () => {
    const { report } = await run('3802719869')
    expect(report.assetKind).toBe('fungible')
    expect(BigInt((fact(report, 'supply').value as { burnedPermanent: string }).burnedPermanent) > 0n).toBe(true)
    expect(fact(report, 'liquidity').status).toBe('ok')
    expect(report.roleAccounts.find((a) => a.role === 'creator')).toMatchObject({ signer: 'app', appVerification: { updatable: false, deletable: false } })
    // the factory made it: the creator is whoever called the factory in the creating transaction
    expect(fact(report, 'creatorShare').value).toMatchObject({ creator: '5PDMJTSNPJT4DTQPKOYVZLXWFRV4JPRRPGSQRQSUAJXDVHRT2AJQLK2DRA', resolvedFrom: 'JDZGAZL644WP7MPSE3377YPFRSHKFTLOZF66KVHBCNFQE7NB4BV4AQCIW4' })
    // the factory's outer call is not an asset config: no metadata read from its note
    expect(fact(report, 'metadata').value).toMatchObject({ standards: [] })
  })

  it("$QWOOP: the launchpad's custody, as of the holder list's round, completes the creator's share", async () => {
    const rec = fixtures['3802719869']!
    const curve = 'JDZGAZL644WP7MPSE3377YPFRSHKFTLOZF66KVHBCNFQE7NB4BV4AQCIW4'
    const plain = json(await scan(replay(rec).reader, '3802719869', { now: new Date(rec.now) })) as RiskReport
    // without it, what the factory still keeps for buyers is unknown: the creator's share is partial
    expect(fact(plain, 'creatorShare').degraded).toBe(true)
    const asked: bigint[] = []
    const custody = async (_id: bigint, round: bigint) => {
      asked.push(round)
      return [{ locker: curve, owners: new Map([['5PDMJTSNPJT4DTQPKOYVZLXWFRV4JPRRPGSQRQSUAJXDVHRT2AJQLK2DRA', 0n]]), source: "Qwoop's indexer" }]
    }
    const withIt = json(await scan({ ...replay(rec).reader, getCustody: custody }, '3802719869', { now: new Date(rec.now) })) as RiskReport
    expect(asked).toHaveLength(1)
    // the round of the indexer page the holders came from
    expect(asked).toEqual([68070080n])
    expect(fact(withIt, 'creatorShare')).toMatchObject({ status: 'ok', degraded: false })
    // the top 10 says whose word the owners in the curve are, at which round
    expect(fact(withIt, 'top10').evidence).toContainEqual({ kind: 'account', ref: curve, round: '68070080', note: "owners as reported by Qwoop's indexer at this round" })
    // a caller that cannot answer for that round: partial again, nothing counted
    const failing = json(await scan({ ...replay(rec).reader, getCustody: async () => { throw new ReadFailed('behind') } }, '3802719869', { now: new Date(rec.now) })) as RiskReport
    expect(fact(failing, 'creatorShare').degraded).toBe(true)
    expect(fact(failing, 'top10').degraded).toBe(true)
  })

  it('USDC: rekeyed roles signed by multisigs, attention on the issuer powers', async () => {
    const { report } = await run('31566704')
    expect(report.roleAccounts.find((a) => a.role === 'reserve')).toMatchObject({ authAddr: expect.any(String), signer: 'msig' })
    expect(fact(report, 'freeze').level).toBe('attention')
    expect(fact(report, 'manager').level).toBe('attention')
    // the creator is the reserve: its reserve is judged once
    expect(fact(report, 'creatorShare').value).toMatchObject({ amount: '0', excludesReserve: true })
    // Pact keeps its reserves as A and B in the order of the ids in CONFIG (ALGO first here, unlike
    // the pool list): read the other way round, its price would be the inverse of Tinyman's
    const byPool = (fact(report, 'liquidity').value as { byPool: { appId?: string; protocol: string; reserveToken: string; reserveQuote: string }[] }).byPool
    const price = (x: { reserveToken: string; reserveQuote: string }) => Number(x.reserveQuote) / Number(x.reserveToken)
    const tinyman = price(byPool.find((x) => x.protocol === 'tinyman_v2')!)
    for (const x of byPool.filter((x) => x.protocol === 'pact' && Number(x.reserveToken) > 1e9)) expect(Math.abs(price(x) / tinyman - 1)).toBeLessThan(0.05)
  })

  it('a Tinyman LP token points to its pool and is judged through it', async () => {
    const { report } = await run('3802723409')
    expect(report.assetKind).toBe('lp_token')
    expect(report.parentPool?.protocol).toBe('tinyman_v2')
    for (const c of ['liquidity', 'lpLock', 'top10']) expect(fact(report, c).status).toBe('not_applicable')
  })

  it('a token whose main pool is on Tinyman v1.1: its LP locked in TinyLock counts', async () => {
    const { report, calls } = await run('756578163')
    expect(calls).toBeLessThanOrEqual(25)
    const liq = fact(report, 'liquidity').value as { mainPool: { protocol: string; address: string }; byPool: { protocol: string }[] }
    expect(liq.mainPool).toMatchObject({ protocol: 'tinyman_v1_1', address: 'OJ7PTBMPFI4RIH4SRIW2KP3IX4YHVJGCFK5LUPGGNG6WAZNYB2RUGEUGNM' })
    expect(liq.byPool.map((p) => p.protocol)).toContain('tinyman_v2')
    const lp = fact(report, 'lpLock')
    expect(lp.status).toBe('ok')
    const v = lp.value as LpLockValue
    expect(v.pool.protocol).toBe('tinyman_v1_1')
    expect(v.bps.timeLocked).toBeGreaterThan(5_000)
    expect(v.nextUnlockAt).not.toBeNull()
  })

  it('a Tinyman v1.1 LP token points to its pool (checked against the pair\'s LogicSig)', async () => {
    const { report } = await run('756579044')
    expect(report.assetKind).toBe('lp_token')
    expect(report.parentPool).toEqual({ address: 'OJ7PTBMPFI4RIH4SRIW2KP3IX4YHVJGCFK5LUPGGNG6WAZNYB2RUGEUGNM', protocol: 'tinyman_v1_1' })
    for (const c of ['liquidity', 'lpLock', 'top10']) expect(fact(report, c).status).toBe('not_applicable')
  })

  it('a Tinyman v1.1 LP token whose pool cannot be read: judged as a token, its facts marked partial', async () => {
    const { report } = await run('756579044', (url) => (url === 'algod:/v2/accounts/OJ7PTBMPFI4RIH4SRIW2KP3IX4YHVJGCFK5LUPGGNG6WAZNYB2RUGEUGNM' ? 503 : null))
    expect(report.parentPool).toBeUndefined()
    for (const c of ['supply', 'reserve', 'top10', 'creatorShare', 'liquidity']) {
      const f = fact(report, c)
      if (f.status !== 'not_applicable') expect(f.degraded, c).toBe(true)
    }
    // judged as a token it takes reads the recorded LP scan never made (they answered 503 here)
    misses.splice(0)
  })

  it('MOIST on v1.1: the 1000 LP of the first mint stay in the pool for good, not with its users', async () => {
    const { report } = await run('756578163')
    expect((fact(report, 'lpLock').value as LpLockValue).lockedInPool).toBe('1000')
  })

  it('LP in many Vestige vaults: the biggest read live, the rest from the archive', async () => {
    const { report } = await run('1237529510')
    const lp = fact(report, 'lpLock')
    expect(lp.status).toBe('ok')
    expect(lp.degraded).toBe(false)
    const v = lp.value as LpLockValue
    expect(v.bps.burnedPermanent).toBeGreaterThan(0)
    expect(v.bps.timeLocked).toBeGreaterThan(0)
    expect(lp.evidence.filter((e) => e.kind === 'application')).toHaveLength(4)
    expect(lp.evidence.some((e) => e.kind === 'registry' && e.ref.startsWith('vestige-vaults.json#'))).toBe(true)
  })

  it('LP in Vestige vaults: who can withdraw the most is an owner, never a vault', async () => {
    const { report } = await run('1237529510')
    const v = fact(report, 'lpLock').value as LpLockValue
    const archive = JSON.parse(readFileSync(fileURLToPath(new URL('../registry/vestige-vaults.json', import.meta.url)), 'utf8')) as { vaults: [string, string, ...unknown[]][] }
    const vaults = new Set(archive.vaults.filter((r) => r[1] === v.lpAssetId).map((r) => applicationAddress(BigInt(r[0]))))
    expect(vaults.size).toBeGreaterThan(10)
    expect(v.largestWallet).not.toBeNull()
    expect(vaults.has(v.largestWallet!.address)).toBe(false)
  })

  it('LP in Vestige vaults read from the archive: an expired vault counts for the claimer it keeps', async () => {
    const { report } = await run('1237529510')
    const v = fact(report, 'lpLock').value as LpLockValue
    const archive = JSON.parse(readFileSync(fileURLToPath(new URL('../registry/vestige-vaults.json', import.meta.url)), 'utf8')) as { vaults: [string, string, number | null, string | null, unknown, string | null][] }
    const owners = new Set(archive.vaults.filter((r) => r[1] === v.lpAssetId).map((r) => r[5]))
    expect(owners.has(v.largestWallet!.address)).toBe(true)
  })

  it('a token on a launchpad curve: what only the launchpad sees is unavailable, never zero', async () => {
    const { report } = await run('3810642789')
    for (const c of ['liquidity', 'creatorShare']) expect(fact(report, c)).toMatchObject({ status: 'unavailable', degraded: true })
    // the curve is a locker that does not publish its owners: shown, never dropped
    expect((fact(report, 'top10').value as { inLockersUnattributedBps: number }).inLockersUnattributedBps).toBeGreaterThan(5000)
    expect(report.counts.attention).toBe(0)
  })

  it('a USDC look-alike is flagged against the canonical USDC', async () => {
    const { report } = await run('25077')
    expect(fact(report, 'nameCollision')).toMatchObject({ level: 'notice', value: { matches: [{ assetId: '31566704', field: 'unitName' }] } })
    // everything still in the reserve: no top 10 to judge
    expect(fact(report, 'top10').status).toBe('not_applicable')
  })

  it('a homoglyph of USDC (a Cyrillic С) is caught on the unit name', async () => {
    const { report } = await run('3615624429')
    expect(report.assetKind).toBe('fungible')
    expect(fact(report, 'nameCollision')).toMatchObject({ level: 'notice', value: { matches: [{ assetId: '31566704', field: 'unitName' }] } })
  })

  it('a homoglyph of ALGO (a Cyrillic А) is caught on the name and the unit name', async () => {
    const { report } = await run('3615624753')
    const m = (fact(report, 'nameCollision').value as { matches: { assetId: string; field: string }[] }).matches
    expect(m.map((x) => `${x.assetId}:${x.field}`).sort()).toEqual(['0:name', '0:unitName'])
  })

  it('an NFT edition with no pool: no liquidity, no LP and no top 10 to judge', async () => {
    const { report } = await run('2903728831')
    expect(report.assetKind).toBe('nft_edition')
    for (const c of ['liquidity', 'lpLock', 'top10']) expect(fact(report, c).status).toBe('not_applicable')
    // most units still with the creator, as reserve: that is still said
    expect(fact(report, 'reserve').status).toBe('ok')
    expect((fact(report, 'metadata').value as { standards: string[] }).standards).toContain('ARC-3')
  })

  it('a Pact LP points to its pool, whose reserve is not judged', async () => {
    const { report } = await run('620996279')
    expect(report.assetKind).toBe('lp_token')
    expect(report.parentPool?.protocol).toBe('pact')
    expect(fact(report, 'reserve').status).toBe('not_applicable')
  })

  it('a manager held by an application its admin can update, with freeze and clawback gone: notice, not attention', async () => {
    const { report } = await run('2494786278')
    expect(fact(report, 'freeze').value).toEqual({ address: null })
    expect(fact(report, 'clawback').value).toEqual({ address: null })
    const roles = fact(report, 'roleAccounts')
    const manager = (roles.value as { accounts: { role: string; signer: string; appVerification?: { updatable: boolean | null } }[] }).accounts.find((a) => a.role === 'manager')
    expect(manager).toMatchObject({ signer: 'app', appVerification: { appId: '2020762574', updatable: null } })
    expect(roles.level).toBe('notice')
  })

  it('tALGO: its own immutable staking application is reported beside the top 10, which stays at attention', async () => {
    const { report } = await run('2537013734')
    const f = fact(report, 'top10')
    const t = f.value as { bps: number; inImmutableApplicationsBps: number | null; withoutImmutableApplicationsBps: number | null; holders: { application?: { updatable: boolean | null; deletable: boolean | null; canRekey: boolean | null; verified: boolean } }[] }
    expect(t.bps).toBeGreaterThanOrEqual(4_000)
    expect(t.inImmutableApplicationsBps).toBeGreaterThan(0)
    expect(t.withoutImmutableApplicationsBps).toBeLessThan(2_500)
    expect(t.holders[0]!.application).toMatchObject({ updatable: false, deletable: false, canRekey: false, verified: false })
    expect(f.level).toBe('attention')
    expect(f.degraded).toBe(false)
  })

  it('tALGO: its staking application is in the registry, so the check reads nothing for it', async () => {
    const holder = '7CUF7J3QIVSOG4537G6YT66EOIJO2M2WSPUVEAJSC4NE3CTKDO4OBCDOJU'
    expect(registry().applicationAccounts.get(holder)?.appId).toBe('2537022861')
    const { report, asked } = await run('2537013734')
    expect(asked.some((u) => u.includes(`/v2/accounts/${holder}?exclude=all`) || u.includes('/v2/applications/2537022861'))).toBe(false)
    const f = fact(report, 'top10')
    expect(f.level).toBe('attention')
    expect(f.evidence).toContainEqual(expect.objectContaining({ kind: 'registry', ref: 'application-accounts.json#2537022861' }))
  })

  it('tALGO: an application account that cannot be read leaves its context unknown, not the level', async () => {
    const holder = '7CUF7J3QIVSOG4537G6YT66EOIJO2M2WSPUVEAJSC4NE3CTKDO4OBCDOJU'
    // out of the registry for this test, so the account is read live (and fails)
    const known = registry().applicationAccounts
    const entry = known.get(holder)!
    known.delete(holder)
    const { report } = await run('2537013734', (url) => (url.includes(`/v2/accounts/${holder}?exclude=all`) ? 503 : null)).finally(() => known.set(holder, entry))
    const f = fact(report, 'top10')
    expect(f.level).toBe('attention')
    // the check never changes the level, so an unread application does not make the fact unsure
    expect(f.degraded).toBe(false)
    expect((f.value as { inImmutableApplicationsBps: number | null }).inImmutableApplicationsBps).toBeNull()
  })

  it('USDC: a role account whose read fails (503) is not taken for an empty one: the fact is degraded', async () => {
    const freeze = '3ERES6JFBIJ7ZPNVQJNH2LETCBQWUPGTO4ROA6VFUR25WFSYKGX3WBO5GE'
    expect(fact((await run('31566704')).report, 'roleAccounts').degraded).toBe(false)
    const { report } = await run('31566704', (url) => (url.includes(`/v2/accounts/${freeze}?exclude=all`) ? 503 : null))
    const f = fact(report, 'roleAccounts')
    expect(f.degraded).toBe(true)
    expect((f.value as { accounts: { address: string; signer: string }[] }).accounts.find((a) => a.address === freeze)?.signer).not.toBe('unknown')
  })

  it('a role without power (an ARC-19 pointer, the reserve, the creator) costs no look at the creator\'s applications', async () => {
    const { asked } = await run('2570554764')
    expect(asked.some((u) => u.includes('/created-applications'))).toBe(false)
  })

  it('USDC: when the creator\'s applications cannot be read and a power role stays unknown, roleAccounts is unsure', async () => {
    expect(fact((await run('31566704')).report, 'roleAccounts').degraded).toBe(false)
    const { report } = await run('31566704', (url) => (url.includes('/created-applications') ? 503 : null))
    expect(fact(report, 'roleAccounts').degraded).toBe(true)
  })

  it('USDC: the big holders were checked and none is an application', async () => {
    const { report } = await run('31566704')
    const t = fact(report, 'top10').value as { inImmutableApplicationsBps: number | null }
    expect(t.inImmutableApplicationsBps).toBe(0)
  })

  it('a destroyed asset stops after level 1', async () => {
    const { report, calls } = await run('687245374')
    expect(report.assetState).toBe('destroyed')
    expect(calls).toBe(2)
  })

  it('NFTs: their standard is read and the unit sold or not is no concentration', async () => {
    const arc19 = (await run('2570554764')).report
    expect(fact(arc19, 'metadata').value).toMatchObject({ standards: ['ARC-19'], arc19Field: 'reserve' })
    const arc69 = (await run('3772584861')).report
    expect(fact(arc69, 'metadata').value).toMatchObject({ standards: ['ARC-69'], mutable: false })
    for (const r of [arc19, arc69]) for (const c of ['creatorShare', 'reserve', 'top10']) expect(fact(r, c).status).toBe('not_applicable')
  })

  it('a node error marks the facts it touched and the scan goes on', async () => {
    const { report } = await run('31566704', (u) => (u.includes('address-role=sender') ? 500 : null))
    const roles = fact(report, 'roleAccounts')
    expect(roles.degraded).toBe(true)
    expect(report.roleAccounts.filter((a) => a.signer === 'msig')).toHaveLength(0)
  })

  it('a tight budget gives an honest, partial report rather than an error', async () => {
    const rec = fixtures['3802719869']!
    const r = json(await scan(createRestReader({ algod: ALGOD, indexer: INDEXER, maxCalls: 5, maxMs: 30_000, fetch: replayFetch(rec) }), '3802719869', { now: new Date(rec.now) })) as RiskReport
    expect(r.facts).toHaveLength(14)
    expect(r.facts.some((f) => f.status === 'unavailable' || f.degraded)).toBe(true)
  })
})

function replayFetch(rec: Recorded): typeof globalThis.fetch {
  return async (input) => {
    const key = String(input).replace(ALGOD, 'algod:').replace(INDEXER, 'indexer:')
    const body = rec.responses[key]
    if (body === undefined) {
      misses.push(key)
      return new Response('{}', { status: 503 })
    }
    return body === null ? new Response('{}', { status: 404 }) : new Response(body, { status: 200 })
  }
}
