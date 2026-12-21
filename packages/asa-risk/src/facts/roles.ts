/**
 * roleAccounts and age. Who signs for each role account and for the creator, whether it is rekeyed,
 * and, when it is an application, whether its program can be updated or deleted.
 */
import { createHash } from 'node:crypto'
import { analyseApproval, disassemble, setsRekeyTo } from '../avm.js'
import type { AccountRead, ApplicationRead, AssetParams, CreatorActivity, SignerEvidence } from '../chain-reader.js'
import type { AppVerification, Evidence, Fact, RoleAccount, SignerType } from '../report.js'
import { registry } from '../registry.js'
import { THRESHOLDS } from '../thresholds.js'

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

/**
 * Programs the registry proves immutable (audited sources, hashes read on mainnet). Both hashes must
 * match: the clear-state program runs code too, inner transactions included.
 */
function registryImmutable(approvalHash: string, clearHash: string): string | null {
  const r = registry()
  for (const l of r.lockers) {
    const hashes = l.programs ? l.programs.map((p) => p.approvalSha256) : [l.approvalSha256]
    if (hashes.includes(approvalHash) && l.clearSha256 === clearHash) return `lp-lockers.json#${l.id}`
  }
  for (const v of r.burnVaults) if (v.approvalSha256 === approvalHash && v.clearSha256 === clearHash) return `burn-vaults.json#${v.id}`
  for (const f of r.tokenFactories) if (f.approvalSha256 === approvalHash && f.clearSha256 === clearHash) return `dex-factories.json#${f.id}`
  return null
}

/** Either program can send the inner transaction that rekeys the application's account. */
function rekeys(app: ApplicationRead): boolean | null {
  const a = setsRekeyTo(app.approvalProgram)
  const c = setsRekeyTo(app.clearStateProgram)
  return a === true || c === true ? true : a === null || c === null ? null : false
}

export function verifyApplication(app: ApplicationRead): AppVerification & { registryRef?: string } {
  const programHash = sha256(app.approvalProgram)
  const clearProgramHash = sha256(app.clearStateProgram)
  const ref = registryImmutable(programHash, clearProgramHash)
  const a = analyseApproval(app.approvalProgram)
  // the registry and the analysis must agree; when they do not, trust neither (null)
  const pick = (v: boolean | null) => (ref && v === false ? false : ref ? null : v)
  return {
    appId: app.appId.toString(),
    updatable: pick(a.updatable),
    deletable: pick(a.deletable),
    programHash,
    clearProgramHash,
    canRekey: rekeys(app),
    verifiedSource: ref ? 'match' : 'unknown',
    ...(ref ? { registryRef: ref } : {}),
  }
}

/** A LogicSig is Falcon when its program uses falcon_verify. */
export function isFalconProgram(logic: Uint8Array): boolean {
  try {
    return disassemble(logic).instrs.some((i) => i.op.name === 'falcon_verify')
  } catch {
    return false
  }
}

function signerOf(e: SignerEvidence | undefined): SignerType {
  if (!e) return 'unknown'
  if (e.signer === 'lsig' && e.logicB64 && isFalconProgram(new Uint8Array(Buffer.from(e.logicB64, 'base64')))) return 'falcon_lsig'
  return e.signer
}

export interface RoleAccountsInput {
  params: AssetParams
  accounts: Map<string, AccountRead | null>
  signers: Map<string, SignerEvidence>
  apps: Map<string, ApplicationRead | null>
  round: bigint
  /** The ARC-19 URL takes its CID from the reserve address (parsed by the metadata fact). */
  arc19OnReserve?: boolean
  /** The metadata wallets show is the manager's latest ARC-69 note (it can rewrite it any time). */
  arc69Manager?: boolean
  /** A role with power is still unknown and the creator's applications were not all read: unsure. */
  unresolved?: boolean
}

export interface RoleAccountsValue {
  accounts: RoleAccount[]
}

const POWER = new Set(['manager', 'freeze', 'clawback'])

export function roleAccountsFact(i: RoleAccountsInput): { fact: Fact<'roleAccounts', RoleAccountsValue>; accounts: RoleAccount[] } {
  const p = i.params
  const roles: [RoleAccount['role'], string | null][] = [
    ['manager', p.manager],
    ['reserve', p.reserve],
    ['freeze', p.freeze],
    ['clawback', p.clawback],
    ['creator', p.creator],
  ]
  const out: RoleAccount[] = []
  const evidence: Evidence[] = []
  let attention = false
  let notice = false
  let degraded = i.unresolved === true
  // the manager reaches holders through a freeze or clawback it can still hand out, or through the
  // metadata wallets show: under ARC-19 with the reserve in the URL (moving the reserve rewrites it)
  // or under ARC-69 (a new note rewrites it). Without these it can still move the manager and the
  // reserve (which changes what counts as circulating: notice, not attention, since no balance
  // moves), and destroy only when the creator holds all. ARC-89 metadata is not read yet.
  const arc19Reserve = i.arc19OnReserve === true && p.reserve !== null
  const reaches = (role: RoleAccount['role']) => role !== 'manager' || p.freeze !== null || p.clawback !== null || arc19Reserve || i.arc69Manager === true
  const judge = (role: RoleAccount['role'], v: RoleAccount['appVerification']) => {
    // an application that can rekey its account can hand its key to anyone: as changeable as an update
    if (!POWER.has(role) || !v || (v.updatable === false && v.deletable === false && v.canRekey === false)) return
    if (reaches(role)) attention = true
    else notice = true
  }
  const describe = (role: RoleAccount['role'], address: string): RoleAccount => {
    const acct = i.accounts.get(address)
    // an auth account is not read (its own auth-addr does not sign for the role)
    if (acct === undefined && role !== 'auth') degraded = true
    // a rekeyed account signs with its auth account's key (one step: rekey is not transitive, so an
    // auth account's own auth-addr does not sign for the role)
    const ev = i.signers.get(role !== 'auth' && acct?.authAddr ? acct.authAddr : address)
    // no evidence at all is a read that failed (an account that never sent is `unknown`, not missing)
    if (ev === undefined) degraded = true
    const signer = signerOf(ev)
    if (ev?.txId && !evidence.some((e) => e.ref === ev.txId)) evidence.push({ kind: 'tx', ref: ev.txId, round: ev.round.toString() })
    const ra: RoleAccount = { role, address, authAddr: acct?.authAddr ?? null, signer }
    if (signer === 'app' && ev?.appId !== undefined) {
      const app = i.apps.get(ev.appId.toString())
      if (app) {
        ra.appVerification = verifyApplication(app)
        if (!evidence.some((e) => e.kind === 'application' && e.ref === app.appId.toString())) evidence.push({ kind: 'application', ref: app.appId.toString(), round: app.round.toString() })
      } else degraded = true
    }
    return ra
  }
  for (const [role, address] of roles) {
    if (!address) continue
    const ra = describe(role, address)
    out.push(ra)
    judge(role, ra.appVerification)
  }
  // the account that signs for a rekeyed one, one step only (rekey is not transitive)
  for (const ra of [...out]) {
    if (ra.authAddr && !out.some((x) => x.role === 'auth' && x.address === ra.authAddr)) {
      const auth = describe('auth', ra.authAddr)
      // already judged with its role: describe() reads the signer behind a rekey. A rekey alone is reported, not weighed
      out.push(auth)
    }
  }
  return {
    fact: {
      code: 'roleAccounts',
      status: 'ok',
      level: attention ? 'attention' : notice ? 'notice' : 'info',
      value: { accounts: out },
      evidence,
      degraded,
    },
    accounts: out,
  }
}

export interface AgeValue {
  assetCreatedAt: string
  creator: string
  creatorAccountCreatedAt: string | null
  /** Null when the creator is an application (an AMM or a factory creates assets by design). */
  created24h: number | null
  created30d: number | null
  destroyed24h: number | null
  destroyed30d: number | null
}

export function ageFact(
  assetId: string,
  i: { creator: string; signer: SignerType; fungible: boolean; isFactory: boolean; assetCreatedAt: Date; creatorCreatedAt: Date | null; now: Date; activity: CreatorActivity | null; roundAt: (round: bigint) => Date; round: bigint },
): Fact<'age', AgeValue> {
  const dayAgo = i.now.getTime() - 86_400_000
  const monthAgo = i.now.getTime() - 30 * 86_400_000
  const count = (xs: { round: bigint }[], since: number) => xs.filter((x) => i.roundAt(x.round).getTime() >= since).length
  const created24h = i.activity ? count(i.activity.created, dayAgo) : null
  // a factory or a collection creates many assets by design
  const ordinary = (i.signer === 'sig' || i.signer === 'unknown') && !i.isFactory && i.fungible
  return {
    code: 'age',
    status: 'ok',
    level: ordinary && created24h !== null && created24h > THRESHOLDS.creatorAssets24hNotice ? 'notice' : 'info',
    value: {
      assetCreatedAt: i.assetCreatedAt.toISOString(),
      creator: i.creator,
      creatorAccountCreatedAt: i.creatorCreatedAt ? i.creatorCreatedAt.toISOString() : null,
      created24h,
      created30d: i.activity ? count(i.activity.created, monthAgo) : null,
      destroyed24h: i.activity ? count(i.activity.destroyed, dayAgo) : null,
      destroyed30d: i.activity ? count(i.activity.destroyed, monthAgo) : null,
    },
    evidence: [{ kind: 'asset', ref: assetId, round: i.round.toString() }, { kind: 'account', ref: i.creator, round: i.round.toString() }],
    degraded: false,
  }
}
