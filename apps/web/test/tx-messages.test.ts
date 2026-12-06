import { describe, expect, it } from 'vitest'
import { ApiError, humanError } from '../lib/api'
import { humanContract, rebuildFor } from '../lib/useTx'

const RACED = 'Another token launched at the same moment. Nothing was sent; build it again.'

describe('what a refused transaction says', () => {
  it('says a launch lost the race in plain words, never the node text', () => {
    expect(humanContract('TransactionPool.Remember: transaction ABC: logic eval error: invalid Box reference 0x630000000000000007')).toBe(RACED)
    expect(humanContract('launch_raced')).toBe(RACED)
    expect(humanError('launch_raced')).toBe(RACED)
  })

  it('tells a Falcon account to build again', () => {
    expect(humanError('falcon_rebuild')).toBe('This is a Falcon account. Build it again.')
  })

  it('has plain words for the newer API refusals, never the generic fallback', () => {
    const generic = humanError('some_unknown_code')
    for (const code of ['not_falcon', 'min_out_too_low', 'fund_wallet_first']) expect(humanError(code)).not.toBe(generic)
    expect(humanError('fund_wallet_first')).toMatch(/1 ALGO/)
  })

  it('reads both ways the node words a short balance', () => {
    const short = 'Not enough ALGO in your wallet for this, the deposits the chain asks for included.'
    expect(humanContract('overspend (account X, data {...})')).toBe(short)
    expect(humanContract('account would drop below its minimum balance')).toBe(short)
    expect(humanContract('balance 1 below minimum balance 100000')).toBe(short)
  })

  it('says why a creator cannot deposit in the Window', () => {
    expect(humanContract('the creator buys at launch')).toMatch(/^You launched this token, so you cannot deposit in its Window\. Your buy at launch, if any, was your early share/)
  })
})

describe('the one automatic second try', () => {
  const body = { name: 'Frog', unitName: 'FROG', falcon: false }
  it('rebuilds a launch that lost the race once, with the same body', () => {
    expect(rebuildFor('launch', new ApiError(409, 'launch_raced', RACED), body)).toBe(body)
    expect(rebuildFor('launch', new ApiError(422, 'rejected', 'logic eval error: invalid Box reference 0x63'), body)).toBe(body)
    expect(rebuildFor('launch', new ApiError(422, 'refused', RACED), body)).toBe(body)
    // only a launch, and only a refusal before anything ran
    expect(rebuildFor('buy', new ApiError(409, 'launch_raced', RACED), body)).toBeNull()
    expect(rebuildFor('launch', new ApiError(503, 'launch_raced', RACED), body)).toBeNull()
    expect(rebuildFor('launch', new Error('invalid Box reference'), body)).toBeNull()
    expect(rebuildFor('launch', new ApiError(422, 'rejected', 'slippage'), body)).toBeNull()
  })

  it('rebuilds for a Falcon account with falcon on', () => {
    expect(rebuildFor('buy', new ApiError(409, 'falcon_rebuild', 'This account is a Falcon account. Build it again.'), body)).toEqual({ ...body, falcon: true })
  })
})
