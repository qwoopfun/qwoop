// types only (the pool comes from @qwoop/db's createPool)
import type { Pool, PoolClient } from 'pg'

/** Any 64-bit number unique to the keeper (the migrations use another). */
export const KEEPER_LOCK_KEY = 7_142_019_332n

/**
 * One process at a time sends the keeper's and the cashback's transactions: a session-level
 * Postgres advisory lock, held on a dedicated connection for as long as the process lives. A
 * second indexer pointed at the same database by mistake keeps indexing (its writes are guarded
 * by the watermark's row lock) but sends nothing. If the connection drops, the lock is gone with
 * it and the next ensure() tries again.
 */
export class Leader {
  private client: PoolClient | null = null
  private held = false

  constructor(
    private readonly pool: Pool,
    private readonly key: bigint = KEEPER_LOCK_KEY,
  ) {}

  get isLeader(): boolean {
    return this.held
  }

  /** Whether this process holds the lock, trying to take it when it does not. Never throws. */
  async ensure(): Promise<boolean> {
    if (this.held && this.client !== null) return true
    try {
      if (this.client === null) {
        const c = await this.pool.connect()
        c.on('error', () => this.lost(c))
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
    c.release(true)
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
