'use client'

import { useSearchParams } from 'next/navigation'
import { DEMO_NOW } from '@/lib/demo'
import type { TokenView } from '@/lib/view'
import { LaunchesView, parseSort } from './LaunchesView'

export function DemoLaunches({ all }: { all: TokenView[] }) {
  const sp = useSearchParams()
  const { sort, view } = parseSort(sp.get('sort') ?? undefined, sp.get('view') ?? undefined)
  return <LaunchesView all={all} sort={sort} view={view} now={DEMO_NOW} demo />
}
