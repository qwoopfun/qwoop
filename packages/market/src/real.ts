/**
 * Real-world assets issued on Algorand (22 Dec 2026): money, gold and shares that exist outside the chain,
 * with who stands behind each. Kept here by hand, in the open, under one rule: an asset is listed only when
 * its id is stated by the issuer itself, or by a named second source when the issuer states it nowhere we
 * could read. What an issuer says about redeeming is copied with its source and the day it was read; every
 * number next to it (supply, freezes, who controls it) is read from the chain.
 *
 * Anyone can create an asset with an issuer's name and web address. The id is the only proof.
 */
export type RealKind = 'dollar' | 'euro' | 'gold' | 'silver' | 'share'
/** active: issued and redeemed. ending: the issuer is winding it down. ended: the issuer no longer redeems it here. */
export type RealStatus = 'active' | 'ending' | 'ended'

export interface RealAsset {
  readonly id: bigint
  readonly kind: RealKind
  readonly issuer: string
  /** What one token stands for, by the issuer. */
  readonly stands: string
  readonly status: RealStatus
  /** Anything a holder should know, by the source; null when there is nothing beyond "active". */
  readonly note: string | null
  /** Where the id is stated; byIssuer false: by someone else, named in the label. */
  readonly idSource: { readonly label: string; readonly url: string; readonly byIssuer: boolean }
  /** Where the issuer says what backs it or how it ends. */
  readonly factsUrl: string
  /** The day the pages were read. */
  readonly checkedOn: string
}

const CHECKED = '2026-12-22'

export const REAL_ASSETS: readonly RealAsset[] = [
  {
    id: 31_566_704n, kind: 'dollar', issuer: 'Circle', stands: '1 US dollar', status: 'active', note: null,
    idSource: { label: 'Circle’s contract addresses', url: 'https://developers.circle.com/stablecoins/usdc-contract-addresses', byIssuer: true },
    factsUrl: 'https://www.circle.com/multi-chain-usdc/algorand', checkedOn: CHECKED,
  },
  {
    id: 2_768_603_795n, kind: 'dollar', issuer: 'Quantoz Payments', stands: '1 US dollar', status: 'active', note: null,
    idSource: { label: 'Quantoz’s token page', url: 'https://www.quantoz.com/tokens/', byIssuer: true },
    factsUrl: 'https://www.quantoz.com/tokens/', checkedOn: CHECKED,
  },
  {
    id: 312_769n, kind: 'dollar', issuer: 'Tether', stands: '1 US dollar, while it was redeemed', status: 'ended',
    note: 'Tether no longer issues USDt on Algorand and is not obliged to redeem it. It can still be sent and swapped, but only for what someone else pays.',
    idSource: { label: 'Tether’s supported protocols, under deprecated', url: 'https://tether.to/en/supported-protocols/', byIssuer: true },
    factsUrl: 'https://tether.io/news/tether-provides-update-on-transition-plan-for-legacy-blockchains/', checkedOn: CHECKED,
  },
  {
    id: 2_768_422_954n, kind: 'euro', issuer: 'Quantoz Payments', stands: '1 euro', status: 'active', note: null,
    idSource: { label: 'Quantoz’s token page', url: 'https://www.quantoz.com/tokens/', byIssuer: true },
    factsUrl: 'https://www.quantoz.com/tokens/', checkedOn: CHECKED,
  },
  {
    id: 227_855_942n, kind: 'euro', issuer: 'STASIS', stands: '1 euro', status: 'active', note: null,
    idSource: { label: 'Folks Finance’s listing', url: 'https://forum.folks.finance/t/new-listing-eurs/371', byIssuer: false },
    factsUrl: 'https://stasis.net/transparency', checkedOn: CHECKED,
  },
  {
    id: 246_516_580n, kind: 'gold', issuer: 'Meld Gold', stands: '1 gram of gold', status: 'ending',
    note: 'Meld Gold says it is phasing out its gold and silver tokens, and that holders can redeem them for bullion. It gives no end date.',
    idSource: { label: 'Folks Finance’s listing', url: 'https://forum.folks.finance/t/new-listing-gold-and-silver/378', byIssuer: false },
    factsUrl: 'https://meld.gold/', checkedOn: CHECKED,
  },
  {
    id: 246_519_683n, kind: 'silver', issuer: 'Meld Gold', stands: '1 gram of silver', status: 'ending',
    note: 'Meld Gold says it is phasing out its gold and silver tokens, and that holders can redeem them for bullion. It gives no end date.',
    idSource: { label: 'Folks Finance’s listing', url: 'https://forum.folks.finance/t/new-listing-gold-and-silver/378', byIssuer: false },
    factsUrl: 'https://meld.gold/', checkedOn: CHECKED,
  },
  {
    id: 213_345_970n, kind: 'share', issuer: 'Exodus Movement', stands: '1 Class A share (NYSE: EXOD)', status: 'active',
    note: 'Only wallets the issuer has approved can hold it: every other wallet starts frozen. It cannot be bought here.',
    idSource: { label: 'RWA.xyz', url: 'https://app.rwa.xyz/assets/EXOD', byIssuer: false },
    factsUrl: 'https://www.exodus.com/investors/', checkedOn: CHECKED,
  },
]

const BY_ID = new Map(REAL_ASSETS.map((a) => [a.id.toString(), a]))
export const realAsset = (id: string | bigint | number): RealAsset | undefined => BY_ID.get(String(id))
