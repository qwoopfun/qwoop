'use client'

import { useState } from 'react'
import { API, LIVE, type TokenLinks as Links } from '@/lib/api'
import { useSession } from '@/lib/useSession'
import { useWallet, useWalletPreload } from '@/lib/wallet'
import { BrandIcon, Icon } from './bits'

/** People write these links: no referrer, no ranking credit, a new tab. */
export const REL = 'noopener noreferrer nofollow ugc'
const EMPTY: Links = { website: null, x: null, telegram: null, discord: null }

/** The set links as anchors; the API stores them cleaned, and the hrefs are checked again here. */
export function anchors(l: Links): { key: string; href: string; label: string; icon: React.ReactNode }[] {
  const out: { key: string; href: string; label: string; icon: React.ReactNode }[] = []
  if (l.website?.startsWith('https://')) {
    let host = l.website
    try {
      host = new URL(l.website).host.replace(/^www\./, '')
    } catch {
      // keep the raw link as the label
    }
    out.push({ key: 'website', href: l.website, label: `Website: ${host}`, icon: <Icon name="globe" /> })
  }
  if (l.x && /^[A-Za-z0-9_]{1,15}$/.test(l.x)) out.push({ key: 'x', href: `https://x.com/${l.x}`, label: `X: @${l.x}`, icon: <BrandIcon name="x" /> })
  if (l.telegram && /^[A-Za-z0-9_]{5,32}$/.test(l.telegram)) out.push({ key: 'telegram', href: `https://t.me/${l.telegram}`, label: `Telegram: @${l.telegram}`, icon: <BrandIcon name="telegram" /> })
  if (l.discord?.startsWith('https://discord.gg/')) out.push({ key: 'discord', href: l.discord, label: 'Discord', icon: <BrandIcon name="discord" /> })
  return out
}

/**
 * A token's website, X, Telegram and Discord as small icons in its page's header, and for the creator's
 * wallet an "Edit links" button with a small form under the line. `editor` is the wallet the API lets
 * change them: the launch's creator on a Qwoop launch, the ASA's creator on any other token.
 */
export function TokenLinks({ asset, links, editor }: { asset: string; links: Links | null | undefined; editor: string | null | undefined }) {
  const { activeAddress } = useWallet()
  // what this page saved last: the reads behind the page are cached for a few seconds
  const [saved, setSaved] = useState<Links | null>(null)
  const [editing, setEditing] = useState(false)
  const shown = saved ?? links ?? EMPTY
  const list = anchors(shown)
  const mine = LIVE && !!editor && activeAddress === editor
  if (list.length === 0 && !mine) return null
  return (
    <>
      <span className="tlinks">
        {list.map((a) => (
          <a key={a.key} className="tlink" href={a.href} target="_blank" rel={REL} title={a.label} aria-label={a.label}>
            {a.icon}
          </a>
        ))}
        {mine && !editing && (
          <button type="button" className="tlinks-btn" onClick={() => setEditing(true)}>
            <Icon name="edit" />
            {list.length > 0 ? 'Edit links' : 'Add links'}
          </button>
        )}
      </span>
      {mine && editing && (
        <LinksEditor
          asset={asset}
          editor={editor}
          links={shown}
          onSaved={(l) => {
            setSaved(l)
            setEditing(false)
          }}
          onClose={() => setEditing(false)}
        />
      )}
    </>
  )
}

/** The creator's form: four links, saved with a wallet session (the same sign-in as the profile editor). */
function LinksEditor({ asset, editor, links, onSaved, onClose }: { asset: string; editor: string; links: Links; onSaved: (l: Links) => void; onClose: () => void }) {
  const session = useSession()
  // saving signs in first: the wallet stack loads now, the form is open (lib/wallet.ts)
  useWalletPreload()
  const [website, setWebsite] = useState(links.website ?? '')
  const [x, setX] = useState(links.x ?? '')
  const [telegram, setTelegram] = useState(links.telegram ?? '')
  const [discord, setDiscord] = useState(links.discord ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const signedIn = session.address === editor

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (!signedIn && !(await session.signIn())) return
    setBusy(true)
    try {
      // an empty field clears that link
      const r = await fetch(`${API}/v1/tokens/${encodeURIComponent(asset)}/links`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ website: website.trim(), x: x.trim(), telegram: telegram.trim(), discord: discord.trim() }),
      })
      const body = (await r.json().catch(() => ({}))) as { links?: Links; message?: string }
      if (!r.ok || !body.links) throw new Error(body.message ?? (r.status === 401 ? 'Sign in with your wallet first.' : r.status === 429 ? 'Too many saves. Try again later.' : 'Could not save. Try again.'))
      onSaved(body.links)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="tlinks-edit" aria-label="Token links" onSubmit={(e) => void save(e)}>
      <div className="tlinks-fields">
        <label>
          <span>Website</span>
          <input value={website} onChange={(e) => setWebsite(e.target.value)} maxLength={120} placeholder="https://…" autoComplete="off" spellCheck={false} inputMode="url" />
        </label>
        <label>
          <span>X</span>
          <input value={x} onChange={(e) => setX(e.target.value)} maxLength={60} placeholder="@handle" autoComplete="off" spellCheck={false} />
        </label>
        <label>
          <span>Telegram</span>
          <input value={telegram} onChange={(e) => setTelegram(e.target.value)} maxLength={60} placeholder="@group or t.me/group" autoComplete="off" spellCheck={false} />
        </label>
        <label>
          <span>Discord</span>
          <input value={discord} onChange={(e) => setDiscord(e.target.value)} maxLength={120} placeholder="discord.gg/invite" autoComplete="off" spellCheck={false} inputMode="url" />
        </label>
      </div>
      {(error || session.error) && (
        <p className="dn" role="alert">
          {error ?? session.error}
        </p>
      )}
      <div className="tlinks-actions">
        <button type="submit" className="btn btn-sm btn-brand" disabled={busy || session.busy}>
          {busy ? 'Saving…' : session.busy ? 'Check your wallet…' : signedIn ? 'Save' : 'Sign in and save'}
        </button>
        <button type="button" className="btn btn-sm tlinks-cancel" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <small className="fine">Empty a field to remove that link.</small>
      </div>
    </form>
  )
}
