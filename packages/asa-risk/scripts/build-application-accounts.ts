/**
 * Builds registry/application-accounts.json: application accounts that hold big shares of known
 * assets and that nobody can ever change (update and delete proven impossible, no RekeyTo in either
 * program, no auth-addr on the account). For those, the scan's top 10 check needs no node call: an
 * immutable program cannot change, and an account only its program could rekey keeps its auth-addr.
 *
 *     npx tsx scripts/build-application-accounts.ts 2537022861 2611131944 ...   # add or re-check these
 *     npx tsx scripts/build-application-accounts.ts --recheck                   # re-check every entry
 *
 * An id that fails any check is refused and named; nothing in the file is ever relaxed by hand.
 * Entries are not "verified": the registry vouches for what the bytecode allows, not for the source.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { verifyApplication } from '../src/facts/roles.js'
import { applicationAddress } from '../src/lockers.js'
import { createRestReader } from '../src/readers/rest.js'

const FILE = new URL('../registry/application-accounts.json', import.meta.url)
const ALGOD = (process.env.ALGOD_SERVER ?? 'https://mainnet-api.4160.nodely.dev').replace(/\/+$/, '')
const INDEXER = (process.env.INDEXER_SERVER ?? 'https://mainnet-idx.4160.nodely.dev').replace(/\/+$/, '')

interface Entry {
  appId: string
  address: string
  approvalSha256: string
  clearSha256: string
  checkedAtRound: string
}
interface File {
  version: 1
  note: string
  applications: Entry[]
}

const file = JSON.parse(readFileSync(FILE, 'utf8')) as File
const args = process.argv.slice(2)
const ids = args.includes('--recheck') ? file.applications.map((e) => e.appId) : args
if (ids.length === 0 || ids.some((x) => !/^[1-9]\d{0,19}$/.test(x))) throw new Error('give application ids, or --recheck')

const reader = createRestReader({ algod: ALGOD, indexer: INDEXER, maxCalls: 10_000, maxMs: 3_600_000 })
const byId = new Map(file.applications.map((e) => [e.appId, e]))
const refused: string[] = []
for (const id of ids) {
  const appId = BigInt(id)
  const address = applicationAddress(appId)
  const [app, acct] = await Promise.all([reader.getApplication(appId), reader.getAccount(address, { light: true })])
  if (!app || app.deleted) {
    refused.push(`${id}: not found or deleted`)
    byId.delete(id)
    continue
  }
  const v = verifyApplication(app)
  const why = [
    v.updatable !== false && 'update not proven impossible',
    v.deletable !== false && 'delete not proven impossible',
    v.canRekey !== false && 'a program may rekey the account',
    acct === null && 'account not found',
    acct && acct.authAddr !== null && `account rekeyed to ${acct.authAddr}`,
  ].filter(Boolean)
  if (why.length) {
    refused.push(`${id}: ${why.join(', ')}`)
    byId.delete(id)
    continue
  }
  byId.set(id, { appId: id, address, approvalSha256: v.programHash, clearSha256: v.clearProgramHash, checkedAtRound: acct!.round.toString() })
  await new Promise((r) => setTimeout(r, 300))
}

file.applications = [...byId.values()].sort((a, b) => (BigInt(a.appId) < BigInt(b.appId) ? -1 : 1))
writeFileSync(FILE, JSON.stringify(file, null, 2) + '\n')
console.log(`${file.applications.length} entries`)
for (const r of refused) console.log(`refused ${r}`)
