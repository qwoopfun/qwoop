import type { AlgorandClient } from '@algorandfoundation/algokit-utils'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import type { Alert } from '../src/alert.js'
import { latestBlockTime } from '@qwoop/market'
import { OrdersKeeper } from '../src/orders.js'

// The orders keeper's algod reads that need no chain: what it downloads for the time, and a
// treasury read that fails.

describe("the orders keeper's reads", () => {
  it("takes the chain's time from the last block's header only, never the whole block", async () => {
    const asked: { round: bigint; headerOnly: boolean }[] = []
    const algod = {
      status: () => ({ do: async () => ({ lastRound: 77n }) }),
      block: (round: bigint) => {
        const req = {
          header: false,
          headerOnly(v: boolean) {
            req.header = v
            return req
          },
          do: async () => {
            asked.push({ round, headerOnly: req.header })
            return { block: { header: { timestamp: 1_765_900_000n } } }
          },
        }
        return req
      },
    } as unknown as algosdk.Algodv2
    expect(await latestBlockTime(algod)).toBe(1_765_900_000n)
    expect(asked).toEqual([{ round: 77n, headerOnly: true }])
  })

  it('a treasury read that fails defers the small fill and raises one alert, it never ends the tick', async () => {
    const alerts: Alert[] = []
    let clock = 1_000_000_000
    const algorand = {
      setSigner: () => {},
      client: {
        getAppClientById: () => ({}),
        algod: {
          accountInformation: () => ({
            exclude: () => ({
              do: async () => {
                throw Object.assign(new Error('Network request error. Received status 503'), { response: { status: 503 } })
              },
            }),
          }),
        },
      },
    } as unknown as AlgorandClient
    const acct = algosdk.generateAccount()
    const k = new OrdersKeeper({
      algorand,
      ordersAppId: 5n,
      tinymanAppId: 6n,
      signer: Object.assign(acct.addr, { signer: algosdk.makeBasicAccountTransactionSigner(acct) }),
      alert: (a) => alerts.push(a),
      now: () => clock,
    })
    const keeper = k as unknown as { treasury: { addr: string; balance: bigint; at: number }; treasuryEmpty: () => Promise<boolean | null> }
    // the treasury was last seen empty long ago: it must be read again
    keeper.treasury = { addr: acct.addr.toString(), balance: 0n, at: 0 }
    expect(await keeper.treasuryEmpty()).toBeNull()
    expect(alerts.map((a) => a.kind)).toEqual(['orders_read_failed'])
    expect(alerts[0]!.message).toContain('treasury')
    // nothing was learned: the next try reads again (the alert waits out its window)
    clock += 1_000
    expect(await keeper.treasuryEmpty()).toBeNull()
    expect(alerts).toHaveLength(1)
    expect(keeper.treasury.at).toBe(0)
  })
})
