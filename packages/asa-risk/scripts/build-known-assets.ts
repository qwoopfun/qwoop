/**
 * Builds registry/known-assets.json from every Tinyman v2 pool on mainnet: one canonical asset per
 * normalised name or unit name (the one with the deepest pool), for assets whose deepest pool holds
 * at least MIN_TVL_ALGO. ALGO is always in.
 *
 *     npx tsx scripts/build-known-assets.ts
 *
 * The TVL is a snapshot at the round written in the file, not a 30-day median (no free source for
 * one once Vestige closes); the threshold is high enough that a day's swing does not move the list.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { normalizeName } from '../src/facts/level1.js'

const IDX = 'https://mainnet-idx.4160.nodely.dev'
const VALIDATOR = 1002541853
const USDC = 31566704
const MIN_TVL_ALGO = Number(process.env.MIN_TVL_ALGO ?? 50_000)
const FILE = new URL('../registry/known-assets.json', import.meta.url)

type J = Record<string, any>
const get = async (path: string): Promise<J> => {
  for (let t = 0; ; t++) {
    const r = await fetch(IDX + path)
    if (r.ok) return (await r.json()) as J
    if (t >= 4) throw new Error(`${path}: HTTP ${r.status}`)
    await new Promise((s) => setTimeout(s, 1000 * (t + 1)))
  }
}

// every pool: the accounts opted into the validator, with their local state
const pools: { a1: number; a2: number; r1: bigint; r2: bigint }[] = []
let next = ''
let round = 0
do {
  const page = await get(`/v2/accounts?application-id=${VALIDATOR}&limit=1000&exclude=assets,created-assets,created-apps${next ? `&next=${next}` : ''}`)
  round = page['current-round']
  for (const acct of page.accounts as J[]) {
    const ls = (acct['apps-local-state'] ?? []).find((x: J) => x.id === VALIDATOR)
    const kv = new Map<string, number>((ls?.['key-value'] ?? []).map((k: J) => [Buffer.from(k.key, 'base64').toString('latin1'), k.value.uint ?? 0]))
    if (!kv.has('asset_1_id')) continue
    pools.push({ a1: kv.get('asset_1_id')!, a2: kv.get('asset_2_id') ?? 0, r1: BigInt(kv.get('asset_1_reserves') ?? 0), r2: BigInt(kv.get('asset_2_reserves') ?? 0) })
  }
  next = page['next-token'] ?? ''
  process.stdout.write(`\r${pools.length} pools`)
  if ((page.accounts as J[]).length < 1000) next = ''
} while (next)
console.log()

// ALGO per USDC unit, from the deepest USDC/ALGO pool
const usdcAlgo = pools.filter((x) => x.a1 === USDC && x.a2 === 0).sort((a, b) => (b.r2 > a.r2 ? 1 : -1))[0]!
const algoPerUsdc = Number(usdcAlgo.r2) / Number(usdcAlgo.r1)
const tvl = new Map<number, number>()
const bump = (asset: number, algo: number) => tvl.set(asset, Math.max(tvl.get(asset) ?? 0, algo))
for (const x of pools) {
  // Tinyman v2 orders the pair (max, min): ALGO and USDC are always asset 2 against a newer asset
  const quoteAlgo = x.a2 === 0 ? Number(x.r2) / 1e6 : x.a2 === USDC ? (Number(x.r2) * algoPerUsdc) / 1e6 : null
  if (quoteAlgo === null) continue
  bump(x.a1, 2 * quoteAlgo)
  if (x.a2 === USDC) bump(USDC, 2 * quoteAlgo)
}
const deep = [...tvl].filter(([, v]) => v >= MIN_TVL_ALGO).sort((a, b) => b[1] - a[1])
console.log(deep.length, `assets with a pool of ${MIN_TVL_ALGO} ALGO or more`)

const known: { assetId: string; name: string; unitName: string }[] = [{ assetId: '0', name: 'Algorand', unitName: 'ALGO' }]
const taken = new Set([normalizeName('Algorand'), normalizeName('ALGO')])
for (const [id] of deep) {
  const a = (await get(`/v2/assets/${id}`)).asset
  const p = a.params
  if (p.creator === 'XSKED5VKZZCSYNDWXZJI65JM2HP7HZFJWCOBIMOONKHTK5UVKENBNVDEYM' || a.deleted) continue
  const name = p.name ?? ''
  const unitName = p['unit-name'] ?? ''
  const keys = [normalizeName(name), normalizeName(unitName)].filter((k) => k.length >= 2)
  // the deepest asset keeps a name; a shallower one with the same name is what the fact warns about
  if (keys.length === 0 || keys.some((k) => taken.has(k))) continue
  for (const k of keys) taken.add(k)
  known.push({ assetId: String(id), name, unitName })
}
const old = JSON.parse(readFileSync(FILE, 'utf8')) as J
const note = `One canonical asset per normalised name or unit name: the deepest, among non-LP assets whose deepest Tinyman v2 pool held at least ${MIN_TVL_ALGO.toLocaleString('en')} ALGO at round ${round} (a snapshot, not a 30-day median). Built by scripts/build-known-assets.ts; changes by PR. ALGO is always in.`
writeFileSync(FILE, `{\n  "version": ${old.version},\n  "note": ${JSON.stringify(note)},\n  "assets": [\n${known.map((k) => '    ' + JSON.stringify(k)).join(',\n')}\n  ]\n}\n`)
console.log(known.length, 'known assets written')
