/**
 * A ChainReader over the algod and indexer REST APIs (Nodely or any node), with no SDK: fetch, and
 * JSON parsed with every integer as bigint (amounts reach 2^64 - 1). Every request that leaves is
 * counted against the scan's budget, a 404 included; past the budget a method throws BudgetExceeded.
 * One reader serves one scan.
 */
import { applicationAddress, logicSigAddress, ZERO_ADDRESS } from '../lockers.js'
import {
  type AccountRead,
  type AcfgTx,
  type ApplicationRead,
  type AssetParams,
  type AssetRead,
  BudgetExceeded,
  type ChainReader,
  type CreatorActivity,
  type HoldersRead,
  ReadFailed,
  type SignerEvidence,
} from '../chain-reader.js'

export interface RestReaderOptions {
  algod: string
  indexer: string
  /** Sent as X-Algo-API-Token when set. */
  token?: string
  /** At most this many requests (default 25). */
  maxCalls?: number
  /** And this many milliseconds from the first request (default 3000). */
  maxMs?: number
  /** Called after every read with its path and duration, for tracing. */
  onCall?: (path: string, ms: number, startedAtMs: number) => void
  fetch?: typeof fetch
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any

/** JSON with integers as bigint (the source text, so nothing passes through a float). */
export function parseJsonBig(text: string): J {
  return JSON.parse(text, function (this: unknown, _k: string, v: unknown, ctx?: { source?: string }) {
    if (typeof v === 'number' && ctx?.source !== undefined && /^-?\d+$/.test(ctx.source)) return BigInt(ctx.source)
    return v
  } as (k: string, v: unknown) => unknown)
}

const role = (a: unknown): string | null => (typeof a === 'string' && a !== '' && a !== ZERO_ADDRESS ? a : null)
const big = (v: unknown): bigint => (typeof v === 'bigint' ? v : typeof v === 'number' ? BigInt(v) : 0n)

function utf8(b64: string | undefined): string | null {
  if (!b64) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(b64, 'base64'))
  } catch {
    return null
  }
}

function assetParams(p: J): AssetParams {
  const name = p['name-b64'] !== undefined ? utf8(p['name-b64']) : (p.name ?? null)
  const unit = p['unit-name-b64'] !== undefined ? utf8(p['unit-name-b64']) : (p['unit-name'] ?? null)
  return {
    creator: p.creator,
    total: big(p.total),
    decimals: Number(big(p.decimals)),
    defaultFrozen: p['default-frozen'] === true,
    name,
    nameB64: name === null && p['name-b64'] ? p['name-b64'] : null,
    unitName: unit,
    unitNameB64: unit === null && p['unit-name-b64'] ? p['unit-name-b64'] : null,
    url: p.url ?? (p['url-b64'] ? utf8(p['url-b64']) : null),
    metadataHash: p['metadata-hash'] ?? null,
    manager: role(p.manager),
    reserve: role(p.reserve),
    freeze: role(p.freeze),
    clawback: role(p.clawback),
  }
}

function tealKv(kv: J[] | undefined): Record<string, bigint | string> {
  const out: Record<string, bigint | string> = {}
  for (const e of kv ?? []) out[e.key] = big(e.value.type) === 1n ? (e.value.bytes ?? '') : big(e.value.uint)
  return out
}

export function createRestReader(o: RestReaderOptions): ChainReader & { calls(): number } {
  const max = o.maxCalls ?? 25
  const maxMs = o.maxMs ?? 3000
  const f = o.fetch ?? fetch
  let calls = 0
  let started = 0

  async function get(base: string, path: string): Promise<J | null> {
    if (calls === 0) started = Date.now()
    const left = maxMs - (Date.now() - started)
    if (calls >= max || left <= 0) throw new BudgetExceeded()
    calls++
    const t = Date.now()
    const res = await f(base + path, { headers: o.token ? { 'X-Algo-API-Token': o.token } : {}, signal: AbortSignal.timeout(left) }).catch((e: unknown) => {
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new BudgetExceeded('chain read timed out')
      throw new ReadFailed(`${path}: ${e instanceof Error ? e.message : String(e)}`)
    })
    if (res.status >= 500 || res.status === 429) throw new ReadFailed(`${path}: HTTP ${res.status}`)
    const body = res.status === 404 ? null : res.ok ? await res.text() : undefined
    o.onCall?.(path, Date.now() - t, t - started)
    if (body === undefined) throw new Error(`${path}: HTTP ${res.status}`)
    return body === null ? null : parseJsonBig(body)
  }
  const algod = (p: string) => get(o.algod, p)
  const idx = (p: string) => get(o.indexer, p)

  return {
    calls: () => calls,
    callsLeft: () => Math.max(0, max - calls),

    async getAsset(assetId) {
      const r = await idx(`/v2/assets/${assetId}?include-all=true`)
      if (!r?.asset) return null
      const a = r.asset
      return { params: assetParams(a.params), deleted: a.deleted === true, createdAtRound: big(a['created-at-round']), round: big(r['current-round']) } satisfies AssetRead
    },

    async getAccount(address, opts) {
      const r = await algod(`/v2/accounts/${address}${opts?.light ? '?exclude=all' : ''}`)
      if (!r) return null
      return {
        address,
        amount: big(r.amount),
        authAddr: role(r['auth-addr']),
        assets: (r.assets ?? []).map((x: J) => ({ assetId: big(x['asset-id']), amount: big(x.amount), frozen: x['is-frozen'] === true })),
        createdApps: (r['created-apps'] ?? []).map((x: J) => big(x.id)),
        appsLocalState: (r['apps-local-state'] ?? []).map((x: J) => ({ appId: big(x.id), keyValue: tealKv(x['key-value']) })),
        round: big(r.round),
      } satisfies AccountRead
    },

    async getAssetBalance(address, assetId) {
      const r = await algod(`/v2/accounts/${address}/assets/${assetId}`)
      return r ? big(r['asset-holding']?.amount) : null
    },

    async getHoldersAbove(assetId, min, maxPages) {
      const holders: { address: string; amount: bigint }[] = []
      let next: string | undefined
      let round = 0n
      for (let page = 0; page < maxPages; page++) {
        const r = await idx(`/v2/assets/${assetId}/balances?currency-greater-than=${min}&limit=1000&include-all=false${next ? `&next=${encodeURIComponent(next)}` : ''}`)
        if (!r) return { holders, truncated: false, round }
        round = big(r['current-round'])
        for (const b of r.balances ?? []) if (big(b.amount) > min) holders.push({ address: b.address, amount: big(b.amount) })
        next = r['next-token']
        if (!next || (r.balances ?? []).length < 1000) return { holders, truncated: false, round } satisfies HoldersRead
      }
      return { holders, truncated: true, round }
    },

    async getRecentAcfgTxs(assetId, limit) {
      // the indexer lists oldest first: one page of 1000 holds every config of almost any asset
      const r = await idx(`/v2/transactions?asset-id=${assetId}&tx-type=acfg&limit=1000`)
      // a factory's config is an inner transaction: the indexer returns the outer call around it
      const txs: AcfgTx[] = ((r?.transactions ?? []) as J[]).flatMap((t) => acfgsIn(t, assetId))
      const recent = txs.slice(-limit).reverse()
      // the indexer gives a next-token even on a short last page
      return { txs: recent, more: txs.length > limit || (txs.length >= 1000 && Boolean(r?.['next-token'])) }
    },

    async getAcfgAt(assetId, round) {
      const r = await idx(`/v2/transactions?asset-id=${assetId}&tx-type=acfg&round=${round}&limit=5`)
      return ((r?.transactions ?? []) as J[]).flatMap((t) => acfgsIn(t, assetId))[0] ?? null
    },

    async getCreatorAssetActivity(creator, sinceRound) {
      const r = await idx(`/v2/accounts/${creator}/transactions?tx-type=acfg&min-round=${sinceRound}&limit=1000`)
      const out: CreatorActivity = { created: [], destroyed: [] }
      for (const t of r?.transactions ?? []) {
        if (t.sender !== creator) continue
        const round = big(t['confirmed-round'])
        if (t['created-asset-index'] !== undefined) out.created.push({ assetId: big(t['created-asset-index']), round })
        else if (t['asset-config-transaction'] && t['asset-config-transaction'].params === undefined) out.destroyed.push({ assetId: big(t['asset-config-transaction']['asset-id']), round })
      }
      return out
    },

    async getAccountSignerEvidence(address, hint) {
      // only what an account sent: dust sent to it cannot push its own signature out of the page
      let current = 0n
      for (const sender of hint ? [hint.rekeyedFrom, address] : [address]) {
        const r = await idx(`/v2/transactions?address=${sender}&address-role=sender&limit=20`)
        current = big(r?.['current-round'])
        for (const t of (r?.transactions ?? []) as J[]) {
          const found = evidenceIn(t, address, null)
          if (found) return found
        }
      }
      return { signer: 'unknown', round: current } satisfies SignerEvidence
    },

    async getApplication(appId) {
      const r = await algod(`/v2/applications/${appId}`)
      if (!r) return null
      const p = r.params
      return {
        appId,
        creator: p.creator,
        approvalProgram: new Uint8Array(Buffer.from(p['approval-program'], 'base64')),
        clearStateProgram: new Uint8Array(Buffer.from(p['clear-state-program'], 'base64')),
        globalState: tealKv(p['global-state']),
        deleted: false,
        round: 0n,
      } satisfies ApplicationRead
    },

    async getCreatedApplications(address, limit) {
      const r = await idx(`/v2/accounts/${address}/created-applications?limit=${limit}`)
      const list = (r?.applications ?? []) as J[]
      return {
        apps: list
          .filter((a) => a.deleted !== true && a.params?.['approval-program'])
          .map((a) => ({
            appId: big(a.id),
            creator: a.params.creator,
            approvalProgram: new Uint8Array(Buffer.from(a.params['approval-program'], 'base64')),
            clearStateProgram: new Uint8Array(Buffer.from(a.params['clear-state-program'], 'base64')),
            globalState: tealKv(a.params['global-state']),
            deleted: false,
            round: big(r['current-round']),
          })) satisfies ApplicationRead[],
        more: list.length >= limit && r?.['next-token'] !== undefined,
      }
    },

    async getAccountCreatedAtRound(address) {
      const r = await idx(`/v2/accounts/${address}?exclude=all`)
      const v = r?.account?.['created-at-round']
      return v === undefined ? null : big(v)
    },
    async getRoundTime(round) {
      const r = await idx(`/v2/blocks/${round}?header-only=true`)
      if (!r) throw new Error(`block ${round} not found`)
      return new Date(Number(big(r.timestamp)) * 1000)
    },
  }
}

/** Every config of `assetId` in t and its inner transactions, in execution order. */
function acfgsIn(t: J, assetId: bigint, root?: { id: string; sender: string; appId: bigint | null }): AcfgTx[] {
  const out: AcfgTx[] = []
  const c = t['asset-config-transaction']
  const touches = c && ((c['asset-id'] !== undefined && big(c['asset-id']) === assetId) || (t['created-asset-index'] !== undefined && big(t['created-asset-index']) === assetId))
  if (t['tx-type'] === 'acfg' && touches) {
    const params = c.params
    out.push({
      txId: root?.id ?? t.id,
      round: big(t['confirmed-round']),
      noteB64: t.note ?? null,
      sender: t.sender,
      ...(params ? { params: assetParams({ creator: t.sender, ...params }) } : {}),
      ...(root ? { root: { sender: root.sender, appId: root.appId } } : {}),
    })
  }
  const appId = t['application-transaction'] ? big(t['application-transaction']['application-id']) || big(t['created-application-index']) : null
  const outer = root ?? { id: t.id, sender: t.sender, appId }
  for (const inner of (t['inner-txns'] ?? []) as J[]) out.push(...acfgsIn({ ...inner, 'confirmed-round': t['confirmed-round'] }, assetId, outer))
  return out
}

/**
 * Who signed `address`'s transaction t (or an inner one): an application when the account is the
 * app's own address, else the outer signature. `app`: the application whose call t is inside.
 */
function evidenceIn(t: J, address: string, app: bigint | null): SignerEvidence | null {
  const round = big(t['confirmed-round'])
  // `address` signed this one: it sent it unrekeyed, or it is the auth address of the sender
  const signedBy = t['auth-addr'] ?? t.sender
  if (t.sender === address && app !== null && applicationAddress(app) === address) return { signer: 'app', appId: app, txId: t.id, round }
  if (signedBy === address) {
    const sig = t.signature
    if (sig) {
      if (sig.sig) return { signer: 'sig', txId: t.id, round }
      if (sig.multisig) return { signer: 'msig', msig: { threshold: Number(big(sig.multisig.threshold)), keys: (sig.multisig.subsignature ?? []).length }, txId: t.id, round }
      if (sig.logicsig) {
        const ls = sig.logicsig
        // a LogicSig carrying a signature is a delegation by an ordinary account or a multisig
        if (ls.signature) return { signer: 'sig', txId: t.id, round }
        if (ls['multisig-signature']) return { signer: 'msig', txId: t.id, round }
        if (ls.logic && logicSigAddress(new Uint8Array(Buffer.from(ls.logic, 'base64'))) === address) return { signer: 'lsig', logicB64: ls.logic, txId: t.id, round }
      }
    }
  }
  const appId = t['application-transaction'] ? big(t['application-transaction']['application-id']) || big(t['created-application-index']) : null
  for (const inner of t['inner-txns'] ?? []) {
    const e = evidenceIn({ ...inner, id: t.id, 'confirmed-round': t['confirmed-round'] }, address, appId)
    if (e) return e
  }
  return null
}
