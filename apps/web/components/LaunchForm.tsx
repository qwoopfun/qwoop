'use client'

import * as C from '@qwoop/curve'
import { cidOfUrl, reservedMatch } from '@qwoop/market'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { fmtAlgo } from '@/lib/format'
import { type ImageUploads, imageUploads, uploadImage } from '@/lib/image'
import { useSession } from '@/lib/useSession'
import { PHASE_LABEL, useTx } from '@/lib/useTx'
import { ConnectButton, useIsFalcon } from './Wallet'

const CAP = Number(C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)) / 1e6

async function sha256(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return btoa(String.fromCharCode(...d))
}

/**
 * Launch in one transaction group: the ASA (1B supply, no manager, freeze or clawback), its curve
 * and the Window, created by the factory. The creator pays the 10 ALGO launch fee and the chain's
 * deposits; the network fee is on Qwoop.
 */
export function LaunchForm() {
  const router = useRouter()
  const tx = useTx()
  const falcon = useIsFalcon()
  const [name, setName] = useState('')
  const [ticker, setTicker] = useState('')
  const [image, setImage] = useState('')
  const [about, setAbout] = useState('')
  const [deposit, setDeposit] = useState('')
  const session = useSession()
  const [uploads, setUploads] = useState<ImageUploads | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [upload, setUpload] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null })
  useEffect(() => {
    imageUploads().then(setUploads, () => setUploads(null))
  }, [])
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview])

  // the file goes to IPFS before the launch, so the token's URL on chain can be its ipfs:// link
  const pick = async (file: File | undefined) => {
    if (!file || !uploads?.uploads || upload.busy) return
    if (!uploads.kinds.some((k) => file.type === `image/${k}`)) return setUpload({ busy: false, error: 'PNG, JPEG, GIF or WebP only.' })
    if (file.size > uploads.maxBytes) return setUpload({ busy: false, error: `Up to ${uploads.maxBytes / 1_000_000} MB.` })
    setUpload({ busy: true, error: null })
    try {
      if (!session.address && !(await session.signIn())) throw new Error(session.error ?? 'Sign in with your wallet to upload.')
      const url = await uploadImage(file)
      setImage(url)
      setPreview(URL.createObjectURL(file))
      setUpload({ busy: false, error: null })
    } catch (e) {
      setUpload({ busy: false, error: (e as Error).message })
    }
  }

  const nameOk = name.trim().length >= 1 && new TextEncoder().encode(name.trim()).length <= 32
  const tickerOk = /^[A-Za-z0-9$]{1,8}$/.test(ticker)
  // the site shows a token's image only from IPFS (through the API's thumbnail cache), and the URL on chain
  // never changes: any other link would leave the token with its initial for good, so it is refused here
  const imageOk = image.length <= 96 && cidOfUrl(image) !== null
  const dep = deposit === '' ? 0 : Number(deposit)
  const depOk = deposit === '' || (Number.isFinite(dep) && (dep === 0 || (dep >= 0.1 && dep <= CAP)))
  const ok = nameOk && tickerOk && imageOk && depOk
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  // sent but not yet confirmed: the form stays locked, so the launch fee is never paid twice
  const sent = tx.phase === 'done'
  const problem = !nameOk && name !== '' ? 'The name needs 1 to 32 characters.' : !tickerOk && ticker !== '' ? 'The ticker needs 1 to 8 letters or digits.' : !imageOk && image !== '' ? 'The image must be an IPFS link: ipfs://<CID> or https://<gateway>/ipfs/<CID>.' : !depOk ? `Your deposit must be 0, or 0.1 to ${fmtAlgo(CAP)} ALGO.` : null
  const total = 10 + 0.2 + (depOk ? dep : 0)
  // launching is permissionless, so a well-known name is allowed; the site marks the token instead
  const clash = reservedMatch(ticker, name)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!ok || busy || sent) return
    const r = await tx.run('launch', async () => ({
      name: name.trim(),
      unitName: ticker.toUpperCase(),
      url: image.trim(),
      metadataHash: await sha256(image.trim()),
      creatorDeposit: Math.round(dep * 1e6).toString(),
      falcon,
      ...(about.trim() ? { thesis: about.trim() } : {}),
    }))
    if (r?.result) router.push(`/t/${r.result}`)
  }

  return (
    <form className="panel launch-form" onSubmit={(e) => void submit(e)}>
      <label>
        <span>Name</span>
        <input value={name} maxLength={32} onChange={(e) => setName(e.target.value)} placeholder="Slow Neon Frog" required />
        <span className="fine">Up to 32 characters. Fixed forever once launched.</span>
      </label>
      <label>
        <span>Ticker</span>
        <input value={ticker} maxLength={8} onChange={(e) => setTicker(e.target.value.replace(/[^A-Za-z0-9$]/g, '').toUpperCase())} placeholder="FROG" required />
        <span className="fine">Up to 8 letters or digits.</span>
      </label>
      {clash && (
        <p className="fine warn-note" role="status">
          Your {clash.reason.startsWith('ticker') ? 'ticker' : 'name'} looks like {clash.ticker}, a well-known Algorand token. You can still launch it, because anyone can launch any name on Qwoop, but every page will mark it
          &quot;Not the official {clash.ticker}&quot;.
        </p>
      )}
      {uploads?.uploads && tx.address && (
        <div className="img-pick">
          {/* eslint-disable-next-line @next/next/no-img-element -- a local preview (blob:) of the file just chosen */}
          {preview && <img src={preview} alt="" className="img-preview" />}
          <label className="btn">
            {upload.busy ? 'Uploading…' : preview ? 'Change image' : 'Upload an image'}
            <input type="file" accept={uploads.kinds.map((k) => `image/${k}`).join(',')} hidden disabled={upload.busy || busy || sent} onChange={(e) => void pick(e.target.files?.[0])} />
          </label>
          <span className="fine">
            PNG, JPEG, GIF or WebP, up to {uploads.maxBytes / 1_000_000} MB. It goes on IPFS for good{session.address ? '' : '; your wallet signs in first (no transaction)'}.
          </span>
          {upload.error && (
            <span className="fine dn" role="alert">
              {upload.error}
            </span>
          )}
        </div>
      )}
      <label>
        <span>{uploads?.uploads && tx.address ? 'Or an image link' : 'Image link'}</span>
        <input
          value={image}
          onChange={(e) => {
            setImage(e.target.value.trim())
            setPreview(null)
          }}
          placeholder="ipfs://bafy…"
          required
        />
        <span className="fine">An IPFS link to the image (ipfs://&lt;CID&gt;, or a gateway link ending in /ipfs/&lt;CID&gt;). It becomes the token&apos;s URL on chain for good, the way explorers and Haystack read it; Qwoop shows images from IPFS only.</span>
      </label>
      <label>
        <span>Why this token (optional)</span>
        <textarea value={about} maxLength={280} rows={3} onChange={(e) => setAbout(e.target.value)} placeholder="One or two lines. It goes on chain with the launch and shows as the token's About." />
      </label>
      <label>
        <span>Your own deposit in the Window (optional)</span>
        <input inputMode="decimal" value={deposit} onChange={(e) => setDeposit(e.target.value.replace(/[^0-9.]/g, ''))} placeholder="0" />
        <span className={`fine ${depOk ? '' : 'dn'}`}>
          0.1 to {fmtAlgo(CAP)} ALGO, the same cap as everyone. You get the same price as the other depositors, and your tokens stay locked until the token graduates.
        </span>
      </label>
      <dl className="quote">
        <dt>Launch fee</dt>
        <dd>10 ALGO</dd>
        <dt>Chain deposits</dt>
        <dd>~0.2 ALGO (the ASA and its records)</dd>
        <dt>Network fee</dt>
        <dd>paid by Qwoop</dd>
        <dt>Total from your wallet</dt>
        <dd>~{fmtAlgo(total)} ALGO</dd>
      </dl>
      {problem && (
        <p className="fine dn" role="alert">
          {problem}
        </p>
      )}
      {tx.address ? (
        <button className="btn btn-brand wide" disabled={!ok || busy || sent}>
          {busy ? PHASE_LABEL[tx.phase] : sent ? 'Launched' : 'Launch'}
        </button>
      ) : (
        <ConnectButton label="Connect a wallet to launch" />
      )}
      {sent && tx.result && !tx.result.result && (
        <p className="fine up" role="status">
          Sent. The token appears here as soon as its block is in; it can take a few seconds. Do not launch it again.
        </p>
      )}
      {tx.phase === 'error' && tx.error && (
        <p className="fine dn" role="alert">
          {tx.error}
        </p>
      )}
      <p className="fine">
        1,000,000,000 tokens, 6 decimals. Nobody can mint more, freeze or claw back. The first 10 blocks (~28 s) are the Window: every deposit gets the same price. Then the bonding curve, then
        Tinyman v2 with the liquidity locked forever. Nothing about the token can be changed after launch. Read the <Link href="/risks">risks</Link> first.
      </p>
    </form>
  )
}
