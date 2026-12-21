/**
 * Everything the scanner reads from the chain goes through a ChainReader, so the library has no
 * I/O of its own: the SDK ships an algosdk adapter, the Qwoop API adds a database adapter (pools,
 * custody, launches, factories). Frozen in M0.
 *
 * Every call that reaches a node is counted against the scan's budget (at most 25 calls, 3 s),
 * including one that ends in 404. A method may throw `BudgetExceeded`; the fact that needed it is
 * then `degraded` or `unavailable`, never "no risk".
 */

export class BudgetExceeded extends Error {
  constructor(message = 'chain read budget exceeded') {
    super(message)
    this.name = 'BudgetExceeded'
  }
}

/** A read the node could not serve (5xx, 429, the network): the fact that needed it is marked, the scan goes on. */
export class ReadFailed extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReadFailed'
  }
}

/** Asset parameters with empty roles normalised to null (algod gives them missing, "" or the zero address). */
export interface AssetParams {
  creator: string
  total: bigint
  decimals: number
  defaultFrozen: boolean
  name: string | null
  /** Raw bytes when the name is not valid UTF-8. */
  nameB64: string | null
  unitName: string | null
  unitNameB64: string | null
  url: string | null
  /** 32 bytes, base64, or null. */
  metadataHash: string | null
  manager: string | null
  reserve: string | null
  freeze: string | null
  clawback: string | null
}

export interface AssetRead {
  params: AssetParams
  /** The asset was destroyed (AssetDestroy); its last parameters are still given. */
  deleted: boolean
  createdAtRound: bigint
  /** The round the indexer answered at. */
  round: bigint
}

export interface AccountRead {
  address: string
  amount: bigint
  authAddr: string | null
  assets: { assetId: bigint; amount: bigint; frozen: boolean }[]
  createdApps: bigint[]
  /** Keys and byte values in base64; uint values as bigint. */
  appsLocalState: { appId: bigint; keyValue: Record<string, bigint | string> }[]
  createdAtRound?: bigint
  round: bigint
}

export interface Holding {
  address: string
  amount: bigint
}

export interface HoldersRead {
  holders: Holding[]
  /** The page limit was reached before the list ended. */
  truncated: boolean
  round: bigint
}

export interface AcfgTx {
  txId: string
  round: bigint
  /** The transaction note, base64 (ARC-69 metadata lives here). */
  noteB64: string | null
  sender: string
  /** The new parameters, when the transaction changed them. */
  params?: Partial<AssetParams>
  /**
   * When the config ran inside an application call (a factory, a launchpad): the outermost
   * transaction's sender and application. `txId` is then that outer transaction's.
   */
  root?: { sender: string; appId: bigint | null }
}

export interface CreatorActivity {
  /** Assets the creator created and destroyed since the round, from its own transactions. */
  created: { assetId: bigint; round: bigint }[]
  destroyed: { assetId: bigint; round: bigint }[]
}

/**
 * What the account's own signed transactions show about who signs for it. Read with
 * `address-role=sender` (dust sent to the account cannot push the real signature out of the page);
 * inner transactions are walked recursively; a LogicSig counts as a contract only when it carries
 * no `sig` or `msig` inside (otherwise it is a delegation by an ordinary account or a multisig).
 */
export interface SignerEvidence {
  signer: 'sig' | 'msig' | 'lsig' | 'falcon_lsig' | 'app' | 'unknown'
  /** For `app`: the application whose address this is, confirmed with getApplicationAddress. */
  appId?: bigint
  /** The transaction that showed it. */
  txId?: string
  /** For `lsig` and `falcon_lsig`: the program, base64 (a Falcon LogicSig uses falcon_verify). */
  logicB64?: string
  /** For `msig`: threshold and number of keys. */
  msig?: { threshold: number; keys: number }
  round: bigint
}

export interface ApplicationRead {
  appId: bigint
  creator: string
  /** Raw program bytes. */
  approvalProgram: Uint8Array
  clearStateProgram: Uint8Array
  /** Keys and byte values in base64; uint values as bigint. */
  globalState: Record<string, bigint | string>
  deleted: boolean
  round: bigint
}

export interface PoolRef {
  protocol: 'tinyman_v2' | 'tinyman_v1_1' | 'pact' | 'pact_stableswap' | 'other'
  address: string
  appId?: bigint
  lpAssetId: bigint
  /** The other asset of the pair (0 = ALGO). */
  quoteAssetId: bigint
  /** Reserves in base units, as the pool's state says (not the account's balance). */
  reserveAsset: bigint
  reserveQuote: bigint
  /** LP issued (Tinyman issued_pool_tokens, Pact L), when known. */
  issued?: bigint
}

/** Who owns what a locker holds, as its operator reports them (ChainReader.getCustody). */
export interface Custodian {
  /** The locker's (or launchpad's) account. */
  locker: string
  owners: Map<string, bigint>
  /** Where the owners come from, shown with the facts they feed (e.g. "Qwoop's indexer"). */
  source?: string
}

export interface ChainReader {
  /** From the indexer with include-all: one call tells active, destroyed and missing (null). */
  getAsset(assetId: bigint): Promise<AssetRead | null>
  /**
   * With `light`, only the balance and auth-addr: assets, created apps and local state come back
   * empty (a creator holding thousands of assets is megabytes in full).
   */
  getAccount(address: string, opts?: { light?: boolean }): Promise<AccountRead | null>
  getAssetBalance(address: string, assetId: bigint): Promise<bigint | null>
  /** Holders with more than `min` base units, at most `maxPages` pages of 1000. */
  getHoldersAbove(assetId: bigint, min: bigint, maxPages: number): Promise<HoldersRead>
  /** The most recent acfg transactions, newest first. */
  getRecentAcfgTxs(assetId: bigint, limit: number): Promise<{ txs: AcfgTx[]; more: boolean }>
  /** The acfg that created the asset. */
  getAcfgAt(assetId: bigint, round: bigint): Promise<AcfgTx | null>
  getCreatorAssetActivity(creator: string, sinceRound: bigint): Promise<CreatorActivity>
  /**
   * How `address` signs. With `rekeyedFrom`, `address` is that account's auth address: its signature
   * is read first on the rekeyed account's own transactions (an auth key often sends nothing itself).
   */
  getAccountSignerEvidence(address: string, hint?: { rekeyedFrom: string }): Promise<SignerEvidence>
  getApplication(appId: bigint): Promise<ApplicationRead | null>
  getRoundTime(round: bigint): Promise<Date>

  /** Optional: pools the caller already knows (the API's database). Without it, only Tinyman v2 pools are derived. */
  getPools?(assetId: bigint): Promise<PoolRef[]>
  /**
   * Optional: who owns what a locker holds (at Qwoop, the Locker's open locks and a launch's unclaimed
   * curve tokens), as of `round`, the round the holder list was read at. A caller that cannot answer
   * for that round throws ReadFailed: the facts that need it are then marked partial, never counted twice.
   */
  getCustody?(assetId: bigint, round: bigint): Promise<Custodian[]>
  /** Optional: how many node calls the budget still allows, so optional checks can be skipped rather than refused. */
  callsLeft?(): number
  /**
   * Optional: applications `address` created that still exist, with their programs (one page of
   * `limit`; `more` when there may be others). Used to recognise a role held by an application that
   * has never signed: its address is a hash of its id, so only its creator links it back.
   */
  getCreatedApplications?(address: string, limit: number): Promise<{ apps: ApplicationRead[]; more: boolean }>
  /** Optional: the round an account was first funded (the indexer's created-at-round). */
  getAccountCreatedAtRound?(address: string): Promise<bigint | null>
  /** Optional: every open lock of an asset in lockers the caller indexes (at Qwoop, the Qwoop Locker), with its end. */
  getLocks?(assetId: bigint): Promise<{ lockerId: string; address: string; owner: string | null; amount: bigint; unlockAt: bigint | null }[]>
  /** Optional: the real creator behind a factory from dex-factories.json. */
  resolveFactoryCreator?(assetId: bigint): Promise<string | null>
  /** Optional: launchpad facts for extensions.launchpad. */
  getLaunchpad?(assetId: bigint): Promise<Record<string, unknown> | null>
}
