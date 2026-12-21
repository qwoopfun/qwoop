import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { Icon } from '@/components/Icon'
import { assetIdOk } from '@/lib/risk'
import './scan.css'

export const metadata: Metadata = {
  title: 'Risk scanner',
  description: 'Facts about any Algorand asset, read from the chain, each with its proof: who can freeze or take back tokens, the supply, the pool and its lock, the biggest holders. No score.',
  alternates: { canonical: '/scan' },
  // not linked or announced yet: kept out of search until the launch
  robots: { index: false, follow: false },
}

type SearchParams = Promise<Record<string, string | string[] | undefined>>

const EXAMPLES = [
  { id: '31566704', label: 'USDC' },
  { id: '3802719869', label: '$QWOOP' },
  { id: '2537013734', label: 'tALGO' },
]

/** /scan?id=… goes to /scan/<id>, so the form works without JavaScript. */
export default async function ScanPage({ searchParams }: { searchParams: SearchParams }) {
  const raw = (await searchParams).id
  const id = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? ''
  // leading zeros are forgiven here (a pasted id); 0 and ids past 2^64 - 1 get the error below
  const canonical = id.replace(/^0+(?=\d)/, '')
  if (assetIdOk(canonical)) redirect(`/scan/${canonical}`)
  return (
    <main className="wrap sc">
      <header className="pv-head sc-head">
        <p className="sc-kicker">Read from Algorand mainnet</p>
        <h1 className="h-ico">
          <Icon name="search" size={22} />
          Risk scanner
        </h1>
        <p className="pv-sub">
          Paste an asset id and see what the chain says about it: who can freeze or take back tokens, what the manager can still change, the supply, the main pool and how much of its LP is locked, the biggest holders. Each fact links to
          its proof. There is no score: you weigh the facts.
        </p>
      </header>
      <form className="sc-search" action="/scan" method="get" role="search">
        <label className="sc-q">
          <Icon name="search" size={16} />
          <span className="sr-only">Asset id</span>
          <input name="id" inputMode="numeric" pattern="[0-9]{1,20}" placeholder="Asset id, like 31566704" defaultValue={id} autoComplete="off" required />
        </label>
        <button className="btn" type="submit">
          Scan
        </button>
      </form>
      {id !== '' && <p className="sc-err">An asset id is a whole number from 1 up, like 31566704.</p>}
      <p className="sc-try">
        Try:{' '}
        {EXAMPLES.map((e, i) => (
          <span key={e.id}>
            {i > 0 && ' · '}
            <a href={`/scan/${e.id}`}>{e.label}</a>
          </span>
        ))}
      </p>
    </main>
  )
}
