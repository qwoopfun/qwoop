import { isCommitSha, publicCommitUrl } from '@qwoop/market'
import type { Status } from './api'
import { fmtAlgo, fmtInt } from './format'

/** The /status page's checks (D4), from one /v1/status answer: pure, thresholds in one place. */
export type Health = 'ok' | 'slow' | 'down' | 'wait'

export interface Check {
  readonly name: string
  readonly health: Health
  readonly value: string
  readonly why: string
}

const algo = (micro: string | undefined) => (micro === undefined ? null : fmtAlgo(Number(BigInt(micro)) / 1e6))

/**
 * The checks the page shows, from one /v1/status answer and its round trip (null: it failed).
 * Pure, for the tests: thresholds in one place.
 */
export function checksOf(s: Status | null, ms: number | null, feed: { health: 'live' | 'syncing' | 'paused'; rtt: number | null; round: string | null }): Check[] {
  const api: Check =
    s === null || ms === null
      ? { name: 'Qwoop API', health: 'down', value: 'no answer', why: 'Quotes, charts and lists come from it. Your funds sit in the contracts, not here.' }
      : { name: 'Qwoop API', health: ms <= 800 ? 'ok' : ms <= 2_500 ? 'slow' : 'down', value: `${fmtInt(ms)} ms`, why: 'Quotes, charts and lists come from it' }
  if (s === null) return [api]
  const lag = s.lagRounds
  const beat = s.heartbeatAgeSeconds == null ? null : Math.round(s.heartbeatAgeSeconds)
  const indexer: Check = {
    name: 'Indexer',
    health: lag === null || (beat !== null && beat > 120) ? 'down' : lag <= 5 && (beat === null || beat <= 30) ? 'ok' : lag <= 30 ? 'slow' : 'down',
    // a stale heartbeat is the reason for "slow" when the lag looks fine, so the row says it
    value:
      lag === null
        ? 'not reporting'
        : `${fmtInt(lag)} ${lag === 1 ? 'block' : 'blocks'} behind${beat !== null && beat > 30 ? ` · last heartbeat ${fmtInt(beat)} s ago` : ''}`,
    why: 'Reads every Qwoop trade from Algorand; prices and holders follow it',
  }
  const chain: Check =
    s.chainRound === null
      ? { name: 'Algorand node', health: 'down', value: 'no answer', why: 'The node the API builds transactions against' }
      : { name: 'Algorand node', health: 'ok', value: `round #${fmtInt(Number(s.chainRound))}`, why: 'The node the API builds transactions against · finality ~2.8 s' }
  const live: Check = {
    name: 'Live feed',
    health: feed.health === 'live' ? 'ok' : feed.health === 'syncing' ? 'slow' : 'down',
    value: feed.health === 'live' ? (feed.rtt !== null ? `socket ${fmtInt(feed.rtt)} ms` : 'live') : feed.health === 'syncing' ? 'syncing' : 'paused',
    why: 'Pushes each new block and trade to the page',
  }
  const spent = algo(s.sponsor.spentTodayMicro)
  const budget = algo(s.sponsor.budgetMicro)
  const sponsorOn = s.sponsor.enabled && !(s.paused?.sponsor ?? false)
  const sponsor: Check = {
    name: 'Network fee sponsor',
    health: sponsorOn ? 'ok' : 'slow',
    value: sponsorOn ? (spent !== null && budget !== null ? `${spent} of ${budget} ALGO used today` : 'on') : 'off',
    why: sponsorOn ? 'Pays the ALGO network fee of most trades' : 'Off for now: trades pay their own network fee (0.001 ALGO a transaction)',
  }
  const paused = s.paused?.methods ?? []
  const trading: Check = {
    name: 'Trading',
    health: paused.length === 0 ? 'ok' : 'down',
    value: paused.length === 0 ? 'open' : `paused: ${paused.join(', ')}`,
    why: paused.length === 0 ? 'Buys, sells, launches and orders are all built' : 'The site will not build these while we look into an incident. The contracts keep running.',
  }
  const pools: Check = {
    name: 'Pool watch',
    health: s.tinymanAlarm ? 'slow' : 'ok',
    value: s.tinymanAlarm ? 'holding Tinyman buys' : 'normal',
    why: s.tinymanAlarm ? 'Several Tinyman pools lost value in the last hour, so buys into them are held' : 'Watches Tinyman pools for a sudden loss of value',
  }
  return [api, chain, indexer, live, trading, sponsor, pools]
}

export const worstOf = (checks: readonly Check[]): Health => (checks.some((c) => c.health === 'down') ? 'down' : checks.some((c) => c.health === 'slow') ? 'slow' : checks.some((c) => c.health === 'wait') ? 'wait' : 'ok')


/** A part of Qwoop and the public commit it runs. */
export interface RunningPart {
  readonly part: 'site' | 'API'
  readonly sha: string
  readonly short: string
  readonly url: string
}

/**
 * What the status page says runs now: the site's commit (from its build) and the API's (from
 * /v1/status), each only as a full commit id, in that order. Empty when neither is known.
 */
export function runningParts(siteCommit: string | undefined, status: Status | null): RunningPart[] {
  const parts: RunningPart[] = []
  const add = (part: RunningPart['part'], sha: unknown) => {
    if (isCommitSha(sha)) parts.push({ part, sha, short: sha.slice(0, 7), url: publicCommitUrl(sha) })
  }
  add('site', siteCommit)
  add('API', status?.release?.api)
  return parts
}
