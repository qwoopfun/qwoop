/**
 * Calibration run (plan §7): scans many mainnet assets slowly and writes how often each fact lands at
 * each level, with the values near each threshold, so the thresholds can be judged before /scan goes
 * public. Run it after Nodely Boost, off peak hours.
 *
 *     npx tsx scripts/calibrate.ts --ids ids.txt            # one asset id per line (# comments allowed)
 *     npx tsx scripts/calibrate.ts --sample 300             # assets of the registry's Pact pools, spread
 *     npx tsx scripts/calibrate.ts --ids ids.txt --rps 2    # requests a second (default 2.5)
 *     npx tsx scripts/calibrate.ts --summary                # only rebuild the summary from what was read
 *
 * Writes to calibration/<UTC date>/ (outside git): results.jsonl (one line per asset, appended, so a
 * stopped run resumes where it stopped) and summary.md. ALGOD_SERVER / INDEXER_SERVER / ALGOD_TOKEN
 * from the environment when set, Nodely's free endpoints otherwise. Reads only; it sends nothing.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRestReader } from '../src/readers/rest.js'
import type { Fact, RiskReport } from '../src/report.js'
import { scan } from '../src/scan.js'
import { THRESHOLDS } from '../src/thresholds.js'

const args = process.argv.slice(2)
const opt = (name: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const ALGOD = (process.env.ALGOD_SERVER ?? 'https://mainnet-api.4160.nodely.dev').replace(/\/+$/, '')
const INDEXER = (process.env.INDEXER_SERVER ?? 'https://mainnet-idx.4160.nodely.dev').replace(/\/+$/, '')
const TOKEN = process.env.ALGOD_TOKEN
const RPS = Number(opt('--rps') ?? '2.5')
if (!(RPS > 0 && RPS <= 10)) throw new Error('--rps: between 0 and 10')

const day = new Date().toISOString().slice(0, 10)
const dir = new URL(`../calibration/${opt('--dir') ?? day}/`, import.meta.url)
mkdirSync(dir, { recursive: true })
const resultsFile = new URL('results.jsonl', dir)

interface Row {
  assetId: string
  ms: number
  calls: number
  error?: string
  report?: RiskReport | null
}

/** Asset ids to scan: from a file, or spread over the registry's Pact pools (every n-th distinct asset). */
function ids(): string[] {
  const file = opt('--ids')
  if (file) return readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter((l) => /^\d+$/.test(l))
  const n = Number(opt('--sample') ?? '0')
  if (!(n > 0)) throw new Error('give --ids <file> or --sample <n>')
  const pact = JSON.parse(readFileSync(new URL('../registry/pact-pools.json', import.meta.url), 'utf8')) as { columns: string[]; pools: unknown[][] }
  const a = pact.columns.indexOf('asset1Id')
  const b = pact.columns.indexOf('asset2Id')
  if (a < 0 || b < 0) throw new Error(`pact-pools.json columns: ${pact.columns.join(', ')}`)
  const all = [...new Set(pact.pools.flatMap((p) => [String(p[a]), String(p[b])]).filter((x) => x !== '0'))].sort((x, y) => Number(BigInt(x) - BigInt(y)))
  const step = Math.max(1, Math.floor(all.length / n))
  return all.filter((_, i) => i % step === 0).slice(0, n)
}

/** A fetch that keeps to RPS requests a second across the whole run. */
function throttled(): typeof fetch {
  let next = 0
  return async (input, init) => {
    const now = Date.now()
    const at = Math.max(now, next)
    next = at + 1000 / RPS
    if (at > now) await new Promise((ok) => setTimeout(ok, at - now))
    return fetch(input, init)
  }
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))

async function run(list: string[]) {
  const done = new Set(existsSync(resultsFile) ? readFileSync(resultsFile, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Row).assetId) : [])
  const todo = list.filter((x) => !done.has(x))
  console.log(`${list.length} assets, ${done.size} already read, ${todo.length} to read at ${RPS} req/s`)
  const f = throttled()
  for (const [i, id] of todo.entries()) {
    let calls = 0
    // the production budget in calls (25); time is not the limit here, the throttle is
    const reader = createRestReader({ algod: ALGOD, indexer: INDEXER, ...(TOKEN ? { token: TOKEN } : {}), maxCalls: 25, maxMs: 120_000, fetch: f, onCall: () => calls++ })
    const t = Date.now()
    let row: Row
    try {
      row = { assetId: id, ms: Date.now() - t, calls, report: await scan(reader, id) }
      row.ms = Date.now() - t
      row.calls = calls
    } catch (e) {
      row = { assetId: id, ms: Date.now() - t, calls, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) }
    }
    appendFileSync(resultsFile, json(row) + '\n')
    if ((i + 1) % 10 === 0 || i === todo.length - 1) console.log(`${i + 1}/${todo.length}`)
  }
}

function summary() {
  const rows = readFileSync(resultsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Row)
  const reports = rows.filter((r): r is Row & { report: RiskReport } => !!r.report)
  const out: string[] = []
  out.push(`# Calibration ${day}`, '', `Methodology ${reports[0]?.report.methodologyVersion ?? '?'}. ${rows.length} assets read: ${reports.length} reports, ${rows.filter((r) => r.report === null).length} missing, ${rows.filter((r) => r.error).length} errors.`, '')
  const kinds = new Map<string, number>()
  for (const r of reports) kinds.set(r.report.assetKind, (kinds.get(r.report.assetKind) ?? 0) + 1)
  out.push(`Kinds: ${[...kinds].map(([k, n]) => `${k} ${n}`).join(', ')}.`, '')
  const calls = reports.map((r) => r.calls).sort((a, b) => a - b)
  out.push(`Node calls per scan: median ${calls[Math.floor(calls.length / 2)] ?? 0}, max ${calls.at(-1) ?? 0} (budget 25).`, '')

  out.push('## Levels per fact', '', '| Fact | info | notice | attention | n/a | unavailable | degraded |', '|---|---|---|---|---|---|---|')
  const codes = [...new Set(reports.flatMap((r) => r.report.facts.map((f) => f.code)))]
  for (const c of codes) {
    const fs = reports.map((r) => r.report.facts.find((f) => f.code === c)).filter((f): f is Fact => !!f)
    const n = (p: (f: Fact) => boolean) => fs.filter(p).length
    out.push(`| ${c} | ${n((f) => f.level === 'info')} | ${n((f) => f.level === 'notice')} | ${n((f) => f.level === 'attention')} | ${n((f) => f.status === 'not_applicable')} | ${n((f) => f.status === 'unavailable')} | ${n((f) => f.degraded)} |`)
  }

  // values near each threshold: what a small change of the threshold would move
  const near = (title: string, code: string, pick: (v: Record<string, unknown>) => number | null, cuts: number[], unit: string) => {
    const vals = reports.map((r) => r.report.facts.find((f) => f.code === code)).filter((f) => f?.status === 'ok').map((f) => pick(f!.value as Record<string, unknown>)).filter((x): x is number => x !== null && Number.isFinite(x)).sort((a, b) => a - b)
    out.push('', `## ${title}`, '', `${vals.length} values. Thresholds: ${cuts.map((c) => `${c} ${unit}`).join(', ')}.`, '')
    for (const c of cuts) {
      const band = (lo: number, hi: number) => vals.filter((v) => v >= lo && v < hi).length
      out.push(`- around ${c}: ${band(c * 0.8, c)} just under (80–100%), ${band(c, c * 1.25)} just over (100–125%)`)
    }
    const q = (p: number) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))] ?? 0
    out.push(`- quartiles: ${q(0.25)}, ${q(0.5)}, ${q(0.75)}; 90th ${q(0.9)}`)
  }
  near('Top 10 share', 'top10', (v) => (typeof v.bps === 'number' ? v.bps : null), [THRESHOLDS.top10NoticeBps, THRESHOLDS.top10AttentionBps], 'bps')
  near('Creator share', 'creatorShare', (v) => (typeof v.bps === 'number' ? v.bps : null), [THRESHOLDS.creatorNoticeBps, THRESHOLDS.creatorAttentionBps], 'bps')
  near('Reserve share', 'reserve', (v) => (typeof v.bps === 'number' ? v.bps : null), [THRESHOLDS.reserveNoticeBps], 'bps')
  near('Liquidity (main pool TVL)', 'liquidity', (v) => (typeof v.tvlMicroAlgo === 'string' ? Number(BigInt(v.tvlMicroAlgo) / 1_000_000n) : null), [Number(THRESHOLDS.liquidityAttentionMicroAlgo / 1_000_000n), Number(THRESHOLDS.liquidityNoticeMicroAlgo / 1_000_000n)], 'ALGO')

  // the projects to notify 48 h before /scan goes public (Neon, 20 Dec)
  out.push('', '## Assets with a fact at attention', '', '| Asset | Facts |', '|---|---|')
  for (const r of reports) {
    const att = r.report.facts.filter((f) => f.level === 'attention').map((f) => f.code)
    if (att.length > 0) out.push(`| ${r.assetId} | ${att.join(', ')} |`)
  }
  const errors = rows.filter((r) => r.error)
  if (errors.length > 0) out.push('', '## Errors', '', ...errors.map((r) => `- ${r.assetId}: ${r.error}`))
  writeFileSync(new URL('summary.md', dir), out.join('\n') + '\n')
  console.log(`summary: ${fileURLToPath(new URL('summary.md', dir))}`)
}

if (!args.includes('--summary')) await run(ids())
summary()
