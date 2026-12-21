/**
 * Builds lib/vestige-vaults.json: every Vestige vault read once on mainnet (who can claim it, what is
 * left in it, when it next releases), with the name of the asset it holds. Vestige closes on
 * 31 December 2026 and no vault can be created after that; the page /vestige/vaults shows this file
 * and says at which round it was read.
 *
 *     npx tsx apps/web/scripts/vestige-vaults.ts
 *
 * Reads only (about 1,345 applications and their assets, on Nodely's free endpoints). The vault list is
 * the scanner's archive (packages/asa-risk/registry/vestige-vaults.json); the decoder is the scanner's.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { decodeVestigeVault } from '../../../packages/asa-risk/src/lockers.js'
import { createRestReader } from '../../../packages/asa-risk/src/readers/rest.js'

const ARCHIVE = new URL('../../../packages/asa-risk/registry/vestige-vaults.json', import.meta.url)
const OUT = new URL('../lib/vestige-vaults.json', import.meta.url)
const ALGOD = 'https://mainnet-api.4160.nodely.dev'
const INDEXER = 'https://mainnet-idx.4160.nodely.dev'

const reader = createRestReader({ algod: ALGOD, indexer: INDEXER, maxCalls: 10_000, maxMs: 30 * 60_000 })
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const KIND = { single: 0, interval: 1, halving: 2 } as const

const ids = (JSON.parse(readFileSync(ARCHIVE, 'utf8')) as { vaults: [string, string][] }).vaults.map((r) => [r[0], r[1]] as const)

type Row = [appId: string, assetId: string, owner: string | null, kind: number, burn: number, initial: string, released: string, nextRelease: string | null, timePerStep: string]
const rows: (Row | null)[] = new Array(ids.length).fill(null)
// the round is read before any vault, so the page's "from round N on" is a safe lower bound
const res = await fetch(`${ALGOD}/v2/status`)
// an error page (502 HTML) stops here with its status, not later as a JSON parse failure
if (!res.ok) throw new Error(`algod /v2/status answered ${res.status}`)
const status = (await res.json()) as { 'last-round': unknown }
// the node's answer goes into a JSON file the site imports: only a whole round number gets through
const round = status['last-round']
if (typeof round !== 'number' || !Number.isSafeInteger(round) || round <= 0) throw new Error(`bad round from algod: ${String(round).slice(0, 40)}`)
let next = 0
let bad = 0
async function vaults() {
  while (next < ids.length) {
    const i = next++
    const [appId, assetId] = ids[i]!
    let app = null
    for (let t = 0; t < 5 && app === null; t++) app = await reader.getApplication(BigInt(appId)).catch(() => null)
    const v = app ? decodeVestigeVault(sha(app.approvalProgram), app.globalState) : null
    if (!v || v.assetId.toString() !== assetId) {
      bad++
      continue
    }
    rows[i] = [appId, assetId, v.owner, KIND[v.kind], v.burn ? 1 : 0, v.initial.toString(), v.released.toString(), v.unlockAt === null ? null : v.unlockAt.toString(), v.timePerStep.toString()]
  }
}
await Promise.all(Array.from({ length: 6 }, vaults))

// the assets they hold: name, unit, decimals (a deleted asset keeps its id only)
const assetIds = [...new Set(rows.filter((r): r is Row => r !== null).map((r) => r[1]))]
const assets: Record<string, [name: string, unit: string, decimals: number] | null> = {}
let a = 0
async function names() {
  while (a < assetIds.length) {
    const id = assetIds[a++]!
    let r = null
    for (let t = 0; t < 5 && r === null; t++) r = await reader.getAsset(BigInt(id)).catch(() => null)
    assets[id] = r && !r.deleted ? [r.params.name ?? '', r.params.unitName ?? '', r.params.decimals] : null
  }
}
await Promise.all(Array.from({ length: 6 }, names))

const kept = rows.filter((r): r is Row => r !== null)
const lines = kept.map((r) => '  ' + JSON.stringify(r)).join(',\n')
const assetLines = Object.entries(assets)
  .sort(([x], [y]) => (BigInt(x) < BigInt(y) ? -1 : 1))
  .map(([id, v]) => `  ${JSON.stringify(id)}: ${JSON.stringify(v)}`)
  .join(',\n')
writeFileSync(
  OUT,
  `{"round": ${round},\n "readAt": ${JSON.stringify(new Date().toISOString())},\n "columns": ["appId", "assetId", "owner", "kind", "burn", "initial", "released", "nextRelease", "timePerStep"],\n "kinds": ["single", "interval", "halving"],\n "vaults": [\n${lines}\n ],\n "assets": {\n${assetLines}\n }\n}\n`,
)
console.log(kept.length, 'vaults,', bad, 'not decoded,', assetIds.length, 'assets')
