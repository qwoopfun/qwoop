/**
 * A risk report in words: one sentence per fact. Every line says what the chain shows, never what
 * someone will do with it. No Node APIs here, so a browser can use it too. qwoop.fun/scan shows the
 * same sentences (apps/web/test/risk.test.ts checks that both agree on every recorded report).
 */
import type { AssetKind, Fact, FactCode } from './report.js'

export const FACT_TITLE: Readonly<Record<FactCode, string>> = {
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

export const KIND_LABEL: Readonly<Record<AssetKind, string>> = { fungible: 'Token', nft_1of1: 'NFT (1 of 1)', nft_edition: 'NFT edition', lp_token: 'Pool token (LP)' }

const PROTOCOL: Readonly<Record<string, string>> = { tinyman_v2: 'Tinyman v2', tinyman_v1_1: 'Tinyman v1.1', pact: 'Pact', pact_stableswap: 'Pact stableswap', other: 'another DEX' }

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

// a name on chain is written by anyone: bidi and zero-width characters can fake another one, control
// characters (an escape sequence among them) can redraw a terminal, and a check mark can pass for a badge
const HIDDEN = /[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD]/g
const BADGES = /[\u2611\u2713\u2714\u2705\u{1F5F8}\u{1F6E1}\u{1F510}\u{1F512}\u{1F4AF}\u{1F3C5}\u{1F396}\u{1F947}]\uFE0F?/gu
const CONTROLS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g

/** A name or unit from the chain, safe to print: one line, no bidi, zero-width or control characters, no badge marks. */
export function safeLabel(s: string | null | undefined): string {
  return (s ?? '').replace(HIDDEN, '').replace(CONTROLS, ' ').replace(BADGES, '').replace(/\s+/g, ' ').trim()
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
export function factLine(f: Fact, decimals: number): string {
  if (f.status === 'not_applicable') return 'Does not apply to this asset.'
  if (f.status === 'unavailable') return 'Could not be read this time.'
  // the value's shape is per code (report.ts); a reader may also pass a report parsed from JSON
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const v = (f.value ?? {}) as any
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
      const each = m.map((x) => `its ${x.field === 'unitName' ? 'unit' : 'name'} looks like ${safeLabel(x.unitName || x.name)} (asset ${x.assetId})`)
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

/** Facts in the order a reader needs them: attention, notice, info, then what was not read or does not apply. */
export function orderedFacts<F extends Pick<Fact, 'status' | 'level'>>(facts: readonly F[]): F[] {
  const rank = (f: F) => (f.status !== 'ok' ? 3 : f.level === 'attention' ? 0 : f.level === 'notice' ? 1 : 2)
  return facts.map((f, i) => [f, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([f]) => f)
}
