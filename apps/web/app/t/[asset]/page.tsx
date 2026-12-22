import { cleanLabel } from '@qwoop/market'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { Suspense } from 'react'
import { BuyPanel } from '@/components/BuyPanel'
import { DemoCalls } from '@/components/DemoCalls'
import { LiveToken } from '@/components/LiveToken'
import { TokenAbout } from '@/components/TokenAbout'
import { TokenPageView } from '@/components/TokenPageView'
import { aboutLaunch } from '@/lib/about'
import { LIVE, api } from '@/lib/api'
import type { LaunchRef } from '@/lib/launch'
import { DEMO_NOW, demoToken } from '@/lib/demo'
import { demoCallsFor } from '@/lib/demoSocial'
import { launchShareText, shareMetadata, withTimeout } from '@/lib/shareMeta'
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
  const path = `/t/${asset}`
  if (LIVE) {
    try {
      // the launch behind the asset is cached for a day (it never changes); its stage and the curve's
      // fill for a minute. Past 2.5 s the page goes out with the site's own title and card text.
      const d = await withTimeout(
        api.launchOfAsset(asset, 86_400).then((ref) => api.launch(ref, 60)),
        2_500,
      )
      const l = d.launch
      // a tab title shows no bidi override or zero-width character from the chain
      const a = aboutLaunch(l)
      return shareMetadata(path, `${a.name} ($${a.label}) price and chart on Algorand`, launchShareText(l), {
        description: `${a.paragraphs[0]} Live price, chart, holders and trades.`,
        index: a.fake === null,
      })
    } catch {
      return { alternates: { canonical: path } }
    }
  }
  const t = loadDemo(asset)
  if (!t) return {}
  return shareMetadata(
    path,
    `${t.name} ($${t.ticker})`,
    launchShareText({ name: t.name, ticker: t.ticker, assetId: t.asset, status: t.stage, progressBps: Math.round(t.progress * 100), holders: t.holders }),
  )
}

/** The token in words, in the same HTML but after the page: read now, never from a cache that may be days old. */
async function Words({ launch }: { launch: LaunchRef }) {
  const d = await withTimeout(api.launch(launch), 4_000).catch(() => null)
  return d && <TokenAbout a={aboutLaunch(d.launch)} at={Date.now()} />
}

export default async function TokenPage({ params }: Params) {
  const asset = (await params).asset
  if (!valid(asset)) notFound()
  if (LIVE) {
    // the same day-cached read as the metadata: the browser starts its six reads at once instead of
    // asking which launch made this asset first
    const ref = await api.launchOfAsset(asset, 86_400).catch(() => null)
    // the metadata's own read, for the name alone
    const named = ref ? await withTimeout(api.launch(ref, 60), 2_500).catch(() => null) : null
    return (
      <>
        <LiveToken key={asset} asset={asset} title={named ? cleanLabel(named.launch.name) : null} initialRef={ref ? { factoryAppId: String(ref.factoryAppId), launchId: String(ref.launchId) } : null} />
        {ref && (
          <Suspense>
            <Words launch={ref} />
          </Suspense>
        )}
      </>
    )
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
