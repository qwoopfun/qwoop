import { cleanLabel } from '@qwoop/market'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { BuyPanel } from '@/components/BuyPanel'
import { DemoCalls } from '@/components/DemoCalls'
import { LiveToken } from '@/components/LiveToken'
import { TokenPageView } from '@/components/TokenPageView'
import { LIVE, api } from '@/lib/api'
import { DEMO_NOW, demoToken } from '@/lib/demo'
import { demoCallsFor } from '@/lib/demoSocial'
import { tokenView } from '@/lib/view'

type Params = { params: Promise<{ asset: string }> }

const valid = (asset: string) => /^\d{1,20}$/.test(asset)

function loadDemo(asset: string) {
  if (!valid(asset)) return undefined
  const t = demoToken(BigInt(asset))
  return t ? tokenView(t) : undefined
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const asset = (await params).asset
  if (!valid(asset)) return {}
  if (LIVE) {
    try {
      // cached for a day: a token's name and ticker never change
      const ref = await api.launchOfAsset(asset, 86_400)
      const d = await api.launch(ref, 86_400)
      // a tab title shows no bidi override or zero-width character from the chain
      return { title: `${cleanLabel(d.launch.name)} ($${cleanLabel(d.launch.ticker)})` }
    } catch {
      return {}
    }
  }
  const t = loadDemo(asset)
  return t ? { title: `${t.name} ($${t.ticker})` } : {}
}

export default async function TokenPage({ params }: Params) {
  const asset = (await params).asset
  if (!valid(asset)) notFound()
  if (LIVE) {
    // the same day-cached read as the metadata: the browser starts its six reads at once instead of
    // asking which launch made this asset first
    const ref = await api.launchOfAsset(asset, 86_400).catch(() => null)
    return <LiveToken key={asset} asset={asset} initialRef={ref ? { factoryAppId: String(ref.factoryAppId), launchId: String(ref.launchId) } : null} />
  }
  const t = loadDemo(asset)
  if (!t) notFound()
  const calls = demoCallsFor(t.asset)
  return (
    <TokenPageView
      t={t}
      now={DEMO_NOW}
      demo
      panel={<BuyPanel ticker={t.ticker} stage={t.stage} realAlgo={t.curve.realAlgo} tokenReserve={t.curve.tokenReserve} />}
      calls={<DemoCalls calls={calls} hues={{ [t.asset]: t.hue }} now={DEMO_NOW} variant="page" ticker={t.ticker} />}
      callList={calls}
    />
  )
}
