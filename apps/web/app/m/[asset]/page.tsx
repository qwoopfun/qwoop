import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { MarketTokenView } from '@/components/MarketTokenView'
import { LIVE, api } from '@/lib/api'
import { tokenLabel } from '@/lib/market'

type Params = { params: Promise<{ asset: string }> }

const valid = (asset: string) => /^\d{1,20}$/.test(asset) && BigInt(asset) > 0n

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const asset = (await params).asset
  if (!LIVE || !valid(asset)) return {}
  try {
    // cached for 5 minutes: a token's name and ticker never change
    const { token } = await api.marketToken(asset, 300)
    const label = tokenLabel(token)
    return { title: token.name?.trim() && token.name.trim() !== label ? `${token.name.trim()} (${label})` : label }
  } catch {
    return {}
  }
}

/** Any token with a Tinyman v2 pool, launched on Qwoop or anywhere else (a Qwoop launch moves on to /t/<asset>). */
export default async function MarketTokenPage({ params }: Params) {
  const asset = (await params).asset
  if (!valid(asset) || !LIVE) notFound()
  return <MarketTokenView asset={asset} />
}
