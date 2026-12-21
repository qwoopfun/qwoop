/**
 * Records every mainnet read a scan makes, for a replayed test that needs no network.
 *
 *     npx tsx scripts/record-scans.ts            # read mainnet again
 *     npx tsx scripts/record-scans.ts --reports  # same reads, reports from the current code
 *     npx tsx scripts/record-scans.ts 2494786278 # read only these from mainnet, keep the rest
 *     npx tsx scripts/record-scans.ts --fill     # keep what was recorded, read from mainnet only
 *                                                # the URLs new code asks for (those are of today)
 *
 * Writes test/fixtures/scans.json: per asset, the scan's clock, each URL's body (null for a 404)
 * and the report the scan produced from them.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createRestReader } from '../src/readers/rest.js'
import { scan } from '../src/scan.js'

const ALGOD = 'https://mainnet-api.4160.nodely.dev'
const INDEXER = 'https://mainnet-idx.4160.nodely.dev'
const SCAN_FIXTURES: Record<string, string> = {
  '3802719869': '$QWOOP: factory token, burned share, LP in Qwoop Locker',
  '31566704': 'USDC: every role set, rekeyed multisigs',
  '3802723409': 'a Tinyman v2 LP token',
  '1138500612': 'a fungible token with four pools and LP in lockers',
  '3772584861': 'an ARC-69 1/1 with no manager (metadata fixed)',
  '2570554764': 'an ARC-19 1/1 with every role on the creator',
  '687245374': 'a destroyed asset',
  '3810642789': 'a Qwoop token still on its curve (standalone: liquidity, top 10 and creator share unavailable)',
  '25077': 'USD Coin with unit USDC: a name collision, all supply in the reserve',
  '620996279': 'a Pact LP scanned directly',
  '1237529510': 'LP spread over 17 Vestige vaults (4 read live, the rest from the archive)',
  '2494786278': 'manager held by a launchpad application its admin can update, with freeze and clawback gone',
  '2537013734': 'tALGO: 47% in its own staking application, immutable and unverified (top 10 at notice, not info)',
  '756578163': 'MOIST: main pool on Tinyman v1.1 (retired), its LP in TinyLock',
  '756579044': 'a Tinyman v1.1 LP token scanned directly',
  '2903728831': 'an NFT edition: 55 units of an ARC-3 badge',
  '3615624429': 'USD Coin with unit USDС, its last letter Cyrillic: a homoglyph of USDC',
  '3615624753': 'Algorand with unit АLGO, its first letter Cyrillic: a homoglyph of ALGO',
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))
type Recorded = { now: string; responses: Record<string, string | null>; report: unknown }
const FILE = new URL('../test/fixtures/scans.json', import.meta.url)
const out: Record<string, Recorded> = {}

if (process.argv.includes('--fill')) {
  const old = JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, Recorded>
  for (const [id, rec] of Object.entries(old)) {
    const added: string[] = []
    const filling: typeof fetch = async (input, init) => {
      const url = String(input)
      const key = url.replace(ALGOD, 'algod:').replace(INDEXER, 'indexer:')
      if (!(key in rec.responses)) {
        const res = await fetch(url, init)
        if (res.status !== 404 && !res.ok) throw new Error(`${url}: HTTP ${res.status}`)
        rec.responses[key] = res.status === 404 ? null : await res.text()
        added.push(key)
      }
      const body = rec.responses[key]!
      return body === null ? new Response('{}', { status: 404 }) : new Response(body, { status: 200 })
    }
    const reader = createRestReader({ algod: ALGOD, indexer: INDEXER, maxCalls: 25, maxMs: 30_000, fetch: filling })
    out[id] = { ...rec, report: JSON.parse(json(await scan(reader, id, { now: new Date(rec.now) }))) }
    console.log(id, reader.calls(), 'calls', added.length ? `read now: ${added.join(', ')}` : '')
    // a 404 read today says the same as one read then; a body read today is of another round than the rest
    const found = added.filter((k) => rec.responses[k] !== null)
    if (found.length) console.warn(`  WARNING ${id}: ${found.length} read(s) found something today and mix two rounds in one fixture; record ${id} again in full: npx tsx scripts/record-scans.ts ${id}`)
  }
  writeFileSync(FILE, JSON.stringify(out) + '\n')
  process.exit(0)
}

if (process.argv.includes('--reports')) {
  const old = JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, Recorded>
  const missing: string[] = []
  for (const [id, rec] of Object.entries(old)) {
    const replay: typeof fetch = async (input) => {
      const key = String(input).replace(ALGOD, 'algod:').replace(INDEXER, 'indexer:')
      // the reader turns a failed fetch into a degraded fact, so a miss is collected, not thrown
      if (!(key in rec.responses)) {
        missing.push(`${id}: ${key}`)
        return new Response('{}', { status: 503 })
      }
      const body = rec.responses[key]!
      return body === null ? new Response('{}', { status: 404 }) : new Response(body, { status: 200 })
    }
    const reader = createRestReader({ algod: ALGOD, indexer: INDEXER, maxCalls: 25, maxMs: 30_000, fetch: replay })
    out[id] = { ...rec, report: JSON.parse(json(await scan(reader, id, { now: new Date(rec.now) }))) }
  }
  if (missing.length) {
    console.error(`not recorded (run without --reports):\n${missing.join('\n')}`)
    process.exit(1)
  }
  writeFileSync(FILE, JSON.stringify(out) + '\n')
  process.exit(0)
}

// asset ids on the command line: only those are read again, the others keep what was recorded
const only = process.argv.slice(2).filter((a) => /^\d+$/.test(a))
if (only.length) Object.assign(out, JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, Recorded>)
for (const id of Object.keys(SCAN_FIXTURES)) {
  if (only.length && !only.includes(id)) continue
  const responses: Record<string, string | null> = {}
  const recording: typeof fetch = async (input, init) => {
    const url = String(input)
    const res = await fetch(url, init)
    let body = res.status === 404 ? null : await res.text()
    // a creator's acfg history only counts creations and destructions: its notes are dead weight
    if (body && /\/v2\/accounts\/[A-Z2-7]+\/transactions\?tx-type=acfg/.test(url)) body = body.replace(/"note":"[^"]*",?/g, '').replace(/"signature":\{"sig":"[^"]*"\},?/g, '')
    if (res.status !== 404 && !res.ok) throw new Error(`${url}: HTTP ${res.status}`)
    responses[url.replace(ALGOD, 'algod:').replace(INDEXER, 'indexer:')] = body
    return new Response(body, { status: res.status })
  }
  const now = new Date()
  const reader = createRestReader({ algod: ALGOD, indexer: INDEXER, maxCalls: 25, maxMs: 30_000, fetch: recording })
  const report = await scan(reader, id, { now })
  out[id] = { now: now.toISOString(), responses, report: JSON.parse(json(report)) }
  console.log(id, reader.calls(), 'calls')
}
writeFileSync(FILE, JSON.stringify(out) + '\n')
