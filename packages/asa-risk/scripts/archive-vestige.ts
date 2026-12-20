/**
 * Adds each Vestige vault's decoded state to registry/vestige-vaults.json, read once on mainnet:
 * whether it is a burn, its next release and its claimer (owner). A scan reads the biggest vaults of an LP live and falls
 * back on this for the rest, conservatively (a later claim only moves the next release later).
 *
 *     npx tsx scripts/archive-vestige.ts
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { decodeVestigeVault } from '../src/lockers.js'
import { createRestReader } from '../src/readers/rest.js'

const FILE = new URL('../registry/vestige-vaults.json', import.meta.url)
const reg = JSON.parse(readFileSync(FILE, 'utf8')) as { note: string; columns: string[]; vaults: (string | number | null)[][] }
const reader = createRestReader({ algod: 'https://mainnet-api.4160.nodely.dev', indexer: 'https://mainnet-idx.4160.nodely.dev', maxCalls: 10_000, maxMs: 30 * 60_000 })
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

const rows = reg.vaults.map((r) => [String(r[0]), String(r[1])] as [string, string])
const out: (string | number | null)[][] = new Array(rows.length)
let next = 0
let bad = 0
const clears = new Map<string, number>()
async function worker() {
  while (next < rows.length) {
    const i = next++
    const [appId, assetId] = rows[i]!
    let app = null
    for (let t = 0; t < 5 && app === null; t++) app = await reader.getApplication(BigInt(appId)).catch(() => null)
    const v = app ? decodeVestigeVault(sha(app.approvalProgram), app.globalState) : null
    if (!v || v.assetId.toString() !== assetId) bad++
    if (app) clears.set(sha(app.clearStateProgram), (clears.get(sha(app.clearStateProgram)) ?? 0) + 1)
    // [appId, assetId, burn 0/1, next release (unix s) or null, kind, owner]; null fields when unreadable
    out[i] = [appId, assetId, v ? (v.burn ? 1 : 0) : null, v && v.unlockAt !== null ? v.unlockAt.toString() : null, v ? v.kind : null, v ? v.owner : null]
  }
}
await Promise.all(Array.from({ length: 6 }, worker))
const health = (await fetch('https://mainnet-idx.4160.nodely.dev/health').then((r) => r.json())) as { round: number }
const lines = out.map((r) => '  ' + JSON.stringify(r)).join(',\n')
const note = reg.note.replace(/ Decoded state.*$/, '') + ` Decoded state (burn, next release, kind, owner) read on mainnet at round ${health.round}: a scan uses it only for vaults it does not read live, and a claim since then only moves the next release later.`
writeFileSync(FILE, `{"version": 1,\n "note": ${JSON.stringify(note)},\n "columns": ["appId", "assetId", "burn", "nextRelease", "kind", "owner"],\n "vaults": [\n${lines}\n ]\n}\n`)
console.log(rows.length, 'vaults,', bad, 'not decoded; clear-state programs:', Object.fromEntries(clears))
