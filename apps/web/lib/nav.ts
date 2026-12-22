/** The main navigation's entries (components/RailNav.tsx). */
export type NavKey = 'home' | 'market' | 'coins' | 'leaderboard' | 'stats' | 'burn' | 'launch' | 'me' | 'referral' | 'fund' | 'vote' | 'compete' | 'docs' | 'start' | 'embed' | 'real'

/** Which entry the page belongs to. The leaderboard has its own page (21 Dec) and stays a panel of the home page (/#leaderboard). */
export function activeEntry(pathname: string, hash: string): NavKey | null {
  if (pathname === '/') return hash === '#leaderboard' ? 'leaderboard' : 'home'
  const under = (p: string) => pathname === p || pathname.startsWith(`${p}/`)
  if (under('/leaderboard')) return 'leaderboard'
  if (under('/coins')) return 'coins'
  if (under('/fund')) return 'fund'
  if (under('/market') || under('/m') || under('/vestige')) return 'market'
  if (under('/stats')) return 'stats'
  if (under('/burn')) return 'burn'
  if (under('/launch')) return 'launch'
  if (under('/me')) return 'me'
  if (under('/referral')) return 'referral'
  if (under('/vote')) return 'vote'
  if (under('/compete')) return 'compete'
  if (under('/docs') || under('/whitepaper')) return 'docs'
  if (under('/start')) return 'start'
  if (under('/embed')) return 'embed'
  if (under('/real-assets')) return 'real'
  return null
}
