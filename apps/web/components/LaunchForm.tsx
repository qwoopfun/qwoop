'use client'

import * as C from '@qwoop/curve'
import { cidOfUrl, reservedMatch } from '@qwoop/market'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { fmtAlgo, fmtBps, fmtTokens } from '@/lib/format'
import { type ImageUploads, imageUploads, uploadImage } from '@/lib/image'
import { SCHEDULE_MAX_MS, SCHEDULE_MIN_MS, fromLocalInput, launchBody, scheduled, toLocalInput, whenText } from '@/lib/scheduled'
import { useSession } from '@/lib/useSession'
import { PHASE_LABEL, useTx } from '@/lib/useTx'
import { useWalletPreload } from '@/lib/wallet'
import { ConnectButton, useIsFalcon } from './Wallet'
import { BrandIcon, Icon } from './bits'
import { LaunchPreview } from './LaunchPreview'
import { TickerTaken } from './TickerTwins'
import { VestingNote } from './VestingNote'

// the creator's first buy is capped like a Window wallet: at most 2% of the supply, bought on the fresh curve
const CAP_MICRO = C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)
// written out in full (329.828901): a rounded figure would be just above the cap and refused
const CAP_TEXT = (Number(CAP_MICRO) / 1e6).toString()

// the ASA's limits, in bytes (the API's checks and the factory's): 32 for the name, 96 for the URL
const NAME_MAX_BYTES = 32
const URL_MAX_BYTES = 96
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length

// a schedule's default time: the next quarter hour at least an hour away
const defaultWhen = () => {
  const q = 15 * 60_000
  return toLocalInput(Math.ceil((Date.now() + 60 * 60_000) / q) * q)
}

/**
 * Launch in one transaction group: the ASA (1B supply, no manager, freeze or clawback), its curve
 * and the Window, created by the factory. The creator's optional first buy runs in the same call,
 * before the Window, on the fresh curve from the start price (locked until graduation). The creator pays the 10 ALGO
 * launch fee, the chain's deposits and the first buy; the network fee is on Qwoop.
 */
export function LaunchForm() {
  const router = useRouter()
  const tx = useTx()
  // the form signs: the wallet stack loads once the page has settled (lib/wallet.ts)
  useWalletPreload()
  const falcon = useIsFalcon()
  const [name, setName] = useState('')
  const [ticker, setTicker] = useState('')
  const [image, setImage] = useState('')
  const [about, setAbout] = useState('')
  const [firstBuy, setFirstBuy] = useState('')
  // the website and socials: saved on the token by the API when the launch confirms (routes/tx.ts)
  const [website, setWebsite] = useState('')
  const [xHandle, setXHandle] = useState('')
  const [telegram, setTelegram] = useState('')
  const [discord, setDiscord] = useState('')
  // launch now, or schedule it: a countdown page and a time people can be there for the Window (lib/scheduled.ts)
  const [mode, setMode] = useState<'now' | 'later'>('now')
  const [when, setWhen] = useState('')
  const [saving, setSaving] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null })
  useEffect(() => setWhen((w) => w || defaultWhen()), [])
  const session = useSession()
  const [uploads, setUploads] = useState<ImageUploads | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  // a picture chosen but not on IPFS yet: shown in the preview, never launched with
  const [picked, setPicked] = useState<File | null>(null)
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
    // the preview shows it at once; the link of an earlier picture goes, so what is launched is what is shown
    if (file !== picked) setPreview(URL.createObjectURL(file))
    setImage('')
    setPicked(file)
    // no wallet yet: it stays on this computer until one is connected
    if (!tx.address) return setUpload({ busy: false, error: null })
    setUpload({ busy: true, error: null })
    try {
      if (!session.address && !(await session.signIn())) throw new Error(session.error ?? 'Sign in with your wallet to upload.')
      const url = await uploadImage(file)
      setImage(url)
      setPicked(null)
      setUpload({ busy: false, error: null })
    } catch (e) {
      setUpload({ busy: false, error: (e as Error).message })
    }
  }

  // the chain counts bytes, not characters (an accent or an emoji takes several): the API and the factory refuse more
  const nameBytes = utf8Bytes(name.trim())
  const urlBytes = utf8Bytes(image)
  const nameOk = name.trim().length >= 1 && nameBytes <= NAME_MAX_BYTES
  const tickerOk = /^[A-Za-z0-9$]{1,8}$/.test(ticker)
  // the site shows a token's image only from IPFS (through the API's thumbnail cache), and the URL on chain
  // never changes: any other link would leave the token with its initial for good, so it is refused here
  const imageOk = urlBytes <= URL_MAX_BYTES && cidOfUrl(image) !== null
  const buyAlgo = firstBuy === '' ? 0 : Number(firstBuy)
  const buyMicro = Number.isFinite(buyAlgo) && buyAlgo >= 0 ? BigInt(Math.round(buyAlgo * 1e6)) : -1n
  const buyOk = buyMicro === 0n || (buyMicro >= C.MIN_WINDOW_DEPOSIT && buyMicro <= CAP_MICRO)
  // what the first buy gets on the fresh curve, exactly as the factory's launch call computes it
  let buyQuote: C.BuyQuote | null = null
  if (buyOk && buyMicro > 0n) {
    try {
      buyQuote = C.quoteCreatorBuy(C.DEFAULT_PARAMS, C.DEFAULT_FEES, buyMicro)
    } catch {
      buyQuote = null
    }
  }
  const whenAt = fromLocalInput(when)
  const whenOk = whenAt !== null && whenAt >= Date.now() + SCHEDULE_MIN_MS && whenAt <= Date.now() + SCHEDULE_MAX_MS
  const ok = nameOk && tickerOk && imageOk && buyOk && (mode === 'now' || whenOk)
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  // sent but not yet confirmed: the form stays locked, so the launch fee is never paid twice
  const sent = tx.phase === 'done'
  const problem =
    !nameOk && name !== ''
      ? `The name needs 1 to ${NAME_MAX_BYTES} bytes (an accent or an emoji takes more than one).`
      : !tickerOk && ticker !== ''
        ? 'The ticker needs 1 to 8 letters or digits.'
        : urlBytes > URL_MAX_BYTES
          ? `The image link is longer than ${URL_MAX_BYTES} bytes.`
          : !imageOk && image !== ''
            ? 'The image must be an IPFS link: ipfs://<CID> or https://<gateway>/ipfs/<CID>.'
            : !buyOk
              ? `Your first buy must be 0, or 0.1 to ${CAP_TEXT} ALGO.`
              : mode === 'later' && when !== '' && !whenOk
                ? 'Pick a time at least 10 minutes from now and within the next 7 days.'
                : null
  // an empty field disables the button too: say which, or the button looks broken
  const missing = [!name.trim() && 'a name', !ticker && 'a ticker', !image && (picked ? 'the picture: upload it' : 'an image (upload one or paste an IPFS link)')].filter(Boolean) as string[]
  const total = 10 + 0.2 + (buyOk ? buyAlgo : 0)
  // launching is permissionless, so a well-known name is allowed; the site marks the token instead
  const clash = reservedMatch(ticker, name)

  const linkFields = { website: website.trim(), x: xHandle.trim(), telegram: telegram.trim(), discord: discord.trim() }
  const links = Object.values(linkFields).some((v) => v !== '') ? Object.fromEntries(Object.entries(linkFields).filter(([, v]) => v !== '')) : null

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!ok || busy || sent || saving.busy) return
    if (mode === 'later') return void schedule()
    const r = await tx.run('launch', () => launchBody({ name, ticker, url: image, creatorBuy: buyMicro.toString(), thesis: about, links }, falcon))
    // ?launched=1: the token page shows its creator the share buttons for the Window (LaunchedShare)
    if (r?.result) router.push(`/t/${r.result}?launched=1`)
  }

  // nothing is signed ahead: the schedule is a row on the API, the launch happens later from /soon/<id>
  const schedule = async () => {
    if (whenAt === null) return
    setSaving({ busy: true, error: null })
    try {
      if (!session.address && !(await session.signIn())) throw new Error(session.error ?? 'Sign in with your wallet to schedule (no transaction).')
      const r = await scheduled.create({
        name: name.trim(),
        unitName: ticker.toUpperCase(),
        url: image.trim(),
        creatorBuy: buyMicro.toString(),
        startsAt: whenAt,
        ...(about.trim() ? { thesis: about.trim() } : {}),
        ...(links ? { links } : {}),
      })
      router.push(`/soon/${r.scheduled.id}`)
    } catch (e) {
      setSaving({ busy: false, error: (e as Error).message })
    }
  }

  // the IPFS link field: the main way in without uploads, under "Advanced" with them
  const imageField = (
    <label>
      <span>Image link</span>
      <input
        value={image}
        onChange={(e) => {
          setImage(e.target.value.trim())
          setPreview(null)
          setPicked(null)
        }}
        placeholder="ipfs://bafy…"
        required={!uploads?.uploads}
      />
      <span className="fine">
        An IPFS link to the image (ipfs://&lt;CID&gt;, or a gateway link ending in /ipfs/&lt;CID&gt;). It becomes the token&apos;s URL on chain permanently, the way explorers and Haystack read it; Qwoop shows images from IPFS only.{' '}
        <span className={urlBytes > URL_MAX_BYTES ? 'dn' : ''}>
          {urlBytes}/{URL_MAX_BYTES} bytes.
        </span>
      </span>
    </label>
  )

  const draftLinks = [
    { key: 'website', label: 'Website', on: website, icon: <Icon name="globe" /> },
    { key: 'x', label: 'X', on: xHandle, icon: <BrandIcon name="x" /> },
    { key: 'telegram', label: 'Telegram', on: telegram, icon: <BrandIcon name="telegram" /> },
    { key: 'discord', label: 'Discord', on: discord, icon: <BrandIcon name="discord" /> },
  ].filter((l) => l.on.trim() !== '')

  return (
    <div className="launch-grid">
    <LaunchPreview
      d={{
        name,
        ticker,
        about,
        localImage: preview,
        image,
        links: draftLinks,
        clash: clash ? clash.ticker : null,
        firstBuyBps: buyQuote ? Number((buyQuote.tokensOut * 10_000n) / C.DEFAULT_PARAMS.supply) : null,
        when: mode === 'later' && whenAt !== null && whenOk ? new Date(whenAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null,
      }}
    />
    <form className="panel launch-form" onSubmit={(e) => void submit(e)}>
      <label>
        <span>Name</span>
        <input value={name} maxLength={32} onChange={(e) => setName(e.target.value)} placeholder="Slow Neon Frog" required />
        <span className={`fine${nameBytes > NAME_MAX_BYTES ? ' dn' : ''}`}>
          {nameBytes}/{NAME_MAX_BYTES} bytes. Fixed forever once launched.
        </span>
      </label>
      <label>
        <span>Ticker</span>
        <input value={ticker} maxLength={8} onChange={(e) => setTicker(e.target.value.replace(/[^A-Za-z0-9$]/g, '').toUpperCase())} placeholder="FROG" required />
        <span className="fine">Up to 8 letters or digits.</span>
      </label>
      {tickerOk && !clash && <TickerTaken ticker={ticker} />}
      {clash && (
        <p className="fine warn-note" role="status">
          Your {clash.reason.startsWith('ticker') ? 'ticker' : 'name'} looks like {clash.ticker}, a well-known Algorand token. You can still launch it, because anyone can launch any name on Qwoop, but every page will mark it
          &quot;Not the official {clash.ticker}&quot;.
        </p>
      )}
      {uploads?.uploads && (
        <div className="img-pick">
          {/* eslint-disable-next-line @next/next/no-img-element -- a local preview (blob:) of the file just chosen */}
          {/* only ever a blob: URL made from the picked file (CodeQL js/xss-through-dom): anything else is not drawn */}
          {preview?.startsWith('blob:') && <img src={preview} alt="" className="img-preview" />}
          <label className="btn img-btn">
            {upload.busy ? 'Uploading…' : preview ? 'Change image' : 'Choose an image'}
            <input
              type="file"
              accept={uploads.kinds.map((k) => `image/${k}`).join(',')}
              className="sr-only"
              disabled={upload.busy || busy || sent}
              onChange={(e) => {
                const f = e.target.files?.[0]
                // the same file can be chosen again after an error
                e.target.value = ''
                void pick(f)
              }}
            />
          </label>
          {picked && tx.address && !upload.busy && (
            <button type="button" className="btn img-btn" onClick={() => void pick(picked)}>
              Upload this image
            </button>
          )}
          <span className="fine" role="status">
            {picked && !tx.address
              ? 'Only you see it for now. Connect a wallet to put it on IPFS; the launch needs that.'
              : `PNG, JPEG, GIF or WebP, up to ${uploads.maxBytes / 1_000_000} MB. It goes on IPFS permanently${tx.address && !session.address ? '; your wallet signs in first (no transaction)' : ''}.`}
          </span>
          {upload.error && (
            <span className="fine dn" role="alert">
              {upload.error}
            </span>
          )}
        </div>
      )}
      {uploads?.uploads ? (
        <details className="adv" open={image !== '' && preview === null ? true : undefined}>
          <summary>Advanced: paste an IPFS link instead</summary>
          {imageField}
        </details>
      ) : (
        imageField
      )}
      <label>
        <span>Why this token (optional)</span>
        <textarea value={about} maxLength={280} rows={3} onChange={(e) => setAbout(e.target.value)} placeholder="One or two lines. It goes on chain with the launch and shows as the token's About." />
      </label>
      <fieldset className="launch-links">
        <legend>Website and socials (optional)</legend>
        <label>
          <span>Website</span>
          <input value={website} onChange={(e) => setWebsite(e.target.value)} maxLength={120} placeholder="https://…" autoComplete="off" spellCheck={false} inputMode="url" />
        </label>
        <label>
          <span>X</span>
          <input value={xHandle} onChange={(e) => setXHandle(e.target.value)} maxLength={60} placeholder="@handle" autoComplete="off" spellCheck={false} />
        </label>
        <label>
          <span>Telegram</span>
          <input value={telegram} onChange={(e) => setTelegram(e.target.value)} maxLength={60} placeholder="@group or t.me/group" autoComplete="off" spellCheck={false} />
        </label>
        <label>
          <span>Discord</span>
          <input value={discord} onChange={(e) => setDiscord(e.target.value)} maxLength={120} placeholder="discord.gg/invite" autoComplete="off" spellCheck={false} inputMode="url" />
        </label>
        <span className="fine">Shown in the token&apos;s header from the moment it launches. Not on chain: you can change them later from the token page with your wallet.</span>
      </fieldset>
      <label>
        <span>Your first buy (optional)</span>
        <input inputMode="decimal" value={firstBuy} onChange={(e) => setFirstBuy(e.target.value.replace(/[^0-9.]/g, ''))} placeholder="0" />
        <span className={`fine ${buyOk ? '' : 'dn'}`}>
          Bought in the launch transaction, before the Window opens, on the fresh curve from the start price, with the normal 1% fee. 0.1 to {CAP_TEXT} ALGO, so at most 2% of the supply. These tokens stay
          locked until the token graduates (permanently if its curve never fills), and you cannot deposit in the Window.
        </span>
        {buyQuote && (
          <span className="fine">
            You get about {fmtTokens(Number(buyQuote.tokensOut) / 1e6)} {ticker || 'tokens'} ({fmtBps(Number((buyQuote.tokensOut * 10_000n) / C.DEFAULT_PARAMS.supply))} of the supply). <b>They stay locked until graduation. If the bonding curve never fills, they stay locked permanently.</b>
          </span>
        )}
      </label>
      <dl className="quote">
        <dt>Launch fee</dt>
        <dd>10 ALGO</dd>
        <dt>Chain deposits</dt>
        <dd>~0.2 ALGO (the ASA and its records)</dd>
        {buyOk && buyAlgo > 0 && (
          <>
            <dt>Your first buy</dt>
            <dd>{fmtAlgo(buyAlgo)} ALGO (locked until graduation)</dd>
          </>
        )}
        <dt>Network fee</dt>
        <dd>paid by Qwoop</dd>
        <dt>Bond bonus</dt>
        <dd className="up">+100 ALGO to you when your curve fills</dd>
        <dt>{mode === 'later' ? 'From your wallet, when you launch' : 'Total from your wallet'}</dt>
        <dd>~{fmtAlgo(total)} ALGO</dd>
      </dl>
      <fieldset className="launch-when">
        <legend>When</legend>
        <div className="when-seg" role="radiogroup" aria-label="When to launch">
          <button type="button" role="radio" aria-checked={mode === 'now'} className={mode === 'now' ? 'on' : ''} onClick={() => setMode('now')}>
            Launch now
          </button>
          <button type="button" role="radio" aria-checked={mode === 'later'} className={mode === 'later' ? 'on' : ''} onClick={() => setMode('later')}>
            Schedule it
          </button>
        </div>
        {mode === 'later' && (
          <label>
            <span>Launch time (your time zone)</span>
            <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} min={toLocalInput(Date.now() + SCHEDULE_MIN_MS)} max={toLocalInput(Date.now() + SCHEDULE_MAX_MS)} />
            {whenAt !== null && <span className="fine">{whenText(whenAt).utc}</span>}
          </label>
        )}
        <span className="fine">
          {mode === 'later'
            ? 'The Window lasts only 10 blocks (~28 s), so it fills when people know when to be there. You get a countdown page to share; at the time, you launch from it with your wallet. Nothing is signed or paid now, and you can cancel it.'
            : 'The Window opens the moment your launch confirms and lasts ~28 s. To give people a time to be there, schedule it.'}
        </span>
      </fieldset>
      {problem && (
        <p className="fine dn" role="alert">
          {problem}
        </p>
      )}
      {!problem && missing.length > 0 && tx.address && (
        <p className="fine warn-note" role="status">
          To {mode === 'later' ? 'schedule' : 'launch'}, add {missing.join(', ')}.
        </p>
      )}
      {tx.address ? (
        mode === 'later' ? (
          <button className="btn btn-brand wide" disabled={!ok || saving.busy}>
            {saving.busy ? (session.busy ? 'Signing in…' : 'Saving…') : 'Schedule the launch'}
          </button>
        ) : (
          <button className="btn btn-brand wide" disabled={!ok || busy || sent}>
            {busy ? PHASE_LABEL[tx.phase] : sent ? 'Launched' : 'Launch'}
          </button>
        )
      ) : (
        <ConnectButton label={mode === 'later' ? 'Connect a wallet to schedule' : 'Connect a wallet to launch'} />
      )}
      {saving.error && (
        <p className="fine dn" role="alert">
          {saving.error}
        </p>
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
        1,000,000,000 tokens, 6 decimals. Nobody can mint more, freeze or claw back. Your first buy, if any, comes first, on the fresh curve from the start price. Then the first 10 blocks (~28 s) are the Window, where every
        deposit gets the same price. Then the bonding curve, then Tinyman v2 with the liquidity locked forever. Nothing about the token can be changed after launch. Read the <Link href="/risks">risks</Link> first.
      </p>
      <p className="fine">
        Bond bonus: when your token&apos;s curve fills and it moves to Tinyman, Qwoop sends 100 ALGO to the wallet that launched it, within 7 days. One bonus per token. It is paid by the Qwoop team, not by the contract, so it
        can end for new launches at any time; a token launched while it is on keeps it. It is not paid when the curve was filled mostly by the creator&apos;s own wallets.
      </p>
      <VestingNote current>
        <p className="fine">Window shares on a new launch unlock over time: 25% when the Window settles, right after it closes, and the rest linearly over the next 48 hours.</p>
      </VestingNote>
    </form>
    </div>
  )
}
