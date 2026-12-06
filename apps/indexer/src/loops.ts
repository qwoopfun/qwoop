/**
 * A piece of side work (the Terminal's sync, logos, holder snapshots, the keeper, housekeeping) that
 * runs on its own, off the launchpad's indexing loop. The launchpad's loop ticks every side loop after
 * each of its passes and never waits for one: tick() starts a run and returns at once. A tick is
 * skipped while the previous run is still going (a loop never overlaps itself) and until `everyMs`
 * has passed since the last run started (its own cadence). Being ticked by the launchpad's passes,
 * a side loop never runs more often than it did when it was part of that loop, so it costs no extra
 * node requests; a slow run only makes it skip ticks.
 */
export class SideLoop {
  private running: Promise<void> | null = null
  private startedAt = Number.NEGATIVE_INFINITY
  private stallReported = false
  private stopped = false
  /** Ticks skipped because the previous run was still going. */
  skipped = 0

  constructor(
    readonly name: string,
    private readonly everyMs: number,
    private readonly run: () => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Starts a run unless one is going, the last started less than everyMs ago, or the loop is stopped. Never waits for it. */
  tick(): boolean {
    if (this.stopped) return false
    if (this.running !== null) {
      this.skipped++
      return false
    }
    const t = this.now()
    if (t - this.startedAt < this.everyMs) return false
    this.startedAt = t
    this.stallReported = false
    this.running = (async () => {
      try {
        await this.run()
      } catch (e) {
        // each run logs its own failures; this is the last net, so a throw never kills the process
        console.error(`${this.name} loop failed:`, (e as Error).message)
      } finally {
        this.running = null
      }
    })()
    return true
  }

  get busy(): boolean {
    return this.running !== null
  }

  /**
   * How long the current run has gone on, the first time it passes `limitMs` (once per run), else
   * null: a run that hangs (a request with no timeout) must be seen, since it no longer holds the
   * launchpad's loop or its heartbeat back.
   */
  stalledFor(limitMs: number): number | null {
    if (this.running === null || this.stallReported) return null
    const ms = this.now() - this.startedAt
    if (ms <= limitMs) return null
    this.stallReported = true
    return ms
  }

  /** No run starts after this; resolves once the current one has finished. */
  async stop(): Promise<void> {
    this.stopped = true
    await this.running
  }
}

/**
 * A first-come, first-served lock for async work. The holder snapshots and the launchpad's writes
 * share one: a snapshot reads the balances and then marks its launch clean, and a trade applied in
 * between would have its "holders are due" mark wiped by that snapshot. In one loop the two never
 * interleaved; in two loops this lock keeps it that way.
 */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve()

  /** Runs `fn` once everything queued before it has finished. */
  readonly run = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = this.tail.then(fn)
    this.tail = result.catch(() => undefined)
    return result
  }
}
