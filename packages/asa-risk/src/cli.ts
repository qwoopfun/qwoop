/**
 * The command: `asa-risk <asset id>...`. Prints the report in words, or as JSON, and can act as a gate
 * for a script or a bot (--fail-on). It only reads: no key, no wallet, no transaction. `run` touches
 * nothing but what it is given, so the tests drive it whole; bin.ts hands it the real process.
 */
import { readFileSync } from 'node:fs'
import { createRestReader } from './readers/rest.js'
import { scan } from './scan.js'
import { parseAssetId } from './asset-id.js'
import type { ChainReader } from './chain-reader.js'
import type { Fact, FactCode, FactLevel, RiskReport } from './report.js'
import { FACT_TITLE, KIND_LABEL, factLine, orderedFacts, safeLabel } from './text.js'

export const DEFAULT_ALGOD = 'https://mainnet-api.4160.nodely.dev'
export const DEFAULT_INDEXER = 'https://mainnet-idx.4160.nodely.dev'
/** Enough for any asset on a home connection; the library's 3 s suits a server next to its node. */
const MAX_MS = 20_000
const MAX_CALLS = 25
const MAX_ASSETS = 20

/** Exit codes: a script must be able to tell "a fact crossed the line" from "we could not tell". */
export const EXIT = { ok: 0, failed: 1, usage: 2, undecided: 3 } as const

export interface CliIo {
  out: (s: string) => void
  err: (s: string) => void
  env: Record<string, string | undefined>
  color: boolean
  columns: number
  fetch?: typeof fetch
}

const HELP = `asa-risk: who controls an Algorand token, how it is held, and how much of its pool is locked.
Reads the chain and prints facts. No score, no verdict, no key needed.

Usage
  asa-risk <asset id>...          one report per asset (at most ${MAX_ASSETS})
  asa-risk --demo                 two reports recorded from mainnet, no network

Options
  --json                          one JSON report per line
  --fail-on <notice|attention>    exit 1 when a fact is at this level or above
  --only <code,code>              look only at these facts (with --fail-on: judge only these)
  --algod <url>, --indexer <url>  your own node (default: Nodely's public one)
  -h, --help

  ASA_RISK_NODE_TOKEN             sent to the node as X-Algo-API-Token when set

Fact codes
  ${Object.keys(FACT_TITLE).slice(0, 7).join(', ')},
  ${Object.keys(FACT_TITLE).slice(7).join(', ')}

Exit codes
  0  read, and nothing crossed --fail-on
  1  a fact crossed --fail-on
  2  wrong arguments
  3  not known: the asset or a fact could not be read in full, so do not treat it as a pass

In a bot, before a buy
  asa-risk 31566704 --only clawback,freeze --fail-on attention && ./buy.sh
`

class Usage extends Error {}

interface Args {
  ids: string[]
  demo: boolean
  json: boolean
  help: boolean
  failOn: Exclude<FactLevel, 'info'> | null
  only: Set<FactCode> | null
  algod: string
  indexer: string
}

function nodeUrl(flag: string, s: string): string {
  let u: URL
  try {
    u = new URL(s)
  } catch {
    throw new Usage(`${flag} needs a URL`)
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Usage(`${flag} needs an http or https URL`)
  return s.replace(/\/+$/, '')
}

export function parseArgs(argv: readonly string[]): Args {
  const a: Args = { ids: [], demo: false, json: false, help: false, failOn: null, only: null, algod: DEFAULT_ALGOD, indexer: DEFAULT_INDEXER }
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i]!.startsWith('--') && argv[i]!.includes('=') ? [argv[i]!.slice(0, argv[i]!.indexOf('=')), argv[i]!.slice(argv[i]!.indexOf('=') + 1)] : [argv[i]!, undefined]
    const value = () => {
      const v = inline ?? argv[++i]
      if (v === undefined || v === '') throw new Usage(`${flag} needs a value`)
      return v
    }
    switch (flag) {
      case '-h':
      case '--help':
        a.help = true
        break
      case '--demo':
        a.demo = true
        break
      case '--json':
        a.json = true
        break
      case '--fail-on': {
        const v = value()
        if (v !== 'notice' && v !== 'attention') throw new Usage('--fail-on takes notice or attention')
        a.failOn = v
        break
      }
      case '--only': {
        const codes = value().split(',').map((c) => c.trim()).filter(Boolean)
        const unknown = codes.filter((c) => !Object.hasOwn(FACT_TITLE, c))
        if (unknown.length || !codes.length) throw new Usage(`--only: unknown fact ${unknown.join(', ') || '(none given)'}. Codes: ${Object.keys(FACT_TITLE).join(', ')}`)
        a.only = new Set(codes as FactCode[])
        break
      }
      case '--algod':
        a.algod = nodeUrl(flag, value())
        break
      case '--indexer':
        a.indexer = nodeUrl(flag, value())
        break
      default:
        if (flag.startsWith('-')) throw new Usage(`unknown option ${flag}`)
        if (parseAssetId(flag) === null) throw new Usage(`"${flag}" is not an asset id (a plain number, like 31566704)`)
        if (!a.ids.includes(flag)) a.ids.push(flag)
    }
  }
  if (a.help) return a
  if (a.demo && (a.ids.length || a.algod !== DEFAULT_ALGOD || a.indexer !== DEFAULT_INDEXER)) throw new Usage('--demo takes no asset id and no node: it reads two recorded reports')
  if (!a.demo && !a.ids.length) throw new Usage('give an asset id, or --demo to see two recorded reports')
  if (a.ids.length > MAX_ASSETS) throw new Usage(`at most ${MAX_ASSETS} assets at a time`)
  return a
}

interface Recorded {
  now: string
  /** `algod:` or `indexer:` and the path; null for a 404. */
  responses: Record<string, string | null>
}

/** The demo answers the reader's requests with what the node said on the day: the scan itself is the real one. */
function demo(): Map<string, Recorded> {
  return new Map(Object.entries(JSON.parse(readFileSync(new URL('../demo/recorded.json', import.meta.url), 'utf8')) as Record<string, Recorded>))
}
const recordedFetch = (rec: Recorded): typeof fetch => async (input) => {
  const key = String(input).replace(`${DEFAULT_ALGOD}/`, 'algod:/').replace(`${DEFAULT_INDEXER}/`, 'indexer:/')
  const body = rec.responses[key]
  if (body === undefined) return new Response(null, { status: 503 })
  return new Response(body ?? '{}', { status: body === null ? 404 : 200 })
}

/** The name of the asset is not a fact of the report: kept from the read the scan makes anyway. */
function keepingLabel(reader: ChainReader, asked: string): { reader: ChainReader; label: () => { name: string; unit: string; decimals: number } } {
  let label = { name: '', unit: '', decimals: 0 }
  return {
    reader: {
      ...reader,
      getAsset: async (id) => {
        const r = await reader.getAsset(id)
        if (r && id === BigInt(asked)) label = { name: safeLabel(r.params.name), unit: safeLabel(r.params.unitName), decimals: r.params.decimals }
        return r
      },
    },
    label: () => label,
  }
}

const RANK: Record<FactLevel, number> = { info: 0, notice: 1, attention: 2 }

/** What --fail-on says about a report: the facts over the line, and the ones that could not settle it. */
export function judge(facts: readonly Fact[], failOn: Exclude<FactLevel, 'info'>): { over: FactCode[]; unsettled: FactCode[] } {
  const over: FactCode[] = []
  const unsettled: FactCode[] = []
  for (const f of facts) {
    if (f.status === 'not_applicable') continue
    if (f.status === 'ok' && f.level !== undefined && RANK[f.level] >= RANK[failOn]) over.push(f.code)
    // read in part, and under the line: the rest could take it over
    else if (f.status === 'unavailable' || f.degraded) unsettled.push(f.code)
  }
  return { over, unsettled }
}

const wrap = (text: string, width: number, indent: string): string => {
  const lines: string[] = []
  let line = ''
  for (const w of text.split(' ')) {
    if (line && line.length + 1 + w.length > width) {
      lines.push(line)
      line = w
    } else line = line ? `${line} ${w}` : w
  }
  lines.push(line)
  return lines.join(`\n${indent}`)
}

function print(io: CliIo, r: RiskReport, facts: readonly Fact[], asset: { name: string; unit: string; decimals: number }, recorded: boolean): void {
  const paint = (code: string, s: string) => (io.color ? `\u001b[${code}m${s}\u001b[0m` : s)
  const title = `${asset.name || `Asset ${r.assetId}`}${asset.unit && asset.unit !== asset.name ? ` (${asset.unit})` : ''}`
  io.out(`${paint('1', title)}  ${KIND_LABEL[r.assetKind]}, asset ${r.assetId}${r.assetState === 'destroyed' ? ', destroyed' : ''}`)
  io.out(paint('2', `${recorded ? 'Recorded' : 'Read'} from mainnet at round ${r.evaluatedAtRound}, ${r.evaluatedAt.slice(0, 16).replace('T', ' ')} UTC`))
  io.out('')
  const pad = Math.max(...Object.values(FACT_TITLE).map((t) => t.length)) + 2
  const width = Math.max(40, Math.min(io.columns, 120) - 13 - pad)
  for (const f of orderedFacts(facts)) {
    const [mark, tone] = f.status !== 'ok' ? [f.status === 'unavailable' ? 'NOT READ' : 'n/a', '2'] : f.level === 'attention' ? ['ATTENTION', '1;31'] : f.level === 'notice' ? ['NOTICE', '33'] : ['info', '2']
    const line = `${factLine(f, asset.decimals)}${f.degraded ? ' Read only in part.' : ''}`
    io.out(`  ${paint(tone!, mark!.padEnd(9))}  ${FACT_TITLE[f.code].padEnd(pad)}${wrap(line, width, ' '.repeat(13 + pad))}`)
  }
  io.out('')
  io.out(wrap(r.disclaimer, Math.min(io.columns, 120), ''))
  io.out(paint('2', `Chart, holders and pools: https://qwoop.fun/m/${r.assetId}`))
}

const bigText = (_k: string, v: unknown): unknown => (typeof v === 'bigint' ? v.toString() : v)

export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  let a: Args
  try {
    a = parseArgs(argv)
  } catch (e) {
    if (!(e instanceof Usage)) throw e
    io.err(`${safeLabel(e.message)}\nasa-risk --help shows how it is used.`)
    return EXIT.usage
  }
  if (a.help) {
    io.out(HELP.trimEnd())
    return EXIT.ok
  }
  const recorded = a.demo ? demo() : null
  const ids = recorded ? [...recorded.keys()] : a.ids
  let failed = false
  let undecided = false
  // one at a time: a public node is shared, and each report costs about 20 requests
  for (const [i, id] of ids.entries()) {
    const rec = recorded?.get(id)
    const token = io.env.ASA_RISK_NODE_TOKEN
    const f = rec ? recordedFetch(rec) : io.fetch
    const kept = keepingLabel(createRestReader({ algod: a.algod, indexer: a.indexer, maxCalls: MAX_CALLS, maxMs: MAX_MS, ...(token ? { token } : {}), ...(f ? { fetch: f } : {}) }), id)
    let r: RiskReport | null
    try {
      r = await scan(kept.reader, id, rec ? { now: new Date(rec.now) } : {})
    } catch (e) {
      const why = safeLabel(e instanceof Error ? e.message : String(e))
      io.err(`Asset ${id}: not read (${why}).${/HTTP (403|429)/.test(why) ? ' The public node has a daily limit per address: wait, or pass your own with --algod and --indexer.' : ''}`)
      undecided = true
      continue
    }
    if (r === null) {
      io.err(`Asset ${id}: no such asset on this network.`)
      undecided = true
      continue
    }
    const facts = a.only ? r.facts.filter((x) => a.only!.has(x.code)) : r.facts
    const asset = kept.label()
    if (a.json) io.out(JSON.stringify({ ...r, facts, asset: { name: asset.name || null, unitName: asset.unit || null, decimals: asset.decimals } }, bigText))
    else {
      if (i > 0) io.out('')
      print(io, r, facts, asset, rec !== undefined)
    }
    if (a.failOn) {
      const j = judge(facts, a.failOn)
      if (j.over.length) {
        failed = true
        io.err(`Asset ${id}: ${j.over.join(', ')} at ${a.failOn} or above.`)
      } else if (j.unsettled.length) {
        undecided = true
        io.err(`Asset ${id}: not settled, ${j.unsettled.join(', ')} could not be read in full.`)
      }
    }
  }
  return failed ? EXIT.failed : undecided ? EXIT.undecided : EXIT.ok
}
