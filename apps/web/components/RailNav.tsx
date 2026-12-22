'use client'

import { shortcutQuiet } from '@/lib/keys'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { MENU } from '@/lib/menu'
import { type NavKey, activeEntry } from '@/lib/nav'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { openPalette } from './CommandPalette'
import { Icon, type IconName } from './Icon'

interface Entry {
  readonly key: NavKey
  readonly href: string
  readonly label: string
}

/** The desktop bar's five entries; everything else sits under More (Neon, phase 2: one 48 px bar, no side rail). */
const PRIMARY: readonly Entry[] = [
  { key: 'home', href: '/', label: 'Home' },
  { key: 'market', href: '/market', label: 'Market' },
  { key: 'coins', href: '/coins', label: 'Coins' },
  { key: 'fund', href: '/fund', label: 'Fund' },
  { key: 'stats', href: '/stats', label: 'Stats' },
]
/** Reads the URL's hash (the leaderboard is /#leaderboard) and the Fund page's "swap running" flag. */
function useNavState() {
  const pathname = usePathname()
  const [hash, setHash] = useState('')
  useEffect(() => {
    const read = () => setHash(window.location.hash)
    read()
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [pathname])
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
  return { pathname, on: activeEntry(pathname, hash), setHash, swapLive }
}

const hashOf = (href: string) => (href.includes('#') ? href.slice(href.indexOf('#')) : '')

/** The main navigation: text links and a More menu in the desktop bar, a five-tab bar at the bottom on phones. */
export function RailNav({ canLaunch }: { canLaunch: boolean }) {
  const { pathname, on, setHash, swapLive } = useNavState()

  const tab = (key: NavKey, href: string, label: string, icon: IconName) => (
    <Link key={key} href={href} className={on === key ? 'on' : undefined} aria-current={on === key ? 'page' : undefined} onClick={() => setHash(hashOf(href))}>
      <Icon name={icon} />
      <span>{label}</span>
    </Link>
  )

  return (
    <>
      <nav className="topnav" aria-label="Main">
        {PRIMARY.map((e) => (
          <Link key={e.key} href={e.href} className={on === e.key ? 'on' : undefined} aria-current={on === e.key ? 'page' : undefined} onClick={() => setHash(hashOf(e.href))}>
            {e.label}
            {e.key === 'fund' && swapLive && <i className="nav-dot" aria-label="swap in progress" />}
          </Link>
        ))}
        <MoreMenu on={on} pathname={pathname} onPick={(href) => setHash(hashOf(href))} />
      </nav>
      <nav className="tabbar" aria-label="Main">
        {tab('home', '/', 'Home', 'home')}
        {tab('market', '/market', 'Market', 'market')}
        {tab('coins', '/coins', 'Coins', 'coins')}
        {canLaunch ? (
          tab('launch', '/launch', 'Launch', 'launches')
        ) : (
          <span className="off" title="Launching opens when the app runs on chain" aria-disabled="true">
            <Icon name="launches" />
            <span>Launch</span>
          </span>
        )}
        {tab('me', '/me', 'Your tokens', 'user')}
      </nav>
    </>
  )
}

/** "More": a small menu under the bar. Escape, a click outside or a new page closes it; focus goes back to its button. */
function MoreMenu({ on, pathname, onPick }: { on: NavKey | null; pathname: string; onPick: (href: string) => void }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const inMore = MENU.some((g) => g.items.some((e) => !e.phone && e.key === on))

  useEffect(() => setOpen(false), [pathname])
  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        btn.current?.focus()
      }
    }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', key)
    }
  }, [open])

  return (
    <div className="more" ref={box}>
      <button ref={btn} type="button" className={inMore ? 'on' : undefined} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        More
        <Icon name="chevron" size={14} />
      </button>
      {open && (
        <div className="more-panel">
          <MenuGroups
            on={on}
            onPick={(href) => {
              onPick(href)
              setOpen(false)
            }}
          />
        </div>
      )}
    </div>
  )
}

/** The three groups of pages, each with a line on what it is for; the current one marked. */
function MenuGroups({ on, phone = false, onPick }: { on: NavKey | null; phone?: boolean; onPick: (href: string) => void }) {
  return MENU.map((g) => (
    <section key={g.title} className="menu-g">
      <h2>{g.title}</h2>
      <ul>
        {g.items
          .filter((e) => phone || !e.phone)
          .map((e) => (
            <li key={e.key}>
              <Link href={e.href} className={on === e.key ? 'on' : undefined} aria-current={on === e.key ? 'page' : undefined} onClick={() => onPick(e.href)}>
                <b>{e.label}</b>
                <span>{e.note}</span>
              </Link>
            </li>
          ))}
      </ul>
    </section>
  ))
}

/** The phone's top bar: search any token, and the menu with every page that is not a tab. */
export function PhoneBar() {
  const { pathname, on, setHash } = useNavState()
  const [open, setOpen] = useState(false)
  const close = () => setOpen(false)
  const box = useFocusTrap<HTMLDivElement>(open, { onEscape: close, initial: '.menu-x' })
  useEffect(() => setOpen(false), [pathname])
  // the page under the sheet stays where it was
  useEffect(() => {
    if (!open) return
    const was = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = was
    }
  }, [open])
  return (
    <div className="phone-bar">
      <button type="button" className="pb-btn" onClick={openPalette} aria-label="Search tokens and pages">
        <Icon name="search" size={20} />
      </button>
      <button type="button" className="pb-btn" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(true)} aria-label="Menu">
        <Icon name="menu" size={20} />
      </button>
      {open && (
        <div className="menu-back" onClick={(e) => e.target === e.currentTarget && close()}>
          <div className="menu-sheet" ref={box} role="dialog" aria-modal="true" aria-label="Menu">
            <div className="menu-top">
              <b>Menu</b>
              <button type="button" className="menu-x pb-btn" onClick={close} aria-label="Close the menu">
                <Icon name="close" size={20} />
              </button>
            </div>
            <MenuGroups
              on={on}
              phone
              onPick={(href) => {
                setHash(hashOf(href))
                close()
              }}
            />
          </div>
        </div>
      )}
    </div>
  )
}

/** The bar's search: any token by name, ticker or asset ID, on the Market page. "/" focuses it from anywhere. */
export function TopSearch() {
  const router = useRouter()
  const input = useRef<HTMLInputElement>(null)
  const [q, setQ] = useState('')
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== '/' || shortcutQuiet(e)) return
      e.preventDefault()
      input.current?.focus()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [])
  return (
    <form
      className="topsearch"
      role="search"
      onSubmit={(e) => {
        e.preventDefault()
        const v = q.trim()
        router.push(v ? `/market?q=${encodeURIComponent(v)}` : '/market')
        input.current?.blur()
      }}
    >
      <Icon name="search" size={16} />
      <input ref={input} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search any Algorand token" aria-label="Search any Algorand token by name, ticker or asset ID" enterKeyHint="search" />
      <kbd aria-hidden>/</kbd>
    </form>
  )
}
