import type { QwoopDb } from '@qwoop/db'

/**
 * The $QWOOP a trader has for the holders' lower Terminal fee: in the wallet plus still in the Qwoop
 * Locker, an ended lock not withdrawn yet included. Locking must not cost a holder the discount
 * (22 Dec). Each read stands on its own: a wallet that opted out after locking everything has no
 * holding to read, and a failed read counts as nothing, so the worst case is the full fee.
 */
export async function holderTokens(db: QwoopDb, o: { lockerAppId?: bigint | undefined; assetId: bigint; owner: string; enough: bigint }, wallet: () => Promise<bigint>): Promise<bigint> {
  const inWallet = await wallet().catch(() => 0n)
  if (inWallet >= o.enough || o.lockerAppId === undefined) return inWallet
  try {
    const r = await db
      .selectFrom('locks')
      .select((eb) => eb.fn.sum<string | null>('amount').as('n'))
      .where('locker_app_id', '=', o.lockerAppId)
      .where('owner', '=', o.owner)
      .where('asset_id', '=', o.assetId)
      .where('withdrawn_at', 'is', null)
      .executeTakeFirst()
    return inWallet + BigInt(r?.n ?? 0)
  } catch {
    return inWallet
  }
}
