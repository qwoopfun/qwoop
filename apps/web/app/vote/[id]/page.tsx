import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { ProposalView } from '@/components/VoteView'

type Params = { params: Promise<{ id: string }> }

export const metadata: Metadata = { title: 'Proposal: Qwoop governance', robots: { index: false } }

/** One proposal: /vote/<id>. */
export default async function ProposalPage({ params }: Params) {
  const id = (await params).id
  if (!/^[1-9][0-9]{0,17}$/.test(id)) notFound()
  return (
    <main className="wrap narrow gov">
      <ProposalView id={id} />
    </main>
  )
}
