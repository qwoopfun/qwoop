'use client'

import { useCallback, useEffect, useState } from 'react'

/**
 * The unit holdings are valued in (your position, the holders' column, the positions table): ALGO
 * or dollars, picked by the user and kept in localStorage, shared by every place that shows one.
 * The trades tables price each trade in it too (community feedback, 7 Dec); the chart has its own switch.
 */
export type ValueUnit = 'algo' | 'usd'

const KEY = 'qwoop:value-unit'
const listeners = new Set<(u: ValueUnit) => void>()
let current: ValueUnit | null = null

function stored(): ValueUnit {
  if (current !== null) return current
  try {
    current = window.localStorage.getItem(KEY) === 'usd' ? 'usd' : 'algo'
  } catch {
    current = 'algo'
  }
  return current
}

export function useValueUnit(): [ValueUnit, () => void] {
  // ALGO while the server renders, the stored choice once in the browser
  const [unit, setUnit] = useState<ValueUnit>('algo')
  useEffect(() => {
    setUnit(stored())
    listeners.add(setUnit)
    return () => {
      listeners.delete(setUnit)
    }
  }, [])
  const toggle = useCallback(() => {
    const next: ValueUnit = stored() === 'usd' ? 'algo' : 'usd'
    current = next
    try {
      window.localStorage.setItem(KEY, next)
    } catch {
      // private mode: the switch still holds for this page
    }
    for (const l of listeners) l(next)
  }, [])
  return [unit, toggle]
}
