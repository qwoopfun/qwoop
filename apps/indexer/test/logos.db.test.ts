import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { LogoFinder, TINYMAN_LIST_URL } from '../src/logos.js'

/**
 * Where the Terminal's logos come from, against a throwaway Postgres, with the network replaced by
 * a fake: Tinyman's list, ARC-19, ARC-3, a plain ipfs:// picture, ARC-69, and nothing.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const pool = createPool({ connectionString: DB_URL, max: 2, applicationName: 'qwoop-logos-test' })
let db: QwoopDb

const PIC = 'QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK'
const META = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'
const RESERVE = 'EEQYWGGBHRDAMTEVDPVOSDVX3HJQIG6K6IVNR3RXHYOHV64ZWAEISS4CTI' // its ARC-19 CID is PIC
const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } })
const image = () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'content-type': 'image/png' } })
const asked: string[] = []
const fakeFetch = (async (u: string | URL) => {
  const url = u.toString()
  asked.push(url)
  if (url === TINYMAN_LIST_URL) return json({ '31566704': { logo: { png: 'https://asa-list.tinyman.org/assets/31566704/icon.png' } } })
  if (url.endsWith(`/ipfs/${PIC}`)) return image()
  if (url.endsWith(`/ipfs/${META}`)) return json({ name: 'Meta Frog', image: `ipfs://${PIC}` })
  return new Response('nope', { status: 404 })
}) as typeof fetch
const arc69Note = new TextEncoder().encode(JSON.stringify({ standard: 'arc69', media_url: `ipfs://${PIC}` }))
const fakeIndexer = {
  lookupAssetTransactions: (id: bigint) => ({
    txType: () => ({ limit: () => ({ do: async () => ({ transactions: id === 5n ? [{ note: new TextEncoder().encode('old') }, { note: arc69Note }] : [] }) }) }),
  }),
} as unknown as algosdk.Indexer

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  const asset = (asset_id: bigint, url: string, name = 'Token', reserve: string | null = null) => ({ asset_id, name, unit_name: 'T', decimals: 6, total: '1000', url, reserve, creator: null, manager: null, freeze: null, clawback: null })
  await db.insertInto('market_assets').values([
    asset(31566704n, '', 'USDC'),
    asset(2n, 'template-ipfs://{ipfscid:0:dag-pb:reserve:sha2-256}', 'Arc19', RESERVE),
    asset(3n, `ipfs://${META}#arc3`, 'Arc3'),
    asset(4n, `ipfs://${PIC}`, 'Plain'),
    asset(5n, 'https://five.example', 'Arc69'),
    asset(6n, 'https://six.example', 'Nothing'),
  ]).execute()
})

afterAll(async () => {
  await pool.end()
})

describe('the logo finder', () => {
  it('takes the verified logos from Tinyman, then finds the others once each', async () => {
    const f = new LogoFinder({ db, algod: {} as algosdk.Algodv2, indexer: fakeIndexer, fetchFn: fakeFetch, gateways: ['https://gw.test'] })
    expect(await f.refreshList()).toBe(1)
    expect(await f.resolve(50)).toBe(5)
    const rows = await db.selectFrom('market_logos').select(['asset_id', 'source', 'location', 'verified']).orderBy('asset_id').execute()
    expect(rows.map((r) => [r.asset_id, r.source, r.location, r.verified])).toEqual([
      [2n, 'arc19', `ipfs://${PIC}`, false],
      [3n, 'arc3', `ipfs://${PIC}`, false],
      [4n, 'url', `ipfs://${PIC}`, false],
      [5n, 'arc69', `ipfs://${PIC}`, false],
      [6n, null, null, false],
      [31566704n, 'tinyman', 'https://asa-list.tinyman.org/assets/31566704/icon.png', true],
    ])
    // the https URLs in the asset parameters were never fetched
    expect(asked.some((u) => u.includes('.example'))).toBe(false)
    // nothing left to look at until the retry time passes
    expect(await f.resolve(50)).toBe(0)
  })
})
