import { cleanLabel } from '@qwoop/market'
import { API } from './api'

/**
 * The /scan page's reading of a risk report (packages/asa-risk, served by the API at /v1/risk/:assetId).
 * Types are the report's, kept loose here: the page only reads them. Every line says what the chain
 * shows, never what someone will do with it.
 */

export type Level = 'info' | 'notice' | 'attention'
export interface Evidence {
  kind: 'asset' | 'account' | 'application' | 'tx' | 'registry' | string
  ref: string
  round?: string
  note?: string
}
export interface RiskFact {
  code: string
  status: 'ok' | 'unavailable' | 'not_applicable'
  level?: Level
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  value?: any
  evidence: Evidence[]
  degraded: boolean
}
export interface RiskReport {
  schemaVersion: number
  methodologyVersion: string
  evaluatedAtRound: string
  evaluatedAt: string
  assetId: string
  assetState: 'active' | 'destroyed'
  assetKind: 'fungible' | 'nft_1of1' | 'nft_edition' | 'lp_token'
  parentPool?: { address: string; protocol: string }
  facts: RiskFact[]
  counts: { attention: number; notice: number }
  disclaimer: string
  methodologyUrl: string
  /** Added by the API from the scan's own read: written on chain by anyone, shown as text only. */
  asset?: { name: string | null; unitName: string | null; decimals: number }
  stale?: boolean
  servedAgeSeconds?: number
}

/** An asset id in canonical form, as the API takes it: 1 to 2^64 - 1, no leading zeros. */
export function assetIdOk(s: string): boolean {
  return /^[1-9]\d{0,19}$/.test(s) && BigInt(s) <= 18_446_744_073_709_551_615n
}

/** How old a served report is, for the stale note: seconds under a minute, never "0 min". */
export function servedAge(seconds: number | undefined): string {
  const s = Math.max(0, Math.floor(seconds ?? 0))
  if (s < 60) return s < 1 ? 'under a second' : `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min`
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`
}

export type RiskRead = { ok: true; report: RiskReport } | { ok: false; status: number; retryAfter?: number }

/**
 * The report from the API, read on every request (no Next.js data cache: the API keeps reports and
 * shares one scan per asset, and a cached stale answer would outlive the capacity coming back).
 * The page renders on Vercel, so every visitor would reach the API from Vercel's address and share one
 * quota: with QWOOP_SSR_KEY set (server only, never NEXT_PUBLIC), the visitor's own address goes with
 * the key, and the API counts that one instead.
 */
export async function readRisk(assetId: string, visitorIp?: string | null): Promise<RiskRead> {
  if (!API) return { ok: false, status: 404 }
  const key = process.env.QWOOP_SSR_KEY
  const headers: Record<string, string> = key && visitorIp ? { 'x-qwoop-ssr-key': key, 'x-qwoop-client-ip': visitorIp } : {}
  try {
    const res = await fetch(`${API}/v1/risk/${assetId}`, { cache: 'no-store', headers, signal: AbortSignal.timeout(8_000) })
    if (!res.ok) {
      const ra = Number(res.headers.get('retry-after'))
      return { ok: false, status: res.status, ...(Number.isFinite(ra) && ra > 0 ? { retryAfter: ra } : {}) }
    }
    return { ok: true, report: (await res.json()) as RiskReport }
  } catch {
    return { ok: false, status: 503 }
  }
}

export const FACT_TITLE: Record<string, string> = {
  clawback: 'Clawback',
  freeze: 'Freeze',
  defaultFrozen: 'Frozen by default',
  manager: 'Manager',
  metadata: 'Metadata',
  nameCollision: "Matches a known asset's name",
  supply: 'Supply',
  reserve: 'Reserve',
  liquidity: 'Liquidity',
  lpLock: 'Pool tokens (LP)',
  top10: 'Top 10 holders',
  creatorShare: 'Creator holds',
  roleAccounts: 'Who signs for the roles',
  age: 'Age and creator',
}

export const LEVEL_LABEL: Record<Level, string> = { attention: 'Attention', notice: 'Notice', info: 'Info' }

export const KIND_LABEL: Record<RiskReport['assetKind'], string> = { fungible: 'Token', nft_1of1: 'NFT (1 of 1)', nft_edition: 'NFT edition', lp_token: 'Pool token (LP)' }

const PROTOCOL: Record<string, string> = { tinyman_v2: 'Tinyman v2', tinyman_v1_1: 'Tinyman v1.1', pact: 'Pact', pact_stableswap: 'Pact stableswap', other: 'another DEX' }

export const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a)
const pct = (bps: number) => `${(bps / 100).toLocaleString('en-US', { maximumFractionDigits: bps % 100 === 0 ? 0 : 2 })}%`

/** Base units as whole tokens, grouped, at most 6 decimals shown (bigint math: amounts pass 2^53). */
export function units(raw: string, decimals: number): string {
  let v: bigint
  try {
    v = BigInt(raw)
  } catch {
    return raw
  }
  // amounts on chain are never negative; a bad value is shown as it came, not as a wrong number
  if (v < 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 19) return raw
  const scale = 10n ** BigInt(decimals)
  const whole = v / scale
  // past a thousand whole units the fraction is noise on a page; below, up to 6 digits of it
  const digits = whole >= 1000n ? 0 : Math.min(decimals, 6)
  const frac = (v % scale).toString().padStart(decimals, '0').slice(0, digits).replace(/0+$/, '')
  return `${whole.toLocaleString('en-US')}${frac ? `.${frac}` : ''}`
}

const algo = (micro: string) => units(micro, 6)
/** A date from the report, or null when there is none or it does not parse (never 1 Jan 1970). */
const day = (iso: unknown): string | null => {
  if (typeof iso !== 'string' || iso === '') return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
}

// marks a name can borrow to look like a badge of this site in a screenshot ("USDC ✓ Verified")
const BADGES = /[\u2611\u2713\u2714\u2705\u2611\u{1F5F8}\u{1F6E1}\u{1F510}\u{1F512}\u{1F4AF}\u{1F3C5}\u{1F396}\u{1F947}]\uFE0F?/gu
// C0 and C1 controls, line breaks included
const CONTROLS = /[\u0000-\u001F\u007F-\u009F]/g

/** A name or unit from the chain, safe for a heading: no bidi, zero-width or control characters, no badge marks, one line. */
export function scanLabel(s: string | null | undefined): string {
  return cleanLabel(s ?? '')
    .replace(CONTROLS, ' ')
    .replace(BADGES, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The asset's label for headings: name and unit from the chain, cleaned (scanLabel). */
export function assetTitle(r: RiskReport): { name: string; unit: string } {
  return { name: scanLabel(r.asset?.name) || `Asset ${r.assetId}`, unit: scanLabel(r.asset?.unitName) }
}

const ROLE_NAME: Record<string, string> = { manager: 'manager', freeze: 'freeze', clawback: 'clawback' }

/** Why an application holding a role counts as changeable, from what the analysis proved: a clause after its id. */
function changeable(v: { updatable: boolean | null; deletable: boolean | null; canRekey: boolean | null }): string | null {
  const can: string[] = []
  if (v.updatable === true) can.push('updated')
  if (v.deletable === true) can.push('deleted')
  const rekey = v.canRekey === true
  const unsure = v.updatable === null || v.deletable === null || v.canRekey === null
  const parts: string[] = []
  if (can.length) parts.push(`can be ${can.join(' or ')}`)
  if (rekey) parts.push('can hand its account to another key')
  if (!parts.length) return unsure ? 'whose code does not show whether it can be changed' : null
  return `which ${parts.join(' and ')}${unsure ? ' (its code does not settle the rest)' : ''}`
}

/** One sentence per fact, from its value. Addresses are shortened; the evidence links carry them whole. */
export function factLine(f: RiskFact, decimals: number): string {
  if (f.status === 'not_applicable') return 'Does not apply to this asset.'
  if (f.status === 'unavailable') return 'Could not be read this time.'
  const v = f.value ?? {}
  switch (f.code) {
    case 'clawback':
      return v.address ? `${short(v.address)} can take tokens out of any holder's account.` : 'No one can take tokens back from holders.'
    case 'freeze':
      return v.address ? `${short(v.address)} can freeze any holder's tokens.` : 'No one can freeze holders.'
    case 'defaultFrozen':
      if (v.stuckForever) return 'Every new holder starts frozen, and no freeze or clawback address is left to free them.'
      return v.defaultFrozen ? 'New holders start frozen until the freeze address lets them move tokens.' : 'Holders are not frozen by default.'
    case 'manager': {
      if (!v.address) return 'No manager: the roles can no longer change.'
      const roles = (v.canReassign as string[]).filter((r) => r !== 'manager')
      return `${short(v.address)} can change ${roles.length ? `the ${roles.join(', ')} address${roles.length > 1 ? 'es' : ''} and ` : ''}the manager${v.canDestroyWhenCreatorHoldsAll ? ', and destroy the asset when the creator holds all of it' : ''}.`
    }
    case 'metadata': {
      const std = (v.standards as string[]).join(' + ')
      if (!std) return 'No NFT metadata standard.'
      return `${std}: ${v.mutable === true ? 'the manager can change what wallets show' : v.mutable === false ? 'what wallets show is fixed' : 'whether it can change cannot be told (a web link)'}.`
    }
    case 'nameCollision': {
      const m = (v.matches ?? []) as { assetId: string; name: string; unitName: string; field: string }[]
      if (!m.length) return 'The name and unit do not copy a known asset.'
      // every match: a token can copy one asset's name and another's unit
      const each = m.map((x) => `its ${x.field === 'unitName' ? 'unit' : 'name'} looks like ${scanLabel(x.unitName || x.name)} (asset ${x.assetId})`)
      return `${each.join('; ')}. This is a different asset: check the id.`
    }
    case 'supply': {
      const parts = [`${units(v.total, decimals)} in total`, `${units(v.circulatingSupply, decimals)} in circulation`]
      if (v.burnedPermanent !== '0') parts.push(`${units(v.burnedPermanent, decimals)} permanently burned`)
      if (v.burnedRevocable !== '0') parts.push(`${units(v.burnedRevocable, decimals)} in a burn place a clawback can still empty`)
      return `${parts.join(', ')}.`
    }
    case 'reserve': {
      if (!v.address || v.role === 'none') return 'No reserve address.'
      const role: Record<string, string> = {
        dex_pool: ' (a DEX pool: in circulation)',
        locker: ' (a locker: in circulation)',
        arc19_cid_pointer: ' (it only points to the metadata, ARC-19)',
        burn: ' (a burn address)',
      }
      return `${short(v.address)} is the reserve and holds ${pct(v.bps)}${role[v.role] ?? ''}${v.managerCanMove ? `; the manager can point the reserve elsewhere${v.role === 'arc19_cid_pointer' ? ', which changes what wallets show' : ''}` : ''}.`
    }
    case 'liquidity':
      if (!v.mainPool) return 'No pool found against ALGO or USDC.'
      return `Main pool on ${PROTOCOL[v.mainPool.protocol] ?? v.mainPool.protocol}, ${typeof v.tvlMicroAlgo === 'string' ? `about ${algo(v.tvlMicroAlgo)} ALGO deep (twice its quote side)` : 'its depth not priced in ALGO'}${v.pools > 1 ? `; ${v.pools} pools read` : ''}.`
    case 'lpLock': {
      const b = v.bps
      const parts: string[] = []
      if (b.burnedPermanent) parts.push(`${pct(b.burnedPermanent)} permanently burned`)
      if (b.burnedRevocable) parts.push(`${pct(b.burnedRevocable)} burned but revocable`)
      if (b.keptByContract) parts.push(`${pct(b.keptByContract)} kept for good by the launch contract, which can take out only what trading fees add`)
      const next = day(v.nextUnlockAt)
      if (b.timeLocked) parts.push(`${pct(b.timeLocked)} locked${next ? `, the first release ${next}` : ''}`)
      if (b.lockExpired) parts.push(`${pct(b.lockExpired)} in expired locks`)
      if (b.stakedInFarm) parts.push(`${pct(b.stakedInFarm)} staked in farms`)
      if (b.smartContractUnclassified) parts.push(`${pct(b.smartContractUnclassified)} in contracts not classified`)
      parts.push(`${pct(b.unlocked)} free to withdraw`)
      return `Of the pool's LP: ${parts.join(', ')}.${v.largestWallet ? ` One account can withdraw ${pct(v.largestWallet.bps)}.` : ''}`
    }
    case 'top10': {
      const extra = v.inLockersUnattributedBps ? ` ${pct(v.inLockersUnattributedBps)} more sits in lockers that do not say whose it is.` : ''
      const without = v.withoutImmutableApplicationsBps
      const apps = typeof without === 'number' && without !== v.bps ? ` Without the immutable applications among them: ${pct(without)}.` : ''
      return `The 10 biggest holders own ${pct(v.bps)} of what circulates.${apps}${extra}`
    }
    case 'creatorShare':
      return `The creator holds ${pct(v.bps)} of the supply${v.excludesReserve ? ', its reserve aside' : ''}.`
    case 'roleAccounts': {
      type Acc = { role: string; signer: string; authAddr: string | null; appVerification?: { appId: string; updatable: boolean | null; deletable: boolean | null; canRekey: boolean | null } }
      const a = (v.accounts ?? []) as Acc[]
      // the roles that set the level: a power role held by an application that is not proven fixed
      const flagged = a.flatMap((x) => {
        const why = ROLE_NAME[x.role] && x.appVerification ? changeable(x.appVerification) : null
        return why ? [`the ${ROLE_NAME[x.role]} is held by application ${x.appVerification!.appId}, ${why}`] : []
      })
      const apps = a.filter((x) => x.signer === 'app').length
      const rekeyed = a.filter((x) => x.authAddr).length
      const checked = `${a.length} role account${a.length === 1 ? '' : 's'} checked${apps ? `, ${apps} held by an application` : ''}${rekeyed ? `, ${rekeyed} rekeyed to another signer` : ''}.`
      if (!flagged.length) return checked
      const s = flagged.join('; ')
      return `${s[0]!.toUpperCase()}${s.slice(1)}. ${checked}`
    }
    case 'age': {
      const created = day(v.assetCreatedAt)
      const made = typeof v.created24h === 'number' ? `its creator made ${v.created24h} asset${v.created24h === 1 ? '' : 's'} in the last 24 hours` : ''
      if (!created) return made ? `Creation date not read; ${made}.` : 'Creation date not read.'
      return `Created ${created}${made ? `; ${made}` : ''}.`
    }
    default:
      return ''
  }
}

const EXPLORER = 'https://explorer.perawallet.app'
const REGISTRY = 'https://github.com/qwoopfun/qwoop/blob/main/packages/asa-risk/registry'
const METHODOLOGY = 'https://github.com/qwoopfun/qwoop/'

/** The report's methodology link, only when it points into the scanner's own repository (otherwise the default). */
export function methodologyHref(url: unknown): string {
  const fallback = `${METHODOLOGY}blob/main/packages/asa-risk/registry/METHODOLOGY-CHANGELOG.md`
  if (typeof url !== 'string' || !url.startsWith(METHODOLOGY)) return fallback
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.host === 'github.com' && u.pathname.startsWith('/qwoopfun/qwoop/') ? u.toString() : fallback
  } catch {
    return fallback
  }
}

/** Where a piece of evidence can be checked, and how it is labelled. */
export function evidenceLink(e: Evidence): { href: string; label: string } | null {
  if (e.kind === 'asset' && /^\d+$/.test(e.ref)) return { href: `${EXPLORER}/asset/${e.ref}/`, label: `asset ${e.ref}` }
  if (e.kind === 'account' && /^[A-Z2-7]{58}$/.test(e.ref)) return { href: `${EXPLORER}/address/${e.ref}/`, label: short(e.ref) }
  if (e.kind === 'application' && /^\d+$/.test(e.ref)) return { href: `${EXPLORER}/application/${e.ref}/`, label: `app ${e.ref}` }
  if (e.kind === 'tx' && /^[A-Z2-7]{52}$/.test(e.ref)) return { href: `${EXPLORER}/tx/${e.ref}/`, label: `tx ${e.ref.slice(0, 6)}…` }
  if (e.kind === 'registry') {
    const file = e.ref.split('#')[0]!
    if (/^[a-z0-9-]+\.(json|md)$/.test(file)) return { href: `${REGISTRY}/${file}`, label: file }
  }
  return null
}

const ISSUES = 'https://github.com/qwoopfun/qwoop/issues/new'

/**
 * A prefilled GitHub issue to dispute one fact of one report (Neon, 20 Dec: a way to contest next to
 * every attention). Built only from values checked here (the asset id, a known fact code, the round,
 * the methodology version); nothing written on chain goes into it.
 */
export function disputeLink(f: RiskFact, r: { assetId: string; evaluatedAtRound: string; methodologyVersion: string }): string | null {
  if (!/^\d+$/.test(r.assetId) || !/^\d+$/.test(r.evaluatedAtRound) || !/^\d+\.\d+\.\d+$/.test(r.methodologyVersion)) return null
  if (!Object.hasOwn(FACT_TITLE, f.code)) return null
  const q = new URLSearchParams({
    title: `Risk scanner: asset ${r.assetId}, ${f.code}`,
    body: [
      `Asset: ${r.assetId}`,
      `Fact: ${f.code} (${f.status === 'ok' ? f.level : f.status})`,
      `Read at round ${r.evaluatedAtRound}, methodology ${r.methodologyVersion}`,
      '',
      'What the report gets wrong, with on-chain evidence (transaction ids, application ids, addresses):',
      '',
    ].join('\n'),
  })
  return `${ISSUES}?${q.toString()}`
}

/** Facts in the order a reader needs them: what needs a look first, then the rest in the report's order. */
export function ordered(facts: RiskFact[]): RiskFact[] {
  const rank = (f: RiskFact) => (f.status !== 'ok' ? 3 : f.level === 'attention' ? 0 : f.level === 'notice' ? 1 : 2)
  return facts.map((f, i) => [f, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([f]) => f)
}
