// types only (the pool comes from @qwoop/db's createPool)
import type { Pool, PoolClient } from 'pg'

/** Any 64-bit number unique to the keeper (the migrations use another). */
export const KEEPER_LOCK_KEY = 7_142_019_332n

/**
 * Whether this session holds the advisory lock on `key`: pg_locks shows a bigint key as classid (its
 * high 32 bits) and objid (its low 32 bits), with objsubid 1. One read of a system view, on the lock's
 * own connection: it proves both that the session is still there and that it still holds the lock.
 */
const HOLDS_SQL =
  "select exists (select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted and classid = $1::bigint::oid and objid = $2::bigint::oid and objsubid = 1) as ok"

/**
 * One process at a time sends the keeper's and the cashback's transactions: a session-level
 * Postgres advisory lock, held on a dedicated connection for as long as the process lives. A
 * second indexer pointed at the same database by mistake keeps indexing (its writes are guarded
 * by the watermark's row lock) but sends nothing.
 *
 * The lock lives and dies with its connection, so the connection is watched both ways: its 'error'
 * and 'end' events drop the leadership at once, and every ensure() checks the lock on that very
 * connection (HOLDS_SQL) instead of trusting a flag. Without that, a connection the server closed
 * quietly (a restart, an idle timeout, a network cut) would leave this process sending while
 * another one took the lock: two keepers at once. A lost connection is destroyed, never reused, and
 * the next ensure() tries again on a new one. Concurrent ensure() calls share one check.
 */
export class Leader {
  private client: PoolClient | null = null
  private held = false
  private pending: Promise<boolean> | null = null

  constructor(
    private readonly pool: Pool,
    private readonly key: bigint = KEEPER_LOCK_KEY,
  ) {}

  /** The last known state: false as soon as the lock's connection reports an error or its end. */
  get isLeader(): boolean {
    return this.held
  }

  /** Whether this process holds the lock, checked on its connection now, trying to take it when it does not. Never throws. */
  ensure(): Promise<boolean> {
    if (this.pending === null) {
      this.pending = this.check().finally(() => {
        this.pending = null
      })
    }
    return this.pending
  }

  private async check(): Promise<boolean> {
    try {
      if (this.held && this.client !== null) {
        const c = this.client
        const r = await c.query<{ ok: boolean }>(HOLDS_SQL, [(this.key >> 32n).toString(), (this.key & 0xffff_ffffn).toString()])
        if (r.rows[0]?.ok === true && this.client === c) return true
        // the session is there but the lock is not (or the connection changed meanwhile): take it again below
        this.held = false
      }
      if (this.client === null) {
        const c = await this.pool.connect()
        c.on('error', () => this.lost(c))
        c.on('end', () => this.lost(c))
        this.client = c
      }
      const r = await this.client.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [this.key.toString()])
      this.held = r.rows[0]?.ok === true
    } catch {
      if (this.client !== null) this.lost(this.client)
    }
    return this.held
  }

  private lost(c: PoolClient): void {
    if (this.client !== c) return
    this.held = false
    this.client = null
    // destroy, not reuse: the session (and any lock on it) must not go back to the pool
    try {
      c.release(true)
    } catch {
      // already released by the pool after its own error handling
    }
  }

  async release(): Promise<void> {
    const c = this.client
    if (c === null) return
    try {
      if (this.held) await c.query('select pg_advisory_unlock($1)', [this.key.toString()])
    } finally {
      this.held = false
      this.client = null
      c.release(true)
    }
  }
}
