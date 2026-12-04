import { describe, expect, it } from 'vitest'
import { isTransient } from '../src/keeper.js'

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
