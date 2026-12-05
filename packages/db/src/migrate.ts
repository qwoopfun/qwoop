import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type pg from 'pg'

/**
 * Plain SQL migrations: migrations/NNNN_name.up.sql and NNNN_name.down.sql, applied in order,
 * each in its own transaction, under an advisory lock so two deploys cannot race.
 * The applied list lives in schema qwoop_meta (never exposed by the Data API), with a checksum:
 * a migration that changed after it ran is an error, never a silent re-run.
 */

export interface Migration {
  id: string
  up: string
  down: string
  checksum: string
}

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url))

/** Any 64-bit number unique to Qwoop's migrations. */
const LOCK_KEY = 7_142_019_331n

export async function loadMigrations(dir: string = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.(up|down)\.sql$/.test(f)).sort()
  const ids = [...new Set(files.map((f) => f.replace(/\.(up|down)\.sql$/, '')))]
  const out: Migration[] = []
  for (const id of ids) {
    if (!files.includes(`${id}.up.sql`) || !files.includes(`${id}.down.sql`)) throw new Error(`migration ${id} needs both .up.sql and .down.sql`)
    const up = await readFile(`${dir}/${id}.up.sql`, 'utf8')
    const down = await readFile(`${dir}/${id}.down.sql`, 'utf8')
    out.push({ id, up, down, checksum: createHash('sha256').update(up).digest('hex') })
  }
  return out
}

async function ensureMeta(client: pg.ClientBase): Promise<void> {
  await client.query(`create schema if not exists qwoop_meta`)
  await client.query(`revoke all on schema qwoop_meta from public`)
  await client.query(
    `create table if not exists qwoop_meta.migrations (id text primary key, checksum text not null, applied_at timestamptz not null default now())`,
  )
  // no policies: only the owner (who runs the migrations, and bypasses RLS) ever reads it
  await client.query(`alter table qwoop_meta.migrations enable row level security`)
}

async function applied(client: pg.ClientBase): Promise<Map<string, string>> {
  const r = await client.query<{ id: string; checksum: string }>(`select id, checksum from qwoop_meta.migrations order by id`)
  return new Map(r.rows.map((x) => [x.id, x.checksum]))
}

async function locked<T>(client: pg.ClientBase, fn: () => Promise<T>): Promise<T> {
  await client.query(`select pg_advisory_lock($1)`, [LOCK_KEY.toString()])
  try {
    return await fn()
  } finally {
    await client.query(`select pg_advisory_unlock($1)`, [LOCK_KEY.toString()])
  }
}

/** Applies every pending migration. Returns the ids it applied. */
export async function migrateUp(client: pg.ClientBase, migrations: Migration[]): Promise<string[]> {
  return locked(client, async () => {
    await ensureMeta(client)
    const done = await applied(client)
    for (const [id, checksum] of done) {
      const m = migrations.find((x) => x.id === id)
      if (m === undefined) throw new Error(`migration ${id} was applied but its file is gone`)
      if (m.checksum !== checksum) throw new Error(`migration ${id} changed after it was applied; add a new migration instead`)
    }
    const ran: string[] = []
    for (const m of migrations) {
      if (done.has(m.id)) continue
      await client.query('begin')
      try {
        await client.query(m.up)
        await client.query(`insert into qwoop_meta.migrations (id, checksum) values ($1, $2)`, [m.id, m.checksum])
        await client.query('commit')
      } catch (e) {
        await client.query('rollback')
        throw new Error(`migration ${m.id} failed: ${(e as Error).message}`)
      }
      ran.push(m.id)
    }
    return ran
  })
}

/** Reverts the last `steps` applied migrations, newest first. Returns the ids it reverted. */
export async function migrateDown(client: pg.ClientBase, migrations: Migration[], steps = 1): Promise<string[]> {
  return locked(client, async () => {
    await ensureMeta(client)
    const done = [...(await applied(client)).keys()].sort().reverse().slice(0, steps)
    const reverted: string[] = []
    for (const id of done) {
      const m = migrations.find((x) => x.id === id)
      if (m === undefined) throw new Error(`migration ${id} has no file to revert with`)
      await client.query('begin')
      try {
        await client.query(m.down)
        await client.query(`delete from qwoop_meta.migrations where id = $1`, [id])
        await client.query('commit')
      } catch (e) {
        await client.query('rollback')
        throw new Error(`reverting ${id} failed: ${(e as Error).message}`)
      }
      reverted.push(id)
    }
    return reverted
  })
}
