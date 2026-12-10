/**
 * The Qwoop contract ids baked into the build (NEXT_PUBLIC_QWOOP_*_APP_ID(S)), so the API cannot
 * change them. Kept apart from lib/guard.ts, which needs algosdk: pages that only show tokens read
 * these ids too (lib/reserved.ts), and must not load the SDK for them.
 */
export interface KnownApps {
  /**
   * Every QwoopFactory version, oldest first (the contracts are immutable: a fix is a new factory
   * next to the old one, which keeps trading). Empty when the build has no factory id.
   */
  factories: readonly bigint[]
  rewards: bigint | null
  /** QwoopRewardsV2, the second factory's cashback: a rebate claim may call it next to (or instead of) the first. */
  rewardsV2?: bigint | null
  tinyman: bigint | null
  /** QwoopBuyback, which the Terminal fee may be paid to (no calls to it are signed through Qwoop). */
  buyback?: bigint | null
  /** The treasury QwoopBuyback pays, which the Terminal fee may be paid to instead. */
  treasury?: string | null
  /**
   * Pact V2's vault (7 Dec), on mainnet builds only: a Terminal trade of a token with no Tinyman
   * pool deposits there and calls a Pact pool app, which lib/txGuard.ts checks on chain first.
   */
  pact?: { vault: bigint; vaultAddress: string } | null
}

/** Every rewards app the build knows (each factory pays its own). */
export const rewardsAppsOf = (apps: KnownApps): bigint[] => [apps.rewards, apps.rewardsV2 ?? null].filter((a): a is bigint => a !== null)

/** Pact V2's vault on mainnet (packages/market pact.ts PACT_MAINNET, written out: this file loads no package). */
export const PACT_VAULT_MAINNET = { vault: 3656084807n, vaultAddress: '7FSDP27MVWXOUT55I2GNQIEF6OFDFWFJBD3GIZQ4VJHZHXCLFOG2X3PZGM' } as const

/** An Algorand address (58 base32 characters); its checksum is checked by algosdk in lib/guard.ts. */
const addr = (v: string | undefined): string | null => {
  const t = v?.trim()
  return t !== undefined && /^[A-Z2-7]{58}$/.test(t) ? t : null
}

const id = (v: string | undefined): bigint | null => {
  const t = v?.trim()
  return t !== undefined && /^\d{1,20}$/.test(t) && BigInt(t) > 0n ? BigInt(t) : null
}

/**
 * NEXT_PUBLIC_QWOOP_FACTORY_APP_IDS (comma-separated, oldest first), or else the older single
 * NEXT_PUBLIC_QWOOP_FACTORY_APP_ID. A list with an entry that is not an app id counts as no id at
 * all: the check then fails closed (on mainnet it refuses to sign) instead of trusting part of it.
 */
export function parseFactories(list: string | undefined, single: string | undefined): bigint[] {
  if (list !== undefined && list.trim() !== '') {
    const ids = list.split(',').map(id)
    return ids.every((v): v is bigint => v !== null) ? ids : []
  }
  const one = id(single)
  return one === null ? [] : [one]
}

export const KNOWN_APPS: KnownApps = {
  // literal names: Next.js inlines only process.env.NEXT_PUBLIC_* written out in full
  factories: parseFactories(process.env.NEXT_PUBLIC_QWOOP_FACTORY_APP_IDS, process.env.NEXT_PUBLIC_QWOOP_FACTORY_APP_ID),
  rewards: id(process.env.NEXT_PUBLIC_QWOOP_REWARDS_APP_ID),
  rewardsV2: id(process.env.NEXT_PUBLIC_QWOOP_REWARDS_V2_APP_ID),
  tinyman: id(process.env.NEXT_PUBLIC_QWOOP_TINYMAN_APP_ID),
  buyback: id(process.env.NEXT_PUBLIC_QWOOP_BUYBACK_APP_ID),
  treasury: addr(process.env.NEXT_PUBLIC_QWOOP_TREASURY_ADDRESS),
  pact: process.env.NEXT_PUBLIC_QWOOP_NETWORK === 'mainnet' ? PACT_VAULT_MAINNET : null,
}
