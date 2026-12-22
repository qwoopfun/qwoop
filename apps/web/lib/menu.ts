import type { NavKey } from './nav'

export interface MenuItem {
  readonly key: NavKey | 'api' | 'about'
  readonly href: string
  readonly label: string
  /** One line, plain: what the page is for. */
  readonly note: string
  /** Already in the desktop bar: listed in the phone's menu only. */
  readonly phone?: true
}

/** Everything that is not a tab: the desktop's More panel and the phone's menu show the same three groups. */
export const MENU: readonly { readonly title: string; readonly items: readonly MenuItem[] }[] = [
  {
    title: 'Trade',
    items: [
      { key: 'me', href: '/me', label: 'Your tokens', note: 'What you hold, your orders and your locks' },
      { key: 'fund', href: '/fund', label: 'Fund', note: 'Bring USDC, ETH, SOL or USDT from another chain', phone: true },
      { key: 'real', href: '/real-assets', label: 'Real assets', note: 'Dollars, euros, gold and shares, and who issues them' },
      { key: 'leaderboard', href: '/leaderboard', label: 'Leaderboard', note: 'Top traders by estimated profit, creators by fees' },
      { key: 'referral', href: '/referral', label: 'Referrals', note: 'Your share of the fee on every swap you bring' },
    ],
  },
  {
    title: '$QWOOP',
    items: [
      { key: 'vote', href: '/vote', label: 'Vote', note: 'Holders decide what changes next' },
      { key: 'burn', href: '/burn', label: 'Burn', note: 'Every buyback, with its transaction' },
      { key: 'stats', href: '/stats', label: 'Stats', note: 'Volume, fees and wallets, from the chain', phone: true },
      { key: 'compete', href: '/compete', label: 'Competition', note: 'The winners and everyone who entered' },
    ],
  },
  {
    title: 'Learn and build',
    items: [
      { key: 'start', href: '/start', label: 'Start on Algorand', note: 'From no wallet to your first swap' },
      { key: 'docs', href: '/docs', label: 'Docs', note: 'How it works, the fees, every contract' },
      { key: 'embed', href: '/embed', label: 'Embed a token', note: 'A live price card for your site' },
      { key: 'api', href: '/docs/api', label: 'API', note: 'Prices, charts and a live stream, free' },
    ],
  },
]
