import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { governanceStartupCheck, parseGovTeam } from '../src/governance.js'

/** The vote token's check at start (Neon review, 16 Dec): a clawback keeps voting off. algod is a stub. */
const QWOOP = 3_802_719_869n
const someone = algosdk.generateAccount().addr.toString()

/** algod's GET /v2/assets/:id as the check reads it, with `params` as given; `fail` throws instead. */
const algod = (params: Record<string, unknown>, fail?: Error) => {
  const asked: bigint[] = []
  return {
    asked,
    getAssetByID: (id: number | bigint) => ({
      do: async () => {
        asked.push(BigInt(id))
        if (fail) throw fail
        return { index: BigInt(id), params: { creator: someone, decimals: 6, total: 10n ** 15n, ...params } }
      },
    }),
  }
}
const read = (a: ReturnType<typeof algod>) => governanceStartupCheck(a as unknown as Pick<algosdk.Algodv2, 'getAssetByID'>, QWOOP, { attempts: 2, sleep: async () => {} })
const check = async (a: ReturnType<typeof algod>) => (await read(a)).offReason

describe('governanceStartupCheck', () => {
  it('lets voting run on a token without a clawback ($QWOOP on mainnet: no manager, freeze or clawback)', async () => {
    const a = algod({})
    expect(await check(a)).toBeNull()
    expect(a.asked).toEqual([QWOOP])
  })

  it('treats an empty or zero clawback address as none', async () => {
    expect(await check(algod({ clawback: '' }))).toBeNull()
    expect(await check(algod({ clawback: algosdk.ALGORAND_ZERO_ADDRESS_STRING }))).toBeNull()
  })

  it('keeps voting off, with the reason, when the token has a clawback', async () => {
    const r = await check(algod({ clawback: someone }))
    expect(r).toMatch(/clawback/)
    expect(r).toContain(someone)
    expect(r).toContain(QWOOP.toString())
    // a freeze address alone does not move locked tokens: voting runs
    expect(await check(algod({ freeze: someone }))).toBeNull()
  })

  it('reads the total supply (the base of the 1% a submission needs)', async () => {
    expect((await read(algod({}))).supply).toBe(10n ** 15n)
    expect((await read(algod({ total: 1_000 }))).supply).toBe(1_000n)
    await expect(read(algod({ total: undefined }))).rejects.toThrow(/no total supply/)
  })

  it('does not start blind: a node that cannot be read stops the start', async () => {
    const a = algod({}, new Error('timeout'))
    await expect(check(a)).rejects.toThrow(/could not be read from the node: timeout/)
    expect(a.asked).toHaveLength(2)
  })
})

describe('parseGovTeam (QWOOP_GOV_TEAM)', () => {
  const a = algosdk.generateAccount().addr.toString()
  const b = algosdk.generateAccount().addr.toString()
  it('takes a comma-separated list, trimmed, without repeats; empty or unset is no team', () => {
    expect(parseGovTeam(` ${a} , ${b},${a}, `)).toEqual([a, b])
    expect(parseGovTeam('')).toEqual([])
    expect(parseGovTeam(undefined)).toEqual([])
  })
  it('stops the start on a malformed address (a typo must not drop a team wallet silently)', () => {
    // a typo in the middle (the last character also holds padding bits, so changing it can leave the address valid)
    const typo = `${b.slice(0, 10)}${b[10] === 'A' ? 'B' : 'A'}${b.slice(11)}`
    expect(() => parseGovTeam(`${a},${typo}`)).toThrow(/QWOOP_GOV_TEAM/)
    expect(() => parseGovTeam('qwoop-team')).toThrow(/not an Algorand address/)
  })
})
