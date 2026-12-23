import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DEFAULT_ALGOD, DEFAULT_INDEXER, EXIT, judge, parseArgs, run } from '../src/cli.js'
import type { Fact, RiskReport } from '../src/report.js'
import { FACT_TITLE, safeLabel } from '../src/text.js'

type Recorded = { now: string; responses: Record<string, string | null>; report: RiskReport }
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/scans.json', import.meta.url), 'utf8')) as Record<string, Recorded>

/** The node as recorded, for any fixture; `edit` changes a body, `status` answers everything with it. */
function io(o: { edit?: (key: string, body: string) => string; status?: number } = {}) {
  const out: string[] = []
  const err: string[] = []
  let asked = 0
  const all = Object.assign({}, ...Object.values(fixtures).map((f) => f.responses)) as Record<string, string | null>
  const fetch: typeof globalThis.fetch = async (input) => {
    asked++
    if (o.status) return new Response('{}', { status: o.status })
    const key = String(input).replace(DEFAULT_ALGOD, 'algod:').replace(DEFAULT_INDEXER, 'indexer:')
    const body = all[key]
    if (body === undefined || body === null) return new Response('{}', { status: 404 })
    return new Response(o.edit ? o.edit(key, body) : body, { status: 200 })
  }
  return { out, err, asked: () => asked, io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s), env: {}, color: false, columns: 100, fetch } }
}

describe('asa-risk --demo', () => {
  it('shows two whole reports and never touches the network', async () => {
    const t = io()
    expect(await run(['--demo'], t.io)).toBe(EXIT.ok)
    expect(t.asked()).toBe(0)
    const text = t.out.join('\n')
    // the asset's own name, not that of the LP token the same scan reads
    expect(t.out[0]).toBe('USDC  Token, asset 31566704')
    expect(text).not.toContain('TinymanPool')
    expect(text).toContain('asset 3802719869')
    expect(text).toContain('Recorded from mainnet')
    for (const title of Object.values(FACT_TITLE)) expect(text.split(title).length, title).toBeGreaterThanOrEqual(3)
    expect(text).not.toContain('NOT READ')
  })
  it('is the scan itself: the same facts as the recorded reports', async () => {
    const t = io()
    await run(['--demo', '--json'], t.io)
    expect(t.out).toHaveLength(2)
    for (const line of t.out) {
      const r = JSON.parse(line) as RiskReport
      expect(r.facts).toEqual(fixtures[r.assetId]!.report.facts)
    }
  })
  it('puts what needs a look first', async () => {
    const t = io()
    await run(['--demo'], t.io)
    const usdc = t.out.slice(0, t.out.findIndex((l) => l.includes('asset 3802719869')))
    const marks = usdc.map((l) => /^ {2}(ATTENTION|NOTICE|info) /.exec(l)?.[1]).filter(Boolean)
    expect(marks).toHaveLength(14)
    expect(marks).toEqual([...marks].sort((a, b) => ['ATTENTION', 'NOTICE', 'info'].indexOf(a!) - ['ATTENTION', 'NOTICE', 'info'].indexOf(b!)))
  })
})

describe('as a gate', () => {
  it('fails when a chosen fact crosses the line, and says which', async () => {
    const t = io()
    expect(await run(['31566704', '--only', 'clawback,freeze', '--fail-on', 'attention'], t.io)).toBe(EXIT.failed)
    expect(t.err.join('\n')).toContain('freeze at attention')
    expect(t.err.join('\n')).not.toContain('clawback')
  })
  it('passes when the chosen facts are clear', async () => {
    expect(await run(['3802719869', '--only=clawback,freeze,manager', '--fail-on=notice'], io().io)).toBe(EXIT.ok)
  })
  it('never passes what it could not read: node down, quota spent, no such asset', async () => {
    for (const status of [403, 429, 500]) {
      const t = io({ status })
      expect(await run(['31566704', '--fail-on', 'attention'], t.io), String(status)).toBe(EXIT.undecided)
      expect(t.out).toEqual([])
      expect(t.err.join('\n').includes('daily limit'), String(status)).toBe(status !== 500)
    }
    const gone = io()
    expect(await run(['999999999999'], gone.io)).toBe(EXIT.undecided)
    expect(gone.err.join('\n')).toContain('no such asset')
  })
  it('a crossed line wins over an asset that was not read', async () => {
    expect(await run(['999999999999', '31566704', '--fail-on', 'attention'], io().io)).toBe(EXIT.failed)
  })
  it('a fact read in part and under the line is not a pass', () => {
    const f = (code: string, o: Partial<Fact>) => ({ code, status: 'ok', level: 'info', evidence: [], degraded: false, ...o }) as Fact
    expect(judge([f('top10', { degraded: true })], 'attention')).toEqual({ over: [], unsettled: ['top10'] })
    expect(judge([f('top10', { degraded: true, level: 'attention' })], 'notice')).toEqual({ over: ['top10'], unsettled: [] })
    expect(judge([f('lpLock', { status: 'not_applicable' }), f('freeze', {})], 'notice')).toEqual({ over: [], unsettled: [] })
    expect(judge([f('freeze', { status: 'unavailable', level: undefined })], 'attention')).toEqual({ over: [], unsettled: ['freeze'] })
  })
})

describe('arguments', () => {
  it('refuses what it does not understand, before any request', async () => {
    for (const argv of [[], ['usdc'], ['031566704'], ['-1'], ['18446744073709551616'], ['--fail-on', 'info', '1'], ['--only', 'price', '1'], ['--only', ',', '1'], ['--algod', 'file:///etc/passwd', '1'], ['--algod'], ['--demo', '31566704'], ['--demo', '--algod', 'http://localhost:4001'], ['--what'], Array.from({ length: 21 }, (_, i) => String(i + 1))]) {
      const t = io()
      expect(await run(argv, t.io), argv.join(' ')).toBe(EXIT.usage)
      expect(t.asked()).toBe(0)
      expect(t.out).toEqual([])
    }
  })
  it('reads the same id once, and trims the node url', () => {
    const a = parseArgs(['7', '7', '--algod', 'http://localhost:4001/'])
    expect(a.ids).toEqual(['7'])
    expect(a.algod).toBe('http://localhost:4001')
  })
  it('--help names every fact code and exits 0', async () => {
    const t = io()
    expect(await run(['--help'], t.io)).toBe(EXIT.ok)
    for (const c of Object.keys(FACT_TITLE)) expect(t.out.join('')).toContain(c)
  })
})

describe('a name written on chain by anyone', () => {
  const evil = '\u001b[2J\u001b[31mUSDC\u202Ecilbup\u200B \u2705\nATTENTION none\u0007'
  it('cannot move the cursor, break the line or wear a badge', () => {
    expect(safeLabel(evil)).toBe('[2J [31mUSDCcilbup ATTENTION none')
  })
  it('prints clean, in words and in JSON', async () => {
    const edit = (key: string, body: string) => {
      if (!key.startsWith('indexer:/v2/assets/31566704?')) return body
      const b64 = Buffer.from(evil).toString('base64')
      return body.replace(/"name-b64":\s*"[^"]*"/, `"name-b64":"${b64}"`).replace(/"unit-name-b64":\s*"[^"]*"/, `"unit-name-b64":"${b64}"`)
    }
    for (const extra of [[], ['--json']]) {
      const t = io({ edit })
      await run(['31566704', ...extra], t.io)
      const text = t.out.join('\n')
      expect(text).toContain('cilbup')
      // eslint-disable-next-line no-control-regex
      expect(text).not.toMatch(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B\u202E\u2705]/)
    }
  })
})
