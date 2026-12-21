import { sql } from 'kysely'
import type { QwoopDb } from './db.js'

/**
 * A place in the outbox: the last row read, by its writing transaction and id. Rows are read in
 * (xid, id) order and only from transactions older than every transaction still running, so a row
 * that commits later always sorts after this place and is never skipped, however many writers there
 * are (migrations/0038_outbox_xid.up.sql). As text, `<xid>-<id>`: the event stream's SSE id.
 */
export interface OutboxCursor {
  xid: string
  id: bigint
}

export interface OutboxRow {
  id: bigint
  xid: string
  topic: string
  payload: Record<string, unknown>
  created_at: Date
}

const CURSOR = /^(\d{1,20})-(\d{1,20})$/

export const cursorText = (c: OutboxCursor): string => `${c.xid}-${c.id}`

/** `<xid>-<id>` back to a cursor; null when it is not one. */
export function parseCursor(s: string | undefined | null): OutboxCursor | null {
  const m = typeof s === 'string' ? CURSOR.exec(s.trim()) : null
  if (!m) return null
  const xid = BigInt(m[1]!)
  const id = BigInt(m[2]!)
  if (xid >= 2n ** 64n || id >= 2n ** 63n) return null
  return { xid: xid.toString(), id }
}

/** Does `a` come after `b` in the outbox's read order? */
export const after = (a: OutboxCursor, b: OutboxCursor): boolean => {
  const ax = BigInt(a.xid)
  const bx = BigInt(b.xid)
  return ax > bx || (ax === bx && a.id > b.id)
}

const settled = sql`o.xid < pg_snapshot_xmin(pg_current_snapshot())`

/**
 * Settled rows after `from` (outboxHead gives "now"), oldest first, at most `limit`. `upTo` stops at a
 * place, `since` keeps out rows written before it, `topics` (prefixes such as 'chain.' or 'market.')
 * keeps only those.
 */
export async function readOutbox(
  db: QwoopDb,
  from: OutboxCursor,
  limit: number,
  o: { since?: Date; upTo?: OutboxCursor; topics?: readonly string[] } = {},
): Promise<OutboxRow[]> {
  const r = await sql<{ id: bigint; xid: string; topic: string; payload: unknown; created_at: Date }>`
    select o.id, o.xid::text as xid, o.topic, o.payload, o.created_at
    from qwoop.outbox o
    where ${settled}
      and (o.xid, o.id) > (${from.xid}::xid8, ${from.id})
      ${o.upTo ? sql`and (o.xid, o.id) <= (${o.upTo.xid}::xid8, ${o.upTo.id})` : sql``}
      ${o.since ? sql`and o.created_at >= ${o.since}` : sql``}
      ${o.topics?.length ? sql`and (${sql.join(o.topics.map((t) => sql`o.topic like ${`${t}%`}`), sql` or `)})` : sql``}
    order by o.xid, o.id
    limit ${limit}`.execute(db)
  return r.rows.map((x) => ({
    id: BigInt(x.id),
    xid: x.xid,
    topic: x.topic,
    payload: (typeof x.payload === 'string' ? JSON.parse(x.payload) : x.payload) as Record<string, unknown>,
    created_at: x.created_at,
  }))
}

/**
 * Where "now" is: the last settled row, or the start of the outbox when it is empty. Reading from here
 * gives what commits from now on, nothing older.
 */
export async function outboxHead(db: QwoopDb): Promise<OutboxCursor> {
  const r = await sql<{ id: bigint; xid: string }>`
    select o.id, o.xid::text as xid from qwoop.outbox o where ${settled} order by o.xid desc, o.id desc limit 1`.execute(db)
  const row = r.rows[0]
  return row ? { xid: row.xid, id: BigInt(row.id) } : { xid: '0', id: 0n }
}

/**
 * When the row at a place was written, or null when it is gone. Rows are pruned by age, and by topic at
 * different ages, so the oldest row left says nothing about what is missing after a place: only the
 * place's own row, still there and recent, tells that nothing after it was pruned.
 */
export async function outboxTimeAt(db: QwoopDb, c: OutboxCursor): Promise<Date | null> {
  const r = await sql<{ created_at: Date }>`select o.created_at from qwoop.outbox o where o.xid = ${c.xid}::xid8 and o.id = ${c.id}`.execute(db)
  return r.rows[0]?.created_at ?? null
}
