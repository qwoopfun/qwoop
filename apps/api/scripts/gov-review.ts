/**
 * The team's governance commands (Lucian, 17 Dec): review the proposals submitted from outside the team
 * and post the team's own. Claude runs it only on Lucian's word ("da" to a request it showed him).
 *
 *   npx tsx --env-file=<env file> apps/api/scripts/gov-review.ts list
 *   npx tsx --env-file=<env file> apps/api/scripts/gov-review.ts show <id>
 *   npx tsx --env-file=<env file> apps/api/scripts/gov-review.ts approve <id>
 *   npx tsx --env-file=<env file> apps/api/scripts/gov-review.ts reject <id> "<reason>"
 *   npx tsx --env-file=<env file> apps/api/scripts/gov-review.ts propose <file.json>
 *
 * What each does: src/govReview.ts. The environment is the API's (the env file is passed, never printed):
 *   QWOOP_DATABASE_URL       the qwoop_api login (the review writes only what that login may: a request's
 *                            decision, and the proposal with its snapshot)
 *   ALGOD_SERVER, ALGOD_TOKEN   the node: the snapshot's round and time, and the token's supply
 *   QWOOP_LOCKER_APP_ID, QWOOP_ASSET_ID (mainnet: $QWOOP 3802719869 when unset)
 *   QWOOP_GOV_TEAM           the team's wallets (propose)
 *   QWOOP_PROPOSAL_MIN_LOCKED  testnet rehearsal only, as in the API (refused on mainnet)
 * On the testnet rehearsal: rehearsal.ts gov <command> sets all of it.
 */
import { createDb, createPool } from '@qwoop/db'
import { proposalMinLocked } from '@qwoop/market'
import algosdk from 'algosdk'
import { governanceStartupCheck, parseGovTeam } from '../src/governance.js'
import { REVIEW_USAGE, runReview } from '../src/govReview.js'
import { MAINNET_GENESIS_HASH } from '../src/startup.js'

const need = (name: string): string => {
  const v = process.env[name]
  if (v === undefined || v.trim() === '') throw new Error(`${name} is not set`)
  return v.trim()
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    console.error(REVIEW_USAGE)
    return 1
  }
  const u = new URL(need('ALGOD_SERVER'))
  const algod = new algosdk.Algodv2(process.env.ALGOD_TOKEN ?? '', `${u.protocol}//${u.hostname}`, u.port)
  const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
  const mainnet = genesisHash === MAINNET_GENESIS_HASH
  const lockerAppId = BigInt(need('QWOOP_LOCKER_APP_ID'))
  const assetId = process.env.QWOOP_ASSET_ID ? BigInt(process.env.QWOOP_ASSET_ID) : mainnet ? 3_802_719_869n : BigInt(need('QWOOP_ASSET_ID'))
  const token = await governanceStartupCheck(algod, assetId)
  if (token.offReason !== null) throw new Error(token.offReason)
  const lower = process.env.QWOOP_PROPOSAL_MIN_LOCKED ? BigInt(process.env.QWOOP_PROPOSAL_MIN_LOCKED) : undefined
  if (lower !== undefined && (mainnet || lower <= 0n)) throw new Error('QWOOP_PROPOSAL_MIN_LOCKED is for the testnet rehearsal only, and above 0')
  const pool = createPool({ connectionString: need('QWOOP_DATABASE_URL'), max: 2, applicationName: 'qwoop-gov-review' })
  try {
    const r = await runReview(args, {
      db: createDb(pool),
      algod,
      scope: { lockerAppId, assetId },
      minLocked: lower ?? proposalMinLocked(token.supply),
      team: parseGovTeam(process.env.QWOOP_GOV_TEAM),
    })
    for (const l of r.lines) (r.code === 0 ? console.info : console.error)(l)
    return r.code
  } finally {
    await pool.end()
  }
}

try {
  process.exitCode = await main()
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
}
