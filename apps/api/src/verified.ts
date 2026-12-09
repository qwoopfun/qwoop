import type { QwoopDb } from '@qwoop/db'
import { sql } from 'kysely'

/** Tokens checked by hand by the Qwoop team ("Verify your project", routes/verify.ts). Kept apart from the routes so public.ts can read it. */

/** The label in qwoop.moderation (target 'launch', target_id = the asset id) that marks a token verified by the team. */
export const VERIFIED_LABEL = 'qwoop-verified'
/** Which of these assets carry the team's verified label (the latest label row for each decides). */
export async function verifiedAssets(db: QwoopDb, assetIds: readonly bigint[]): Promise<Set<string>> {
  if (assetIds.length === 0) return new Set()
  const ids = assetIds.map((a) => a.toString())
  const rows = await sql<{ target_id: string }>`
    select distinct on (target_id) target_id, label from qwoop.moderation
    where target = 'launch' and action = 'label' and target_id = any(${ids})
    order by target_id, created_at desc`.execute(db)
  return new Set((rows.rows as { target_id: string; label: string | null }[]).filter((r) => r.label === VERIFIED_LABEL).map((r) => r.target_id))
}

