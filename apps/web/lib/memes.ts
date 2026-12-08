/**
 * The Qwoopy meme kit on /memes. The files are made by docs/design/memes/memes.mjs into public/memes/:
 * qwoopy-meme-<slug>.png (1080 px) and qwoopy-<pose>.png (1024 px, transparent), each with a -thumb.webp.
 * Keep these lists in step with MEMES and POSES there.
 */

export type Meme = { slug: string; alt: string }

/** Qwoopy in 2D scenes (docs/design/memes/ai-memes.mjs): public/memes/qwoopy-ai-<slug>.png. Explainers first. */
export const POSTS: Meme[] = [
  { slug: 'how-to-buy', alt: 'How to buy $QWOOP in three steps' },
  { slug: 'pera-setup', alt: 'Pera Wallet in 2 minutes' },
  { slug: 'verified', alt: 'The real $QWOOP: blue check, asset ID 3802719869' },
  { slug: 'window-explained', alt: 'How the Window works' },
  { slug: 'burn-explained', alt: 'Where the fees go: buyback and burn' },
  { slug: 'referral', alt: 'Referrals: 20%, 3% and 2% of the Qwoop fee' },
  { slug: 'launch-explained', alt: 'Launch a token in one transaction' },
  { slug: 'safety', alt: 'Stay safe: never share your recovery words' },
  { slug: 'competition-steps', alt: 'Win 1,000 ALGO: the utility competition in three steps' },
  { slug: 'first-buy', alt: 'Your first buy on qwoop.fun' },
  { slug: 'calls-explained', alt: 'How calls work' },
  { slug: 'graduation-explained', alt: 'How a token graduates to Tinyman' },
]

export const AI_MEMES: Meme[] = [
  { slug: 'surf', alt: 'Qwoopy surfing: Algorand, final in about 3 seconds' },
  { slug: 'gm', alt: 'gm, Algorand' },
  { slug: 'pear', alt: 'Qwoopy hugging a pear: verified on Pera' },
  { slug: 'chill', alt: 'Qwoopy on a beach chair: network fees on us' },
  { slug: 'bouncer', alt: 'Qwoopy the bouncer: snipers at the Window' },
  { slug: 'window', alt: 'Me watching the Window close' },
  { slug: 'cooking', alt: 'The devs right now: cooking' },
  { slug: 'bonfire', alt: 'Every buyback: $QWOOP burned' },
  { slug: 'falcon', alt: 'Treasury on post-quantum Falcon keys' },
  { slug: 'zen', alt: "The contracts can't be changed" },
  { slug: 'graduation', alt: 'Graduated to Tinyman' },
  { slug: 'shipping', alt: 'Shipping at 3 am' },
  { slug: 'wen', alt: "wen new feature? When it's tested" },
  { slug: 'launch', alt: 'Launch day on qwoop.fun' },
  { slug: 'frens', alt: 'To everyone building on Algorand' },
  { slug: 'gn', alt: 'gn. The chain never sleeps' },
  { slug: 'trophy', alt: '1,000 ALGO for the best utility' },
  { slug: 'santa', alt: 'Christmas on Algorand' },
  { slug: 'detective', alt: 'Check the asset ID: $QWOOP is 3802719869' },
  { slug: 'dm', alt: 'The team never DMs you first' },
  { slug: 'gym', alt: 'Building every day' },
  { slug: 'reading', alt: 'All the code is public' },
  { slug: 'quantum', alt: 'Post-quantum keys on Algorand' },
  { slug: 'painter', alt: 'Make your own memes' },
  { slug: 'plane', alt: 'Come say gm in the chat' },
  { slug: 'calls', alt: 'Post a call: your thesis next to your real position' },
]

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
