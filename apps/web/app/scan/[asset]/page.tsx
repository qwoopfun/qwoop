import type { Metadata } from 'next'
import Link from 'next/link'
import { headers } from 'next/headers'
import { notFound } from 'next/navigation'
import { Icon } from '@/components/Icon'
import { assetIdOk, assetTitle, disputeLink, evidenceLink, FACT_TITLE, factLine, KIND_LABEL, LEVEL_LABEL, methodologyHref, ordered, readRisk, type RiskFact, servedAge } from '@/lib/risk'
import '../scan.css'

type Params = { params: Promise<{ asset: string }> }

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const asset = (await params).asset
  // kept out of search until the launch, like /scan
  return { title: `Risk facts for asset ${asset}`, alternates: { canonical: `/scan/${asset}` }, robots: { index: false, follow: false } }
}

function Fact({ f, decimals, report }: { f: RiskFact; decimals: number; report: { assetId: string; evaluatedAtRound: string; methodologyVersion: string } }) {
  const level = f.status === 'ok' ? f.level : undefined
  const dispute = level === 'attention' ? disputeLink(f, report) : null
  const links = f.evidence.map(evidenceLink).filter((x): x is { href: string; label: string } => x !== null)
  const seen = new Set<string>()
  return (
    <li className={`sc-fact${level ? ` sc-${level}` : ' sc-na'}`}>
      <div className="sc-ft">
        <h3>{FACT_TITLE[f.code] ?? f.code}</h3>
        <span className="sc-lv">{level ? LEVEL_LABEL[level] : f.status === 'unavailable' ? 'Not read' : 'n/a'}</span>
      </div>
      <p>{factLine(f, decimals)}</p>
      {(links.length > 0 || f.degraded) && (
        <p className="sc-ev">
          {f.degraded && <span className="sc-deg">Partly read: some reads did not fit or failed. </span>}
          {links
            .filter((l) => (seen.has(l.href) ? false : (seen.add(l.href), true)))
            .slice(0, 6)
            .map((l) => (
              <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer">
                {l.label} ↗
              </a>
            ))}
        </p>
      )}
      {dispute && (
        <p className="sc-dispute">
          <a href={dispute} target="_blank" rel="noopener noreferrer">
            Think this is wrong? Open a dispute ↗
          </a>
        </p>
      )}
    </li>
  )
}

/**
 * One asset's risk report: the API's scan (packages/asa-risk), facts first where they need a look.
 * Read-only, no wallet, no transaction. Names and units come from the chain and are shown as text.
 */
export default async function ScanAssetPage({ params }: Params) {
  const asset = (await params).asset
  if (!assetIdOk(asset)) notFound()
  // the visitor's address as Vercel saw it (Vercel sets these itself; a client cannot forge them)
  const h = await headers()
  const ip = h.get('x-real-ip') ?? h.get('x-vercel-forwarded-for')?.split(',')[0]?.trim() ?? null
  const read = await readRisk(asset, ip)
  if (!read.ok) {
    if (read.status === 404 || read.status === 400) notFound()
    return (
      <main className="wrap sc">
        <Link href="/scan" className="back">
          ‹ Risk scanner
        </Link>
        <header className="pv-head sc-head">
          <h1>Asset {asset}</h1>
          <p className="pv-sub">{read.status === 503 ? `Too many new scans right now, or the Algorand node did not answer. Try again${read.retryAfter ? ` in ${read.retryAfter} s` : ' in a moment'}.` : 'The scanner is not available right now.'}</p>
        </header>
      </main>
    )
  }
  const r = read.report
  const { name, unit } = assetTitle(r)
  const decimals = r.asset?.decimals ?? r.facts.find((f) => f.code === 'supply')?.value?.decimals ?? 0
  const facts = ordered(r.facts)
  const partial = r.facts.some((f) => f.degraded || f.status === 'unavailable')
  const pool = r.parentPool ? evidenceLink({ kind: 'account', ref: r.parentPool.address }) : null
  return (
    <main className="wrap sc">
      <Link href="/scan" className="back">
        ‹ Risk scanner
      </Link>
      <header className="pv-head sc-head">
        <p className="sc-kicker">
          {KIND_LABEL[r.assetKind]}
          {r.assetState === 'destroyed' ? ' · destroyed' : ''} · asset {r.assetId}
        </p>
        <h1>
          {name}
          {unit && <span className="sc-unit"> {unit}</span>}
        </h1>
        <p className="pv-sub">
          {r.counts.attention > 0 || r.counts.notice > 0
            ? `${r.counts.attention} fact${r.counts.attention === 1 ? '' : 's'} at attention, ${r.counts.notice} at notice. A right someone holds is not a claim they will use it.`
            : partial
              ? 'Nothing read was at attention or notice, but some facts were not read completely (marked below).'
              : 'Nothing at attention or notice. That is what the chain shows now, not a promise about tomorrow.'}
        </p>
      </header>
      {pool && (
        <p className="sc-note">
          A pool token: judged through its pool,{' '}
          <a href={pool.href} target="_blank" rel="noopener noreferrer">
            {pool.label} ↗
          </a>
          .
        </p>
      )}
      {r.stale && <p className="sc-note">An older read ({servedAge(r.servedAgeSeconds)} old): a fresh scan was not available right now.</p>}
      <ol className="sc-facts">
        {facts.map((f) => (
          <Fact key={f.code} f={f} decimals={decimals} report={r} />
        ))}
      </ol>
      <footer className="sc-foot">
        <p>{r.disclaimer}</p>
        <p>
          Read at round {r.evaluatedAtRound} ({new Date(r.evaluatedAt).toUTCString()}), methodology {r.methodologyVersion}:{' '}
          <a href={methodologyHref(r.methodologyUrl)} target="_blank" rel="noopener noreferrer">
            how each fact is judged ↗
          </a>
          . The scanner is open source (MIT).
        </p>
      </footer>
    </main>
  )
}
