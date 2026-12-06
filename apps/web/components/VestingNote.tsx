'use client'

import { type ReactNode, useEffect, useState } from 'react'
import { LIVE, api } from '@/lib/api'

/** The factories Qwoop serves vest Window shares: any of them, and the current one (new launches). */
interface Served {
  readonly any: boolean
  readonly current: boolean
}

let served: Promise<Served> | null = null
/**
 * Read once per page from GET /v1/platform, where the API states each factory's version as it found
 * it from the factory's code on chain: qwoop-factory/2 vests Window shares, 1.1 does not.
 */
function vestingServed(): Promise<Served> {
  served ??= api
    .platform()
    .then((p) => {
      const v = p.apps.factoryVersions ?? {}
      return { any: Object.values(v).some((x) => x === '2'), current: v[p.apps.factory] === '2' }
    })
    .catch(() => {
      served = null
      return { any: false, current: false }
    })
  return served
}

/**
 * Text about Window vesting, shown only while Qwoop serves a factory that vests (`current`: only when
 * new launches vest). Until a qwoop-factory/2 is served, and in the demo, it shows nothing, so the
 * pages say exactly what the deployed contracts do.
 */
export function VestingNote({ children, current = false }: { readonly children: ReactNode; readonly current?: boolean }) {
  const [on, setOn] = useState(false)
  useEffect(() => {
    if (!LIVE) return
    let live = true
    void vestingServed().then((s) => live && setOn(current ? s.current : s.any))
    return () => {
      live = false
    }
  }, [current])
  return on ? <>{children}</> : null
}
