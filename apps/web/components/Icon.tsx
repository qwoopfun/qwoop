/** The interface icons: one set on a 24-unit grid, 1.5 px stroke, no icon library. */
const ICONS = {
  launches: 'M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09ZM12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2ZM9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5',
  create: 'M12 8v8M8 12h8M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z',
  code: 'm16 18 6-6-6-6M8 6l-6 6 6 6',
  wallet: 'M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2.5M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4',
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1Z',
  coins: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM18.09 10.37A6 6 0 1 1 10.34 18M7 6h1v4M16.71 13.88l.7.71-2.82 2.82',
  trophy: 'M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22M18 2H6v7a6 6 0 0 0 12 0V2Z',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4 21a8 8 0 0 1 16 0',
  share: 'M18 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM8.6 13.5l6.8 4M15.4 6.5l-6.8 4',
  stats: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  flame: 'M12 22c4 0 7-3 7-7 0-3-2-6-4-8 0 2-1 4-3 4 0-3-1-6-4-9 0 4-3 6-3 10 0 2 0 3 1 4-1 0-2-1-2-2-1 1-1 2-1 3 0 3 3 5 9 5Z',
  market: 'M3 17l6-6 4 4 8-8M15 7h6v6',
  fund: 'M8 7a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2M3 12h11m-3.5-3.5L14 12l-3.5 3.5M17.5 12h.01',
  globe: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20ZM2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z',
  edit: 'M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5ZM15 5l4 4',
  // the glyphs Geist has no drawing for (check, star, close, expand): drawn here instead of typed
  check: 'M5 12.5l4.5 4.5L19 7.5',
  star: 'M12 3.5l2.6 5.3 5.9.9-4.25 4.1 1 5.8L12 16.85 6.75 19.6l1-5.8L3.5 9.7l5.9-.9Z',
  close: 'M6 6l12 12M18 6 6 18',
  expand: 'M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7',
  // the holders table's known wallets: the pool, the reserve
  pool: 'M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11Z',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM20 20l-4-4',
  chevron: 'm6 9 6 6 6-6',
  menu: 'M4 7h16M4 12h16M4 17h16',
  help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20ZM9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4.5M12 17.5h.01',
  lock:'M6 11h12v10H6ZM8.5 11V7.5a3.5 3.5 0 0 1 7 0V11',
  // Qwoop's own domain icons (D6, Neon): drawn for what only Qwoop has, on the same grid and stroke
  /** A Falcon (post-quantum) account: a falcon's head in profile, hooked beak and eye. */
  falcon: 'M5 20c0-6.5 3.5-12 9.5-13.5L20 5l-1.8 3.4c1.2 1 1.8 2.3 1.8 3.6h-4.2c-.9 3.6-4.3 6.8-8.3 8ZM15.5 9.5h.01',
  /** The safety score's four pips. */
  pips: 'M5.5 7v10M10 7v10M14.5 7v10M19 7v10',
  /** The bonding curve, with the point where it graduates. */
  curve: 'M3 3v18h18M6 18c5 0 8-3 9.6-8.6M19 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  /** The Window: one dial, one price for everyone inside it. */
  window: 'M12 21a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17ZM12 8.5v4l2.5 1.5M9.5 2.5h5',
  /** No network fee to pay: a coin with a zero in it. */
  nogas: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 8c1.6 0 2.5 1.8 2.5 4s-.9 4-2.5 4-2.5-1.8-2.5-4 .9-4 2.5-4Z',
  /** Graduated: the curve runs out into the open pool. */
  graduated: 'M3 19c5.5 0 8.5-2 10.5-7H21M17.5 8.5 21 12l-3.5 3.5',
  /** Burned for good: a flame cut from straight lines. */
  burn: 'M12 21.5a6.5 6.5 0 0 0 6.5-6.5c0-4.5-6.5-12.5-6.5-12.5S5.5 10.5 5.5 15a6.5 6.5 0 0 0 6.5 6.5ZM12 21.5a2.6 2.6 0 0 0 2.6-2.6c0-2-2.6-5.4-2.6-5.4s-2.6 3.4-2.6 5.4a2.6 2.6 0 0 0 2.6 2.6Z',
  /** A contract that cannot be changed: a sealed block. */
  immutable: 'M12 2.5 20.5 7.25v9.5L12 21.5l-8.5-4.75v-9.5ZM8.5 12l2.5 2.5 4.5-5',
} as const

export type IconName = keyof typeof ICONS

/** One icon set, 24-unit grid, 1.5 px stroke; `size` in pixels (20 by default). */
export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg className="ico" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={ICONS[name]} />
    </svg>
  )
}
