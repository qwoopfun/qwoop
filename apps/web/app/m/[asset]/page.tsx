import { cleanLabel } from '@qwoop/market'
import type { Metadata } from 'next'
import { notFound, redirect } from 'next/navigation'
import { Suspense } from 'react'
import { MarketTokenView } from '@/components/MarketTokenView'
import { TokenAbout } from '@/components/TokenAbout'
import { aboutToken, indexable, searchDescription, searchTitle, tokenPath } from '@/lib/about'
import { ApiError, LIVE, api } from '@/lib/api'
import { tokenLabel } from '@/lib/market'
import { marketShareText, shareMetadata, withTimeout } from '@/lib/shareMeta'

type Params = { params: Promise<{ asset: string }> }

const valid = (asset: string) => /^\d{1,20}$/.test(asset) && BigInt(asset) > 0n

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const asset = (await params).asset
  if (!LIVE || !valid(asset)) return {}
  const path = `/m/${asset}`
  try {
    // cached for a minute (the day's traders in the share text); past 2.5 s the page goes out with the
    // site's own title and card text
    const { token } = await withTimeout(api.marketToken(asset, 60), 2_500)
    const meta = shareMetadata(path, searchTitle(token), marketShareText(token), { description: searchDescription(token), index: indexable(token) })
    // a Qwoop launch has its own page: search engines get that one
    return token.qwoop ? { ...meta, alternates: { canonical: tokenPath(token) } } : meta
  } catch (e) {
    // no pool for it: the page says so, and is nobody's search result (an API that did not answer is not that)
    return { alternates: { canonical: path }, ...(e instanceof ApiError && e.status === 404 ? { robots: { index: false } } : {}) }
  }
}

/** The token in words, in the same HTML but after the page: read now, never from a cache that may be days old. */
async function Words({ asset }: { asset: string }) {
  const [read, control] = await Promise.all([withTimeout(api.marketToken(asset), 4_000).catch(() => null), withTimeout(api.assetControl(asset), 4_000).catch(() => null)])
  return read && <TokenAbout a={aboutToken(read.token, read.algoUsd ?? null, control)} at={Date.now()} />
}

/** Any token with a Tinyman v2 pool, launched on Qwoop or anywhere else (a Qwoop launch moves on to /t/<asset>). */
export default async function MarketTokenPage({ params }: Params) {
  const asset = (await params).asset
  if (!valid(asset) || !LIVE) notFound()
  // the metadata's own read, for the name alone
  let none = false
  const named = await withTimeout(api.marketToken(asset, 60), 2_500).catch((e: unknown) => {
    none = e instanceof ApiError && e.status === 404
    return null
  })
  // no pool yet, but launched on Qwoop: it trades on its curve, on its own page (an old Vestige link lands here)
  if (none && (await withTimeout(api.launchOfAsset(asset, 60), 2_500).catch(() => null)) !== null) redirect(`/t/${asset}`)
  return (
    <>
      <MarketTokenView asset={asset} title={named ? cleanLabel(named.token.name?.trim() || tokenLabel(named.token)) : null} />
      <Suspense>
        <Words asset={asset} />
      </Suspense>
    </>
  )
}
