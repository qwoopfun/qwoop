import { ReadFailed } from '@qwoop/asa-risk'
import { describe, expect, it } from 'vitest'
import { CUSTODY_SOURCE, type CustodyRead, type ScanCustodyDeps, scanCustody } from '../src/custody.js'

const LOCKER = 'LOCKER'
const launch = { factory: 7n, launchId: 3n }
const read = (o: Partial<CustodyRead> = {}): CustodyRead => ({ caughtUp: true, indexedRound: 100n, everLocked: true, moved: false, locks: new Map(), unclaimed: new Map(), ...o })
const source = CUSTODY_SOURCE

function deps(reads: CustodyRead[], o: Partial<ScanCustodyDeps> = {}): ScanCustodyDeps & { asked: bigint[] } {
  const asked: bigint[] = []
  return {
    asked,
    launchOf: async () => launch,
    readAt: async (_id, _l, round) => {
      asked.push(round)
      return reads.shift() ?? read()
    },
    lockerAddress: LOCKER,
    factoryAddress: (f) => `APP${f}`,
    waitMs: 1,
    ...o,
  }
}

describe('scanCustody', () => {
  it("gives the Locker's locks and the launch's unclaimed tokens, read at the scan's round", async () => {
    const d = deps([read({ locks: new Map([['A', 5n]]), unclaimed: new Map([['B', 9n]]) })])
    expect(await scanCustody(d)(1n, 100n)).toEqual([
      { locker: LOCKER, owners: new Map([['A', 5n]]), source },
      { locker: 'APP7', owners: new Map([['B', 9n]]), source },
    ])
    expect(d.asked).toEqual([100n])
  })

  it("lists a launch's factory even with no buyer left in it (the rest is the curve's unsold reserve)", async () => {
    expect(await scanCustody(deps([read()]))(1n, 100n)).toEqual([{ locker: 'APP7', owners: new Map(), source }])
  })

  it('gives nothing for a token that is no launch and has no lock', async () => {
    expect(await scanCustody(deps([read()], { launchOf: async () => null }))(1n, 100n)).toEqual([])
  })

  it("waits once for Qwoop's indexer when it is one round behind, then reads again", async () => {
    const d = deps([read({ caughtUp: false, indexedRound: 99n }), read({ unclaimed: new Map([['B', 1n]]) })])
    expect(await scanCustody(d)(1n, 100n)).toEqual([{ locker: 'APP7', owners: new Map([['B', 1n]]), source }])
    expect(d.asked).toEqual([100n, 100n])
  })

  it('fails as a read the scanner can mark, when the indexer stays behind or the in-app tokens moved', async () => {
    const behind = deps([read({ caughtUp: false, indexedRound: 99n }), read({ caughtUp: false, indexedRound: 99n }), read({ caughtUp: false })])
    await expect(scanCustody(behind)(1n, 100n)).rejects.toBeInstanceOf(ReadFailed)
    expect(behind.asked).toHaveLength(2)
    await expect(scanCustody(deps([read({ moved: true })]))(1n, 100n)).rejects.toBeInstanceOf(ReadFailed)
  })

  it('does not wait when the indexer is more than a round behind: the scan has 3 s in all', async () => {
    const far = deps([read({ caughtUp: false, indexedRound: 90n }), read()], { waitMs: 10_000 })
    const t = Date.now()
    await expect(scanCustody(far)(1n, 100n)).rejects.toBeInstanceOf(ReadFailed)
    expect(far.asked).toHaveLength(1)
    expect(Date.now() - t).toBeLessThan(1_000)
  })

  it('a token that is no launch and was never locked answers at once, even with the indexer behind', async () => {
    const d = deps([read({ caughtUp: false, indexedRound: 99n, everLocked: false })], { launchOf: async () => null, waitMs: 10_000 })
    expect(await scanCustody(d)(1n, 100n)).toEqual([])
    expect(d.asked).toHaveLength(1)
  })
})
