import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { MarketTokenView } from '@/components/MarketTokenView'
import { LIVE, api } from '@/lib/api'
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
    const label = tokenLabel(token)
    const title = token.name?.trim() && token.name.trim() !== label ? `${token.name.trim()} (${label})` : label
    return shareMetadata(path, title, marketShareText(token))
  } catch {
    return { alternates: { canonical: path } }
  }
}

/** Any token with a Tinyman v2 pool, launched on Qwoop or anywhere else (a Qwoop launch moves on to /t/<asset>). */
export default async function MarketTokenPage({ params }: Params) {
  const asset = (await params).asset
  if (!valid(asset) || !LIVE) notFound()
  return <MarketTokenView asset={asset} />
}
