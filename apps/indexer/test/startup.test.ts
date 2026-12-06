import factorySpec from '@qwoop/contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json' with { type: 'json' }
import factoryV2Spec from '@qwoop/contracts/artifacts/qwoop_factory_v2/QwoopFactoryV2.arc56.json' with { type: 'json' }
import type algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { type StartupFacts, builtFactoryApprovals, factoryVersions, readStartupFacts, sha256Hex, startupProblems } from '../src/startup.js'
import { LAG_ROUNDS, STUCK_AFTER_MS, SyncWatch } from '../src/syncwatch.js'

const MAINNET = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='
const TESTNET = 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='
const known = builtFactoryApprovals()
const built = known.find((k) => k.version === '1.1')!.approval
const builtV2 = known.find((k) => k.version === '2')!.approval
const F1 = 3_802_288_143n
const F2 = 3_900_000_000n
/** `factoryApproval`: the one factory's code (the mainnet case: 1.1 alone). */
const facts = (o: Partial<StartupFacts> & { factoryApproval?: Uint8Array | null } = {}): StartupFacts => {
  const { factoryApproval, ...rest } = o
  return {
    expectedGenesisHash: MAINNET,
    nodeGenesisHash: Buffer.from(MAINNET, 'base64'),
    factories: [{ appId: F1, approval: factoryApproval === undefined ? Uint8Array.from(built) : factoryApproval }],
    known,
    tinymanAppId: 1_002_541_853n,
    tinymanExists: true,
    ...rest,
  }
}

describe('the indexer checks the node and the factory before it starts', () => {
  it('the build carries the artifact of every factory version it serves', () => {
    expect(Buffer.from(built).equals(Buffer.from(factorySpec.byteCode.approval, 'base64'))).toBe(true)
    expect(Buffer.from(builtV2).equals(Buffer.from(factoryV2Spec.byteCode.approval, 'base64'))).toBe(true)
    expect(built.length).toBeGreaterThan(1_000)
    // the mainnet 1.1 factory's code (contracts/deploy/deployments/mainnet.json)
    expect(sha256Hex(built)).toBe('5795ebc08e816dbb69230769180e96201986de9719fd2b76c6702527d86f7224')
  })

  it("finds each factory's version from its code, 1.1 and 2 side by side", () => {
    const both = facts({ factories: [{ appId: F1, approval: Uint8Array.from(built) }, { appId: F2, approval: Uint8Array.from(builtV2) }] })
    expect(startupProblems(both)).toEqual([])
    expect(factoryVersions(both)).toEqual(new Map([[F1, '1.1'], [F2, '2']]))
    // 1.1 alone: as before v2
    expect(factoryVersions(facts())).toEqual(new Map([[F1, '1.1']]))
    // an old factory on unknown code stops the start too, not only the current one
    const other = Uint8Array.from(built)
    other[5] ^= 0xff
    const p = startupProblems(facts({ factories: [{ appId: F1, approval: other }, { appId: F2, approval: Uint8Array.from(builtV2) }] }))
    expect(p).toHaveLength(1)
    expect(p[0]).toContain(`the factory ${F1} runs other code`)
    expect(startupProblems(facts({ factories: [{ appId: F1, approval: Uint8Array.from(built) }, { appId: F2, approval: null }] }))).toEqual([`the factory ${F2} does not exist on this node's network`])
    expect(startupProblems(facts({ factories: [] }))[0]).toContain('no factory configured')
  })

  it('starts when the network, the factory code and Tinyman all match', () => {
    expect(startupProblems(facts())).toEqual([])
    // no QWOOP_GENESIS_HASH: the network is not checked
    expect(startupProblems(facts({ expectedGenesisHash: undefined, nodeGenesisHash: Buffer.from(TESTNET, 'base64') }))).toEqual([])
    expect(startupProblems(facts({ expectedGenesisHash: '  ' }))).toEqual([])
  })

  it('refuses a node of another network', () => {
    const p = startupProblems(facts({ nodeGenesisHash: Buffer.from(TESTNET, 'base64') }))
    expect(p).toHaveLength(1)
    expect(p[0]).toContain('another network')
    expect(p[0]).toContain(TESTNET)
    expect(startupProblems(facts({ expectedGenesisHash: 'mainnet-v1.0' }))[0]).toContain('not a base64 32-byte genesis hash')
  })

  it('refuses a factory that runs other code than this build (an indexer built from another commit)', () => {
    const other = Uint8Array.from(built)
    other[other.length - 1] ^= 0xff
    const p = startupProblems(facts({ factoryApproval: other }))
    expect(p).toHaveLength(1)
    expect(p[0]).toContain('runs other code')
    expect(p[0]).toContain(sha256Hex(other))
    expect(p[0]).toContain(sha256Hex(built))
    expect(p[0]).toContain(sha256Hex(builtV2))
    expect(startupProblems(facts({ factoryApproval: built.subarray(0, built.length - 1) }))[0]).toContain('runs other code')
    expect(startupProblems(facts({ factoryApproval: null }))[0]).toContain('does not exist')
  })

  it('refuses a Tinyman app id that does not exist on the network, and lists every problem', () => {
    expect(startupProblems(facts({ tinymanExists: false }))[0]).toContain('QWOOP_TINYMAN_APP_ID')
    expect(startupProblems(facts({ tinymanExists: false, factoryApproval: null, nodeGenesisHash: new Uint8Array(32) }))).toHaveLength(3)
  })

  it('reads the facts from algod: a 404 is a missing app, any other error is thrown', async () => {
    const programs = new Map<bigint, Uint8Array>([[7n, built]])
    const fakeAlgod = (fail?: Error) =>
      ({
        getTransactionParams: () => ({ do: async () => ({ genesisHash: Buffer.from(MAINNET, 'base64') }) }),
        getApplicationByID: (id: bigint) => ({
          do: async () => {
            if (fail) throw fail
            const p = programs.get(id)
            if (p === undefined) throw Object.assign(new Error('application does not exist'), { response: { status: 404 } })
            return { params: { approvalProgram: p } }
          },
        }),
      }) as unknown as algosdk.Algodv2
    const f = await readStartupFacts(fakeAlgod(), { expectedGenesisHash: MAINNET, factoryAppIds: [7n], tinymanAppId: 9n })
    expect(f.tinymanExists).toBe(false)
    expect(factoryVersions(f)).toEqual(new Map([[7n, '1.1']]))
    expect(startupProblems(f)).toEqual([`the Tinyman app 9 (QWOOP_TINYMAN_APP_ID) does not exist on this node's network`])
    await expect(readStartupFacts(fakeAlgod(new Error('fetch failed')), { factoryAppIds: [7n], tinymanAppId: 9n })).rejects.toThrow('fetch failed')
  })
})

describe('the loop alerts when the indexing is stuck or behind', () => {
  it('a run of failures longer than 3 minutes is indexer_stuck; a pass that goes through resets it', () => {
    let t = 1_000_000
    const w = new SyncWatch(() => t)
    t += STUCK_AFTER_MS
    expect(w.failed(new Error('event for asset 5, which no indexed launch created'))).toBeNull()
    t += 1
    const a = w.failed(new Error('event for asset 5, which no indexed launch created'))
    expect(a?.kind).toBe('indexer_stuck')
    expect(a?.message).toContain('which no indexed launch created')
    expect(a?.since).toBe(new Date(1_000_000).toISOString())
    w.ok()
    t += 60_000
    expect(w.failed(new Error('x'))).toBeNull()
  })

  it('more than 100 rounds behind the chain is indexer_lag', () => {
    const w = new SyncWatch()
    expect(w.lag(1_000n, 1_000n + LAG_ROUNDS)).toBeNull()
    const a = w.lag(1_000n, 1_000n + LAG_ROUNDS + 1n)
    expect(a?.kind).toBe('indexer_lag')
    expect(a?.lagRounds).toBe(LAG_ROUNDS + 1n)
  })
})
