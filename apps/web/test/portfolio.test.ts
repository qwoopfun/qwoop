import { describe, expect, it } from 'vitest'
import type { Positions } from '../lib/api'
import { csvCell, isDust, positionsCsv, totalsOf } from '../lib/portfolio'

type Held = Positions['positions'][number]
const pos = (o: Partial<Held>): Held => ({
  factoryAppId: '1',
  launchId: '1',
  assetId: '3802719869',
  name: 'qwoop',
  ticker: 'QWOOP',
  status: 'graduated',
  inApp: '0',
  wallet: '0',
  locked: '0',
  price: '0.0005',
  claimable: '0',
  pnl: null,
  ...o,
})

describe('portfolio', () => {
  const big = pos({ wallet: '10000000000', pnl: { spent: '4000000', received: '0', bought: '10000000000', value: '5000000', profit: '1000000', profitBps: 2500, note: null } })
  const dust = pos({ assetId: '5', name: 'tiny', ticker: 'TNY', wallet: '1000000', price: '0.1' })

  it('calls anything under 1 ALGO dust', () => {
    expect(isDust(big)).toBe(false)
    expect(isDust(dust)).toBe(true)
  })

  it('adds worth and the known profits', () => {
    const t = totalsOf([big, dust])
    expect(t.worth).toBeCloseTo(5.1)
    expect(t.profit).toBeCloseTo(1)
    expect(t.priced).toBe(1)
  })

  it('writes one CSV row per position, quoted and formula-safe', () => {
    const odd = pos({ name: '=HYPERLINK("x"), "bad"', ticker: 'ODD' })
    const csv = positionsCsv([big, odd], new Date('2026-12-19T10:00:00Z'))
    const lines = csv.trim().split('\r\n')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe('token,ticker,asset_id,holding,on_curve,in_wallet,locked,price_algo,value_algo,pnl_algo,pnl_pct,as_of_utc')
    expect(lines[1]).toBe('qwoop,QWOOP,3802719869,10000,0,10000,0,0.0005,5,1,25,2026-12-19T10:00:00.000Z')
    expect(lines[2]?.startsWith(`"'=HYPERLINK(""x""), ""bad""",ODD`)).toBe(true)
  })

  it('neutralises every OWASP formula start, numbers untouched', () => {
    expect(csvCell('\t=HYPERLINK("x")')).toBe(`"'\t=HYPERLINK(""x"")"`)
    expect(csvCell('\r=1+1')).toBe(`"'\r=1+1"`)
    expect(csvCell(' =CMD()')).toBe("' =CMD()")
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)")
    expect(csvCell('-12.5')).toBe('-12.5')
    expect(csvCell('-x')).toBe("'-x")
    expect(csvCell('QWOOP')).toBe('QWOOP')
  })

  it('counts a position without a usable price as worth nothing', () => {
    expect(totalsOf([pos({ wallet: '1000000', price: 'oops' })]).worth).toBe(0)
  })
})
