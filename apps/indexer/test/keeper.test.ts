import type { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { POOL_BOOTSTRAP_FUNDING } from '@qwoop/market'
import algosdk from 'algosdk'
import { describe, expect, it, vi } from 'vitest'
import type { Alert } from '../src/alert.js'
import { GRADUATION_FEES, KEEPER_LOW_BALANCE, QwoopKeeper, graduationNeeds, isTransient } from '../src/keeper.js'

describe('the keeper tells a node that did not answer from a call that was refused', () => {
  it('network errors, 429, timeouts and 5xx are transient', () => {
    expect(isTransient(new Error('fetch failed'))).toBe(true)
    expect(isTransient(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }))).toBe(true)
    expect(isTransient(Object.assign(new Error('x'), { cause: { code: 'UND_ERR_SOCKET' } }))).toBe(true)
    expect(isTransient(Object.assign(new Error('Network request error. Received status 429 (Too Many Requests)'), { response: { status: 429 } }))).toBe(true)
    expect(isTransient(Object.assign(new Error('bad gateway'), { response: { status: 502 } }))).toBe(true)
    expect(isTransient(new Error('The operation was aborted due to timeout'))).toBe(true)
  })

  it('a contract refusal or a bad request is not', () => {
    expect(isTransient(new Error('logic eval error: assert failed pc=812. Details: app=1001, pc=812, opcodes=... // window open'))).toBe(false)
    expect(isTransient(Object.assign(new Error('TransactionPool.Remember: transaction ABC: overspend'), { response: { status: 400 } }))).toBe(false)
    expect(isTransient(new Error('invalid Box reference'))).toBe(false)
  })
})

describe('the keeper watches its own balance', () => {
  const fakeAlgorand = (balance: { amount: bigint; minBalance: bigint }, reads: { n: number }) =>
    ({
      setSigner: () => {},
      client: {
        getAppClientById: () => ({}),
        algod: {
          accountInformation: () => ({
            do: async () => {
              reads.n++
              return balance
            },
          }),
        },
      },
    }) as unknown as AlgorandClient
  const signer = () => {
    const acct = algosdk.generateAccount()
    return Object.assign(acct.addr, { signer: algosdk.makeBasicAccountTransactionSigner(acct) })
  }

  it('a graduation needs the pool funding (unless bootstrapped), the graduation cost and the fees', () => {
    expect(graduationNeeds(200_000n, false)).toBe(POOL_BOOTSTRAP_FUNDING + 200_000n + GRADUATION_FEES)
    expect(graduationNeeds(200_000n, true)).toBe(200_000n + GRADUATION_FEES)
    // ~1.2 ALGO for a pool nobody bootstrapped: below it, the group would fail with overspend
    expect(graduationNeeds(200_000n, false)).toBe(1_192_000n)
  })

  it('alerts under 5 ALGO spendable, reading the balance at most once every 5 minutes', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-06T15:00:00Z'))
      const alerts: Alert[] = []
      const reads = { n: 0 }
      const balance = { amount: 5_050_000n, minBalance: 100_000n }
      const k = new QwoopKeeper({ db: {} as never, algorand: fakeAlgorand(balance, reads), factoryAppIds: [1n], buybackAppId: 2n, tinymanAppId: 3n, signer: signer(), alert: (a) => alerts.push(a) })
      expect(KEEPER_LOW_BALANCE).toBe(5_000_000n)
      expect(await k.balanceCheck()).toBe(4_950_000n)
      expect(alerts.map((a) => a.kind)).toEqual(['keeper_low_balance'])
      expect(alerts[0]!.spendable).toBe(4_950_000n)
      // too soon: not read again
      vi.advanceTimersByTime(299_000)
      expect(await k.balanceCheck()).toBeNull()
      expect(reads.n).toBe(1)
      // topped up: read again after 5 minutes, no alert
      balance.amount = 20_000_000n
      vi.advanceTimersByTime(1_000)
      expect(await k.balanceCheck()).toBe(19_900_000n)
      expect(reads.n).toBe(2)
      expect(alerts).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a balance the node cannot read is never a reason to stop the pass', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const algorand = {
      setSigner: () => {},
      client: { getAppClientById: () => ({}), algod: { accountInformation: () => ({ do: async () => Promise.reject(new Error('fetch failed')) }) } },
    } as unknown as AlgorandClient
    const alerts: Alert[] = []
    const k = new QwoopKeeper({ db: {} as never, algorand, factoryAppIds: [1n], buybackAppId: 2n, tinymanAppId: 3n, signer: signer(), alert: (a) => alerts.push(a) })
    expect(await k.balanceCheck()).toBeNull()
    expect(alerts).toEqual([])
    err.mockRestore()
  })
})
