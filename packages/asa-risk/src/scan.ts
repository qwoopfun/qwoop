/**
 * One scan: reads the chain through a ChainReader in three levels (plan §4) and assembles the report.
 * The reader enforces the budget; a fact it cannot finish comes out degraded or unavailable, never
 * as "no risk". Levels: 1 the asset (roles, metadata, names); 2 supply, liquidity, LP locks;
 * 3 the top 10, the role accounts in detail and the age.
 */
import { parseAssetId } from './asset-id.js'
import { type AccountRead, type ApplicationRead, BudgetExceeded, type ChainReader, type Custodian, ReadFailed, type SignerEvidence } from './chain-reader.js'
import { assetKind, clawbackFact, defaultFrozenFact, freezeFact, managerFact, metadataFact, type MetadataValue, nameCollisionFact } from './facts/level1.js'
import { type LpHolder, liquidityFact, lpLockFact, type PoolReading, pricerFrom, tinymanV11PoolAddress, tinymanV2PoolAddress, USDC } from './facts/liquidity.js'
import { ageFact, roleAccountsFact, verifyApplication } from './facts/roles.js'
import { type BurnHolding, bps, creatorShareFact, reserveFact, supplyFact, type Top10Application, top10Fact, withCustody } from './facts/supply.js'
import { applicationAddress, decodeVestigeVault } from './lockers.js'
import { type Fact, type FactCode, notApplicable, type RiskReport, type RoleAccount, SCHEMA_VERSION, type SupplyValue } from './report.js'
import { pactPools, registry } from './registry.js'
import { HOLDER_DIVISOR, THRESHOLDS } from './thresholds.js'
import { readFileSync } from 'node:fs'
import { roundTime } from './time.js'
import { createHash } from 'node:crypto'

export const METHODOLOGY_VERSION = '0.2.0'
export const METHODOLOGY_URL = 'https://github.com/qwoopfun/qwoop/blob/main/packages/asa-risk/registry/METHODOLOGY-CHANGELOG.md'
export const DISCLAIMER =
  'Facts read from the Algorand chain at the round shown, each with its evidence. Not financial advice and not a verdict on any project: a right someone holds is not a claim they will use it.'

const b64key = (s: string) => Buffer.from(s, 'utf8').toString('base64')
/** Tinyman v1.1's key for what the pool owes its users in an asset: 'o' + the asset id, 8 bytes big-endian. */
const owedKey = (assetId: bigint) => {
  const b = Buffer.alloc(9)
  b.write('o', 0, 'latin1')
  b.writeBigUInt64BE(assetId, 1)
  return b.toString('base64')
}
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
/** Rounds in 30 days at Algorand's ~2.8 s per round (activity is counted by round, not by clock). */
const ROUNDS_30D = 925_714n
/** Facts in the report, always in this order. */
const FACT_ORDER: FactCode[] = ['clawback', 'freeze', 'defaultFrozen', 'manager', 'metadata', 'nameCollision', 'supply', 'reserve', 'liquidity', 'lpLock', 'top10', 'creatorShare', 'roleAccounts', 'age']
/** The biggest holders checked for being applications, at most. */
const MAX_APPLICATION_CHECKS = 5
/** Applications of the creator read to recognise a role on one that never signed (one page). */
const CREATED_APPS_PAGE = 100
/** Lockers read live per LP, biggest first: Vestige vaults (the rest from the archive), TinyLock escrows. */
const MAX_VAULT_READS = 4
const MAX_ESCROW_READS = 6

let lists: { vestigeArchive: Map<string, { burn: boolean | null; nextRelease: bigint | null; owner: string | null }>; vestige: Map<string, string[]>; tinylock: Set<string> } | null = null
function lockLists() {
  if (lists) return lists
  const read = (f: string) => JSON.parse(readFileSync(new URL(`../registry/${f}`, import.meta.url), 'utf8'))
  const vestige = new Map<string, string[]>()
  const vestigeArchive = new Map<string, { burn: boolean | null; nextRelease: bigint | null; owner: string | null }>()
  for (const [appId, assetId, burn, nextRelease, , owner] of read('vestige-vaults.json').vaults as [string, string, number | null, string | null, unknown, string | null][]) {
    vestige.set(assetId, [...(vestige.get(assetId) ?? []), appId])
    vestigeArchive.set(appId, { burn: burn === null ? null : burn === 1, nextRelease: nextRelease === null ? null : BigInt(nextRelease), owner: owner ?? null })
  }
  const tinylock = new Set<string>((read('tinylock-escrows.json').escrows as [string, string][]).map(([address]) => address))
  lists = { vestige, vestigeArchive, tinylock }
  return lists
}

const unavailable = <C extends FactCode>(code: C, ref: string): Fact<C> => ({ code, status: 'unavailable', evidence: [{ kind: 'asset', ref }], degraded: true })
const na = <C extends FactCode>(code: C, ref: string): Fact<C> => ({ code, status: 'not_applicable', evidence: [{ kind: 'asset', ref }], degraded: false })

export class NonCanonicalAssetId extends Error {}

export interface ScanOptions {
  now?: Date
}

/** Scans one asset. Returns null when the asset does not exist. */
/** Evidence for owners a caller reported (getCustody): the locker's account, and who said whose it is. */
const custodyEvidence = (custody: Custodian[], round: bigint) =>
  custody.filter((c) => c.owners.size > 0).map((c) => ({ kind: 'account' as const, ref: c.locker, round: round.toString(), note: `owners as reported by ${c.source ?? 'the caller'} at this round` }))

export async function scan(reader: ChainReader, rawAssetId: string, opts: ScanOptions = {}): Promise<RiskReport | null> {
  const parsed = parseAssetId(rawAssetId)
  if (!parsed) throw new NonCanonicalAssetId(`not a canonical asset id: ${rawAssetId}`)
  const id = parsed.id
  const ref = parsed.canonical
  const asset = await reader.getAsset(id)
  if (!asset) return null
  const now = opts.now ?? new Date()
  const nowSec = BigInt(Math.floor(now.getTime() / 1000))
  const p = asset.params
  const round = asset.round
  const reg = registry()
  const facts = new Map<FactCode, Fact>()
  const put = (f: Fact) => facts.set(f.code, f)
  let over = false
  // run a read; a budget overrun gives undefined and marks the scan
  async function tryRead<T>(f: () => Promise<T>): Promise<T | undefined> {
    try {
      return await f()
    } catch (e) {
      if (e instanceof BudgetExceeded || e instanceof ReadFailed) {
        over = true
        return undefined
      }
      throw e
    }
  }
  const accounts = new Map<string, AccountRead | null>()
  const account = async (a: string) => {
    if (!accounts.has(a)) {
      const r = await tryRead(() => reader.getAccount(a))
      if (r === undefined) return undefined
      accounts.set(a, r)
    }
    return accounts.get(a) ?? null
  }
  // who signs, and nothing else: a full read is reused when there is one
  const lightAccounts = new Map<string, AccountRead | null>()
  const accountLight = async (a: string) => {
    if (accounts.has(a)) return accounts.get(a) ?? null
    if (!lightAccounts.has(a)) {
      const r = await tryRead(() => reader.getAccount(a, { light: true }))
      if (r === undefined) return undefined
      lightAccounts.set(a, r)
    }
    return lightAccounts.get(a) ?? null
  }
  const anyAccount = (a: string) => (accounts.has(a) ? accounts.get(a) : lightAccounts.get(a))
  const apps = new Map<string, ApplicationRead | null>()
  const application = async (appId: bigint) => {
    const k = appId.toString()
    if (!apps.has(k)) {
      const r = await tryRead(() => reader.getApplication(appId))
      if (r === undefined) return undefined
      apps.set(k, r)
    }
    return apps.get(k) ?? null
  }

  // ---- level 1 ----------------------------------------------------------------------------------
  put(clawbackFact(ref, asset))
  put(freezeFact(ref, asset))
  put(defaultFrozenFact(ref, asset))
  put(managerFact(ref, asset))
  const acfg = await tryRead(() => reader.getRecentAcfgTxs(id, 10))
  let creationAcfg
  if (acfg?.more && !acfg.txs.some((t) => t.noteB64)) creationAcfg = (await tryRead(() => reader.getAcfgAt(id, asset.createdAtRound))) ?? undefined
  const metadata = metadataFact(ref, asset, acfg?.txs ?? [], acfg ? acfg.more : true, creationAcfg)
  if (!acfg) metadata.degraded = true
  put(metadata)
  put(nameCollisionFact(ref, asset))

  // is it an LP token? Pact by list, Tinyman v2 by the creator's local state on the validator,
  // Tinyman v1.1 by its unit name (its LogicSig fixes it) and the creator being that pair's pool
  const pactRow = pactPools().pools.find((r) => r[3] === ref)
  let parentPool: RiskReport['parentPool']
  // the read that would tell an LP token failed: its kind, and every fact that depends on it, is not sure
  let kindUnsure = false
  if (pactRow) parentPool = { address: pactRow[2], protocol: pactRow[0] === 'pact' ? 'pact' : 'pact_stableswap' }
  else if (p.creator === applicationAddress(reg.tinymanValidator) && p.reserve) {
    // Tinyman v2 creates the LP from the validator and makes the pool its reserve
    const pool = await account(p.reserve)
    if (pool === undefined) kindUnsure = true
    const ls = pool?.appsLocalState.find((s) => s.appId === reg.tinymanValidator)
    if (ls && ls.keyValue[b64key('pool_token_asset_id')] === id) parentPool = { address: p.reserve, protocol: 'tinyman_v2' }
  } else if (p.unitName === 'TMPOOL11' && p.creator) {
    const pool = await account(p.creator)
    if (pool === undefined) kindUnsure = true
    const kv = pool?.appsLocalState.find((s) => s.appId === reg.tinymanV11Validator)?.keyValue
    const [a1, a2] = [kv?.[b64key('a1')], kv?.[b64key('a2')]]
    if (kv && kv[b64key('lt')] === id && typeof a1 === 'bigint' && typeof a2 === 'bigint' && tinymanV11PoolAddress(reg.tinymanV11Validator, a1, a2) === p.creator) parentPool = { address: p.creator, protocol: 'tinyman_v1_1' }
  }
  const md = metadata.value as MetadataValue
  const kind = assetKind(p, parentPool !== undefined, md.standards)

  const report = (): RiskReport => {
    // an LP token judged as a token: the facts that read it as one are partial
    if (kindUnsure) for (const c of ['supply', 'reserve', 'top10', 'creatorShare', 'liquidity', 'lpLock'] as const) {
      const f = facts.get(c)
      if (f && f.status !== 'not_applicable') f.degraded = true
    }
    const list = [...facts.values()].sort((a, b) => FACT_ORDER.indexOf(a.code) - FACT_ORDER.indexOf(b.code))
    return {
      schemaVersion: SCHEMA_VERSION,
      methodologyVersion: METHODOLOGY_VERSION,
      evaluatedAtRound: round.toString(),
      evaluatedAt: now.toISOString(),
      assetId: ref,
      assetState: asset.deleted ? 'destroyed' : 'active',
      assetKind: kind,
      ...(parentPool ? { parentPool } : {}),
      facts: list,
      roleAccounts: roleAccountsOut,
      extensions: {},
      counts: { attention: list.filter((f) => f.status === 'ok' && f.level === 'attention').length, notice: list.filter((f) => f.status === 'ok' && f.level === 'notice').length },
      disclaimer: DISCLAIMER,
      methodologyUrl: METHODOLOGY_URL,
    }
  }
  let roleAccountsOut: RoleAccount[] = []

  if (asset.deleted) {
    for (const c of notApplicable(kind, { destroyed: true, hasPool: false, circulatingZero: true })) put(na(c, ref))
    put(na('roleAccounts', ref))
    return report()
  }

  // ---- level 2: pools, supply ------------------------------------------------------------------
  const pools: PoolReading[] = []
  let poolsComplete = true
  if (kind !== 'lp_token') {
    if (reader.getPools) {
      const refs = await tryRead(() => reader.getPools!(id))
      if (refs) for (const r of refs) pools.push({ protocol: r.protocol, address: r.address, ...(r.appId !== undefined ? { appId: r.appId } : {}), lpAssetId: r.lpAssetId, quoteAssetId: r.quoteAssetId, reserveToken: r.reserveAsset, reserveQuote: r.reserveQuote, issued: r.issued ?? 0n })
      else poolsComplete = false
    } else {
      const quotes = [0n, USDC].filter((q) => q !== id)
      const quotesV11 = id === 0n ? [] : [0n]
      const [read, readV11] = await Promise.all([
        Promise.all(quotes.map((q) => account(tinymanV2PoolAddress(reg.tinymanValidator, id, q)))),
        // v1.1 against ALGO only: its USDC pools hold almost nothing, and each read costs the budget
        Promise.all(quotesV11.map((q) => account(tinymanV11PoolAddress(reg.tinymanV11Validator, id, q)))),
      ])
      for (const [n, quote] of quotes.entries()) {
        const addr = tinymanV2PoolAddress(reg.tinymanValidator, id, quote)
        const acct = read[n]
        if (acct === undefined) {
          poolsComplete = false
          continue
        }
        const ls = acct?.appsLocalState.find((s) => s.appId === reg.tinymanValidator)
        if (!ls) continue
        const kv = ls.keyValue
        const u = (k: string) => (typeof kv[b64key(k)] === 'bigint' ? (kv[b64key(k)] as bigint) : 0n)
        const tokenIsFirst = id > quote
        pools.push({
          protocol: 'tinyman_v2',
          address: addr,
          appId: reg.tinymanValidator,
          lpAssetId: u('pool_token_asset_id'),
          quoteAssetId: quote,
          reserveToken: tokenIsFirst ? u('asset_1_reserves') : u('asset_2_reserves'),
          reserveQuote: tokenIsFirst ? u('asset_2_reserves') : u('asset_1_reserves'),
          issued: u('issued_pool_tokens'),
        })
      }
      // Tinyman v1.1 (retired, its pools still live): a1 > a2, s1 and s2 their reserves
      for (const [n, quote] of quotesV11.entries()) {
        const acct = readV11[n]
        if (acct === undefined) {
          poolsComplete = false
          continue
        }
        const kv = acct?.appsLocalState.find((s) => s.appId === reg.tinymanV11Validator)?.keyValue
        if (!kv) continue
        const u = (k: string) => (typeof kv[k] === 'bigint' ? (kv[k] as bigint) : 0n)
        const lt = u(b64key('lt'))
        // a pool never bootstrapped, or one whose assets are not this pair, is not a pool
        if (lt === 0n || u(b64key('a1')) !== (id > quote ? id : quote) || u(b64key('a2')) !== (id > quote ? quote : id)) continue
        const tokenIsFirst = id > quote
        pools.push({
          protocol: 'tinyman_v1_1',
          address: tinymanV11PoolAddress(reg.tinymanV11Validator, id, quote),
          appId: reg.tinymanV11Validator,
          lpAssetId: lt,
          quoteAssetId: quote,
          reserveToken: tokenIsFirst ? u(b64key('s1')) : u(b64key('s2')),
          reserveQuote: tokenIsFirst ? u(b64key('s2')) : u(b64key('s1')),
          issued: u(b64key('ilt')),
          // the pool's 'o' + LP id is what its users may still redeem plus the 1000 LP the first mint
          // locked for good (the validator writes both there); only the first part is theirs
          owedInPool: u(owedKey(lt)) > reg.tinymanV11LockedPoolTokens ? u(owedKey(lt)) - reg.tinymanV11LockedPoolTokens : 0n,
        })
      }
      // Pact pools against ALGO or USDC, from the list (their state: A, B, L)
      const pactRows = pactPools().pools.filter((r) => (r[4] === ref && (r[5] === '0' || r[5] === USDC.toString())) || (r[5] === ref && (r[4] === '0' || r[4] === USDC.toString()))).slice(0, 2)
      const pactApps = await Promise.all(pactRows.map((r) => application(BigInt(r[1]))))
      for (const [n, r] of pactRows.entries()) {
        const app = pactApps[n]
        if (app === undefined) {
          poolsComplete = false
          continue
        }
        if (!app || app.deleted) continue
        const g = (k: string) => (typeof app.globalState[b64key(k)] === 'bigint' ? (app.globalState[b64key(k)] as bigint) : 0n)
        // CONFIG starts with the ids of asset A and asset B as uint64: A and B are the reserves in
        // that order (not the order of the pool list, which came from elsewhere)
        const cfg = app.globalState[b64key('CONFIG')]
        const raw = typeof cfg === 'string' ? Buffer.from(cfg, 'base64') : null
        const quote = BigInt(r[4] === ref ? r[5] : r[4])
        if (!raw || raw.length < 16) {
          poolsComplete = false
          continue
        }
        const idA = raw.readBigUInt64BE(0)
        const idB = raw.readBigUInt64BE(8)
        if (!((idA === id && idB === quote) || (idB === id && idA === quote))) {
          poolsComplete = false
          continue
        }
        const tokenIsA = idA === id
        pools.push({
          protocol: r[0] === 'pact' ? 'pact' : 'pact_stableswap',
          address: r[2],
          appId: BigInt(r[1]),
          lpAssetId: BigInt(r[3]),
          quoteAssetId: quote,
          reserveToken: tokenIsA ? g('A') : g('B'),
          reserveQuote: tokenIsA ? g('B') : g('A'),
          issued: g('L'),
        })
      }
    }
  }
  const poolAddresses = new Set(pools.map((x) => x.address))

  // a reserve not opted in (or never funded) holds none; undefined is a read the budget refused
  const reserveRead = p.reserve ? await tryRead(() => reader.getAssetBalance(p.reserve!, id)) : 0n
  const reserveBalance = reserveRead === undefined ? null : (reserveRead ?? 0n)
  const minRead = p.total - (reserveBalance ?? 0n) > 0n ? (p.total - (reserveBalance ?? 0n)) / HOLDER_DIVISOR : 0n
  const holders = await tryRead(() => reader.getHoldersAbove(id, minRead, 3))
  // custody is read as of the holder list's round; with no list there is nothing to give it back to.
  // A caller that cannot answer for that round (ReadFailed) leaves the facts using it partial: it is
  // not a node read, so it marks nothing else. Started now and awaited in level 3, so a caller that
  // waits for its own data does not hold up the node reads in between
  const custodyRead: Promise<Custodian[] | null> = !reader.getCustody
    ? Promise.resolve([])
    : !holders
      ? Promise.resolve(null)
      : reader.getCustody(id, holders.round).catch((e: unknown) => {
          if (e instanceof ReadFailed) return null
          throw e
        })
  // handled here too, so a failure before level 3 is not an unhandled rejection (it is awaited there)
  custodyRead.catch(() => {})
  const balanceOf = new Map<string, bigint>((holders?.holders ?? []).map((h) => [h.address, h.amount]))

  // burn places among the holders, verified live (both hashes, no auth-addr)
  const burns: BurnHolding[] = []
  for (const v of reg.burnVaults) {
    if (v.kind !== 'application' || !v.appId) continue
    const addr = applicationAddress(BigInt(v.appId))
    const amount = balanceOf.get(addr)
    if (!amount) continue
    const app = await application(BigInt(v.appId))
    const acct = await accountLight(addr)
    if (app && acct && acct.authAddr === null && sha256(app.approvalProgram) === v.approvalSha256 && sha256(app.clearStateProgram) === v.clearSha256) burns.push({ address: addr, amount, registryId: v.id })
  }
  const burnSet = new Set(burns.map((b) => b.address))

  // lockers: Qwoop Locker, Vestige vaults of this asset, TinyLock escrows
  const lockerAddresses = new Set<string>()
  for (const l of reg.lockers) if (l.appId) lockerAddresses.add(applicationAddress(BigInt(l.appId)))
  for (const appId of lockLists().vestige.get(ref) ?? []) lockerAddresses.add(applicationAddress(BigInt(appId)))
  for (const h of holders?.holders ?? []) if (lockLists().tinylock.has(h.address)) lockerAddresses.add(h.address)

  // a 1/1's unit is in circulation wherever it sits, the reserve included
  const nft1 = kind === 'nft_1of1'
  // the reserve is a convention: one pointed at a pool or a locker of this asset does not take what
  // they hold out of circulation (an LP's own pool is its real reserve)
  const reserveIsPool = p.reserve !== null && poolAddresses.has(p.reserve) && !(parentPool && p.reserve === parentPool.address)
  const reserveInCirculation = reserveIsPool || (p.reserve !== null && lockerAddresses.has(p.reserve))
  if (reserveBalance === null || !holders) {
    put(unavailable('supply', ref))
    put(nft1 ? na('reserve', ref) : unavailable('reserve', ref))
  } else if (nft1) {
    put(supplyFact(ref, { params: p, reserveBalance: 0n, burns, round }))
    put(na('reserve', ref))
  } else if (parentPool && p.reserve === parentPool.address) {
    // an LP's reserve is its pool, which holds the LP not yet issued
    put(supplyFact(ref, { params: p, reserveBalance, burns, round }))
    put(na('reserve', ref))
  } else {
    put(supplyFact(ref, { params: p, reserveBalance, reserveInCirculation, burns, round }))
    put(
      reserveFact(ref, p, reserveBalance, {
        arc19OnReserve: md.arc19Field === 'reserve',
        isBurn: p.reserve !== null && burnSet.has(p.reserve),
        isLocker: p.reserve !== null && lockerAddresses.has(p.reserve),
        isPool: reserveIsPool,
        knownIssuer: p.reserve !== null && reg.issuers.some((i) => i.address === p.reserve),
        round,
      }),
    )
  }
  const supply = facts.get('supply')?.value as SupplyValue | undefined
  const circulating = supply ? BigInt(supply.circulatingSupply) : null
  const burnedPermanent = supply ? BigInt(supply.burnedPermanent) : 0n

  // a launchpad's token still in its factory: the curve keeps its buyers and its ALGO in its own
  // state, which only the launchpad's data (getPools, getCustody) shows
  const curveAddress = reg.tokenFactories.some((f) => applicationAddress(BigInt(f.appId)) === p.creator) ? p.creator : null
  const onCurve = curveAddress !== null && (balanceOf.get(curveAddress) ?? 0n) > 0n

  // liquidity and the main pool's LP
  const hasPool = pools.length > 0
  const naSet = notApplicable(kind, { destroyed: false, hasPool, circulatingZero: circulating === 0n, circulating })
  if (naSet.has('liquidity')) {
    put(na('liquidity', ref))
    put(na('lpLock', ref))
  } else if (!hasPool && onCurve) {
    put(unavailable('liquidity', ref))
    put(na('lpLock', ref))
  } else {
    let pricer = pricerFrom([])
    if (pools.some((x) => x.quoteAssetId === USDC)) {
      const addr = tinymanV2PoolAddress(reg.tinymanValidator, USDC, 0n)
      const usdcPool = await account(addr)
      const kv = usdcPool?.appsLocalState.find((s) => s.appId === reg.tinymanValidator)?.keyValue
      if (kv) pricer = pricerFrom([{ quoteAssetId: USDC, reserveQuote: kv[b64key('asset_1_reserves')] as bigint, reserveAlgo: kv[b64key('asset_2_reserves')] as bigint }])
    }
    const liq = liquidityFact(ref, p, pools, pricer, round)
    if (!poolsComplete) liq.fact.degraded = true
    put(liq.fact)
    if (naSet.has('lpLock') || !liq.main) put(na('lpLock', ref))
    else put(await lpLock(liq.main))
  }

  async function lpLock(main: PoolReading): Promise<Fact> {
    const lpRef = main.lpAssetId.toString()
    const lp = await tryRead(() => reader.getAsset(main.lpAssetId))
    const poolBal = await tryRead(() => reader.getAssetBalance(main.address, main.lpAssetId))
    if (!lp || poolBal === undefined || poolBal === null) return unavailable('lpLock', lpRef)
    const external = lp.params.total - poolBal
    const lpHolders = await tryRead(() => reader.getHoldersAbove(main.lpAssetId, external > 0n ? external / HOLDER_DIVISOR : 0n, 1))
    if (!lpHolders) return unavailable('lpLock', lpRef)
    const locks = reader.getLocks ? ((await tryRead(() => reader.getLocks!(main.lpAssetId))) ?? []) : []
    const vestige = new Map((lockLists().vestige.get(lpRef) ?? []).map((appId) => [applicationAddress(BigInt(appId)), BigInt(appId)]))
    const out: LpHolder[] = []
    let partial = lpHolders.truncated
    // LP spread over many vaults or escrows: the biggest are read, together; the rest stay
    // unclassified and the fact says it is partial
    const biggest = [...lpHolders.holders].sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))
    const readVaults = new Set(biggest.filter((h) => vestige.has(h.address)).slice(0, MAX_VAULT_READS).map((h) => h.address))
    const readEscrows = new Set(biggest.filter((h) => lockLists().tinylock.has(h.address)).slice(0, MAX_ESCROW_READS).map((h) => h.address))
    await Promise.all([...[...readVaults].map((a) => application(vestige.get(a)!)), ...[...readEscrows].map((a) => account(a))])
    for (const h of lpHolders.holders) {
      if (h.address === main.address) continue
      const burn = reg.burnVaults.find((v) => v.appId && applicationAddress(BigInt(v.appId)) === h.address)
      if (burn) {
        const app = await application(BigInt(burn.appId!))
        const acct = await accountLight(h.address)
        const ok = app && acct && acct.authAddr === null && sha256(app.approvalProgram) === burn.approvalSha256 && sha256(app.clearStateProgram) === burn.clearSha256
        out.push({ address: h.address, amount: h.amount, kind: ok ? 'burned_permanent' : 'contract_unclassified', evidence: { kind: 'registry', ref: `burn-vaults.json#${burn.id}` } })
        continue
      }
      // a launch contract that keeps the LP for good, by a rule its verified program enforces
      const keeper = reg.tokenFactories.find((x) => x.lpRule !== undefined && applicationAddress(BigInt(x.appId)) === h.address)
      if (keeper) {
        const app = await application(BigInt(keeper.appId))
        const acct = await accountLight(h.address)
        const ok = app && acct && acct.authAddr === null && sha256(app.approvalProgram) === keeper.approvalSha256 && sha256(app.clearStateProgram) === keeper.clearSha256
        if (!app || !acct) partial = true
        out.push({ address: h.address, amount: h.amount, kind: ok ? 'kept_by_contract' : 'contract_unclassified', evidence: { kind: 'registry', ref: `dex-factories.json#${keeper.id}` } })
        continue
      }
      const mine = locks.filter((l) => l.address === h.address)
      if (mine.length) {
        // what the locker records, never more than it holds
        let left = h.amount
        for (const l of mine) {
          const amount = l.amount < left ? l.amount : left
          left -= amount
          if (amount === 0n) continue
          const kind = l.unlockAt === null ? 'burned_permanent' : l.unlockAt > nowSec ? 'time_locked' : 'lock_expired'
          out.push({ address: h.address, amount, kind, ...(l.unlockAt !== null ? { unlockAt: l.unlockAt } : {}), ...(l.owner ? { owner: l.owner } : {}), evidence: { kind: 'registry', ref: `lp-lockers.json#${l.lockerId}` } })
        }
        if (left > 0n) out.push({ address: h.address, amount: left, kind: 'contract_unclassified' })
        continue
      }
      // a locker many people share, and no list of its locks: in a contract, but until when is not known here
      const locker = reg.lockers.find((l) => l.custody === 'application_account' && l.appId !== null && applicationAddress(BigInt(l.appId)) === h.address)
      if (locker) {
        out.push({ address: h.address, amount: h.amount, kind: 'contract_unclassified', evidence: { kind: 'registry', ref: `lp-lockers.json#${locker.id}` } })
        partial = true
        continue
      }
      const vaultId = vestige.get(h.address)
      if (vaultId !== undefined && !readVaults.has(h.address)) {
        // from the archive: a burn vault never releases; a claim since only moves the next release later
        const a = lockLists().vestigeArchive.get(vaultId.toString())
        const evidence = { kind: 'registry' as const, ref: `vestige-vaults.json#${vaultId}` }
        if (!a || a.burn === null) {
          out.push({ address: h.address, amount: h.amount, kind: 'contract_unclassified' })
          partial = true
        } else if (a.burn) out.push({ address: h.address, amount: h.amount, kind: 'burned_permanent', evidence })
        else if (a.nextRelease !== null && a.nextRelease > nowSec) out.push({ address: h.address, amount: h.amount, kind: 'time_locked', unlockAt: a.nextRelease, ...(a.owner ? { owner: a.owner } : {}), evidence })
        else out.push({ address: h.address, amount: h.amount, kind: 'lock_expired', ...(a.owner ? { owner: a.owner } : {}), evidence })
        continue
      }
      if (lockLists().tinylock.has(h.address) && !readEscrows.has(h.address)) {
        out.push({ address: h.address, amount: h.amount, kind: 'contract_unclassified' })
        partial = true
        continue
      }
      if (vaultId !== undefined) {
        const app = await application(vaultId)
        const v = app ? decodeVestigeVault(sha256(app.approvalProgram), app.globalState) : null
        if (!app) partial = true
        if (v && v.assetId === main.lpAssetId) {
          const kind = v.burn ? 'burned_permanent' : v.unlockAt !== null && v.unlockAt > nowSec ? 'time_locked' : 'lock_expired'
          out.push({ address: h.address, amount: h.amount, kind, ...(v.unlockAt !== null && !v.burn ? { unlockAt: v.unlockAt } : {}), ...(v.owner ? { owner: v.owner } : {}), evidence: { kind: 'application', ref: vaultId.toString(), round: app!.round.toString() } })
        } else out.push({ address: h.address, amount: h.amount, kind: 'contract_unclassified' })
        continue
      }
      if (lockLists().tinylock.has(h.address)) {
        const acct = await account(h.address)
        const ls = acct?.appsLocalState.find((s) => reg.lockers.some((l) => l.custody === 'logicsig_escrow_per_lock' && l.appId === s.appId.toString()))
        const t = ls?.keyValue[b64key('time')]
        if (!acct) partial = true
        // an escrow someone can sign for (rekeyed) is not a lock
        const kind = acct && acct.authAddr === null && typeof t === 'bigint' && t > nowSec ? 'time_locked' : 'contract_unclassified'
        out.push({ address: h.address, amount: h.amount, kind, ...(kind === 'time_locked' ? { unlockAt: t as bigint } : {}), evidence: { kind: 'account', ref: h.address, round: lpHolders.round.toString() } })
        continue
      }
      if (reg.farms.some((f) => f.address === h.address || (f.appId && applicationAddress(BigInt(f.appId)) === h.address))) {
        out.push({ address: h.address, amount: h.amount, kind: 'farm' })
        continue
      }
      out.push({ address: h.address, amount: h.amount, kind: 'wallet' })
    }
    const f = lpLockFact({ pool: main, lpParams: lp.params, lpTotal: lp.params.total, poolLpBalance: poolBal, minimumLocked: main.protocol === 'tinyman_v2' ? reg.tinymanLockedPoolTokens : main.protocol === 'tinyman_v1_1' ? reg.tinymanV11LockedPoolTokens : 0n, holders: out, now: nowSec, round: lpHolders.round, truncated: partial })
    return f
  }

  // ---- level 3: top 10, creator, role accounts, age --------------------------------------------
  const custody = await custodyRead
  const curveUnseen = onCurve && !(custody ?? []).some((c) => c.locker === curveAddress)
  // what the creator may keep on such a curve, as a share of what can exist
  const curveBps = curveUnseen ? bps(balanceOf.get(curveAddress!)!, p.total - burnedPermanent) : 0
  const factory = reg.tokenFactories.find((f) => applicationAddress(BigInt(f.appId)) === p.creator)
  const excluded = new Set<string>([...poolAddresses, ...burnSet, ...lockerAddresses, ...(p.reserve ? [p.reserve] : []), ...reg.tokenFactories.map((f) => applicationAddress(BigInt(f.appId)))])

  let realCreator: string | null = p.creator
  let resolvedFrom: string | undefined
  if (factory) {
    resolvedFrom = p.creator
    if (reader.resolveFactoryCreator) realCreator = (await tryRead(() => reader.resolveFactoryCreator!(id))) ?? null
    else {
      // whoever called the factory in the transaction that created the asset
      // (the recent configs hold it when they are all of them: they run newest first)
      const creation = creationAcfg ?? (acfg && !acfg.more ? acfg.txs.at(-1) : undefined) ?? (await tryRead(() => reader.getAcfgAt(id, asset.createdAtRound)))
      const viaFactory = creation?.params !== undefined && creation.root?.appId === BigInt(factory.appId)
      realCreator = viaFactory ? creation!.root!.sender : null
    }
  }
  if (naSet.has('creatorShare')) put(na('creatorShare', ref))
  // the creator's locked first buy and any balance it keeps on the curve are in the curve's state:
  // past the attention line that unknown could change the level, under it the fact is partial
  else if (!holders || curveBps >= THRESHOLDS.creatorAttentionBps) put(unavailable('creatorShare', ref))
  else {
    const wallets = withCustody(holders.holders, custody ?? [])
    let amount = realCreator ? wallets.get(realCreator) : 0n
    if (realCreator && amount === undefined) {
      // not opted in (null) holds none; undefined is a read that failed
      const read = await tryRead(() => reader.getAssetBalance(realCreator!, id))
      amount = read === undefined ? undefined : (read ?? 0n)
    }
    // a creator that is also the reserve: its reserve is judged by the reserve fact, not counted twice
    const isReserve = realCreator !== null && realCreator === p.reserve
    if (amount === undefined && realCreator) put(unavailable('creatorShare', ref))
    else {
      const f = creatorShareFact(ref, p, burnedPermanent, { address: realCreator, ...(resolvedFrom ? { resolvedFrom } : {}), amount: isReserve ? 0n : (amount ?? 0n), excludesReserve: isReserve, round })
      if (curveBps > 0) f.degraded = true
      // what a locker keeps for the creator counts as the creator's: say who reported it
      if (f.status === 'ok' && realCreator) f.evidence.push(...custodyEvidence((custody ?? []).filter((c) => (c.owners.get(realCreator!) ?? 0n) > 0n), holders.round))
      put(f)
    }
  }

  // role accounts: who signs, rekeys, applications
  const roleAddresses = [...new Set([p.manager, p.reserve, p.freeze, p.clawback, p.creator].filter((x): x is string => x !== null))]
  const signers = new Map<string, SignerEvidence>()
  await Promise.all(roleAddresses.map((a) => accountLight(a)))
  const appSigner = (a: string): SignerEvidence | undefined => {
    const appOfAddr = [...apps.values()].find((x) => x && applicationAddress(x.appId) === a)
    if (appOfAddr) return { signer: 'app', appId: appOfAddr.appId, round }
    const factoryApp = reg.tokenFactories.find((f) => applicationAddress(BigInt(f.appId)) === a)
    if (factoryApp) return { signer: 'app', appId: BigInt(factoryApp.appId), round }
    if (applicationAddress(reg.tinymanValidator) === a) return { signer: 'app', appId: reg.tinymanValidator, round }
    // an immutable application account in the registry: its id is known without a read
    const entry = reg.applicationAccounts.get(a)
    if (entry) return { signer: 'app', appId: BigInt(entry.appId), round }
    return undefined
  }
  // a rekeyed account signs with its auth account: that one's evidence is the one that matters
  const toProbe = new Map<string, string | undefined>()
  for (const a of roleAddresses) {
    const acct = await accountLight(a)
    // an ARC-19 pointer or an empty, unused account has nothing to sign
    // (recorded as unknown, so the fact does not take them for a failed read)
    if ((a === p.reserve && md.arc19Field === 'reserve' && reserveBalance === 0n) || acct === null) {
      signers.set(a, { signer: 'unknown', round })
      continue
    }
    const target = acct?.authAddr ?? a
    const known = appSigner(target)
    if (known) signers.set(target, known)
    else if (!toProbe.has(target) || toProbe.get(target) === undefined) toProbe.set(target, acct?.authAddr ? a : toProbe.get(target))
  }
  await Promise.all(
    [...toProbe].map(async ([a, from]) => {
      const ev = await tryRead(() => reader.getAccountSignerEvidence(a, from ? { rekeyedFrom: from } : undefined))
      if (ev) signers.set(a, ev)
    }),
  )
  // a role no transaction explains may be an application that has never signed: its address is a
  // hash of its id, so look among the applications the creator made (one call each, programs included).
  // Only for a role with power (manager, freeze, clawback, or the account signing for one): the
  // reserve, an ARC-19 pointer and the creator are not judged, so a read for them is wasted
  const powerTargets = new Set(
    [p.manager, p.freeze, p.clawback]
      .filter((x): x is string => x !== null)
      .map((a) => anyAccount(a)?.authAddr ?? a),
  )
  const unsigned = [...signers].filter(([a, ev]) => ev.signer === 'unknown' && powerTargets.has(a)).map(([a]) => a)
  // a page that failed or was full may hide the application: an unknown power role is then unsure
  let createdIncomplete = false
  if (unsigned.length && reader.getCreatedApplications) {
    for (const c of [...new Set([p.creator, realCreator].filter((x): x is string => typeof x === 'string'))]) {
      const left = unsigned.filter((a) => signers.get(a)?.signer === 'unknown')
      if (!left.length) break
      const made = await tryRead(() => reader.getCreatedApplications!(c, CREATED_APPS_PAGE))
      if (!made) {
        createdIncomplete = true
        continue
      }
      if (made.more) createdIncomplete = true
      for (const app of made.apps) {
        const addr = applicationAddress(app.appId)
        if (!left.includes(addr)) continue
        signers.set(addr, { signer: 'app', appId: app.appId, round })
        apps.set(app.appId.toString(), app)
      }
    }
  }
  await Promise.all([...signers.values()].filter((ev) => ev.signer === 'app' && ev.appId !== undefined).map((ev) => application(ev.appId!)))
  const stillUnknown = unsigned.some((a) => signers.get(a)?.signer === 'unknown')
  const ra = roleAccountsFact({ params: p, accounts: new Map([...lightAccounts, ...accounts]), signers, apps, round, arc19OnReserve: md.arc19Field === 'reserve', arc69Manager: md.reason === 'arc69_manager', unresolved: stillUnknown && createdIncomplete })
  roleAccountsOut = ra.accounts
  put(ra.fact)

  // age
  const creatorForAge = realCreator ?? p.creator
  const latest = { round, at: now }
  const roundAt = (r: bigint) => roundTime(r, latest)
  const creatorIsApp = signers.get(anyAccount(creatorForAge)?.authAddr ?? creatorForAge)?.signer === 'app'
  const [activity, creatorRound] = await Promise.all([
    creatorIsApp ? Promise.resolve(null) : tryRead(() => reader.getCreatorAssetActivity(creatorForAge, round > ROUNDS_30D ? round - ROUNDS_30D : 0n)),
    reader.getAccountCreatedAtRound ? tryRead(() => reader.getAccountCreatedAtRound!(creatorForAge)) : Promise.resolve(undefined),
  ])
  const created = roundAt(asset.createdAtRound)
  const creatorCreated = creatorRound !== undefined && creatorRound !== null ? roundAt(creatorRound) : null
  if (activity === undefined) put(unavailable('age', ref))
  else {
    put(
      ageFact(ref, {
        creator: creatorForAge,
        signer: signers.get(creatorForAge)?.signer ?? 'unknown',
        fungible: kind === 'fungible',
        isFactory: factory !== undefined,
        assetCreatedAt: created,
        creatorCreatedAt: creatorCreated ?? null,
        now,
        activity,
        roundAt,
        round,
      }),
    )
  }

  // a read the budget refused leaves signers unknown and dates missing: say so on those facts
  if (over) for (const code of ['roleAccounts', 'age'] as const) {
    const f = facts.get(code)
    if (f && f.status === 'ok') f.degraded = true
  }

  // top 10, last: the biggest holders are checked for being applications with what budget is left
  if (naSet.has('top10')) put(na('top10', ref))
  else if (!holders || circulating === null) put(unavailable('top10', ref))
  else {
    const lockerBalances = new Map<string, bigint>()
    for (const h of holders.holders) if (lockerAddresses.has(h.address)) lockerBalances.set(h.address, h.amount)
    // a curve whose holders we cannot see is a locker that does not publish its owners
    if (curveUnseen) lockerBalances.set(curveAddress!, balanceOf.get(curveAddress!)!)
    let base = { circulating, holders: holders.holders, excluded, custody: custody ?? [], lockerBalances, minRead, truncated: holders.truncated || custody === null, round: holders.round, reserve: p.reserve }
    // fewer than 10 wallets read and the bound could cross a level: read once more, ten times lower,
    // before anything else spends the budget (a failed read leaves the fact degraded, see top10Fact)
    const first = top10Fact(base).value!
    const upper = first.bps + first.maxErrorBps
    const crosses = (t: number) => first.bps < t && upper >= t
    if (first.maxErrorBps > 0 && (crosses(THRESHOLDS.top10NoticeBps) || crosses(THRESHOLDS.top10AttentionBps)) && minRead >= 10n) {
      const lower = await tryRead(() => reader.getHoldersAbove(id, minRead / 10n, 3))
      if (lower && !lower.truncated) base = { ...base, holders: lower.holders, minRead: minRead / 10n, round: lower.round }
    }
    const plain = top10Fact(base)
    // at attention, the biggest holders are checked for being applications, as context beside the
    // level: the registry's verified applications, the only ones that could lower it, are already left
    // out of the list, so what is found here never changes the level, and what the budget leaves
    // unchecked does not make the fact degraded (its application fields are then null)
    const big = plain.value!.holders.filter((h) => h.bps >= THRESHOLDS.top10ApplicationCheckBps)
    const candidates = plain.level === 'attention' ? big : []
    const applications = new Map<string, Top10Application>()
    const left = () => (reader.callsLeft ? reader.callsLeft() : Infinity)
    // immutable application accounts in the registry need no read: their programs cannot change
    // and only they could rekey their account (scripts/build-application-accounts.ts checks both)
    const known = registry().applicationAccounts
    const fromRegistry: string[] = []
    for (const h of candidates) {
      const e = known.get(h.address)
      if (!e) continue
      applications.set(h.address, { appId: BigInt(e.appId), updatable: false, deletable: false, canRekey: false, authAddr: null, verified: false })
      fromRegistry.push(e.appId)
    }
    const unknown = candidates.filter((h) => !known.has(h.address))
    let unchecked = unknown.length > MAX_APPLICATION_CHECKS
    const checking = unknown.slice(0, MAX_APPLICATION_CHECKS)
    // step 1: who signs for each (one call, none when already known)
    const evs = new Map<string, SignerEvidence>()
    const toAsk = checking.filter((h) => !signers.has(h.address))
    if (toAsk.length > left()) unchecked = true
    for (const h of checking) if (signers.has(h.address)) evs.set(h.address, signers.get(h.address)!)
    await Promise.all(
      toAsk.slice(0, Math.max(0, Math.min(toAsk.length, left()))).map(async (h) => {
        const ev = await tryRead(() => reader.getAccountSignerEvidence(h.address))
        if (ev) evs.set(h.address, ev)
        else unchecked = true
      }),
    )
    // step 2: for the applications, the program and the account's auth-addr (up to two calls)
    const appHolders = checking.filter((h) => evs.get(h.address)?.signer === 'app' && evs.get(h.address)?.appId !== undefined)
    // what each still costs: nothing for a program or an account already read
    const cost = (h: { address: string }) => (apps.has(evs.get(h.address)!.appId!.toString()) ? 0 : 1) + (accounts.has(h.address) || lightAccounts.has(h.address) ? 0 : 1)
    const affordable: typeof appHolders = []
    let budget = left()
    for (const h of appHolders) {
      if (cost(h) > budget) {
        unchecked = true
        continue
      }
      budget -= cost(h)
      affordable.push(h)
    }
    await Promise.all(
      affordable.map(async (h) => {
        const appId = evs.get(h.address)!.appId!
        const [app, acct] = await Promise.all([application(appId), accountLight(h.address)])
        // a failed read or an account not found proves nothing about who signs for it
        if (!app || !acct) return void (unchecked = true)
        const v = verifyApplication(app)
        applications.set(h.address, { appId, updatable: v.updatable, deletable: v.deletable, canRekey: v.canRekey, authAddr: acct.authAddr, verified: v.registryRef !== undefined })
      }),
    )
    if (checking.some((h) => !evs.has(h.address))) unchecked = true
    const f = candidates.length ? top10Fact({ ...base, applications, applicationsChecked: !unchecked }) : plain
    f.evidence.push(...fromRegistry.map((id) => ({ kind: 'registry' as const, ref: `application-accounts.json#${id}`, note: 'immutable application account, not read again' })))
    f.evidence.push(...custodyEvidence(custody ?? [], base.round))
    put(f)
  }
  return report()
}
