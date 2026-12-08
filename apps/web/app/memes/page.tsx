import type { Metadata } from 'next'
import { MEMES, POSES } from '@/lib/memes'

export const metadata: Metadata = {
  title: 'Memes',
  description: 'Qwoopy, the Qwoop mascot: free memes and transparent stickers to post on X, Telegram and anywhere else.',
}

export default function MemesPage() {
  return (
    <main className="wrap narrow">
      <header className="page-head">
        <h1>Memes</h1>
      </header>
      <p className="fine">
        Meet Qwoopy, the Qwoop mascot. Everything here is free to download and post, edit or remix. Tag @qwoopfun so we can repost the best ones.
      </p>

      <section className="panel ref-kit" aria-labelledby="memes-title">
        <div className="panel-head">
          <h2 id="memes-title">Memes</h2>
          <span className="tag">1080 × 1080</span>
        </div>
        <ul className="kit-grid meme-grid">
          {MEMES.map((m) => (
            <li key={m.slug}>
              {/* eslint-disable-next-line @next/next/no-img-element -- a 360 px WebP thumbnail made with the kit; no optimizer needed */}
              <img src={`/memes/qwoopy-meme-${m.slug}-thumb.webp`} alt={m.alt} width={360} height={360} loading="lazy" decoding="async" />
              <span className="kit-dl">
                <a href={`/memes/qwoopy-meme-${m.slug}.png`} download>
                  Download
                </a>
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel ref-kit" aria-labelledby="stickers-title">
        <div className="panel-head">
          <h2 id="stickers-title">Qwoopy stickers</h2>
          <span className="tag">transparent PNG</span>
        </div>
        <p className="fine">Cut-outs to put on your own memes, 1024 px with a transparent background.</p>
        <ul className="kit-grid sticker-grid">
          {POSES.map((p) => (
            <li key={p}>
              {/* eslint-disable-next-line @next/next/no-img-element -- a 240 px WebP thumbnail made with the kit */}
              <img src={`/memes/qwoopy-${p}-thumb.webp`} alt={`Qwoopy: ${p.replace(/-/g, ' ')}`} width={240} height={240} loading="lazy" decoding="async" />
              <span className="kit-dl">
                <a href={`/memes/qwoopy-${p}.png`} download>
                  PNG
                </a>
              </span>
            </li>
          ))}
        </ul>
      </section>

      <p className="fine">
        The Algorand and Pera logos on some memes belong to their owners and are used here to name the chain and the wallet. This page is not
        an endorsement from either of them, and nothing here is financial advice.
      </p>
    </main>
  )
}
