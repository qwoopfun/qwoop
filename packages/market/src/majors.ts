/**
 * Mainnet assets that are not memes: stablecoins, wrapped coins and liquid-staked ALGO. The
 * Terminal's meme lists leave them out (they would top every list by volume). Each id was read
 * back from algod on 5 Dec 2026 and its unit name checked. Ids on other networks differ: there the
 * list simply matches nothing.
 */
export const MAINNET_MAJORS: ReadonlyMap<bigint, string> = new Map([
  [31566704n, 'USDC'],
  [312769n, 'USDt'],
  [227855942n, 'EURS'],
  [386192725n, 'goBTC'],
  [386195940n, 'goETH'],
  [1058926737n, 'WBTC'],
  [887406851n, 'WETH'],
  [1134696561n, 'xALGO'],
  [793124631n, 'gALGO'],
  [2537013734n, 'TALGO'],
])
