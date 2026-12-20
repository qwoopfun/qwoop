'use client'

import { createContext, useContext } from 'react'

/**
 * How the trading screen is laid out (components/TradeLayout.tsx), for the parts inside it that behave
 * differently: on a desktop the page scrolls as a whole ('flow', the default) or the panels are fixed on
 * screen and each scrolls on its own ('split', the trader's choice); below 1024 px they stack ('stack').
 */
export interface LayoutMode {
  readonly mode: 'flow' | 'split' | 'stack'
  /** Switches a desktop between the scrolling page and the split view, and remembers the choice. */
  readonly toggle: () => void
}

export const LayoutModeContext = createContext<LayoutMode | null>(null)

/** The layout around this component, or null outside a trading screen. */
export const useLayoutMode = (): LayoutMode | null => useContext(LayoutModeContext)
