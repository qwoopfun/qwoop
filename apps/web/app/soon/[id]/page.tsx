import { cleanLabel } from '@qwoop/market'
import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { SoonView } from '@/components/SoonView'
import { API, LIVE } from '@/lib/api'
import type { Scheduled } from '@/lib/scheduled'

type Params = { params: Promise<{ id: string }> }

const valid = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const id = (await params).id
  if (!valid(id) || !LIVE) return { robots: { index: false } }
  try {
    // a minute is fine: the name, ticker and time never change once scheduled
    const r = await fetch(`${API}/v1/scheduled/${id}`, { next: { revalidate: 60 } })
    if (!r.ok) return { robots: { index: false } }
    const s = ((await r.json()) as { scheduled: Scheduled }).scheduled
    const when = `${new Date(s.startsAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`
    const title = `$${cleanLabel(s.ticker)} launches ${when}`
    return {
      title: { absolute: `${title} · Qwoop` },
      description: `${cleanLabel(s.name)} launches on Qwoop at ${when}. Be there for the Window: ~28 s, the same price for everyone.`,
      openGraph: { title },
      robots: { index: false },
    }
  } catch {
    return { robots: { index: false } }
  }
}

/** A scheduled launch's countdown: /soon/<id> (lib/scheduled.ts). */
export default async function SoonPage({ params }: Params) {
  const id = (await params).id
  if (!valid(id) || !LIVE) notFound()
  return (
    <main className="wrap narrow">
      <Link href="/" className="back">
        ‹ Launches
      </Link>
      <SoonView id={id} />
    </main>
  )
}
