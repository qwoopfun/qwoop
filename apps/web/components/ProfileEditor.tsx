'use client'

import { useEffect, useRef, useState } from 'react'
import { API } from '@/lib/api'
import { cidOfUrl, imageSrc, uploadImage } from '@/lib/image'
import { setOwnProfile } from '@/lib/names'
import { useSession } from '@/lib/useSession'
import { useWalletPreload } from '@/lib/wallet'
import { Icon } from './Icon'
import { WalletDot } from './WalletDot'
import { BrandIcon } from './bits'

export interface ProfileData {
  address: string
  name: string | null
  bio: string | null
  avatarCid: string | null
  /** The banner's version (GET /v1/profiles/:address/banner?v=), null when there is none. */
  bannerV: string | null
  x: string | null
  telegram: string | null
  website: string | null
}

export const EMPTY_PROFILE = (address: string): ProfileData => ({ address, name: null, bio: null, avatarCid: null, bannerV: null, x: null, telegram: null, website: null })
const EMPTY = EMPTY_PROFILE

/** The banner's URL, or null when the wallet has none. */
export const bannerSrc = (p: ProfileData | null): string | null => (p?.bannerV && API ? `${API}/v1/profiles/${p.address}/banner?v=${p.bannerV}` : null)
const NAME = /^[A-Za-z0-9_]{3,20}$/
const BIO_MAX = 160

/** A wallet's own profile (name, bio, picture), from GET /v1/profiles/:address; null while loading or in the demo. */
export function useProfile(address: string): [ProfileData | null, (p: ProfileData) => void] {
  const [p, setP] = useState<ProfileData | null>(null)
  useEffect(() => {
    if (!API) return
    let on = true
    fetch(`${API}/v1/profiles/${address}`, { cache: 'no-cache' })
      .then((r) => (r.ok ? (r.json() as Promise<Partial<ProfileData>>).then((d) => ({ ...EMPTY(address), ...d })) : EMPTY(address)))
      .catch(() => EMPTY(address))
      .then((d) => on && setP(d))
    return () => {
      on = false
    }
  }, [address])
  return [p, setP]
}

/** The bio under the profile's name, when the wallet wrote one. */
export function ProfileBio({ bio }: { bio: string | null | undefined }) {
  if (!bio) return null
  return <p className="pf-bio">{bio}</p>
}

/** The wallet's links (X, Telegram, website), when it set any. People write them: nofollow, no referrer. */
export function ProfileLinks({ profile }: { profile: ProfileData | null }) {
  if (!profile || (!profile.x && !profile.telegram && !profile.website)) return null
  const rel = 'nofollow noopener noreferrer ugc'
  // the API stores them cleaned; checked again here like TokenLinks, so only an https link or a plain handle becomes a href
  const website = profile.website?.startsWith('https://') ? profile.website : null
  const x = profile.x && /^[A-Za-z0-9_]{1,15}$/.test(profile.x) ? profile.x : null
  const telegram = profile.telegram && /^[A-Za-z0-9_]{5,32}$/.test(profile.telegram) ? profile.telegram : null
  let host = ''
  try {
    host = website ? new URL(website).host.replace(/^www\./, '') : ''
  } catch {
    host = ''
  }
  return (
    <p className="pf-links">
      {x && (
        <a href={`https://x.com/${x}`} target="_blank" rel={rel}>
          <BrandIcon name="x" /> @{x}
        </a>
      )}
      {telegram && (
        <a href={`https://t.me/${telegram}`} target="_blank" rel={rel}>
          <BrandIcon name="telegram" /> @{telegram}
        </a>
      )}
      {website && host && (
        <a href={website} target="_blank" rel={rel}>
          <Icon name="globe" /> {host}
        </a>
      )}
    </p>
  )
}

/**
 * The owner's editor: a name (unique, 3 to 20 letters, digits or underscores), a bio of up to 160
 * characters and a picture pinned through the API. Saving needs a wallet session; the page's names
 * and pictures of this wallet update at once.
 */
export function ProfileEditor({ address, profile, onSaved, onClose }: { address: string; profile: ProfileData; onSaved: (p: ProfileData, done: boolean) => void; onClose: () => void }) {
  const session = useSession()
  // saving signs in first: the wallet stack loads now, the editor is open (lib/wallet.ts)
  useWalletPreload()
  const [name, setName] = useState(profile.name ?? '')
  const [bio, setBio] = useState(profile.bio ?? '')
  const [avatarCid, setAvatarCid] = useState<string | null>(profile.avatarCid)
  const [bannerV, setBannerV] = useState<string | null>(profile.bannerV)
  const [x, setX] = useState(profile.x ?? '')
  const [telegram, setTelegram] = useState(profile.telegram ?? '')
  const [website, setWebsite] = useState(profile.website ?? '')
  const [busy, setBusy] = useState<'upload' | 'banner' | 'save' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const file = useRef<HTMLInputElement>(null)
  const bannerFile = useRef<HTMLInputElement>(null)
  const signedIn = session.address === address

  const nameBad = name.trim() !== '' && !NAME.test(name.trim())
  const preview = imageSrc(avatarCid)

  async function pick(f: File | undefined) {
    if (!f) return
    setError(null)
    if (!signedIn && !(await session.signIn())) return
    setBusy('upload')
    try {
      const url = await uploadImage(f)
      setAvatarCid(cidOfUrl(url))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
      if (file.current) file.current.value = ''
    }
  }

  // the banner is saved on upload (it is not on IPFS: the API keeps a 1500 x 500 copy)
  async function pickBanner(f: File | undefined) {
    if (!f) return
    setError(null)
    if (!signedIn && !(await session.signIn())) return
    setBusy('banner')
    try {
      const r = await fetch(`${API}/v1/me/banner`, { method: 'PUT', body: f, headers: { 'content-type': f.type }, credentials: 'include' })
      const body = (await r.json().catch(() => ({}))) as { bannerV?: string; message?: string }
      if (!r.ok || !body.bannerV) throw new Error(body.message ?? (r.status === 401 ? 'Sign in with your wallet first.' : 'The banner could not be uploaded. Try again.'))
      setBannerV(body.bannerV)
      onSaved({ ...profile, bannerV: body.bannerV }, false)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
      if (bannerFile.current) bannerFile.current.value = ''
    }
  }

  async function removeBanner() {
    setError(null)
    if (!signedIn && !(await session.signIn())) return
    setBusy('banner')
    try {
      const r = await fetch(`${API}/v1/me/banner`, { method: 'DELETE', credentials: 'include' })
      if (!r.ok) throw new Error('Could not remove the banner. Try again.')
      setBannerV(null)
      onSaved({ ...profile, bannerV: null }, false)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  async function save() {
    setError(null)
    if (nameBad) return setError('A name is 3 to 20 letters, digits or underscores.')
    if (!signedIn && !(await session.signIn())) return
    setBusy('save')
    try {
      const r = await fetch(`${API}/v1/me/profile`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: name.trim() || null, bio: bio.trim() || null, avatarCid, x: x.trim() || null, telegram: telegram.trim() || null, website: website.trim() || null }),
      })
      const body = (await r.json().catch(() => ({}))) as Partial<ProfileData> & { message?: string }
      if (!r.ok) throw new Error(body.message ?? (r.status === 401 ? 'Sign in with your wallet first.' : 'Could not save. Try again.'))
      const saved: ProfileData = { ...EMPTY(address), ...body, address, bannerV }
      setOwnProfile(address, { name: saved.name, avatarCid: saved.avatarCid })
      onSaved(saved, true)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="pf-edit" aria-label="Edit profile">
      <div className="pf-edit-field">
        <span>Banner</span>
        <div className="pf-edit-banner" style={bannerSrc({ ...profile, bannerV }) ? { backgroundImage: `url(${bannerSrc({ ...profile, bannerV })})` } : undefined}>
          <div className="pf-edit-pic-btns">
            <button type="button" className="btn btn-sm pf-btn" disabled={busy !== null} onClick={() => bannerFile.current?.click()}>
              {busy === 'banner' ? 'Uploading…' : bannerV ? 'Change banner' : 'Upload banner'}
            </button>
            {bannerV && (
              <button type="button" className="btn btn-sm pf-btn" disabled={busy !== null} onClick={() => void removeBanner()}>
                Remove
              </button>
            )}
          </div>
        </div>
        <small className="fine">Wide picture, cropped to 3:1 (1500 x 500 works best). PNG, JPEG, GIF or WebP up to 2 MB. Saved at once.</small>
        <input ref={bannerFile} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(e) => void pickBanner(e.target.files?.[0])} />
      </div>
      <div className="pf-edit-pic">
        <span className="pf-av">{preview ? <span className="wdot" style={{ backgroundImage: `url(${preview})`, backgroundSize: 'cover' }} aria-hidden /> : <WalletDot address={address} />}</span>
        <div className="pf-edit-pic-btns">
          <button type="button" className="btn btn-sm pf-btn" disabled={busy !== null} onClick={() => file.current?.click()}>
            {busy === 'upload' ? 'Uploading…' : 'Upload picture'}
          </button>
          {avatarCid && (
            <button type="button" className="linkish" disabled={busy !== null} onClick={() => setAvatarCid(null)}>
              Remove
            </button>
          )}
          <input ref={file} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(e) => void pick(e.target.files?.[0])} />
        </div>
      </div>
      <label className="pf-edit-field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={20} placeholder="your_name" autoComplete="off" spellCheck={false} aria-invalid={nameBad} />
        <small className={nameBad ? 'dn' : 'fine'}>3 to 20 letters, digits or underscores. Leave empty to use your NFD or the generated name.</small>
      </label>
      <label className="pf-edit-field">
        <span>Bio</span>
        <textarea value={bio} onChange={(e) => setBio(e.target.value.slice(0, BIO_MAX))} rows={2} maxLength={BIO_MAX} placeholder="A line about you" />
        <small className="fine tnum">
          {bio.length}/{BIO_MAX}
        </small>
      </label>
      <div className="pf-edit-links">
        <label className="pf-edit-field">
          <span>X</span>
          <input value={x} onChange={(e) => setX(e.target.value)} maxLength={60} placeholder="@handle" autoComplete="off" spellCheck={false} />
        </label>
        <label className="pf-edit-field">
          <span>Telegram</span>
          <input value={telegram} onChange={(e) => setTelegram(e.target.value)} maxLength={60} placeholder="@username" autoComplete="off" spellCheck={false} />
        </label>
        <label className="pf-edit-field">
          <span>Website</span>
          <input value={website} onChange={(e) => setWebsite(e.target.value)} maxLength={120} placeholder="https://…" autoComplete="off" spellCheck={false} inputMode="url" />
        </label>
      </div>
      {(error || session.error) && (
        <p className="dn" role="alert">
          {error ?? session.error}
        </p>
      )}
      <div className="pf-edit-actions">
        <button type="button" className="btn btn-sm" disabled={busy !== null || session.busy} onClick={() => void save()}>
          {busy === 'save' ? 'Saving…' : session.busy ? 'Check your wallet…' : signedIn ? 'Save' : 'Sign in and save'}
        </button>
        <button type="button" className="btn btn-sm pf-btn" disabled={busy !== null} onClick={onClose}>
          Cancel
        </button>
      </div>
    </section>
  )
}
