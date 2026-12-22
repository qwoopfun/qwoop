/**
 * The command palette's fixed commands (D7) and how a query ranks them. Pure, so it is tested without a browser;
 * the tokens come from the Market search at run time.
 */

export type CommandKind = 'page' | 'action'

export interface Command {
  readonly id: string
  readonly kind: CommandKind
  readonly label: string
  /** Other words people type for it. */
  readonly words?: string
  /** A page: where it goes. An action: handled by the palette. */
  readonly href?: string
  readonly hint?: string
}

export const PAGES: readonly Command[] = [
  { id: 'home', kind: 'page', label: 'Home', href: '/', words: 'start launches live trades' },
  { id: 'market', kind: 'page', label: 'Market', href: '/market', words: 'terminal tinyman any token trade swap' },
  { id: 'coins', kind: 'page', label: 'Coins', href: '/coins', words: 'qwoop launches screener trending new' },
  { id: 'launch', kind: 'page', label: 'Launch a token', href: '/launch', words: 'create new token' },
  { id: 'me', kind: 'page', label: 'Your tokens', href: '/me', words: 'profile positions portfolio pnl claims locks orders' },
  { id: 'fund', kind: 'page', label: 'Fund your wallet', href: '/fund', words: 'bridge deposit usdc eth sol buy algo' },
  { id: 'real', kind: 'page', label: 'Real assets', href: '/real-assets', words: 'rwa stablecoin usdc euro gold silver share exodus tether issuer backing' },
  { id: 'start', kind: 'page', label: 'Start on Algorand', href: '/start', words: 'new beginner guide wallet pera lute first swap how' },
  { id: 'stats', kind: 'page', label: 'Stats', href: '/stats', words: 'volume numbers analytics falcon post-quantum' },
  { id: 'leaderboard', kind: 'page', label: 'Leaderboard', href: '/leaderboard', words: 'top traders pnl ranking' },
  { id: 'burn', kind: 'page', label: 'Burn', href: '/burn', words: 'buyback burned supply' },
  { id: 'vote', kind: 'page', label: 'Vote', href: '/vote', words: 'governance poll lock power' },
  { id: 'transparency', kind: 'page', label: 'Transparency', href: '/transparency', words: 'treasury contracts security dca' },
  { id: 'status', kind: 'page', label: 'Status', href: '/status', words: 'health api indexer uptime down' },
  { id: 'referral', kind: 'page', label: 'Referrals', href: '/referral', words: 'invite link earn' },
  { id: 'compete', kind: 'page', label: 'Competition', href: '/compete', words: 'contest prize' },
  { id: 'verify', kind: 'page', label: 'Get verified', href: '/verify', words: 'kyc badge project' },
  { id: 'docs', kind: 'page', label: 'Docs', href: '/docs', words: 'how it works api developers' },
  { id: 'risks', kind: 'page', label: 'Risks', href: '/risks', words: 'safety warning' },
  { id: 'roadmap', kind: 'page', label: 'Roadmap', href: '/roadmap', words: 'plan next' },
]

export const ACTIONS: readonly Command[] = [
  { id: 'connect', kind: 'action', label: 'Connect a wallet', words: 'pera defly sign in login' },
  { id: 'copy-link', kind: 'action', label: 'Copy this page’s link', words: 'share url' },
  { id: 'density', kind: 'action', label: 'Compact rows', words: 'density dense tables' },
  { id: 'sound', kind: 'action', label: 'Sound on a confirmed trade', words: 'audio beep' },
  { id: 'shortcuts', kind: 'action', label: 'Keyboard shortcuts', words: 'keys help hotkeys', hint: '?' },
]

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')

/** How well a command fits the query: 0 for no fit; a label that starts with it beats a word inside it. */
export function scoreOf(c: Command, query: string): number {
  const q = norm(query.trim())
  if (!q) return 1
  const label = norm(c.label)
  if (label.startsWith(q)) return 100 - label.length / 100
  if (label.split(/\s+/).some((w) => w.startsWith(q))) return 80
  if (label.includes(q)) return 60
  const words = norm(c.words ?? '')
  if (words.split(/\s+/).some((w) => w.startsWith(q))) return 40
  // every typed word found somewhere: "gov poll" finds Vote
  const parts = q.split(/\s+/).filter(Boolean)
  if (parts.length > 1 && parts.every((p) => label.includes(p) || words.includes(p))) return 30
  return 0
}

/** The commands for a query, best first; with no query, every page then every action, in their order. */
export function rank(query: string, list: readonly Command[] = [...PAGES, ...ACTIONS]): Command[] {
  if (!query.trim()) return [...list]
  return list
    .map((c, i) => ({ c, s: scoreOf(c, query), i }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.c)
}

/** An asset id typed on its own: the palette offers to open it directly. */
export const assetIdOf = (q: string): string | null => (/^\d{4,12}$/.test(q.trim()) ? q.trim() : null)
