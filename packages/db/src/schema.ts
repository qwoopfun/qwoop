import type { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely'

/**
 * Kysely types for schema `qwoop` (migrations/0001_init.up.sql and the ones after it). Kept by hand next to the SQL;
 * a test compares every table and column here with information_schema, so they cannot drift.
 *
 * int8 comes back as bigint (createPool sets the parser), numeric as a decimal string,
 * timestamptz as Date, bytea as Buffer.
 */

type Defaulted<T> = ColumnType<T, T | undefined, T>
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>

export type Phase = 'window' | 'curve' | 'pool'
export type LaunchStatus = 'window' | 'curve' | 'completed' | 'graduated'

export interface IndexerStateTable {
  name: string
  last_round: bigint
  updated_at: Timestamp
  /** A round the watermark has reached, and its block's timestamp (0008). */
  block_round: Defaulted<bigint | null>
  block_time: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
  /** Written on every pass of the indexer's loop, even when the chain is quiet (0008). */
  heartbeat_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
}

export interface LaunchesTable {
  launch_id: bigint
  /** The QwoopFactory that holds the launch: a launch is (factory_app_id, launch_id), as on chain (0009). */
  factory_app_id: bigint
  asset_id: bigint
  creator: string
  name: Defaulted<string>
  unit_name: Defaulted<string>
  url: Defaulted<string>
  metadata_hash: Buffer | null
  image_cid: string | null
  creator_deposit: bigint
  launch_round: bigint
  launch_txid: string
  launched_at: Timestamp
  status: Defaulted<LaunchStatus>
  settled_round: bigint | null
  completed_round: bigint | null
  graduated_round: bigint | null
  pool_address: string | null
  lp_asset_id: bigint | null
  holders_dirty: Defaulted<boolean>
  holders_round: bigint | null
  holders_at: Timestamp | null
}

export interface CurvesTable {
  launch_id: bigint
  factory_app_id: bigint
  real_algo: Defaulted<bigint>
  token_reserve: bigint
  liquidity_fund: Defaulted<bigint>
  creator_fees: Defaulted<bigint>
  window_total: Defaulted<bigint>
  window_depositors: Defaulted<number>
  price: string
  volume_micro: Defaulted<bigint>
  trades: Defaulted<number>
  last_trade_at: Date | null
  last_round: bigint
}

/** How a transaction was signed: Ed25519, native Falcon-1024 (post-quantum), logic signature, multisig. */
export type Signer = 'sig' | 'pqsig' | 'lsig' | 'msig'

export interface WindowDepositsTable {
  txid: string
  event_index: number
  launch_id: bigint
  factory_app_id: bigint
  depositor: string
  amount: bigint
  wallet_total: bigint
  window_total: bigint
  round: bigint
  /** How the user's transaction was signed (migration 0011); null when not seen. */
  signer: ColumnType<Signer | null, Signer | null | undefined, Signer | null>
  block_time: Timestamp
}

export interface WindowSettlementsTable {
  launch_id: bigint
  factory_app_id: bigint
  txid: string
  event_index: number
  deposits: bigint
  algo_spent: bigint
  tokens: bigint
  refund: bigint
  fee_creator: bigint
  fee_platform: bigint
  fee_liquidity: bigint
  real_algo: bigint
  token_reserve: bigint
  round: bigint
  block_time: Timestamp
}

export interface WindowClaimsTable {
  txid: string
  event_index: number
  launch_id: bigint
  factory_app_id: bigint
  holder: string
  deposit: bigint
  tokens: bigint
  refund: bigint
  locked: boolean
  round: bigint
}

export interface TradesTable {
  txid: string
  event_index: number
  launch_id: bigint
  factory_app_id: bigint
  round: bigint
  intra_round_offset: number
  trader: string | null
  side: 'buy' | 'sell'
  algo_micro: bigint
  tokens: bigint
  fee_creator: Defaulted<bigint>
  fee_platform: Defaulted<bigint>
  fee_liquidity: Defaulted<bigint>
  real_algo_after: bigint | null
  token_reserve_after: bigint | null
  price_after: string
  phase: Phase
  via: Defaulted<'qwoop' | 'extern'>
  /** How the user's transaction was signed (migration 0011); null when not seen. */
  signer: ColumnType<Signer | null, Signer | null | undefined, Signer | null>
  block_time: Timestamp
}

export type CandleSpan = '1m' | '5m' | '15m' | '1h' | '4h' | '1d'

export interface CandlesTable {
  launch_id: bigint
  factory_app_id: bigint
  span: CandleSpan
  start_at: Timestamp
  open: string
  high: string
  low: string
  close: string
  volume_micro: Defaulted<bigint>
  buys: Defaulted<number>
  sells: Defaulted<number>
  last_round: bigint
  last_offset: number
  last_event: number
  phase: Phase
}

export interface HoldersTable {
  launch_id: bigint
  factory_app_id: bigint
  address: string
  balance: Defaulted<bigint>
  balance_asa: Defaulted<bigint>
  locked: Defaulted<bigint>
  first_round: bigint
  last_round: bigint
  kind: Defaulted<HolderKind>
}

/** wallet: a person or a bot; pool: the Tinyman pool; burn: the BurnVault; app: Qwoop's factory or buyback. */
export type HolderKind = 'wallet' | 'pool' | 'burn' | 'app'

export interface GraduationsTable {
  launch_id: bigint
  factory_app_id: bigint
  txid: string
  event_index: number
  caller: string
  pool_address: string
  lp_asset_id: bigint
  lp_locked: bigint
  pool_algo: bigint
  pool_tokens: bigint
  locked_tokens: bigint
  reward: bigint
  round: bigint
  block_time: Timestamp
}

export interface HarvestsTable {
  txid: string
  event_index: number
  launch_id: bigint
  factory_app_id: bigint
  caller: string
  lp_removed: bigint
  algo: bigint
  creator: bigint
  platform: bigint
  burned: bigint
  round: bigint
  block_time: Timestamp
}

export interface TokenClaimsTable {
  txid: string
  event_index: number
  launch_id: bigint
  factory_app_id: bigint
  holder: string
  amount: bigint
  round: bigint
}

export interface CreatorClaimsTable {
  txid: string
  event_index: number
  launch_id: bigint
  factory_app_id: bigint
  creator: string
  amount: bigint
  round: bigint
}

export interface PlatformSweepsTable {
  txid: string
  /** The factory whose fees were swept (0009). */
  factory_app_id: bigint
  event_index: number
  platform: string
  amount: bigint
  round: bigint
  /** 0010; null only on rows indexed before it (none in practice). */
  block_time: Date | null
}

export interface PokesTable {
  txid: string
  event_index: number
  caller: string
  treasury_cut: bigint
  spent: bigint
  on_curve: boolean
  burned: bigint
  reward: bigint
  round: bigint
  block_time: Timestamp
  /** The second buyback (qwoop-buyback/2); null: the first one. The three below are set exactly when this is. */
  buyback_app_id: bigint | null
  /** Of `spent`: the ALGO that bought $QWOOP to burn. */
  burn_spend: bigint | null
  /** Of `spent`: the ALGO added to the pool as liquidity kept for good. */
  lp_spend: bigint | null
  /** LP tokens that addition received. */
  lp_added: bigint | null
}

/** A harvest of the second buyback's locked liquidity: the trading fees only. */
export interface BuybackHarvestsTable {
  txid: string
  event_index: number
  buyback_app_id: bigint
  caller: string
  lp_removed: bigint
  /** microAlgo paid to the treasury. */
  algo: bigint
  /** $QWOOP base units sent to the BurnVault. */
  burned: bigint
  round: bigint
  block_time: Timestamp
}

export type ThesisKind = 'launch' | 'window' | 'buy' | 'update' | 'exit'

export interface ThesesTable {
  txid: string
  launch_id: bigint
  factory_app_id: bigint
  author: string
  kind: ThesisKind
  body: string
  algo_micro: Defaulted<bigint>
  tokens: Defaulted<bigint>
  round: bigint
  block_time: Timestamp
}

export interface WalletFundingsTable {
  address: string
  funder: string | null
  first_funded_round: bigint | null
  amount: bigint | null
}

export interface RiskScoresTable {
  launch_id: bigint
  factory_app_id: bigint
  bundle_bps: number
  top10_bps: number
  creator_launches: Defaulted<number>
  creator_graduated: Defaulted<number>
  computed_round: bigint
}

export interface AlgoUsd1mTable {
  minute: Timestamp
  usd: string
  sources: number
}

export type KeeperKind = 'settle' | 'graduate' | 'harvest' | 'poke'

export interface KeeperJobsTable {
  kind: KeeperKind
  launch_id: Defaulted<bigint>
  /** The launch's factory; 0 for the poke, a buyback job (0009). */
  factory_app_id: bigint
  due_round: bigint
  state: Defaulted<'pending' | 'sent' | 'done' | 'skipped' | 'failed'>
  attempts: Defaulted<number>
  last_error: string | null
  txid: string | null
  updated_at: Timestamp
  /** A pending job is not tried before this (0008). */
  next_attempt_at: Timestamp
}

export interface AccountsTable {
  address: string
  created_at: Timestamp
  last_seen_at: Timestamp
  nfd: string | null
  banned_at: Date | null
}

export interface AuthNoncesTable {
  nonce: string
  address: string
  domain: string
  issued_at: Timestamp
  expires_at: Date | string
  used_at: Date | null
}

export interface SessionsTable {
  id: string
  address: string
  token_hash: Buffer
  created_at: Timestamp
  expires_at: Date | string
  revoked_at: Date | null
  user_agent: string | null
  ip_hash: Buffer | null
}

export interface CreatorProfilesTable {
  launch_id: bigint
  factory_app_id: bigint
  version: number
  author: string
  links: Defaulted<unknown>
  bio: Defaulted<string>
  signature: Buffer
  created_at: Timestamp
}

export interface PostsTable {
  id: string
  launch_id: bigint
  factory_app_id: bigint
  author: string
  parent_id: string | null
  body: string
  created_at: Timestamp
}

export interface ReactionsTable {
  post_id: string
  address: string
  kind: 'like'
  created_at: Timestamp
}

/** Who follows whom (migrations/0004_calls.up.sql); the followee may never have signed in. */
export interface FollowsTable {
  follower: string
  followee: string
  created_at: Timestamp
}

/** A wallet's own name, bio and picture (migrations/0016_profiles.up.sql). */
export interface ProfilesTable {
  address: string
  name: string | null
  name_key: ColumnType<string | null, never, never>
  bio: string | null
  avatar_cid: string | null
  banner: Buffer | null
  banner_v: string | null
  x: string | null
  telegram: string | null
  website: string | null
  updated_at: Timestamp
}

/** A token's links, set by its creator (migrations/0020_token_links.up.sql). */
export interface TokenLinksTable {
  asset_id: bigint
  website: string | null
  x: string | null
  telegram: string | null
  discord: string | null
  /** The wallet that saved them; null when the team set them in the database. */
  updated_by: string | null
  updated_at: Timestamp
}

/** A referral link's code (migrations/0015_referrals.up.sql). */
export interface ReferralCodesTable {
  code: string
  address: string
  created_at: Timestamp
}

/** Who brought whom to the Terminal: set once, never changed. */
export interface ReferralsTable {
  trader: string
  referrer: string
  created_at: Timestamp
}

/** A referral payment in a group the API saw confirmed (microAlgo). */
export interface ReferralPayoutsTable {
  txid: string
  level: number
  referrer: string
  trader: string
  amount: bigint
  round: bigint
  created_at: Timestamp
}

export interface CallPayoutsTable {
  txid: string
  post_id: string
  author: string
  trader: string
  asset_id: bigint
  amount: bigint
  round: bigint
  created_at: Timestamp
}

export interface ScheduledLaunchesTable {
  id: string
  creator: string
  name: string
  /** Upper case, as the launch writes it. */
  unit_name: string
  url: string
  thesis: string | null
  creator_buy: Generated<bigint>
  website: string | null
  x: string | null
  telegram: string | null
  discord: string | null
  starts_at: Timestamp
  cancelled_at: Timestamp | null
  created_at: Timestamp
}

/** "Verify your project" requests (migration 0025). No identity documents: the KYC is a video call. */
export interface VerifyRequestsTable {
  id: string
  factory_app_id: bigint
  launch_id: bigint
  asset_id: bigint
  creator: string
  project: string
  summary: string
  utility: string
  website: string | null
  github: string | null
  demo: string | null
  docs: string | null
  x: string | null
  telegram: string | null
  team: string
  team_public: boolean
  team_wallets: string | null
  tokenomics: string | null
  contact: string
  kyc_call: boolean
  timezone: string | null
  status: Generated<'pending' | 'approved' | 'rejected'>
  review_note: string | null
  created_at: Timestamp
  reviewed_at: Timestamp | null
}

/**
 * Governance (0032, 0033, 0034, 0035): proposals, every wallet's power at a proposal's snapshot (with the
 * locks behind it), and each wallet's latest vote with its signed, never-sent 0 ALGO transaction.
 * Amounts are numeric(20,0) strings in base units of the governance token.
 */
export interface ProposalsTable {
  id: Generated<bigint>
  locker_app_id: bigint
  asset_id: bigint
  author: string
  /** poll | standard | critical (0034); its thresholds below are the ones it opened with. */
  kind: 'poll' | 'standard' | 'critical'
  /** The quorum in bps of total_power (0034). */
  quorum_bps: number
  /** The majority in bps of For + Against; null for a poll (0034). */
  pass_bps: number | null
  title: string
  body: string
  options: string[]
  snapshot_round: bigint
  snapshot_at: Timestamp
  ends_at: Timestamp
  /** The sum of every wallet's power at the snapshot: the base of the quorum. */
  total_power: string
  created_at: Generated<Date>
  hidden_at: Date | null
  hidden_reason: string | null
  outcome_note: string | null
  outcome_txid: string | null
  /** Hex SHA-256 of every wallet's power at the snapshot (snapshotHash, 0033). */
  snapshot_hash: string | null
  /** Hex SHA-256 of the whole proposal, snapshot_hash included (proposalHash, 0033): what a vote signs. */
  content_hash: string | null
}

export interface ProposalPowerTable {
  proposal_id: bigint
  owner: string
  power: string
  /** [{ lockId, amount, lockedAt, unlockAt, durationPpm, warmupPpm, power }], amounts as strings. */
  locks: ColumnType<unknown, string, string>
}

export interface ProposalVotesTable {
  proposal_id: bigint
  voter: string
  option: number
  power: string
  /** The "at" of the signed note, unix seconds. */
  signed_at: bigint
  signer: string
  /** Base64 of the signed transaction. */
  signed_txn: string
  /** The proposal's content_hash as the vote's note signed it (0033). */
  proposal_hash: string | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

/**
 * A proposal submitted from outside the team (0035, 17 Dec): not public and without a snapshot until
 * the team approves it (the vote then opens as a new row in proposals, named by proposal_id) or rejects
 * it with a reason its author sees.
 */
export interface ProposalRequestsTable {
  id: Generated<bigint>
  locker_app_id: bigint
  asset_id: bigint
  author: string
  kind: 'poll' | 'standard' | 'critical'
  title: string
  body: string
  options: string[]
  /** The vote's length in days, counted from the approval. */
  days: number
  /** The author's locked amount when it was submitted, base units. */
  locked: string
  status: Generated<'pending' | 'approved' | 'rejected'>
  reject_reason: string | null
  proposal_id: bigint | null
  created_at: Generated<Date>
  reviewed_at: Date | null
}

/** Competition entries (migration 0029). The contact stays private; the rest is the public list. */
export interface CompetitionEntriesTable {
  id: string
  round: string
  category: 'utility' | 'meme'
  factory_app_id: bigint
  launch_id: bigint
  asset_id: bigint
  creator: string
  project: string
  pitch: string
  demo: string | null
  x_post: string | null
  x: string | null
  telegram: string | null
  contact: string
  timezone: string | null
  status: Generated<'entered' | 'finalist' | 'winner' | 'out'>
  review_note: string | null
  created_at: Timestamp
  reviewed_at: Timestamp | null
}

export interface ReportsTable {
  id: string
  target: 'thesis' | 'post' | 'launch'
  /** For a launch, its asset id (unique across factories; launch ids are not). */
  target_id: string
  reporter: string
  reason: string
  created_at: Timestamp
  resolved_at: Date | null
  resolution: string | null
}

export interface ModerationTable {
  target: 'thesis' | 'post' | 'launch' | 'account'
  /** For a launch, its asset id (unique across factories; launch ids are not). */
  target_id: string
  action: 'hide' | 'unhide' | 'label'
  label: string | null
  reason: string
  moderator: string
  created_at: Timestamp
}

export interface WatchlistsTable {
  address: string
  launch_id: bigint
  factory_app_id: bigint
  created_at: Timestamp
}

/** A Terminal token (any ASA) on a wallet's watchlist (0036). */
export interface MarketWatchlistTable {
  address: string
  asset_id: bigint
  created_at: Timestamp
}

export interface NotificationsTable {
  id: string
  address: string
  kind: string
  payload: unknown
  created_at: Timestamp
  read_at: Date | null
}

export interface SponsorLedgerTable {
  address: string
  day: ColumnType<Date, Date | string, Date | string>
  txns: Defaulted<number>
  fee_micro: Defaulted<bigint>
}

export interface SponsorRequestsTable {
  quote_id: string
  address: string
  ip_hash: Buffer | null
  method: string
  fee_micro: bigint
  state: Defaulted<'quoted' | 'signed' | 'sent' | 'confirmed' | 'rejected' | 'expired'>
  txid: string | null
  created_at: Timestamp
}

export interface OutboxTable {
  id: Generated<bigint>
  /** The writing transaction (xid8, as text): readers order by (xid, id), see outbox.ts (0038). */
  xid: Generated<string>
  topic: string
  payload: unknown
  created_at: Timestamp
  sent_at: Date | null
}

/** An image upload's slot, taken before the image is decoded or pinned (migrations/0030_image_upload_slots.up.sql). */
export interface ImageUploadsTable {
  id: string
  uploader: string
  state: Defaulted<'reserved' | 'pinned' | 'refused'>
  created_at: Defaulted<Date>
}

/** One small copy of a token image (migrations/0006_images.up.sql): 256 x 256 WebP, by CID. */
export interface ImagesTable {
  cid: string
  thumb: Buffer
  source: 'upload' | 'gateway'
  uploader: string | null
  created_at: Defaulted<Date>
}

/** One week of the traders' cashback (migrations/0007_cashback.up.sql). */
export interface RewardEpochsTable {
  /** The QwoopRewards app the week belongs to (migration 0028; 0 only until the indexer adopts the older rows). */
  rewards_app_id: bigint
  week_start: Date
  /** The trades counted are [window_start, week_end). */
  window_start: Date
  week_end: Date
  state: 'built' | 'posted' | 'live' | 'cancelled' | 'empty' | 'failed'
  chain_epoch: bigint | null
  budget: bigint
  allocated: bigint
  to_buyback: bigint
  total: bigint
  root: Buffer | null
  data_hash: Buffer | null
  list_json: string
  txid: string | null
  /**
   * The round the postRoot transaction was confirmed in (migration 0031; null before it). A read of the
   * rewards app that does not show this post yet is from before this round and decides nothing.
   */
  posted_round: bigint | null
  live_at: Date | null
  last_error: string | null
  created_at: Defaulted<Date>
  updated_at: Defaulted<Date>
}

/** QwoopRewards' Claimed events (0010): the cashback paid out. */
export interface RewardClaimsTable {
  txid: string
  /** The QwoopRewards app that paid (migration 0028). */
  rewards_app_id: bigint
  event_index: number
  account: string
  amount: bigint
  /** The account's cumulative total in the root it claimed against. */
  total: bigint
  round: bigint
  block_time: Timestamp
}

/** One address in a week's cashback tree. */
export interface RewardEntriesTable {
  rewards_app_id: bigint
  week_start: Date
  address: string
  fee_paid: bigint
  share: bigint
  total: bigint
}

/**
 * The Terminal for every Algorand token (0012): Tinyman v2 ASA/ALGO pools, whoever launched the
 * token. ASA amounts are numeric(20,0) strings (an ASA can hold up to 2^64 - 1 base units); prices
 * are raw, microAlgo per base unit, as decimal strings.
 */
export interface MarketAssetsTable {
  asset_id: bigint
  name: Defaulted<string>
  unit_name: Defaulted<string>
  decimals: number
  total: string
  creator: string | null
  manager: string | null
  reserve: string | null
  freeze: string | null
  clawback: string | null
  default_frozen: Defaulted<boolean>
  url: Defaulted<string>
  deleted: Defaulted<boolean>
  fetched_at: Defaulted<Date>
  /** What the reserve address holds, in base units (0026): total minus this is the supply in circulation. Null until read. */
  reserve_balance: ColumnType<string | null, string | null | undefined, string | null>
  reserve_balance_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  /** When the asset's whole configuration history was last read from the chain (0039); null: not yet. */
  history_at: ColumnType<Date | null, Date | null | undefined, Date | null>
}

/** One address of an ASA changed, or the ASA destroyed (0039); `new` null is final. */
export interface MarketAssetChangesTable {
  asset_id: bigint
  round: bigint
  intra: number
  step: number
  field: 'manager' | 'reserve' | 'freeze' | 'clawback' | 'destroyed'
  old: string | null
  new: string | null
  txid: string
  sender: string
  block_time: Timestamp
}

/** Migration 0040: how often an asset's freeze and clawback were used. */
export interface MarketAssetUseTable {
  asset_id: bigint
  read_to: bigint
  read_at: Timestamp
  complete: boolean
  freezes: Generated<bigint>
  freezes_contract: Generated<bigint>
  unfreezes: Generated<bigint>
  unfreezes_contract: Generated<bigint>
  clawbacks: Generated<bigint>
  clawbacks_contract: Generated<bigint>
  clawed_back: Generated<string>
  first_at: Timestamp | null
  last_at: Timestamp | null
}

export interface MarketAssetWalletsTable {
  asset_id: bigint
  wallet: string
  frozen: boolean
  ever_frozen: boolean
  round: bigint
}

export interface MarketAssetUseLogTable {
  asset_id: bigint
  round: bigint
  intra: number
  step: number
  kind: 'freeze' | 'unfreeze' | 'clawback'
  wallet: string
  receiver: string | null
  amount: string | null
  contract: boolean
  sender: string
  txid: string
  block_time: Timestamp
}

export interface MarketPoolsTable {
  pool: string
  asset_id: bigint
  app_id: bigint
  /** The venue (0021): a Tinyman v2 pool, or a Pact V2 pool (pool = the pool app's address). */
  amm: Defaulted<'tinyman' | 'pact'>
  reserve_asset: string | null
  reserve_algo: bigint | null
  price: string | null
  trades: Defaulted<bigint>
  volume_micro: Defaulted<string>
  /** Null, like the first and last trade, until a swap is seen (0042). */
  first_round: bigint | null
  first_trade_at: Timestamp | null
  /** The last trade applied; 0: none. */
  last_round: Defaulted<bigint>
  last_offset: Defaulted<number>
  last_event: Defaulted<number>
  last_trade_at: Timestamp | null
  /** The last read of the pool's own state (apps/indexer poolsweep.ts); null: only swaps so far. */
  reserves_round: Defaulted<bigint | null>
  reserves_read_at: Defaulted<Timestamp | null>
  /** In the first full read, before any swap was seen: never a new pair. */
  known_before_trade: Defaulted<boolean>
}

export interface MarketTradesTable {
  txid: string
  event_index: number
  pool: string
  asset_id: bigint
  round: bigint
  intra_round_offset: number
  trader: string
  side: 'buy' | 'sell'
  algo_micro: bigint
  tokens: string
  price_after: string
  via: Defaulted<'qwoop' | 'extern'>
  signer: ColumnType<Signer | null, Signer | null | undefined, Signer | null>
  block_time: Timestamp
}

export interface MarketCandlesTable {
  asset_id: bigint
  span: CandleSpan
  start_at: Timestamp
  open: string
  high: string
  low: string
  close: string
  volume_micro: Defaulted<string>
  buys: Defaulted<number>
  sells: Defaulted<number>
  last_round: bigint
  last_offset: number
  last_event: number
}

/** Where a token's logo is (packages/market logos.ts) and the API's small copy of it. */
export interface MarketLogosTable {
  asset_id: bigint
  source: 'tinyman' | 'arc19' | 'arc3' | 'arc69' | 'url' | null
  location: string | null
  verified: Defaulted<boolean>
  checked_at: Timestamp
  thumb: Buffer | null
  thumb_of: string | null
  thumb_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
}

/**
 * The reserve watch (apps/indexer/src/poolwatch.ts): each watched pool's state as last read from
 * the chain and the value behind one LP share; a fall past the threshold is an alert.
 */
export interface MarketPoolWatchTable {
  pool: string
  asset_id: bigint
  app_id: bigint
  checked_at: Timestamp
  reserve_algo: string
  reserve_asset: string
  issued: string
  share_value: string
  peak_value: string
  alert_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
  alert_drop_bps: number | null
  alert_from: string | null
  alert_to: string | null
}

/**
 * QwoopLocker's time-locks (0018), as its Locked / Extended / Unlocked events tell them. One row per
 * lock, keyed on (locker app, lock id). amount is a numeric(20,0) string (any ASA, up to 2^64 - 1).
 */
export interface LocksTable {
  locker_app_id: bigint
  lock_id: bigint
  owner: string
  asset_id: bigint
  amount: string
  /** The latest unlock time: an extension moves it later, never earlier. */
  unlock_at: Timestamp
  /** Block time of the lock. */
  created_at: Timestamp
  lock_txid: string
  lock_round: bigint
  extended_txid: string | null
  extended_round: bigint | null
  /** Block time of the withdrawal; null while the tokens are locked. */
  withdrawn_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
  withdraw_txid: string | null
  withdraw_round: bigint | null
}

export interface Database {
  indexer_state: IndexerStateTable
  launches: LaunchesTable
  curves: CurvesTable
  window_deposits: WindowDepositsTable
  window_settlements: WindowSettlementsTable
  window_claims: WindowClaimsTable
  trades: TradesTable
  candles: CandlesTable
  holders: HoldersTable
  graduations: GraduationsTable
  harvests: HarvestsTable
  token_claims: TokenClaimsTable
  creator_claims: CreatorClaimsTable
  platform_sweeps: PlatformSweepsTable
  pokes: PokesTable
  buyback_harvests: BuybackHarvestsTable
  theses: ThesesTable
  wallet_fundings: WalletFundingsTable
  risk_scores: RiskScoresTable
  algo_usd_1m: AlgoUsd1mTable
  keeper_jobs: KeeperJobsTable
  accounts: AccountsTable
  auth_nonces: AuthNoncesTable
  sessions: SessionsTable
  creator_profiles: CreatorProfilesTable
  posts: PostsTable
  reactions: ReactionsTable
  follows: FollowsTable
  reports: ReportsTable
  moderation: ModerationTable
  watchlists: WatchlistsTable
  market_watchlist: MarketWatchlistTable
  notifications: NotificationsTable
  sponsor_ledger: SponsorLedgerTable
  sponsor_requests: SponsorRequestsTable
  outbox: OutboxTable
  images: ImagesTable
  image_uploads: ImageUploadsTable
  reward_epochs: RewardEpochsTable
  reward_entries: RewardEntriesTable
  reward_claims: RewardClaimsTable
  market_assets: MarketAssetsTable
  market_pools: MarketPoolsTable
  market_trades: MarketTradesTable
  market_candles: MarketCandlesTable
  market_logos: MarketLogosTable
  market_pool_watch: MarketPoolWatchTable
  market_asset_changes: MarketAssetChangesTable
  market_asset_use: MarketAssetUseTable
  market_asset_wallets: MarketAssetWalletsTable
  market_asset_use_log: MarketAssetUseLogTable
  referral_codes: ReferralCodesTable
  referrals: ReferralsTable
  referral_payouts: ReferralPayoutsTable
  call_payouts: CallPayoutsTable
  profiles: ProfilesTable
  locks: LocksTable
  token_links: TokenLinksTable
  scheduled_launches: ScheduledLaunchesTable
  verify_requests: VerifyRequestsTable
  competition_entries: CompetitionEntriesTable
  proposals: ProposalsTable
  proposal_power: ProposalPowerTable
  proposal_votes: ProposalVotesTable
  proposal_requests: ProposalRequestsTable
}

/** Every table, with the role that writes it. */
export const TABLE_WRITERS: Record<keyof Database, 'indexer' | 'api' | 'both'> = {
  indexer_state: 'indexer',
  launches: 'indexer',
  curves: 'indexer',
  window_deposits: 'indexer',
  window_settlements: 'indexer',
  window_claims: 'indexer',
  trades: 'indexer',
  candles: 'indexer',
  holders: 'indexer',
  graduations: 'indexer',
  harvests: 'indexer',
  token_claims: 'indexer',
  creator_claims: 'indexer',
  platform_sweeps: 'indexer',
  pokes: 'indexer',
  buyback_harvests: 'indexer',
  theses: 'indexer',
  wallet_fundings: 'indexer',
  risk_scores: 'indexer',
  algo_usd_1m: 'indexer',
  keeper_jobs: 'indexer',
  accounts: 'api',
  auth_nonces: 'api',
  sessions: 'api',
  creator_profiles: 'api',
  posts: 'api',
  reactions: 'api',
  follows: 'api',
  reports: 'api',
  moderation: 'api',
  watchlists: 'api',
  market_watchlist: 'api',
  notifications: 'api',
  sponsor_ledger: 'api',
  sponsor_requests: 'api',
  outbox: 'both',
  images: 'api',
  image_uploads: 'api',
  reward_epochs: 'indexer',
  reward_entries: 'indexer',
  reward_claims: 'indexer',
  market_assets: 'indexer',
  market_pools: 'indexer',
  market_trades: 'indexer',
  market_candles: 'indexer',
  // the indexer finds the logos, the API keeps the thumbnails
  market_logos: 'both',
  market_pool_watch: 'indexer',
  market_asset_changes: 'indexer',
  market_asset_use: 'indexer',
  market_asset_wallets: 'indexer',
  market_asset_use_log: 'indexer',
  referral_codes: 'api',
  referrals: 'api',
  referral_payouts: 'api',
  call_payouts: 'api',
  profiles: 'api',
  locks: 'indexer',
  token_links: 'api',
  scheduled_launches: 'api',
  verify_requests: 'api',
  competition_entries: 'api',
  proposals: 'api',
  proposal_power: 'api',
  proposal_votes: 'api',
  proposal_requests: 'api',
}

export type Launch = Selectable<LaunchesTable>
export type NewLaunch = Insertable<LaunchesTable>
export type Curve = Selectable<CurvesTable>
export type CurveUpdate = Updateable<CurvesTable>
export type Trade = Selectable<TradesTable>
export type NewTrade = Insertable<TradesTable>
export type Candle = Selectable<CandlesTable>
export type Lock = Selectable<LocksTable>
