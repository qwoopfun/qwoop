import { createPrivateKey, createPublicKey, sign as edSign, type KeyObject } from 'node:crypto'

/**
 * SideShift (sideshift.ai, API v2): a user on another chain sends USDC, ETH, SOL or USDT to a deposit
 * address and receives ALGO or USDC in their own Algorand account. Qwoop never holds the funds: the swap
 * happens at SideShift, which pays the user's Algorand address directly.
 *
 * Every call is made from this server, as SideShift's docs ask of integrators: the account key never
 * leaves the server, and the end user's IP goes in `x-user-ip` (SideShift applies its own country rules
 * and rate limits to that IP). The commission is 0: users get SideShift's best rate and we earn nothing
 * on it (owner's call, 18 Dec 2026).
 *
 * The key comes only from SIDESHIFT_PRIVATE_KEY. Two forms are accepted, told apart by length:
 *   - 64 hex chars (optionally 0x-prefixed): an Ed25519 seed; requests are signed (x-sideshift-key,
 *     x-sideshift-timestamp, x-sideshift-signature over timestamp + METHOD + path + body);
 *   - anything else: the account secret shown on sideshift.ai, sent as x-sideshift-secret (legacy).
 */

export const SIDESHIFT_BASE = 'https://sideshift.ai'
const COMMISSION_RATE = '0'

/** What a user can send in: coin + network, as SideShift spells them (checked against /v2/coins on 18 Dec). */
export const FUND_DEPOSITS = [
  { coin: 'USDC', network: 'base', label: 'USDC on Base', family: 'evm' },
  { coin: 'USDC', network: 'arbitrum', label: 'USDC on Arbitrum', family: 'evm' },
  { coin: 'USDC', network: 'ethereum', label: 'USDC on Ethereum', family: 'evm' },
  { coin: 'USDC', network: 'polygon', label: 'USDC on Polygon', family: 'evm' },
  { coin: 'USDC', network: 'solana', label: 'USDC on Solana', family: 'solana' },
  { coin: 'ETH', network: 'base', label: 'ETH on Base', family: 'evm' },
  { coin: 'ETH', network: 'ethereum', label: 'ETH on Ethereum', family: 'evm' },
  { coin: 'ETH', network: 'arbitrum', label: 'ETH on Arbitrum', family: 'evm' },
  { coin: 'SOL', network: 'solana', label: 'SOL', family: 'solana' },
  { coin: 'USDT', network: 'ethereum', label: 'USDT on Ethereum', family: 'evm' },
  { coin: 'USDT', network: 'tron', label: 'USDT on Tron', family: 'tron' },
] as const

/** What the user receives on Algorand. USDC needs the account opted in to ASA 31566704. */
export const FUND_SETTLES = { algo: { coin: 'ALGO', network: 'algorand' }, usdc: { coin: 'USDC', network: 'algorand' } } as const
export const ALGORAND_USDC_ASSET_ID = 31_566_704n

export type FundDeposit = (typeof FUND_DEPOSITS)[number]
export type FundSettle = keyof typeof FUND_SETTLES

export const depositKey = (d: Pick<FundDeposit, 'coin' | 'network'>) => `${d.coin.toLowerCase()}-${d.network}`
export const findDeposit = (key: string): FundDeposit | undefined => FUND_DEPOSITS.find((d) => depositKey(d) === key)

const REFUND_FORMAT: Record<FundDeposit['family'], RegExp> = {
  evm: /^0x[0-9a-fA-F]{40}$/,
  solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  tron: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
}
/** A refund address that fits the deposit network's address format (SideShift checks it again). */
export const refundAddressFits = (d: FundDeposit, address: string) => REFUND_FORMAT[d.family].test(address)

export class SideShiftError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export interface SideShiftPair {
  min: string
  max: string
  rate: string
  depositCoin: string
  depositNetwork: string
  settleCoin: string
  settleNetwork: string
}

export interface SideShiftShift {
  id: string
  createdAt: string
  depositCoin: string
  depositNetwork: string
  settleCoin: string
  settleNetwork: string
  depositAddress: string | null
  depositMemo?: string | null
  settleAddress: string
  depositMin?: string
  depositMax?: string
  refundAddress?: string | null
  type: string
  expiresAt: string
  status: string
  averageShiftSeconds?: string
  depositAmount?: string | null
  settleAmount?: string | null
  depositHash?: string | null
  settleHash?: string | null
  networkFeeUsd?: string | null
}

type Fetch = typeof fetch

interface Auth {
  headers(method: string, path: string, body: string): Record<string, string>
}

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

function makeAuth(secret: string, now: () => number): Auth {
  const hex = secret.trim().replace(/^0x/i, '')
  if (/^[0-9a-fA-F]{64}$/.test(hex)) {
    const priv: KeyObject = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(hex, 'hex')]), format: 'der', type: 'pkcs8' })
    const pub = createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')
    return {
      headers(method, path, body) {
        const ts = String(now())
        const signature = edSign(null, Buffer.from(ts + method.toUpperCase() + path + body, 'utf8'), priv).toString('hex')
        return { 'x-sideshift-key': pub, 'x-sideshift-timestamp': ts, 'x-sideshift-signature': signature }
      },
    }
  }
  const legacy = secret.trim()
  return { headers: () => ({ 'x-sideshift-secret': legacy }) }
}

export interface SideShiftConfig {
  affiliateId: string
  secret: string
  fetch?: Fetch
  base?: string
  now?: () => number
}

export class SideShift {
  private readonly auth: Auth
  private readonly fetch: Fetch
  private readonly base: string

  constructor(private readonly config: SideShiftConfig) {
    this.auth = makeAuth(config.secret, config.now ?? Date.now)
    this.fetch = config.fetch ?? fetch
    this.base = (config.base ?? SIDESHIFT_BASE).replace(/\/$/, '')
  }

  private async call<T>(method: 'GET' | 'POST', path: string, userIp: string, body?: unknown): Promise<T> {
    const text = body === undefined ? '' : JSON.stringify(body)
    const headers: Record<string, string> = { accept: 'application/json', 'x-user-ip': userIp, ...this.auth.headers(method, path, text) }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await this.fetch(this.base + path, { method, headers, ...(body !== undefined ? { body: text } : {}), signal: AbortSignal.timeout(10_000) })
    const raw = await res.text()
    let json: unknown = null
    try {
      json = raw === '' ? null : JSON.parse(raw)
    } catch {
      // not JSON: handled below as an upstream error
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | null)?.error
      throw new SideShiftError(res.status, err?.code ?? (res.status === 403 ? 'ACCESS_DENIED' : 'UPSTREAM'), err?.message ?? `SideShift answered ${res.status}`)
    }
    return json as T
  }

  /** Whether SideShift lets this user create shifts (it refuses some jurisdictions). */
  async permitted(userIp: string): Promise<boolean> {
    const r = await this.call<{ createShift?: boolean }>('GET', '/api/v2/permissions', userIp)
    return r.createShift === true
  }

  /** Rate and deposit limits for a pair, at our commission (0). `amount` is in the deposit coin. */
  pair(d: FundDeposit, s: FundSettle, userIp: string, amount?: string): Promise<SideShiftPair> {
    const to = FUND_SETTLES[s]
    const q = new URLSearchParams({ affiliateId: this.config.affiliateId, commissionRate: COMMISSION_RATE })
    if (amount !== undefined) q.set('amount', amount)
    return this.call('GET', `/api/v2/pair/${depositKey(d)}/${to.coin.toLowerCase()}-${to.network}?${q.toString()}`, userIp)
  }

  /**
   * A variable-rate shift: SideShift gives a deposit address; whatever arrives between depositMin and
   * depositMax is swapped at the rate of that moment and paid to `settleAddress`. A refund address is
   * always set, so the shift id alone cannot redirect a refund.
   */
  createShift(d: FundDeposit, s: FundSettle, settleAddress: string, refundAddress: string, userIp: string): Promise<SideShiftShift> {
    const to = FUND_SETTLES[s]
    return this.call('POST', '/api/v2/shifts/variable', userIp, {
      depositCoin: d.coin,
      depositNetwork: d.network,
      settleCoin: to.coin,
      settleNetwork: to.network,
      settleAddress,
      refundAddress,
      affiliateId: this.config.affiliateId,
      commissionRate: COMMISSION_RATE,
    })
  }

  shift(id: string, userIp: string): Promise<SideShiftShift> {
    return this.call('GET', `/api/v2/shifts/${encodeURIComponent(id)}`, userIp)
  }
}
