import factorySpec from '@qwoop/contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json' with { type: 'json' }
import type algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { type StartupFacts, builtFactoryApproval, readStartupFacts, sha256Hex, startupProblems } from '../src/startup.js'
import { LAG_ROUNDS, STUCK_AFTER_MS, SyncWatch } from '../src/syncwatch.js'

const MAINNET = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='
const TESTNET = 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='
const built = builtFactoryApproval()
const facts = (o: Partial<StartupFacts> = {}): StartupFacts => ({
  expectedGenesisHash: MAINNET,
  nodeGenesisHash: Buffer.from(MAINNET, 'base64'),
  factoryAppId: 3_300_000_000n,
  factoryApproval: Uint8Array.from(built),
  builtApproval: built,
  tinymanAppId: 1_002_541_853n,
  tinymanExists: true,
  ...o,
})

describe('the indexer checks the node and the factory before it starts', () => {
  it('the build carries the factory artifact it decodes', () => {
    expect(Buffer.from(built).equals(Buffer.from(factorySpec.byteCode.approval, 'base64'))).toBe(true)
    expect(built.length).toBeGreaterThan(1_000)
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
    const f = await readStartupFacts(fakeAlgod(), { expectedGenesisHash: MAINNET, factoryAppId: 7n, tinymanAppId: 9n })
    expect(f.tinymanExists).toBe(false)
    expect(startupProblems(f)).toEqual([`the Tinyman app 9 (QWOOP_TINYMAN_APP_ID) does not exist on this node's network`])
    await expect(readStartupFacts(fakeAlgod(new Error('fetch failed')), { factoryAppId: 7n, tinymanAppId: 9n })).rejects.toThrow('fetch failed')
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
