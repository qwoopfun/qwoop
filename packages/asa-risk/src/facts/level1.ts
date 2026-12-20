/**
 * Level 1 facts: read from the asset alone (its parameters and its config transactions).
 * clawback, freeze, defaultFrozen, manager, metadata, nameCollision, and the asset's kind.
 */
import type { AcfgTx, AssetParams, AssetRead } from '../chain-reader.js'
import type { AssetKind, Evidence, Fact } from '../report.js'
import { type KnownAsset, type KnownIssuer, registry } from '../registry.js'

const assetEvidence = (id: string, round: bigint): Evidence => ({ kind: 'asset', ref: id, round: round.toString() })

export interface RoleValue {
  address: string | null
  /** A publicly known issuer for this address (context only: the right stays real). */
  knownIssuer?: string
}

function issuer(address: string | null, issuers: KnownIssuer[]): string | undefined {
  return address ? issuers.find((i) => i.address === address)?.name : undefined
}

export function clawbackFact(assetId: string, a: AssetRead): Fact<'clawback', RoleValue> {
  const address = a.params.clawback
  const known = issuer(address, registry().issuers)
  return {
    code: 'clawback',
    status: 'ok',
    level: address ? 'attention' : 'info',
    value: { address, ...(known ? { knownIssuer: known } : {}) },
    evidence: [assetEvidence(assetId, a.round)],
    degraded: false,
  }
}

export function freezeFact(assetId: string, a: AssetRead): Fact<'freeze', RoleValue> {
  const address = a.params.freeze
  const known = issuer(address, registry().issuers)
  return {
    code: 'freeze',
    status: 'ok',
    level: address ? 'attention' : 'info',
    value: { address, ...(known ? { knownIssuer: known } : {}) },
    evidence: [assetEvidence(assetId, a.round)],
    degraded: false,
  }
}

export interface DefaultFrozenValue {
  defaultFrozen: boolean
  /** Frozen by default with no freeze and no clawback left: nobody can ever move the tokens. */
  stuckForever: boolean
}

export function defaultFrozenFact(assetId: string, a: AssetRead): Fact<'defaultFrozen', DefaultFrozenValue> {
  const p = a.params
  const stuckForever = p.defaultFrozen && p.freeze === null && p.clawback === null
  return {
    code: 'defaultFrozen',
    status: 'ok',
    level: stuckForever ? 'attention' : p.defaultFrozen ? 'notice' : 'info',
    value: { defaultFrozen: p.defaultFrozen, stuckForever },
    evidence: [assetEvidence(assetId, a.round)],
    degraded: false,
  }
}

export interface ManagerValue {
  address: string | null
  /** Roles the manager can still reassign (an emptied role can never be set again). */
  canReassign: ('reserve' | 'freeze' | 'clawback' | 'manager')[]
  /** The manager can destroy the asset only while the creator holds the whole supply. */
  canDestroyWhenCreatorHoldsAll: boolean
}

export function managerFact(assetId: string, a: AssetRead): Fact<'manager', ManagerValue> {
  const p = a.params
  const canReassign: ManagerValue['canReassign'] = []
  if (p.manager) {
    canReassign.push('manager')
    if (p.reserve) canReassign.push('reserve')
    if (p.freeze) canReassign.push('freeze')
    if (p.clawback) canReassign.push('clawback')
  }
  return {
    code: 'manager',
    status: 'ok',
    level: p.manager && (p.clawback || p.freeze) ? 'attention' : 'info',
    value: { address: p.manager, canReassign, canDestroyWhenCreatorHoldsAll: p.manager !== null },
    evidence: [assetEvidence(assetId, a.round)],
    degraded: false,
  }
}

// ------------------------------------------------------------------------------------------------
// Metadata: ARC-19, ARC-3, ARC-69

export type MetadataStandard = 'ARC-3' | 'ARC-19' | 'ARC-69'

export interface MetadataValue {
  standards: MetadataStandard[]
  /** Can the metadata a wallet shows change? null when it cannot be told (an https URL that may change). */
  mutable: boolean | null
  /** Why, in one code. */
  reason:
    | 'none'
    | 'arc19_manager_and_field'
    | 'arc19_fixed'
    | 'arc69_manager'
    | 'arc69_fixed'
    | 'arc3_ipfs'
    | 'arc3_hash'
    | 'arc3_https_hash'
    | 'arc3_offchain'
  /** For ARC-19, the role its CID lives in. */
  arc19Field?: string
  /** The acfg transaction the ARC-69 metadata was read from. */
  arc69TxId?: string
}

const ARC19 = /^template-ipfs:\/\/\{ipfscid:(0|1):([a-z0-9-]+):([a-z]+):([a-z0-9-]+)\}/

/** A base58btc CIDv0 or a base32/base36 CIDv1 (the multibase prefix decides). Shape only, not a decode. */
export function looksLikeCid(s: string): boolean {
  if (/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(s)) return true
  return /^b[a-z2-7]{50,}$/.test(s) || /^k[0-9a-z]{50,}$/.test(s)
}

function isArc3(p: AssetParams): boolean {
  const url = p.url ?? ''
  return url.endsWith('#arc3') || p.name === 'arc3' || (p.name ?? '').endsWith('@arc3')
}

function arc69Note(tx: AcfgTx): boolean {
  if (!tx.noteB64) return false
  try {
    const j = JSON.parse(Buffer.from(tx.noteB64, 'base64').toString('utf8')) as { standard?: unknown }
    return j !== null && typeof j === 'object' && j.standard === 'arc69'
  } catch {
    return false
  }
}

/**
 * The metadata standards an asset uses and whether what wallets show can change.
 * `acfgs`: the asset's most recent config transactions, newest first (at most 10); `moreAcfgs`: older
 * ones exist that were not read; `creationAcfg`: the creating transaction, read only in that case, as a hint.
 */
export function metadataFact(assetId: string, a: AssetRead, acfgs: AcfgTx[], moreAcfgs: boolean, creationAcfg?: AcfgTx): Fact<'metadata', MetadataValue> {
  const p = a.params
  const url = p.url ?? ''
  const standards: MetadataStandard[] = []
  let value: MetadataValue = { standards, mutable: false, reason: 'none' }
  const evidence: Evidence[] = [assetEvidence(assetId, a.round)]

  const m19 = ARC19.exec(url)
  if (m19) {
    standards.push('ARC-19')
    const field = m19[3]!
    // the creator never changes; any other field can be repointed while the manager and that role exist
    const role = field === 'reserve' ? p.reserve : field === 'manager' ? p.manager : field === 'freeze' ? p.freeze : field === 'clawback' ? p.clawback : field === 'creator' ? null : undefined
    const mutable = field !== 'creator' && p.manager !== null && role !== null
    value = { standards, mutable, reason: mutable ? 'arc19_manager_and_field' : 'arc19_fixed', arc19Field: field }
  }
  const arc3 = isArc3(p)
  if (arc3) {
    standards.push('ARC-3')
    if (!m19) {
      const hash = p.metadataHash !== null && Buffer.from(p.metadataHash, 'base64').some((b) => b !== 0)
      const ipfs = url.startsWith('ipfs://') && looksLikeCid(url.slice(7).split(/[/#?]/)[0]!)
      if (ipfs) value = { standards, mutable: false, reason: 'arc3_ipfs' }
      // a hash pins the content; an https host can still stop serving it
      else if (hash && url.startsWith('https://')) value = { standards, mutable: false, reason: 'arc3_https_hash' }
      else if (hash) value = { standards, mutable: false, reason: 'arc3_hash' }
      else value = { standards, mutable: true, reason: 'arc3_offchain' }
    }
  }
  let arc69 = acfgs.find(arc69Note)
  // older config transactions were not read: the latest ARC-69 note may be among them
  const degraded = !arc69 && moreAcfgs
  if (!arc69 && moreAcfgs && creationAcfg && arc69Note(creationAcfg)) arc69 = creationAcfg
  if (arc69) {
    standards.push('ARC-69')
    evidence.push({ kind: 'tx', ref: arc69.txId, round: arc69.round.toString() })
    if (!m19 && !arc3) value = { standards, mutable: p.manager !== null, reason: p.manager ? 'arc69_manager' : 'arc69_fixed', arc69TxId: arc69.txId }
  }
  return { code: 'metadata', status: 'ok', level: 'info', value, evidence, degraded }
}

// ------------------------------------------------------------------------------------------------
// Names

/**
 * Confusable letters folded to their Latin look-alike: the Cyrillic and Greek letters that render
 * like Latin ones, and digits read as letters. A curated subset of Unicode UTS #39, enough for
 * ticker impersonation; the full table can replace it without changing callers.
 */
const CONFUSABLES: Record<string, string> = {
  а: 'a', в: 'b', с: 'c', ԁ: 'd', е: 'e', һ: 'h', і: 'i', ј: 'j', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', ԛ: 'q', г: 'r', ѕ: 's', т: 't', у: 'y', х: 'x', ш: 'w', ү: 'y', ӏ: 'l', ɡ: 'g',
  α: 'a', β: 'b', ε: 'e', η: 'n', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ω: 'w', ϲ: 'c', ϳ: 'j',
  '0': 'o', '1': 'l', '|': 'l', '$': 's', '5': 's', '€': 'e', ı: 'i', ł: 'l', ø: 'o', đ: 'd',
}

/** NFKC, case-folded, without spaces, zero-width characters and punctuation, confusables folded. */
export function normalizeName(s: string): string {
  const folded = s.normalize('NFKC').toLowerCase()
  let out = ''
  for (const ch of folded) {
    if (/[\s\p{P}\p{Cf}\p{Mn}]/u.test(ch) && ch !== '$') continue
    out += CONFUSABLES[ch] ?? ch
  }
  return out.normalize('NFKD').replace(/\p{Mn}/gu, '')
}

export interface NameCollisionValue {
  matches: { assetId: string; name: string; unitName: string; field: 'name' | 'unitName' }[]
}

export function nameCollisionFact(assetId: string, a: AssetRead, known: KnownAsset[] = registry().knownAssets): Fact<'nameCollision', NameCollisionValue> {
  const mine = [
    ['name', a.params.name],
    ['unitName', a.params.unitName],
  ] as const
  const matches: NameCollisionValue['matches'] = []
  for (const [field, text] of mine) {
    if (!text) continue
    const n = normalizeName(text)
    if (n.length < 2) continue
    for (const k of known) {
      if (k.assetId === assetId) continue
      if (normalizeName(k.name) === n || normalizeName(k.unitName) === n) {
        if (!matches.some((m) => m.assetId === k.assetId && m.field === field)) matches.push({ assetId: k.assetId, name: k.name, unitName: k.unitName, field })
      }
    }
  }
  return {
    code: 'nameCollision',
    status: 'ok',
    level: matches.length ? 'notice' : 'info',
    value: { matches },
    evidence: [assetEvidence(assetId, a.round), ...matches.map((m): Evidence => ({ kind: 'registry', ref: `known-assets.json#${m.assetId}` }))],
    degraded: false,
  }
}

// ------------------------------------------------------------------------------------------------

/** The asset's kind, given whether it is an LP token (decided by the caller from pools). */
export function assetKind(p: AssetParams, isLp: boolean, standards: MetadataStandard[]): AssetKind {
  if (isLp) return 'lp_token'
  if (p.total === 1n && p.decimals === 0) return 'nft_1of1'
  if (p.total <= 10_000n && p.decimals === 0 && standards.length > 0) return 'nft_edition'
  return 'fungible'
}
