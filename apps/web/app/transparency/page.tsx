import type { Metadata } from 'next'
import { TransparencyView } from '@/components/TransparencyView'
import '../stats/stats.css'
import './transparency.css'

export const metadata: Metadata = {
  title: 'Transparency',
  description: "The Qwoop treasury's money in and out, every move with its transaction, and the contracts with their code. Read from Algorand.",
}

/** The numbers are read in the browser: the treasury ledger from /transparency/data, the contract ids from the API. */
export default function TransparencyPage() {
  return <TransparencyView />
}
