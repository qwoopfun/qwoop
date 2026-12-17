import { describe, expect, it } from 'vitest'
import { algodStatus, checkAppApproval, isNotFound, latestBlockTime, sameProgram } from '../src/node.js'

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
const app = (approval: Uint8Array | undefined, fail?: unknown) => ({
  getApplicationByID: () => ({ do: async () => (fail !== undefined ? Promise.reject(fail) : { params: approval === undefined ? undefined : { approvalProgram: approval } }) }),
})

describe('node helpers', () => {
  it('reads the HTTP status wherever the client put it', () => {
    expect(algodStatus({ status: 404 })).toBe(404)
    expect(algodStatus({ response: { status: 503 } })).toBe(503)
    expect(algodStatus(new Error('timeout'))).toBeUndefined()
    expect(isNotFound({ response: { status: 404 } })).toBe(true)
    expect(isNotFound({ status: 500 })).toBe(false)
  })

  it('compares an app with an artifact byte for byte', async () => {
    const code = new Uint8Array([10, 32, 1, 1])
    expect(sameProgram(code, b64(code))).toBe(true)
    expect(sameProgram(code.subarray(1), b64(code))).toBe(false)
    expect(sameProgram(new Uint8Array([10, 32, 1, 2]), b64(code))).toBe(false)
    expect(await checkAppApproval(app(code), 1n, b64(code))).toBe(true)
    expect(await checkAppApproval(app(new Uint8Array([1])), 1n, b64(code))).toBe(false)
    expect(await checkAppApproval(app(undefined), 1n, b64(code))).toBe(false)
    await expect(checkAppApproval(app(undefined, { status: 404 }), 1n, b64(code))).rejects.toEqual({ status: 404 })
  })

  it('retries a failed read only when asked, and never a 404', async () => {
    const code = new Uint8Array([7])
    let calls = 0
    const flaky = { getApplicationByID: () => ({ do: async () => (++calls < 3 ? Promise.reject({ status: 503 }) : { params: { approvalProgram: code } }) }) }
    expect(await checkAppApproval(flaky, 1n, b64(code), { sleep: async () => {} })).toBe(true)
    expect(calls).toBe(3)
    calls = 0
    await expect(checkAppApproval(flaky, 1n, b64(code))).rejects.toEqual({ status: 503 })
    expect(calls).toBe(1)
  })

  it("reads the last block's timestamp from its header", async () => {
    const seen: unknown[] = []
    const algod = {
      status: () => ({ do: async () => ({ lastRound: 42n }) }),
      block: (r: bigint) => ({ headerOnly: (h: boolean) => (seen.push(r, h), { do: async () => ({ block: { header: { timestamp: 1_700_000_000n } } }) }) }),
    }
    expect(await latestBlockTime(algod)).toBe(1_700_000_000n)
    expect(seen).toEqual([42n, true])
  })
})
