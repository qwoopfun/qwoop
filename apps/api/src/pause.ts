/**
 * The incident switch (docs/INCIDENT.md). QWOOP_PAUSE stops what this API does, never the contracts:
 * they stay open to anyone, so a holder can still sell on chain while the site is paused.
 *
 *   QWOOP_PAUSE=all               every transaction method and the fee sponsor
 *   QWOOP_PAUSE=buy,sell,launch   only these methods (any of TX_METHODS)
 *   QWOOP_PAUSE=sponsor           only the fee sponsor: groups are still built, the user pays the fee
 *
 * Unset or empty means nothing is paused. An unknown word is refused at startup, so a typo during
 * an incident cannot leave the API silently running.
 */
import { TX_METHODS, type TxMethod } from './routes/tx.js'

export interface Pause {
  readonly methods: ReadonlySet<TxMethod>
  readonly sponsor: boolean
}

export const NO_PAUSE: Pause = { methods: new Set(), sponsor: false }

export function parsePause(raw: string | undefined): Pause {
  const words = (raw ?? '')
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean)
  if (words.length === 0) return NO_PAUSE
  const methods = new Set<TxMethod>()
  let sponsor = false
  for (const w of words) {
    if (w === 'all' || w === '1') {
      for (const m of TX_METHODS) methods.add(m)
      sponsor = true
    } else if (w === 'sponsor') sponsor = true
    else if ((TX_METHODS as readonly string[]).includes(w)) methods.add(w as TxMethod)
    else throw new Error(`QWOOP_PAUSE: unknown "${w}" (use all, sponsor or ${TX_METHODS.join(', ')})`)
  }
  return { methods, sponsor }
}
