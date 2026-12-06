'use client'

import { useEffect, useRef, useState } from 'react'
import { API } from '@/lib/api'
import { cidOfUrl, imageSrc, uploadImage } from '@/lib/image'
import { setOwnProfile } from '@/lib/names'
import { useSession } from '@/lib/useSession'
import { WalletDot } from './WalletDot'

export interface ProfileData {
  address: string
  name: string | null
  bio: string | null
  avatarCid: string | null
}

const EMPTY = (address: string): ProfileData => ({ address, name: null, bio: null, avatarCid: null })
const NAME = /^[A-Za-z0-9_]{3,20}$/
const BIO_MAX = 160

/** A wallet's own profile (name, bio, picture), from GET /v1/profiles/:address; null while loading or in the demo. */
export function useProfile(address: string): [ProfileData | null, (p: ProfileData) => void] {
  const [p, setP] = useState<ProfileData | null>(null)
  useEffect(() => {
    if (!API) return
    let on = true
    fetch(`${API}/v1/profiles/${address}`, { cache: 'no-cache' })
      .then((r) => (r.ok ? (r.json() as Promise<ProfileData>) : EMPTY(address)))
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

/**
 * The owner's editor: a name (unique, 3 to 20 letters, digits or underscores), a bio of up to 160
 * characters and a picture pinned through the API. Saving needs a wallet session; the page's names
 * and pictures of this wallet update at once.
 */
export function ProfileEditor({ address, profile, onSaved, onClose }: { address: string; profile: ProfileData; onSaved: (p: ProfileData) => void; onClose: () => void }) {
  const session = useSession()
  const [name, setName] = useState(profile.name ?? '')
  const [bio, setBio] = useState(profile.bio ?? '')
  const [avatarCid, setAvatarCid] = useState<string | null>(profile.avatarCid)
  const [busy, setBusy] = useState<'upload' | 'save' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const file = useRef<HTMLInputElement>(null)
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
        body: JSON.stringify({ name: name.trim() || null, bio: bio.trim() || null, avatarCid }),
      })
      const body = (await r.json().catch(() => ({}))) as Partial<ProfileData> & { message?: string }
      if (!r.ok) throw new Error(body.message ?? (r.status === 401 ? 'Sign in with your wallet first.' : 'Could not save. Try again.'))
      const saved: ProfileData = { address, name: body.name ?? null, bio: body.bio ?? null, avatarCid: body.avatarCid ?? null }
      setOwnProfile(address, { name: saved.name, avatarCid: saved.avatarCid })
      onSaved(saved)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="pf-edit" aria-label="Edit profile">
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
