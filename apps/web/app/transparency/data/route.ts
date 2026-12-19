import { loadTreasury } from '@/lib/treasury'

/**
 * The treasury's ledger as JSON, for /transparency. Built on the server at most once every 15 minutes
 * (the indexer reads are a megabyte or more), then served from the cache: no cron, no database.
 */
export const revalidate = 900

export async function GET() {
  try {
    return Response.json(await loadTreasury())
  } catch {
    // not cached: the next request tries the indexer again
    return Response.json({ error: 'The public indexer did not answer. Try again in a minute.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } })
  }
}
