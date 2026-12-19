import type { Metadata } from 'next'
import { StatusView } from '@/components/StatusView'
import '../transparency/transparency.css'

export const metadata: Metadata = {
  title: 'Status',
  description: 'Is Qwoop working right now? The API, the Algorand node, the indexer, the live feed and the fee sponsor, checked live.',
}

export default function StatusPage() {
  return <StatusView />
}
