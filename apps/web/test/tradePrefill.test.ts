import { describe, expect, it } from 'vitest'
import { readTradePrefill } from '../lib/tradePrefill'

describe('readTradePrefill', () => {
  it('reads the side and a plain positive amount', () => {
    expect(readTradePrefill('?side=buy&amount=25')).toEqual({ side: 'buy', amount: '25' })
    expect(readTradePrefill('?amount=1.5&side=sell&x=1')).toEqual({ side: 'sell', amount: '1.5' })
  })

  it('ignores anything else, so a link cannot put odd text in the box', () => {
    for (const s of ['', '?side=buy', '?amount=5', '?side=swap&amount=5', '?side=buy&amount=0', '?side=buy&amount=-1', '?side=buy&amount=1e9', '?side=buy&amount=abc', '?side=buy&amount=1.2.3', '?side=buy&amount=%3Cscript%3E', '?side=buy&amount=1234567890123456']) {
      expect(readTradePrefill(s)).toBeNull()
    }
  })
})
