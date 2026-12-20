import type { Metadata } from 'next'
import { vercelCommit } from '@qwoop/market'
import { StatusView } from '@/components/StatusView'
import '../transparency/transparency.css'

export const metadata: Metadata = {
  title: 'Status',
  description: 'Is Qwoop working right now? The API, the Algorand node, the indexer, the live feed and the fee sponsor, checked live.',
}

export default function StatusPage() {
  // the public commit Vercel built this site from (none outside Vercel, or for another repository)
  const siteCommit = vercelCommit(process.env)
  return <StatusView {...(siteCommit !== undefined ? { siteCommit } : {})} />
}
