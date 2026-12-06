import type { Alert } from './alert.js'

/** The launchpad's indexing has failed on every pass for this long: someone must look (a poisoned batch never heals). */
export const STUCK_AFTER_MS = 180_000
/** The indexed round is this many rounds behind the chain (~5 minutes on mainnet). */
export const LAG_ROUNDS = 100n

/**
 * Turns the loop's sync results into alerts: a run of failed passes longer than STUCK_AFTER_MS is
 * `indexer_stuck`, a watermark more than LAG_ROUNDS behind the chain is `indexer_lag`. The sink
 * holds repeats of the same kind (10 minutes), so these may be raised on every pass.
 */
export class SyncWatch {
  private okAt: number

  constructor(
    private readonly now: () => number = Date.now,
    private readonly stuckAfterMs = STUCK_AFTER_MS,
    private readonly lagRounds = LAG_ROUNDS,
  ) {
    this.okAt = now()
  }

  /** A pass of the launchpad's indexing went through. */
  ok(): void {
    this.okAt = this.now()
  }

  /** A pass failed: an alert once the failures have lasted longer than stuckAfterMs. */
  failed(e: unknown): Alert | null {
    const t = this.now()
    if (t - this.okAt <= this.stuckAfterMs) return null
    const error = e instanceof Error ? e.message : String(e)
    const since = new Date(this.okAt).toISOString()
    return { kind: 'indexer_stuck', message: `the launchpad's indexing has failed on every pass since ${since} (UTC): ${error.slice(0, 500)}`, since, error: error.slice(0, 1_000) }
  }

  /** After a pass: an alert when the indexed round is more than lagRounds behind the chain. */
  lag(indexedRound: bigint, chainRound: bigint): Alert | null {
    const behind = chainRound - indexedRound
    if (behind <= this.lagRounds) return null
    return { kind: 'indexer_lag', message: `the indexer is ${behind} rounds behind the chain (indexed ${indexedRound}, chain ${chainRound})`, indexedRound, chainRound, lagRounds: behind }
  }
}
