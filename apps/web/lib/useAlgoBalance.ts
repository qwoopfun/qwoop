'use client'

import { useCallback, useEffect, useState } from 'react'
import { useWallet } from './wallet'

/**
 * What a buy can leave untouched for the network: a possible opt-in to the token (0.1 ALGO more held
 * by Algorand) and the fee on the trades Qwoop does not pay. "Max" on a buy fills the balance minus this.
 */
export const BUY_MARGIN_MICRO = 200_000n

/**
 * The connected wallet's spendable ALGO (the balance minus the minimum Algorand holds for its
 * opt-ins), read from the node through the wallet stack. null while there is no wallet, before the
 * stack loads, or when the node does not answer: the panel then shows no figure instead of a wrong one.
 * Read again when `rev` changes (a new indexed round) and after the caller's own trades (`reload`).
 */
export function useAlgoBalance(rev?: unknown): { spendable: bigint | null; reload: () => void } {
  const { activeAddress, algodClient } = useWallet()
  const [spendable, setSpendable] = useState<bigint | null>(null)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((n) => n + 1), [])
  useEffect(() => {
    if (!activeAddress || !algodClient) return setSpendable(null)
    let live = true
    algodClient
      .accountInformation(activeAddress)
      .exclude('all')
      .do()
      .then((a) => {
        if (!live) return
        const free = BigInt(a.amount) - BigInt(a.minBalance)
        setSpendable(free > 0n ? free : 0n)
      })
      .catch(() => live && setSpendable(null))
    return () => {
      live = false
    }
  }, [activeAddress, algodClient, rev, tick])
  return { spendable, reload }
}

/** The amount "Max" puts in a buy field: the spendable balance minus the margin, at most `cap`, as ALGO text. */
export function maxBuyText(spendable: bigint, cap?: bigint): string {
  let m = spendable > BUY_MARGIN_MICRO ? spendable - BUY_MARGIN_MICRO : 0n
  if (cap !== undefined && m > cap) m = cap
  // whole hundredths: a figure the field and the quote read the same way
  m -= m % 10_000n
  const whole = m / 1_000_000n
  const frac = (m % 1_000_000n).toString().padStart(6, '0').slice(0, 2).replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole.toString()
}
