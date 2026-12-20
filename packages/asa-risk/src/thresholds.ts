/**
 * Every threshold a fact level depends on. Calibrated on mainnet assets before 1.0 (plan §7); a change
 * here is a methodology change (registry/METHODOLOGY-CHANGELOG.md).
 */
export const THRESHOLDS = {
  /** A reserve that is an ordinary account holding at least this share of the supply: notice. */
  reserveNoticeBps: 2500,
  top10NoticeBps: 2500,
  top10AttentionBps: 4000,
  creatorNoticeBps: 500,
  creatorAttentionBps: 1000,
  /** Main pool TVL in microALGO (both sides). */
  liquidityAttentionMicroAlgo: 250_000_000n,
  liquidityNoticeMicroAlgo: 2_000_000_000n,
  /** burnedPermanent + timeLocked below this share of the external LP: notice. */
  lpSecuredNoticeBps: 5000,
  /** A running lock that ends within this many seconds: notice. */
  lpLockSoonSeconds: 30n * 86_400n,
  /** A creator that is an ordinary account and made more fungible assets than this in 24 h: notice. */
  creatorAssets24hNotice: 10,
  /** A holder with at least this share of circulating supply is checked for being an application. */
  top10ApplicationCheckBps: 500,
} as const

/** Holders are read above circulating / HOLDER_DIVISOR (plan §4, "Holderii"). */
export const HOLDER_DIVISOR = 1000n
