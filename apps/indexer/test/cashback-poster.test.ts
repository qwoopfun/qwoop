import type { AlgorandClient } from '@algorandfoundation/algokit-utils'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import type { Alert } from '../src/alert.js'
import { CashbackJob } from '../src/cashback.js'

/** A query builder that answers every query with no rows (no stored weeks). */
const emptyDb = (): never => {
  const q: Record<string, unknown> = new Proxy({}, { get: (_, k) => (k === 'execute' ? async () => [] : k === 'executeTakeFirst' ? async () => undefined : () => q) })
  return q as never
}

describe('the cashback job when this process is not the poster', () => {
  it('raises not_poster (once an hour while it lasts) and posts nothing', async () => {
    const poster = algosdk.generateAccount()
    const me = algosdk.generateAccount()
    const algorand = {
      setSigner: () => {},
      client: {
        getAppClientById: () => ({}),
        algod: {
          getApplicationByID: () => ({ do: async () => ({ params: { globalState: [{ key: new TextEncoder().encode('ps'), value: { type: 1, bytes: poster.addr.publicKey, uint: 0n } }] } }) }),
        },
      },
    } as unknown as AlgorandClient
    let now = new Date('2026-12-07T00:05:00Z')
    const alerts: Alert[] = []
    const job = new CashbackJob({
      db: emptyDb(),
      algorand,
      factoryAppIds: [1n],
      rewardsAppId: 9n,
      signer: Object.assign(me.addr, { signer: algosdk.makeBasicAccountTransactionSigner(me) }),
      now: () => now,
      alert: (a) => alerts.push(a),
    })
    expect(await job.tick()).toEqual([{ step: 'post', state: 'skipped', note: `the keeper is not the poster (${poster.addr.toString()})` }])
    expect(alerts.map((a) => a.kind)).toEqual(['not_poster'])
    expect(alerts[0]!.message).toContain(`poster is ${poster.addr.toString()}, this process signs as ${me.addr.toString()}`)
    // a minute later: nothing new
    now = new Date(now.getTime() + 60_000)
    expect(await job.tick()).toEqual([])
    expect(alerts).toHaveLength(1)
    // an hour on, still wrong: reminded
    now = new Date(now.getTime() + 3_600_000)
    await job.tick()
    expect(alerts.map((a) => a.kind)).toEqual(['not_poster', 'not_poster'])
  })
})
