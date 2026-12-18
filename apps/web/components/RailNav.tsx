'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'
import { type NavKey, activeEntry } from '@/lib/nav'
import { Icon } from './Icon'

/** The main navigation: icon and label in the rail on desktop, a tab bar at the bottom on phones. */
export function RailNav({ canLaunch }: { canLaunch: boolean }) {
  const pathname = usePathname()
  const [hash, setHash] = useState('')
  useEffect(() => {
    const read = () => setHash(window.location.hash)
    read()
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [pathname])
  const on = activeEntry(pathname, hash)
  // a green dot on Fund while a cross-chain swap opened in this browser is still running
  const [swapLive, setSwapLive] = useState(false)
  useEffect(() => {
    const read = () => setSwapLive(window.localStorage.getItem('qwoop.fund.live') !== null)
    read()
    window.addEventListener('qwoop-fund', read)
    window.addEventListener('storage', read)
    return () => {
      window.removeEventListener('qwoop-fund', read)
      window.removeEventListener('storage', read)
    }
  }, [])

  const item = (key: NavKey, href: string, label: string, icon: Parameters<typeof Icon>[0]['name'], extra = '', dot = false) => (
    <Link key={key} href={href} className={[on === key ? 'on' : '', extra].filter(Boolean).join(' ') || undefined} aria-current={on === key ? 'page' : undefined} onClick={() => setHash(href.includes('#') ? href.slice(href.indexOf('#')) : '')}>
      <Icon name={icon} />
      {dot && <i className="rail-dot" aria-label="swap in progress" />}
      <span className="rail-label">{label}</span>
    </Link>
  )

  return (
    <nav className="rail-nav" aria-label="Main">
      {item('home', '/', 'Home', 'home')}
      {item('market', '/market', 'Market', 'market')}
      {item('coins', '/coins', 'Coins', 'coins')}
      {item('fund', '/fund', 'Fund', 'fund', 'nav-wide', swapLive)}
      {/* the phone tab bar has room for five entries: Leaderboard and Stats stay in the rail (and the footer) there */}
      {item('leaderboard', '/#leaderboard', 'Leaderboard', 'trophy', 'nav-wide')}
      {item('stats', '/stats', 'Stats', 'stats', 'nav-wide')}
      {item('burn', '/burn', 'Burn', 'flame', 'nav-wide')}
      {item('referral', '/referral', 'Referrals', 'share', 'nav-wide')}
      {canLaunch ? (
        item('launch', '/launch', 'Launch', 'launches')
      ) : (
        <span className="off" title="Launching opens when the app runs on chain" aria-disabled="true">
          <Icon name="launches" />
          <span className="rail-label">Launch</span>
        </span>
      )}
      {item('me', '/me', 'Your tokens', 'user')}
    </nav>
  )
}
