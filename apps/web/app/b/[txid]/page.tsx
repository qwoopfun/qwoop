import { cleanLabel } from '@qwoop/market'
import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { RefCapture } from '@/components/RefCapture'
import { ApiError, LIVE, type BuyOfTx, api, micro } from '@/lib/api'
import { explorerTx, fmtAlgo, fmtPrice, fmtTokens } from '@/lib/format'

type Params = { params: Promise<{ txid: string }> }

const isTxid = (s: string) => /^[A-Z2-7]{52}$/.test(s)

async function load(txid: string): Promise<BuyOfTx | null> {
  try {
    // a buy never changes once indexed
    return await api.buyOfTx(txid, 86_400)
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const txid = (await params).txid
  if (!LIVE || !isTxid(txid)) return {}
  const b = await load(txid).catch(() => null)
  if (!b) return { title: 'A buy on Qwoop' }
  const t = cleanLabel(b.ticker)
  return { title: `Bought $${t}`, description: `${fmtTokens(micro(b.tokens))} $${t} for ${fmtAlgo(micro(b.algo))} ALGO.`, robots: { index: false } }
}

/**
 * A shared buy (the share-your-buy card's link): the card, the buy in words with its transaction, and
 * the way to the token. Opening it keeps the buyer's referral code (lib/referral.ts), as their own
 * qwoop.fun/?ref= link does, so a Terminal trade made from here pays them through the referrals.
 */
export default async function SharedBuy({ params }: Params) {
  const txid = (await params).txid
  if (!LIVE || !isTxid(txid)) notFound()
  const b = await load(txid)
  if (!b) {
    return (
      <main className="shared-buy">
        <h1>This buy is not on Qwoop yet</h1>
        <p className="mut">It may still be on its way (the indexer is a few seconds behind the chain), or it is not a buy of a Qwoop token. Reload in a moment.</p>
        <Link className="btn btn-brand" href="/">
          Open Qwoop
        </Link>
      </main>
    )
  }
  const ticker = cleanLabel(b.ticker)
  const algo = micro(b.algo)
  const tokens = micro(b.tokens)
  return (
    <main className="shared-buy">
      <RefCapture code={b.refCode} />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="shared-card" src={`/b/${txid}/opengraph-image`} width={1200} height={630} alt={`Bought ${fmtTokens(tokens)} $${ticker}`} />
      <p>
        {fmtTokens(tokens)} <b>${ticker}</b> bought for {fmtAlgo(algo)} ALGO, at {fmtPrice(tokens > 0 ? algo / tokens : 0)} ALGO per token,{' '}
        {new Date(b.time).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}.{' '}
        <a href={explorerTx(b.txid)} target="_blank" rel="noreferrer">
          See it on chain
        </a>
      </p>
      <div className="shared-actions">
        <Link className="btn btn-brand" href={`/t/${b.assetId}`}>
          Trade ${ticker} on Qwoop
        </Link>
        <Link className="btn" href={`/u/${b.trader}`}>
          See the buyer
        </Link>
      </div>
      <p className="fine">
        <Link href="/risks">Risks</Link> · tokens can go to zero. A past buy says nothing about where a price goes.
      </p>
    </main>
  )
}
