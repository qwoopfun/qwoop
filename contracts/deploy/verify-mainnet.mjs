#!/usr/bin/env node
/**
 * Checks every Qwoop app recorded in contracts/deploy/deployments/*.json (network "mainnet") against
 * the chain, with no dependency beyond Node 22:
 *
 *  - code: the approval and clear programs read from mainnet are byte for byte the ones this
 *    repository holds: the committed TEAL compiled by algod (`/v2/teal/compile`), the `byteCode` of
 *    the committed ARC-56 spec, and the sha256 written in the deploy record;
 *  - wiring: the global-state values fixed at create (treasury, share, linked apps, Tinyman, NFD
 *    registry) are the ones in the deploy record; transferable roles (node operator, rewards poster
 *    and guardian) are shown, and a role handed on since the deploy is a warning, not a failure;
 *  - creator: each app was created by the deployer the record names;
 *  - account: no app account is rekeyed (no auth-addr);
 *  - the buyback's token: the asset it buys is the one of the factory launch it names;
 *  - completeness: each of the six live components is checked exactly once.
 * The public node is a convenience: for full trust, point ALGOD_URL at your own node.
 *
 * Usage, from the repository root (Windows, macOS, Linux):
 *   node contracts/deploy/verify-mainnet.mjs
 *   npm run verify:mainnet -w @qwoop/contracts
 * Environment:
 *   ALGOD_URL     mainnet algod to read from (default: Nodely's free mainnet endpoint)
 *   ALGOD_TOKEN   its API token, if it needs one (sent as X-Algo-API-Token)
 *   COMPILE_URL   algod used to compile the TEAL (default: ALGOD_URL; e.g. http://localhost:4001
 *                 for AlgoKit LocalNet, whose token is 64 times "a": set COMPILE_TOKEN)
 *   COMPILE_TOKEN its API token
 * Exit code 0 when everything matches, 1 on any mismatch, on any read that fails, or when COMPILE_URL
 * is set and compiling fails. When the node offers no compile endpoint and COMPILE_URL is not set, the
 * programs are compared with the ARC-56 byteCode only and a warning says so.
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEPLOYMENTS = join(HERE, 'deployments')
const ARTIFACTS = join(HERE, '..', 'smart_contracts', 'artifacts')

const ALGOD_URL = (process.env.ALGOD_URL || 'https://mainnet-api.4160.nodely.dev').replace(/\/+$/, '')
const ALGOD_TOKEN = process.env.ALGOD_TOKEN || ''
const COMPILE_URL = (process.env.COMPILE_URL || ALGOD_URL).replace(/\/+$/, '')
const COMPILE_EXPLICIT = Boolean(process.env.COMPILE_URL)
const COMPILE_TOKEN = COMPILE_EXPLICIT ? process.env.COMPILE_TOKEN || '' : ALGOD_TOKEN
const MAINNET_GENESIS_ID = 'mainnet-v1.0'

/** The components live on mainnet: each must be checked exactly once. */
const EXPECTED = ['factory', 'buyback', 'rewards', 'burnVault', 'locker', 'orders']

/** Record key -> compiled artifact (folder/name), for every component a mainnet record may hold. */
const ARTIFACT_OF = {
  factory: 'qwoop_factory/QwoopFactory',
  buyback: 'qwoop_buyback/QwoopBuyback',
  rewards: 'qwoop_rewards/QwoopRewards',
  burnVault: 'burn_vault/BurnVault',
  locker: 'qwoop_locker/QwoopLocker',
  orders: 'qwoop_orders/QwoopOrders',
}

/** Readable names of the global-state keys this script checks. */
const KEY_NAMES = { p: 'platform', v: 'burnVault', t: 'tinyman', r: 'nfdRegistry', rw: 'rewards', tr: 'treasury', tb: 'treasuryBps', f: 'factory', ts: 'tokenSet', bb: 'buyback', tm: 'tinyman', li: 'launchId', a: 'asset', o: 'nodeOperator', ps: 'poster', gd: 'guardian' }

const addr = (a) => ({ kind: 'address', want: a })
const uint = (n) => ({ kind: 'uint', want: BigInt(n) })

/** Global state fixed at create (or set once and final): must equal the record. */
const WIRING = {
  factory: (r) => ({ p: addr(r.buyback.address), v: uint(r.burnVault.appId), t: uint(r.tinyman), r: uint(r.nfdRegistry), rw: addr(r.rewards.address) }),
  buyback: (r) => ({ tr: addr(r.treasury), tb: uint(r.treasuryBps), v: uint(r.burnVault.appId), t: uint(r.tinyman), f: uint(r.factory.appId), ts: uint(1) }),
  rewards: (r) => ({ bb: addr(r.buyback.address) }),
  orders: (r) => ({ tm: uint(r.tinyman), tr: addr(r.treasury) }),
}

/** Roles each holder may hand on by design: reported, and a change is a warning. */
const ROLES = {
  factory: (r) => ({ o: ['node operator', r.nodeOperator] }),
  rewards: (r) => ({ ps: ['rewards poster', r.rewardsPoster], gd: ['rewards guardian', r.rewardsGuardian] }),
}

// ------------------------------------------------------------ helpers

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
function base32(bytes) {
  let out = ''
  let bits = 0
  let value = 0
  for (const b of bytes) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}
const sha512_256 = (b) => createHash('sha512-256').update(b).digest()
const sha256 = (b) => createHash('sha256').update(b).digest('hex')

/** Algorand address of a 32-byte public key: base32(key || last 4 bytes of sha512/256(key)). */
function encodeAddress(pk) {
  return base32(Buffer.concat([pk, sha512_256(pk).subarray(28)]))
}

/** Address of an app's account: sha512/256("appID" || uint64 big-endian id). */
function appAddress(appId) {
  const id = Buffer.alloc(8)
  id.writeBigUInt64BE(BigInt(appId))
  return encodeAddress(sha512_256(Buffer.concat([Buffer.from('appID'), id])))
}

async function readJson(url, init = {}, token = ALGOD_TOKEN) {
  const headers = { ...(init.headers || {}) }
  if (token) headers['X-Algo-API-Token'] = token
  const res = await fetch(url, { ...init, headers })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    const err = new Error(`${init.method || 'GET'} ${url}: HTTP ${res.status} ${body.slice(0, 200)}`)
    err.status = res.status
    throw err
  }
  return res.json()
}

let compileAvailable = true
/** The TEAL compiled by algod, or null when the endpoint is not offered (then ARC-56 byteCode stands alone). */
async function compileTeal(file) {
  if (!compileAvailable) return null
  // the assembler reads LF; a Windows checkout may have CRLF in the comments
  const teal = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  try {
    const j = await readJson(`${COMPILE_URL}/v2/teal/compile`, { method: 'POST', body: teal, headers: { 'Content-Type': 'text/plain' } }, COMPILE_TOKEN)
    return Buffer.from(j.result, 'base64')
  } catch (e) {
    // a node without the endpoint is tolerated only when no compile node was asked for
    if (!COMPILE_EXPLICIT && [401, 403, 404, 501].includes(e.status)) {
      compileAvailable = false
      return null
    }
    throw e
  }
}

function decodeGlobalState(gs) {
  const out = new Map()
  for (const e of gs || []) {
    const key = Buffer.from(e.key, 'base64').toString('latin1')
    out.set(key, e.value.type === 2 ? { uint: BigInt(e.value.uint ?? 0) } : { bytes: Buffer.from(e.value.bytes ?? '', 'base64') })
  }
  return out
}

function stateAsString(v) {
  if (v === undefined) return '(missing)'
  if ('uint' in v) return v.uint.toString()
  return v.bytes.length === 32 ? encodeAddress(v.bytes) : `0x${v.bytes.toString('hex')}`
}

function stateMatches(v, spec) {
  if (v === undefined) return false
  if (spec.kind === 'uint') return 'uint' in v && v.uint === spec.want
  return 'bytes' in v && v.bytes.length === 32 && encodeAddress(v.bytes) === spec.want
}

const short = (a) => (a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a)

// ------------------------------------------------------------ checks

/** The asset of a factory launch, read from its curve box ('c' + launch id; the struct starts with the asset id). */
async function launchAsset(factoryId, launchId) {
  const id = Buffer.alloc(8)
  id.writeBigUInt64BE(launchId)
  const name = `b64:${Buffer.concat([Buffer.from('c'), id]).toString('base64')}`
  const box = await readJson(`${ALGOD_URL}/v2/applications/${factoryId}/box?name=${encodeURIComponent(name)}`)
  const value = Buffer.from(box.value, 'base64')
  if (value.length < 8) throw new Error(`factory ${factoryId}: curve box of launch ${launchId} is too short`)
  return value.readBigUInt64BE(0)
}

async function checkApp(component, record, problems, warnings) {
  const entry = record[component]
  const appId = BigInt(entry.appId)
  const artifact = ARTIFACT_OF[component]
  const label = `${component} ${appId}`
  const row = { component, appId: appId.toString(), approval: 'FAIL', clear: 'FAIL', wiring: 'FAIL', account: 'FAIL', approvalSha: '', clearSha: '', values: [] }
  const fail = (what) => problems.push(`${label}: ${what}`)

  const app = await readJson(`${ALGOD_URL}/v2/applications/${appId}`)
  const params = app.params
  const onChain = {
    approval: Buffer.from(params['approval-program'] ?? '', 'base64'),
    clear: Buffer.from(params['clear-state-program'] ?? '', 'base64'),
  }
  const spec = JSON.parse(readFileSync(join(ARTIFACTS, `${artifact}.arc56.json`), 'utf8'))
  const recordHash = record.code?.[component] ?? entry.code

  for (const part of ['approval', 'clear']) {
    const chain = onChain[part]
    const fromSpec = Buffer.from(spec.byteCode?.[part] ?? '', 'base64')
    const compiled = await compileTeal(join(ARTIFACTS, `${artifact}.${part}.teal`))
    row[`${part}Sha`] = sha256(chain)
    let ok = true
    if (chain.length === 0) {
      ok = false
      fail(`no ${part} program on chain`)
    }
    if (fromSpec.length === 0) {
      ok = false
      fail(`the ARC-56 spec of ${artifact} holds no ${part} byteCode`)
    } else if (!chain.equals(fromSpec)) {
      ok = false
      fail(`${part} program on chain differs from the ARC-56 byteCode of ${artifact}`)
    }
    if (compiled !== null && !chain.equals(compiled)) {
      ok = false
      fail(`${part} program on chain differs from the compiled ${artifact}.${part}.teal`)
    }
    if (part === 'approval') {
      if (!recordHash) {
        ok = false
        fail('the deploy record holds no approval hash')
      } else if (sha256(chain) !== recordHash) {
        ok = false
        fail(`approval sha256 ${sha256(chain)} is not the record's ${recordHash}`)
      }
    }
    row[part] = ok ? (compiled !== null ? 'ok (TEAL+ARC-56)' : 'ok (ARC-56)') : 'FAIL'
  }

  let wiringOk = true
  row.values.push(`creator=${params.creator}`)
  if (params.creator !== record.deployer) {
    wiringOk = false
    fail(`created by ${params.creator}, the record says deployer ${record.deployer}`)
  }

  const state = decodeGlobalState(params['global-state'])
  const wiring = WIRING[component]?.(record) ?? {}
  for (const [key, want] of Object.entries(wiring)) {
    const have = state.get(key)
    row.values.push(`${KEY_NAMES[key] ?? key}=${stateAsString(have)}`)
    if (!stateMatches(have, want)) {
      wiringOk = false
      fail(`global "${key}" (${KEY_NAMES[key] ?? key}) is ${stateAsString(have)}, the record says ${want.want}`)
    }
  }

  // the buyback buys the asset of the factory launch it names
  if (component === 'buyback') {
    const launchId = state.get('li')
    const asset = state.get('a')
    if (!launchId || !('uint' in launchId) || !asset || !('uint' in asset)) {
      wiringOk = false
      fail('no launch id or asset in global state')
    } else {
      const fromFactory = await launchAsset(BigInt(record.factory.appId), launchId.uint)
      row.values.push(`launchId=${launchId.uint}`, `asset=${asset.uint}`)
      if (fromFactory !== asset.uint) {
        wiringOk = false
        fail(`buys asset ${asset.uint}, but factory launch ${launchId.uint} is asset ${fromFactory}`)
      }
    }
  }

  const roles = ROLES[component]?.(record) ?? {}
  const roleNotes = []
  for (const [key, [name, recorded]] of Object.entries(roles)) {
    const have = state.get(key)
    if (have === undefined || !('bytes' in have) || have.bytes.length !== 32) {
      wiringOk = false
      fail(`no ${name} in global state ("${key}")`)
      continue
    }
    const now = encodeAddress(have.bytes)
    roleNotes.push(`${name} ${short(now)}`)
    row.values.push(`${name.replace(/ (\w)/g, (_, c) => c.toUpperCase())}=${now}`)
    if (now !== recorded) warnings.push(`${label}: ${name} is now ${now} (the record says ${recorded}; roles can be handed on)`)
  }
  row.wiring = wiringOk ? `ok (${Object.keys(wiring).length} fixed)` : 'FAIL'
  row.roles = roleNotes.join(', ') || '-'

  const address = appAddress(appId)
  let accountOk = true
  if (entry.address && entry.address !== address) {
    accountOk = false
    fail(`app address ${address}, the record says ${entry.address}`)
  }
  const account = await readJson(`${ALGOD_URL}/v2/accounts/${address}?exclude=all`)
  if (account['auth-addr']) {
    accountOk = false
    fail(`app account is rekeyed to ${account['auth-addr']}`)
  }
  row.account = accountOk ? 'ok (no rekey)' : 'FAIL'
  return row
}

async function main() {
  const versions = await readJson(`${ALGOD_URL}/versions`)
  if (versions.genesis_id !== MAINNET_GENESIS_ID) throw new Error(`${ALGOD_URL} is on ${versions.genesis_id}, not ${MAINNET_GENESIS_ID}`)

  const records = readdirSync(DEPLOYMENTS)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ file: f, record: JSON.parse(readFileSync(join(DEPLOYMENTS, f), 'utf8')) }))
    .filter(({ record }) => record.network === 'mainnet')

  const problems = []
  const warnings = []
  let rows = []
  for (const { file, record } of records) {
    const components = Object.keys(record).filter((k) => record[k] && typeof record[k] === 'object' && 'appId' in record[k])
    for (const component of components) {
      if (!(component in ARTIFACT_OF)) {
        problems.push(`${file}: component "${component}" has no known artifact; add it to ARTIFACT_OF`)
        continue
      }
      const row = await checkApp(component, record, problems, warnings)
      rows.push({ file, ...row })
    }
  }

  // every live component exactly once: a missing or doubled record is a failure, not a smaller table
  for (const c of EXPECTED) {
    const n = rows.filter((r) => r.component === c).length
    if (n !== 1) problems.push(`component "${c}" was checked ${n} times (expected exactly once)`)
  }
  if (rows.length === 0) problems.push('no mainnet app was checked')
  if (!compileAvailable) warnings.push(`${COMPILE_URL} offers no /v2/teal/compile: the programs were compared with the ARC-56 byteCode and the recorded hashes only, not with the TEAL compiled by algod (set COMPILE_URL to a node that compiles, e.g. AlgoKit LocalNet)`)

  rows = rows.sort((a, b) => (BigInt(a.appId) < BigInt(b.appId) ? -1 : 1))
  console.log(`algod: ${ALGOD_URL} (${versions.genesis_id}); TEAL compiled by: ${compileAvailable ? COMPILE_URL : 'not available, ARC-56 byteCode only'}`)
  console.log('A public node is a convenience: for full trust, run this against your own node (ALGOD_URL).\n')
  const cols = [
    ['Component', (r) => r.component],
    ['App id', (r) => r.appId],
    ['Approval', (r) => r.approval],
    ['Clear', (r) => r.clear],
    ['Wiring', (r) => r.wiring],
    ['Account', (r) => r.account],
    ['Roles now', (r) => r.roles],
  ]
  const width = cols.map(([h, f]) => Math.max(h.length, ...rows.map((r) => String(f(r)).length)))
  const line = (cells) => cells.map((c, i) => String(c).padEnd(width[i])).join('  ')
  console.log(line(cols.map(([h]) => h)))
  console.log(line(width.map((w) => '-'.repeat(w))))
  for (const r of rows) console.log(line(cols.map(([, f]) => f(r))))
  console.log('\nValues read on chain:')
  for (const r of rows) console.log(`  ${r.component} ${r.appId}\n    ${r.values.join('\n    ')}`)
  console.log('\nsha256 of the programs on chain:')
  for (const r of rows) console.log(`  ${r.appId.padEnd(10)} approval ${r.approvalSha}  clear ${r.clearSha}`)

  for (const w of warnings) console.log(`\nwarning: ${w}`)
  if (problems.length > 0) {
    console.log(`\nMISMATCH (${problems.length}):`)
    for (const p of problems) console.log(`  - ${p}`)
    // exitCode, not exit(): exiting with fetch sockets still open aborts Node on Windows
    process.exitCode = 1
    return
  }
  console.log(`\nAll ${rows.length} apps match this repository.`)
}

main().catch((e) => {
  console.error(`verify-mainnet failed: ${e.message}`)
  process.exitCode = 1
})
