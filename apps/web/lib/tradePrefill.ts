import { useEffect } from 'react'

export interface TradePrefill {
  side: 'buy' | 'sell'
  amount: string
}

/**
 * A trade filled in by a link (?side=buy&amount=25, as the MCP server's get_swap_quote gives an agent):
 * the side and a plain positive decimal, or null. It only fills the box: the person still reads the
 * estimate and signs in their own wallet.
 */
export function readTradePrefill(search: string): TradePrefill | null {
  const q = new URLSearchParams(search)
  const side = q.get('side')
  const amount = (q.get('amount') ?? '').trim()
  if (side !== 'buy' && side !== 'sell') return null
  if (!/^\d{1,15}(\.\d{1,19})?$/.test(amount) || !(Number(amount) > 0)) return null
  return { side, amount }
}

/**
 * Applies the link's trade once, on the first render in the browser, then takes side and amount out
 * of the address so a reload or a mode switch does not fill the box again.
 */
export function useTradePrefill(apply: (p: TradePrefill) => void): void {
  useEffect(() => {
    const p = readTradePrefill(window.location.search)
    if (p === null) return
    apply(p)
    const u = new URL(window.location.href)
    u.searchParams.delete('side')
    u.searchParams.delete('amount')
    window.history.replaceState(window.history.state, '', u.pathname + u.search + u.hash)
    // once, on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}
