/**
 * The Qwoopy meme kit on /memes. The files are made by docs/design/memes/memes.mjs into public/memes/:
 * qwoopy-meme-<slug>.png (1080 px) and qwoopy-<pose>.png (1024 px, transparent), each with a -thumb.webp.
 * Keep these lists in step with MEMES and POSES there.
 */

export type Meme = { slug: string; alt: string }

export const MEMES: Meme[] = [
  { slug: 'meet', alt: 'Meet Qwoopy, the Qwoop mascot' },
  { slug: 'gm-algorand', alt: 'gm, Algorand' },
  { slug: 'verified-pera', alt: 'Verified on Pera' },
  { slug: 'gas', alt: 'Network fees on qwoop.fun: on us' },
  { slug: 'final', alt: 'Algorand: final in about 3 seconds' },
  { slug: 'fee', alt: 'A transaction on Algorand: 0.001 ALGO' },
  { slug: 'no-snipers', alt: 'Sniper bots vs the Window' },
  { slug: 'watching', alt: 'Me watching the Window close' },
  { slug: 'falcon', alt: 'Treasury on post-quantum Falcon keys' },
  { slug: 'wen', alt: "wen new feature? When it's tested" },
  { slug: 'cooking', alt: 'The devs right now: cooking' },
  { slug: 'burned', alt: 'Every buyback: $QWOOP burned' },
  { slug: 'immutable', alt: "The contracts can't be changed" },
  { slug: 'graduated', alt: 'Graduated to Tinyman' },
  { slug: 'lfg', alt: 'Launch day on qwoop.fun' },
  { slug: 'stack', alt: 'Chain: Algorand. Wallet: Pera. Launchpad: Qwoop' },
  { slug: 'ty-fren', alt: 'To everyone building on Algorand' },
  { slug: 'gn', alt: 'gn. The chain never sleeps' },
]

export const POSES: string[] = [
  'qwoopy', 'gm', 'gn', 'qwoop', 'lfg', 'watching', 'ser', 'in-the-window', 'no-snipers', 'burned', 'graduated',
  'cooking', 'wen', 'lol', 'wait-what', 'ty-fren', 'few-understand',
]
