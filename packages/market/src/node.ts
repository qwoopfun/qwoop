/**
 * Talking to algod and the Algorand indexer (Nodely) from the API and the indexer process. No algosdk
 * import: the client below has the shape of algosdk's BaseHTTPClient, which `new algosdk.Algodv2(client)`
 * and `new algosdk.Indexer(client)` take in place of a token.
 */

/** The answer of a node request, as algosdk's BaseHTTPClient returns it. */
export interface NodeHttpResponse {
  body: Uint8Array
  status: number
  headers: Record<string, string>
}

/** algosdk's BaseHTTPClient, structurally (algosdk.URLTokenBaseHTTPClient is one). */
export interface NodeHttpClient {
  get(relativePath: string, query?: Record<string, any>, requestHeaders?: Record<string, string>, customOptions?: Record<string, unknown>): Promise<NodeHttpResponse>
  post(relativePath: string, data: Uint8Array, query?: Record<string, any>, requestHeaders?: Record<string, string>, customOptions?: Record<string, unknown>): Promise<NodeHttpResponse>
  delete(relativePath: string, data?: Uint8Array, query?: Record<string, any>, requestHeaders?: Record<string, string>, customOptions?: Record<string, unknown>): Promise<NodeHttpResponse>
}

/** A node request's default deadline: a TCP stall at the provider must end in an error, never hang a loop. */
export const NODE_TIMEOUT_MS = 20_000
/**
 * The deadline of algod's wait-for-block-after (statusAfterBlock, also inside waitForConfirmation): it
 * answers at the next block (~2.8 s on mainnet), so this only ends a stalled one.
 */
export const NODE_WAIT_TIMEOUT_MS = 30_000

export interface TimedNodeOptions {
  /** Default deadline of each request (NODE_TIMEOUT_MS). */
  timeoutMs?: number
  /** Deadline of algod's wait-for-block-after requests (NODE_WAIT_TIMEOUT_MS). */
  waitTimeoutMs?: number
  /** Aborts every request in flight and every later one (the process is stopping). */
  signal?: AbortSignal
}

const isWait = (relativePath: string) => relativePath.includes('/status/wait-for-block-after/')

/**
 * Wraps a node client so each request has a deadline: `AbortSignal.timeout` on the fetch (the body
 * read included), plus `options.signal` and any `signal` the caller passes in `.do(headers, { signal })`.
 * A request may set its own deadline with `.do(headers, { timeoutMs })`. A request cut by the deadline
 * throws an Error named TimeoutError that has no HTTP status (so it is never taken for a 404). The
 * inner client keeps the token and the headers; nothing here reads or logs them.
 */
export function timedNodeClient(inner: NodeHttpClient, o: TimedNodeOptions = {}): NodeHttpClient {
  const base = o.timeoutMs ?? NODE_TIMEOUT_MS
  const wait = o.waitTimeoutMs ?? NODE_WAIT_TIMEOUT_MS
  const run = async (method: string, relativePath: string, customOptions: Record<string, unknown> | undefined, call: (opts: Record<string, unknown>) => Promise<NodeHttpResponse>) => {
    const { timeoutMs, signal, ...rest } = customOptions ?? {}
    const ms = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : isWait(relativePath) ? wait : base
    const deadline = AbortSignal.timeout(ms)
    const signals = [deadline, ...(o.signal !== undefined ? [o.signal] : []), ...(signal instanceof AbortSignal ? [signal] : [])]
    try {
      return await call({ ...rest, signal: signals.length === 1 ? deadline : AbortSignal.any(signals) })
    } catch (e) {
      if (deadline.aborted) throw Object.assign(new Error(`node request timed out after ${ms} ms: ${method} ${relativePath}`), { name: 'TimeoutError', cause: e })
      throw e
    }
  }
  return {
    get: (relativePath, query, requestHeaders, customOptions) => run('GET', relativePath, customOptions, (opts) => inner.get(relativePath, query, requestHeaders, opts)),
    post: (relativePath, data, query, requestHeaders, customOptions) => run('POST', relativePath, customOptions, (opts) => inner.post(relativePath, data, query, requestHeaders, opts)),
    delete: (relativePath, data, query, requestHeaders, customOptions) => run('DELETE', relativePath, customOptions, (opts) => inner.delete(relativePath, data, query, requestHeaders, opts)),
  }
}

/**
 * The token header algosdk builds from a token string (ServiceClient): none for an empty token
 * (Nodely's free tier), else the one header the service expects.
 */
export function nodeTokenHeader(header: 'X-Algo-API-Token' | 'X-Indexer-API-Token', token: string): Record<string, string> {
  return token === '' ? {} : { [header]: token }
}

/** The error a node answer other than 2xx throws, shaped like algosdk's (message, `response`). */
class NodeHttpError extends Error {
  constructor(
    message: string,
    readonly response: NodeHttpResponse,
  ) {
    super(message)
    this.name = 'URLTokenBaseHTTPError'
  }
}

const headersOf = (h: Headers): Record<string, string> => {
  const o: Record<string, string> = {}
  // the same (value, key) order algosdk's client uses, so the headers read the same
  h.forEach((key, value) => {
    o[key] = value
  })
  return o
}

/**
 * algosdk's own fetch client (URLTokenBaseHTTPClient, which algosdk does not export), line for line:
 * the same URL building, the token header on every request, the same error on a non-2xx answer
 * (`response.status`, which isNotFound and withRetry read). Use it through timedNodeClient.
 */
export function fetchNodeClient(tokenHeader: Record<string, string>, baseServer: string, port?: string | number, fetchFn: typeof fetch = (...a) => fetch(...a)): NodeHttpClient {
  const base = new URL(baseServer.endsWith('/') ? baseServer : `${baseServer}/`)
  if (port !== undefined) base.port = port.toString()
  const urlOf = (relativePath: string, query?: Record<string, any>) => {
    const rel = relativePath.startsWith('./') ? relativePath : relativePath.startsWith('/') ? `.${relativePath}` : `./${relativePath}`
    const address = new URL(rel, base)
    for (const [key, value] of Object.entries(query ?? {})) address.searchParams.set(key, String(value))
    return address.toString()
  }
  const send = async (method: 'GET' | 'POST' | 'DELETE', relativePath: string, data: Uint8Array | undefined, query?: Record<string, any>, requestHeaders?: Record<string, string>, customOptions?: Record<string, unknown>) => {
    const res = await fetchFn(urlOf(relativePath, query), {
      ...(method === 'GET' ? {} : data !== undefined ? { method, body: data as unknown as NonNullable<RequestInit['body']> } : { method }),
      headers: { ...tokenHeader, ...(requestHeaders ?? {}) },
      ...(customOptions ?? {}),
    })
    if (!res.ok) {
      let body: Uint8Array | undefined
      let detail: string | undefined
      try {
        body = new Uint8Array(await res.arrayBuffer())
        const decoded = JSON.parse(new TextDecoder().decode(body)) as { message?: unknown }
        if (decoded.message) detail = String(decoded.message)
      } catch {
        // an answer that is not JSON keeps the plain message
      }
      throw new NodeHttpError(`Network request error. Received status ${res.status} (${res.statusText})${detail ? `: ${detail}` : ''}`, { body: body ?? new Uint8Array(), status: res.status, headers: headersOf(res.headers) })
    }
    return { body: new Uint8Array(await res.arrayBuffer()), status: res.status, headers: headersOf(res.headers) }
  }
  return {
    get: (relativePath, query, requestHeaders, customOptions) => send('GET', relativePath, undefined, query, requestHeaders, customOptions),
    post: (relativePath, data, query, requestHeaders, customOptions) => send('POST', relativePath, data, query, requestHeaders, customOptions),
    delete: (relativePath, data, query, requestHeaders, customOptions) => send('DELETE', relativePath, data, query, requestHeaders, customOptions),
  }
}

/**
 * The client a service passes to `new algosdk.Algodv2(...)` / `new algosdk.Indexer(...)`: the same
 * token handling as `new algosdk.Algodv2(token, server, port)`, with a deadline on every request.
 */
export function nodeClient(header: 'X-Algo-API-Token' | 'X-Indexer-API-Token', token: string, server: string, port: string | number | undefined, o: TimedNodeOptions = {}): NodeHttpClient {
  return timedNodeClient(fetchNodeClient(nodeTokenHeader(header, token), server, port), o)
}

/** Retry options: how many attempts in all, and the wait before the next one (attempt counts from 1). */
export interface RetryOptions {
  attempts?: number
  sleep?: (ms: number) => Promise<void>
}

/**
 * The HTTP status of an error from algod or the indexer, however the client carries it: algosdk
 * puts it on the error itself (`status`) and on its `response`; other clients only on one of them.
 * Undefined for an error that never got an answer (a timeout, a refused connection).
 */
export function algodStatus(e: unknown): number | undefined {
  const o = e as { status?: unknown; response?: { status?: unknown } } | null | undefined
  const s = Number(o?.status ?? o?.response?.status)
  return Number.isInteger(s) && s > 0 ? s : undefined
}

/** Whether algod or the indexer answered 404: the account, box, asset holding or app is not there. */
export const isNotFound = (e: unknown): boolean => algodStatus(e) === 404

/**
 * `f()`, tried again with a growing pause when it fails with anything but a 404: a rate limit, a
 * timeout or a 5xx from the node during a redeploy must not turn into a crash loop. A 404 and the
 * last failure are thrown as they are.
 */
export async function withRetry<T>(f: () => Promise<T>, o: RetryOptions = {}): Promise<T> {
  const attempts = o.attempts ?? 5
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let k = 1; ; k++) {
    try {
      return await f()
    } catch (e) {
      if (isNotFound(e) || k >= attempts) throw e
      await sleep(Math.min(1_000 * 2 ** (k - 1), 8_000))
    }
  }
}

/** The genesis hash of Algorand mainnet (mainnet-v1.0), base64. */
export const MAINNET_GENESIS_HASH = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='

/** The part of algosdk's Algodv2 that reads an app (structural: this package does not import algosdk). */
export interface AppReader {
  getApplicationByID(appId: bigint): { do(): Promise<{ params?: { approvalProgram?: Uint8Array } }> }
}

const base64Bytes = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

/**
 * Whether an app's approval program on chain is exactly the one in a build's ARC-56 artifact
 * (byteCode.approval, base64). Versions of a contract can share an ABI and selectors while one
 * argument means something else, so the code itself is compared, not the interface.
 */
export function sameProgram(onChain: Uint8Array, artifactApprovalBase64: string): boolean {
  const built = base64Bytes(artifactApprovalBase64)
  return onChain.length === built.length && onChain.every((b, i) => b === built[i])
}

/**
 * Whether the app runs exactly the approval program of an ARC-56 artifact: the check the API and
 * the indexer run on every configured app before they trust its logs or pay it, so a wrong id
 * stops the service instead of serving a lookalike. A node error, a 404 included, is thrown as it
 * is; with `retry` the read is first tried again (withRetry: anything but a 404).
 */
export async function checkAppApproval(algod: AppReader, appId: bigint, artifactApprovalBase64: string, retry?: RetryOptions): Promise<boolean> {
  const read = () => algod.getApplicationByID(appId).do()
  const approval = (await (retry !== undefined ? withRetry(read, retry) : read())).params?.approvalProgram
  return approval !== undefined && sameProgram(approval, artifactApprovalBase64)
}

/** The structural part of algosdk's Algodv2 that reads the last block's header. */
export interface BlockClock {
  status(): { do(): Promise<{ lastRound: bigint }> }
  block(round: bigint): { headerOnly(headerOnly: boolean): { do(): Promise<{ block: { header: { timestamp: bigint | number } } }> } }
}

/**
 * The timestamp of the node's last block (unix seconds): the clock the contracts compare times with
 * (Global.latestTimestamp). Two algod reads; the header only, a full block carries every transaction.
 */
export async function latestBlockTime(algod: BlockClock): Promise<bigint> {
  const status = await algod.status().do()
  return BigInt((await algod.block(status.lastRound).headerOnly(true).do()).block.header.timestamp)
}

/** Whether a node failure means "this node is in trouble", not "the request was wrong": no answer, a rate limit, a 5xx. */
export function nodeIsDown(e: unknown): boolean {
  const s = algodStatus(e)
  return s === undefined || s === 429 || s >= 500
}

/**
 * Requests that must stay on one node: a transaction sent (a second node would refuse it as already
 * seen, or worse, both would take it in a retry), and a pending transaction's status (only the node
 * the transaction was sent to knows it before it is in a block).
 */
const pinned = (method: string, relativePath: string) => {
  const path = relativePath.split('?')[0] ?? ''
  return method === 'POST' ? /(^|\/)v2\/transactions(\/async)?\/?$/.test(path) : path.includes('v2/transactions/pending/')
}

export interface FailoverOptions {
  /** How long the primary is skipped after it failed (default 30 s): one slow node must not slow every request. */
  readonly coolMs?: number
  readonly now?: () => number
  /** Told once each time the primary is set aside (an alert or a log line). */
  readonly onFailover?: (e: unknown) => void
}

/**
 * Two nodes for one network (a paid primary, a fallback): a read or a simulation the primary cannot answer
 * (no answer, 429, 5xx) is asked of the fallback, and for `coolMs` after that the fallback is asked first.
 * A 4xx is the request's own fault and is thrown as it is. A transaction sent and a pending transaction's
 * status always go to the primary. A request the caller cancelled is never retried.
 */
export function failoverNodeClient(primary: NodeHttpClient, fallback: NodeHttpClient, o: FailoverOptions = {}): NodeHttpClient {
  const coolMs = o.coolMs ?? 30_000
  const now = o.now ?? Date.now
  let downUntil = 0
  const run = async <T>(method: string, relativePath: string, customOptions: Record<string, unknown> | undefined, call: (c: NodeHttpClient) => Promise<T>): Promise<T> => {
    if (pinned(method, relativePath)) return call(primary)
    const cancelled = () => (customOptions?.signal as AbortSignal | undefined)?.aborted === true
    const [first, second] = now() < downUntil ? [fallback, primary] : [primary, fallback]
    try {
      return await call(first)
    } catch (e) {
      if (cancelled() || !nodeIsDown(e)) throw e
      if (first === primary) {
        if (now() >= downUntil) o.onFailover?.(e)
        downUntil = now() + coolMs
      }
      return call(second)
    }
  }
  return {
    get: (relativePath, query, requestHeaders, customOptions) => run('GET', relativePath, customOptions, (c) => c.get(relativePath, query, requestHeaders, customOptions)),
    post: (relativePath, data, query, requestHeaders, customOptions) => run('POST', relativePath, customOptions, (c) => c.post(relativePath, data, query, requestHeaders, customOptions)),
    delete: (relativePath, data, query, requestHeaders, customOptions) => run('DELETE', relativePath, customOptions, (c) => c.delete(relativePath, data, query, requestHeaders, customOptions)),
  }
}
