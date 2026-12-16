/**
 * The private rehearsal on testnet (C9), at no cost: the contracts go on testnet for real, while the
 * indexer, the API and the web app run on this computer, through the same entry points as production
 * (apps/indexer/src/main.ts, apps/api/src/main.ts), on their own Postgres container. Pera connects
 * to the local web app by QR code.
 *
 *   npx tsx apps/api/scripts/rehearsal.ts accounts   test accounts into .env.rehearsal (once)
 *   npx tsx apps/api/scripts/rehearsal.ts status     their testnet balances
 *   npx tsx apps/api/scripts/rehearsal.ts db         the Postgres container, migrations, login roles
 *   npx tsx apps/api/scripts/rehearsal.ts deploy     the contracts on testnet (contracts/deploy/cli.ts)
 *   npx tsx apps/api/scripts/rehearsal.ts deploy-locker   QwoopLocker on testnet (contracts/deploy/locker-cli.ts)
 *   npx tsx apps/api/scripts/rehearsal.ts deploy-orders   QwoopOrders on testnet (contracts/deploy/orders-cli.ts)
 *   npx tsx apps/api/scripts/rehearsal.ts up         indexer + keeper + API on :8787, until Ctrl+C
 *
 * With --localnet the same steps run on AlgoKit LocalNet (accounts funded by its dispenser, files
 * suffixed .localnet): a full check of this tooling and of the production entry points, for free.
 *
 * Testnet only, test accounts only: the script refuses any other network and any non-local database.
 * The secrets stay in .env.rehearsal (ignored by git) and are never printed; only addresses are.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { AlgorandClient, algo } from '@algorandfoundation/algokit-utils'
import { createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'

const LOCAL = process.argv.includes('--localnet')
const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const NET = LOCAL
  ? { name: 'localnet', genesis: 'dockernet-v1', algod: 'http://127.0.0.1:4001', algodToken: 'a'.repeat(64), indexer: 'http://127.0.0.1:8980', indexerToken: 'a'.repeat(64), envFile: `${ROOT}.env.rehearsal.localnet`, dbPort: 54331, dbContainer: 'qwoop-db-rehearsal-localnet', volume: 'qwoop-rehearsal-localnet-data', nfd: '' }
  : { name: 'testnet', genesis: 'testnet-v1.0', algod: 'https://testnet-api.4160.nodely.dev', algodToken: '', indexer: 'https://testnet-idx.4160.nodely.dev', indexerToken: '', envFile: `${ROOT}.env.rehearsal`, dbPort: 54330, dbContainer: 'qwoop-db-rehearsal-dec16', volume: 'qwoop-rehearsal-data-dec16', nfd: 'https://api.testnet.nf.domains' }
// The testnet database follows the deployed set: the set of 16 Dec (factory 1.1) indexes into its own
// container and volume; the 4 Dec set's (qwoop-db-rehearsal, qwoop-rehearsal-data) stays as it was.
const ENV_FILE = NET.envFile
const DEPLOYMENT = `${ROOT}contracts/deploy/deployments/${NET.name}.json`
const ORDERS_DEPLOYMENT = `${ROOT}contracts/deploy/deployments/orders-${NET.name}.json`
const DB_PORT = NET.dbPort
const DB_CONTAINER = NET.dbContainer
const DOCKER = process.platform === 'win32' ? 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe' : 'docker'
// the site's origin: open it on 127.0.0.1, the API's own host, or the browser treats the API as another site
// and drops the session cookie (SameSite=Lax); port 3000 unless another dev server holds it
// (QWOOP_REHEARSAL_WEB=http://127.0.0.1:3001)
const WEB = process.env.QWOOP_REHEARSAL_WEB ?? 'http://127.0.0.1:3000'

/** What each test account needs on testnet, in ALGO (fees, app minimum balances, a week of sponsoring). */
const NEEDS = { deployer: 5, keeper: 5, sponsor: 5, treasury: 1 } as const

type Env = Record<string, string>
const readEnv = (): Env => {
  if (!existsSync(ENV_FILE)) throw new Error('no .env.rehearsal yet: run "accounts" first')
  const env: Env = {}
  for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line)
    if (m) env[m[1]!] = m[2]!
  }
  return env
}
const addrOfMnemonic = (m: string) => algosdk.mnemonicToSecretKey(m).addr.toString()
const addrOfSecret = (b64: string) => new algosdk.Address(new Uint8Array(Buffer.from(b64, 'base64')).slice(32)).toString()
const addresses = (e: Env) => ({
  deployer: addrOfMnemonic(e.DEPLOYER_MNEMONIC!),
  keeper: addrOfMnemonic(e.QWOOP_KEEPER_MNEMONIC!),
  sponsor: addrOfSecret(e.QWOOP_SPONSOR_SK!),
  treasury: e.QWOOP_TREASURY!,
})
const ownerUrl = (db = 'postgres') => `postgres://postgres:${readEnv().REHEARSAL_DB_OWNER_PASSWORD}@127.0.0.1:${DB_PORT}/${db}`
const loginUrl = (role: string, password: string) => `postgres://${role}:${password}@127.0.0.1:${DB_PORT}/qwoop`

/** The node, after checking it is the network this run is for (never mainnet). */
async function chainNode(): Promise<algosdk.Algodv2> {
  const u = new URL(NET.algod)
  const algod = new algosdk.Algodv2(NET.algodToken, `${u.protocol}//${u.hostname}`, u.port)
  const id = (await algod.versionsCheck().do()).genesisId
  if (id !== NET.genesis) throw new Error(`expected ${NET.genesis}, the node says ${id}`)
  return algod
}

async function accounts(): Promise<void> {
  if (existsSync(ENV_FILE)) throw new Error('.env.rehearsal exists already: delete it by hand to start over (the old accounts keep their testnet ALGO)')
  const ignored = spawnSync('git', ['check-ignore', '-q', ENV_FILE], { cwd: ROOT })
  if (ignored.status !== 0) throw new Error('.env.rehearsal is not ignored by git: fix .gitignore first')
  const deployer = algosdk.generateAccount()
  const keeper = algosdk.generateAccount()
  const sponsor = algosdk.generateAccount()
  // the treasury only receives on testnet: an address is enough, its key is thrown away
  const treasury = algosdk.generateAccount()
  const lines = [
    '# Qwoop private rehearsal on testnet: test accounts only, never mainnet. Ignored by git; never share it.',
    `DEPLOYER_MNEMONIC=${algosdk.secretKeyToMnemonic(deployer.sk)}`,
    `QWOOP_KEEPER_MNEMONIC=${algosdk.secretKeyToMnemonic(keeper.sk)}`,
    `QWOOP_SPONSOR_SK=${Buffer.from(sponsor.sk).toString('base64')}`,
    `QWOOP_TREASURY=${treasury.addr.toString()}`,
    `QWOOP_IP_SALT=${randomBytes(32).toString('hex')}`,
    `REHEARSAL_DB_OWNER_PASSWORD=${randomBytes(18).toString('base64url')}`,
    `REHEARSAL_INDEXER_PASSWORD=${randomBytes(18).toString('base64url')}`,
    `REHEARSAL_API_PASSWORD=${randomBytes(18).toString('base64url')}`,
    '',
  ]
  // 'wx' creates the file or fails if it exists: nothing can slip in between the check above and this write
  try {
    writeFileSync(ENV_FILE, lines.join('\n'), { mode: 0o600, flag: 'wx' })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('.env.rehearsal exists already: delete it by hand to start over (the old accounts keep their testnet ALGO)')
    throw e
  }
  const a = addresses(readEnv())
  if (LOCAL) {
    await chainNode()
    const algorand = AlgorandClient.defaultLocalNet()
    const dispenser = await algorand.account.localNetDispenser()
    for (const [k, v] of Object.entries(a)) await algorand.send.payment({ sender: dispenser, receiver: v, amount: algo(NEEDS[k as keyof typeof NEEDS] * 2) })
    console.info('LocalNet: every account funded from the dispenser')
    return
  }
  console.info('test accounts written to .env.rehearsal. Fund them on testnet (https://bank.testnet.algorand.network or https://lora.algokit.io/testnet/fund):')
  for (const [k, v] of Object.entries(a)) console.info(`  ${k.padEnd(8)} ${v}  needs ${NEEDS[k as keyof typeof NEEDS]} ALGO`)
}

async function status(): Promise<void> {
  const algod = await chainNode()
  const a = addresses(readEnv())
  let short = 0
  for (const [k, v] of Object.entries(a)) {
    const have = Number((await algod.accountInformation(v).do()).amount) / 1e6
    const need = NEEDS[k as keyof typeof NEEDS]
    if (have < need) short++
    console.info(`  ${k.padEnd(8)} ${v}  ${have.toFixed(3)} ALGO${have < need ? `  (needs ${need})` : ''}`)
  }
  console.info(short === 0 ? 'every account is funded' : `${short} account(s) still need testnet ALGO`)
  if (existsSync(DEPLOYMENT)) console.info(`deployed: ${readFileSync(DEPLOYMENT, 'utf8').match(/"factory": \{\s*"appId": "(\d+)"/)?.[1] ?? '?'} (factory app id)`)
}

function docker(...args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(DOCKER, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 })
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }
}

/**
 * Docker Desktop on Windows (4 Dec 2026): the first `start` of a new container can hang without
 * starting it, and the next one starts it at once. So: short tries, until it reports Up.
 */
function startContainer(name: string): void {
  for (let i = 0; i < 4; i++) {
    spawnSync(DOCKER, ['start', name], { stdio: 'ignore', timeout: 15_000 })
    if (docker('ps', '--filter', `name=^${name}$`, '--format', '{{.Status}}').out.startsWith('Up')) return
  }
  throw new Error(`could not start ${name}`)
}

async function db(): Promise<void> {
  const e = readEnv()
  const running = docker('ps', '-a', '--filter', `name=^${DB_CONTAINER}$`, '--format', '{{.Status}}').out
  if (running === '') {
    // its own container and volume: the test suites drop and recreate the roles in qwoop-db-test
    const r = docker('create', '--name', DB_CONTAINER, '-e', `POSTGRES_PASSWORD=${e.REHEARSAL_DB_OWNER_PASSWORD}`, '-e', 'POSTGRES_DB=qwoop', '-v', `${NET.volume}:/var/lib/postgresql/data`, '-p', `127.0.0.1:${DB_PORT}:5432`, 'postgres:17-alpine')
    if (!r.ok) throw new Error(`docker create failed: ${r.out}`)
    startContainer(DB_CONTAINER)
    console.info(`started ${DB_CONTAINER} on 127.0.0.1:${DB_PORT}`)
  } else if (!running.startsWith('Up')) {
    startContainer(DB_CONTAINER)
  }
  const pool = createPool({ connectionString: ownerUrl('qwoop'), max: 1, applicationName: 'qwoop-rehearsal' })
  for (let i = 0; ; i++) {
    try {
      await pool.query('select 1')
      break
    } catch (err) {
      if (i > 30) throw err
      await new Promise((r) => setTimeout(r, 1_000))
    }
  }
  const c = await pool.connect()
  try {
    const applied = await migrateUp(c, await loadMigrations())
    console.info('migrations:', applied.join(', ') || 'nothing pending')
    // the production pattern (packages/db/README.md): one login per group role, password from the env file
    for (const [login, group, pw] of [
      ['qwoop_indexer_rehearsal', 'qwoop_indexer', e.REHEARSAL_INDEXER_PASSWORD!],
      ['qwoop_api_rehearsal', 'qwoop_api', e.REHEARSAL_API_PASSWORD!],
    ] as const) {
      const exists = (await c.query('select 1 from pg_roles where rolname = $1', [login])).rowCount === 1
      const quoted = `'${pw.replace(/'/g, "''")}'`
      await c.query(exists ? `alter role ${login} login password ${quoted}` : `create role ${login} login password ${quoted} in role ${group}`)
      await c.query(`alter role ${login} set search_path = qwoop`)
    }
    console.info('login roles ready: qwoop_indexer_rehearsal, qwoop_api_rehearsal')
  } finally {
    c.release()
    await pool.end()
  }
}

async function deploy(): Promise<void> {
  // LocalNet resets: its deployment file is rewritten every time
  if (!LOCAL && existsSync(DEPLOYMENT)) throw new Error('contracts/deploy/deployments/testnet.json exists: this rehearsal is deployed already (move the file away to deploy a new set)')
  await chainNode()
  const e = readEnv()
  // node itself, not npx: no shell in between (the mnemonic goes through the environment only)
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'deploy/cli.ts', NET.name], {
    cwd: `${ROOT}contracts`,
    stdio: 'inherit',
    env: {
      ...process.env,
      ...(LOCAL ? {} : { DEPLOYER_MNEMONIC: e.DEPLOYER_MNEMONIC }),
      QWOOP_TREASURY: e.QWOOP_TREASURY,
      QWOOP_TREASURY_BPS: '2000',
      // as on mainnet: the keeper posts the cashback roots. The treasury's key is thrown away here, so
      // with the treasury as poster no root could ever be posted and the cashback would go untested.
      QWOOP_REWARDS_POSTER: addresses(e).keeper,
    },
  })
  if (r.status !== 0) throw new Error('deploy failed (nothing was written)')
}

/** QwoopLocker on its own (no parameters, no link to the other apps), from the same deployer. */
async function deployLocker(): Promise<void> {
  await chainNode()
  const e = readEnv()
  // node itself, not npx: no shell in between (the mnemonic goes through the environment only)
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'deploy/locker-cli.ts', NET.name], {
    cwd: `${ROOT}contracts`,
    stdio: 'inherit',
    env: { ...process.env, ...(LOCAL ? {} : { DEPLOYER_MNEMONIC: e.DEPLOYER_MNEMONIC }) },
  })
  if (r.status !== 0) throw new Error('locker deploy failed')
}

/**
 * QwoopOrders (limit orders) from the same deployer, with the rehearsal's treasury as the fee's
 * receiver and 1 ALGO of reserve for the opt-ins (10 assets). `up` then passes its id to the
 * indexer (the orders keeper), the API and the web build.
 */
async function deployOrders(): Promise<void> {
  // LocalNet resets: its record is rewritten every time
  if (!LOCAL && existsSync(ORDERS_DEPLOYMENT)) throw new Error(`contracts/deploy/deployments/orders-${NET.name}.json exists: the orders app is deployed already (move the file away to deploy a new one)`)
  await chainNode()
  const e = readEnv()
  // node itself, not npx: no shell in between (the mnemonic goes through the environment only)
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'deploy/orders-cli.ts', NET.name], {
    cwd: `${ROOT}contracts`,
    stdio: 'inherit',
    env: { ...process.env, ...(LOCAL ? {} : { DEPLOYER_MNEMONIC: e.DEPLOYER_MNEMONIC }), QWOOP_TREASURY: e.QWOOP_TREASURY, QWOOP_ORDERS_RESERVE: '1' },
  })
  if (r.status !== 0) throw new Error('orders deploy failed')
}

/** The orders app id, when deploy-orders has run for this network. */
const ordersAppId = (): string | undefined =>
  existsSync(ORDERS_DEPLOYMENT) ? (JSON.parse(readFileSync(ORDERS_DEPLOYMENT, 'utf8')) as { orders: { appId: string } }).orders.appId : undefined

async function up(): Promise<void> {
  await chainNode()
  if (!existsSync(DEPLOYMENT)) throw new Error('not deployed yet: run "deploy" first')
  const e = readEnv()
  const orders = ordersAppId()
  const d = JSON.parse(readFileSync(DEPLOYMENT, 'utf8')) as { network: string; startRound?: string; factory: { appId: string }; buyback: { appId: string }; rewards?: { appId: string }; tinyman: string }
  if (d.network !== NET.name || d.startRound === undefined) throw new Error(`deployments/${NET.name}.json is not a ${NET.name} deploy with a start round`)
  const chain = {
    ALGOD_SERVER: NET.algod,
    ALGOD_TOKEN: NET.algodToken,
    INDEXER_SERVER: NET.indexer,
    INDEXER_TOKEN: NET.indexerToken,
    // one factory per deployment file so far; a second version is appended here, oldest first
    QWOOP_FACTORY_APP_IDS: d.factory.appId,
    QWOOP_FACTORY_APP_ID: '',
    QWOOP_BUYBACK_APP_ID: d.buyback.appId,
    QWOOP_TINYMAN_APP_ID: d.tinyman,
    // without it the cashback card, its claims and the stats' rewards id would go untested
    QWOOP_REWARDS_APP_ID: d.rewards?.appId ?? '',
    // limit orders: the indexer runs the orders keeper, the API serves placeOrder / cancelOrder
    ...(orders ? { QWOOP_ORDERS_APP_ID: orders } : {}),
  }
  const run = (name: string, entry: string, env: Env) => {
    const p = spawn(process.execPath, ['--import', 'tsx', entry], { cwd: ROOT, env: { ...process.env, ...chain, ...env } })
    const tag = (chunk: Buffer) => process.stdout.write(chunk.toString().replace(/^(?=.)/gm, `[${name}] `))
    p.stdout.on('data', tag)
    p.stderr.on('data', tag)
    p.on('exit', (code) => console.info(`[${name}] stopped (${code})`))
    return p
  }
  const kids = [
    run('indexer', 'apps/indexer/src/main.ts', {
      QWOOP_DATABASE_URL: loginUrl('qwoop_indexer_rehearsal', e.REHEARSAL_INDEXER_PASSWORD!),
      QWOOP_START_ROUND: d.startRound,
      // LocalNet makes a block only when a transaction comes: staying behind its tip would wait forever
      QWOOP_TIP_LAG: LOCAL ? '0' : '2',
      QWOOP_KEEPER_MNEMONIC: e.QWOOP_KEEPER_MNEMONIC!,
    }),
    run('api', 'apps/api/src/main.ts', {
      QWOOP_DATABASE_URL: loginUrl('qwoop_api_rehearsal', e.REHEARSAL_API_PASSWORD!),
      QWOOP_ORIGINS: `${WEB},${WEB.replace('127.0.0.1', 'localhost')}`,
      QWOOP_DOMAIN: 'localhost',
      QWOOP_IP_SALT: e.QWOOP_IP_SALT!,
      QWOOP_PROXY_HOPS: '0',
      QWOOP_SPONSOR_SK: e.QWOOP_SPONSOR_SK!,
      QWOOP_SPONSOR_DAILY_ALGO: '2',
      ...(NET.nfd ? { QWOOP_NFD_API: NET.nfd } : {}),
      // image uploads to IPFS, when Lucian has put a Pinata key in .env.rehearsal (never printed)
      ...(e.QWOOP_PINATA_JWT ? { QWOOP_PINATA_JWT: e.QWOOP_PINATA_JWT } : {}),
      PORT: '8787',
      // this computer only: the rehearsal API is not for the local network
      QWOOP_HOST: '127.0.0.1',
    }),
  ]
  console.info(`indexer + keeper + API on ${NET.name} (factory ${d.factory.appId}${orders ? `, orders ${orders}` : ''}). The web app, in another terminal:`)
  // the same public ids as the production build, so the browser checks every group exactly as on mainnet
  const ids = [
    `NEXT_PUBLIC_QWOOP_FACTORY_APP_IDS=${d.factory.appId}`,
    `NEXT_PUBLIC_QWOOP_TINYMAN_APP_ID=${d.tinyman}`,
    `NEXT_PUBLIC_QWOOP_BUYBACK_APP_ID=${d.buyback.appId}`,
    ...(d.rewards ? [`NEXT_PUBLIC_QWOOP_REWARDS_APP_ID=${d.rewards.appId}`] : []),
    ...(orders ? [`NEXT_PUBLIC_QWOOP_ORDERS_APP_ID=${orders}`] : []),
  ].join(' ')
  const port = new URL(WEB).port || '3000'
  console.info(`  cd apps/web && NEXT_PUBLIC_QWOOP_API=http://127.0.0.1:8787 NEXT_PUBLIC_QWOOP_NETWORK=${NET.name} ${ids} npx next build && npx next start -p ${port}`)
  console.info(`  then open ${WEB} and connect Pera (Settings > Developer settings > Node settings: TestNet)`)
  const stop = () => {
    for (const k of kids) k.kill()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  // a parent that dies any other way still takes the two processes with it
  process.on('exit', stop)
}

const cmd = process.argv[2]
const commands: Record<string, () => unknown> = { accounts, status, db, deploy, 'deploy-locker': deployLocker, 'deploy-orders': deployOrders, up }
const f = cmd !== undefined ? commands[cmd] : undefined
if (!f) {
  console.error('usage: rehearsal.ts <accounts|status|db|deploy|deploy-locker|deploy-orders|up>')
  process.exit(1)
}
try {
  await f()
} catch (err) {
  console.error((err as Error).message)
  process.exit(1)
}
