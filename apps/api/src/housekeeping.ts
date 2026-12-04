import type { QwoopDb } from '@qwoop/db'

/**
 * The API's own tables that only grow, trimmed once an hour inside the API process (no cron):
 * sign-in nonces past their expiry, sessions a week past theirs, sponsor requests that were only
 * quoted after a day and every other one after 30 days (the caps only look at today).
 */
export async function housekeeping(db: QwoopDb, now = new Date()): Promise<{ nonces: bigint; sessions: bigint; requests: bigint }> {
  const day = 86_400_000
  const nonces = await db.deleteFrom('auth_nonces').where('expires_at', '<', now).executeTakeFirst()
  const sessions = await db.deleteFrom('sessions').where('expires_at', '<', new Date(now.getTime() - 7 * day)).executeTakeFirst()
  const requests = await db
    .deleteFrom('sponsor_requests')
    .where((eb) => eb.or([eb.and([eb('state', '=', 'quoted'), eb('created_at', '<', new Date(now.getTime() - day))]), eb('created_at', '<', new Date(now.getTime() - 30 * day))]))
    .executeTakeFirst()
  return { nonces: nonces.numDeletedRows, sessions: sessions.numDeletedRows, requests: requests.numDeletedRows }
}
