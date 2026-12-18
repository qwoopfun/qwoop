import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import type { Database } from './schema.js'

const INT8_OID = 20

/** int8 as bigint (the default is a string); numeric stays a decimal string, never a float. */
const types = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if (oid === INT8_OID) return (v: string) => BigInt(v)
    return pg.types.getTypeParser(oid, format)
  },
} as pg.CustomTypesConfig

export interface PoolOptions {
  /** postgres://... ; on Supabase, the Supavisor session pooler (port 5432, IPv4). */
  connectionString: string
  max?: number
  /** Name shown in pg_stat_activity, e.g. qwoop-indexer. */
  applicationName?: string
  /** Told about an error on an idle client (default: console.error). */
  onIdleError?: (e: Error) => void
  /** Longest a statement may run, in ms (default 15 s); a public read pool sets less. */
  statementTimeoutMs?: number
}

export function createPool(o: PoolOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: o.connectionString,
    max: o.max ?? 5,
    application_name: o.applicationName ?? 'qwoop',
    types,
    // a statement that hangs must not hold a round's transaction forever
    statement_timeout: o.statementTimeoutMs ?? 15_000,
    idle_in_transaction_session_timeout: 30_000,
  })
  // an idle client the server dropped (Supavisor idle disconnect, maintenance) emits 'error' on the
  // pool; with no listener that is an uncaught exception and the whole process exits. pg has already
  // removed the client: the next query opens a new connection.
  const onIdleError = o.onIdleError ?? ((e: Error) => console.error(`postgres: idle client error (${o.applicationName ?? 'qwoop'}): ${e.message}`))
  pool.on('error', (e) => onIdleError(e))
  return pool
}

export type QwoopDb = Kysely<Database>

/** Kysely bound to schema qwoop. */
export function createDb(pool: pg.Pool): QwoopDb {
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) }).withSchema('qwoop')
}
