import { createPool } from './db.js'
import { loadMigrations, migrateDown, migrateUp } from './migrate.js'

/**
 *   QWOOP_DATABASE_URL=postgres://... node dist/cli.js up
 *   QWOOP_DATABASE_URL=postgres://... node dist/cli.js down [steps]
 * The URL comes from the environment only (Railway variables, a local .env never committed).
 * It must be the owner role (postgres on Supabase), not qwoop_indexer or qwoop_api.
 */
const url = process.env.QWOOP_DATABASE_URL
if (!url) throw new Error('QWOOP_DATABASE_URL is not set')
const [cmd = 'up', steps = '1'] = process.argv.slice(2)
const pool = createPool({ connectionString: url, max: 1, applicationName: 'qwoop-migrate' })
const client = await pool.connect()
try {
  const migrations = await loadMigrations()
  if (cmd === 'up') console.info('applied:', (await migrateUp(client, migrations)).join(', ') || 'nothing pending')
  else if (cmd === 'down') console.info('reverted:', (await migrateDown(client, migrations, Number(steps))).join(', ') || 'nothing applied')
  else throw new Error(`unknown command ${cmd} (up | down [steps])`)
} finally {
  client.release()
  await pool.end()
}
