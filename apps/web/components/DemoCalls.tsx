'use client'

import { useMemo, useState } from 'react'
import type { CallItem, CallTab } from '@/lib/social'
import { CallsFeedView, Composer, type FeedActions, type FeedItem } from './CallsFeed'

const NONE: FeedActions = { onLike: null, onFollow: null, onReport: null, onDelete: null }

/** The calls feed on the demo data: same components, nothing to sign, every action off. */
export function DemoCalls({ calls, hues, now, variant, ticker }: { calls: readonly CallItem[]; hues: Record<string, readonly [number, number]>; now: number; variant: 'panel' | 'page'; ticker?: string }) {
  const [tab, setTab] = useState<CallTab>('all')
  const items = useMemo<FeedItem[]>(() => {
    const list = tab === 'following' ? [] : tab === 'top' ? [...calls].filter((c) => now - c.time < 86_400).sort((a, b) => b.likes - a.likes || b.time - a.time) : [...calls]
    return list.map((call) => ({ kind: 'call', call, ...(hues[call.launch.assetId] ? { hue: hues[call.launch.assetId] } : {}) }))
  }, [calls, hues, now, tab])
  return (
    <CallsFeedView
      items={items}
      tab={tab}
      onTab={setTab}
      composer={<Composer gate="demo" coins={[]} fixedCoin={ticker ? { launch: null, ticker } : undefined} />}
      now={now}
      demo
      actions={NONE}
      empty={tab === 'following' ? 'In the demo nobody is signed in, so nobody is followed yet.' : 'No demo calls here.'}
      tabsLabel={ticker ? `Calls on ${ticker}` : 'Callouts feed'}
      {...(variant === 'page' ? { heading: 'Calls', compact: true } : {})}
    />
  )
}
