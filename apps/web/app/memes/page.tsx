import type { Metadata } from 'next'
import { AI_MEMES, MEMES, POSES, POSTS, type Meme } from '@/lib/memes'

export const metadata: Metadata = {
  title: 'Memes',
  description: 'Qwoopy, the Qwoop mascot: free memes, explainer posts (how to buy, Pera, the Window) and transparent stickers to post anywhere.',
}

/** A grid of 1080 px squares with their WebP thumbnails, one download each. */
function Grid({ id, title, note, items, file }: { id: string; title: string; note?: string; items: Meme[]; file: string }) {
  return (
    <section className="panel ref-kit" aria-labelledby={`${id}-title`}>
      <div className="panel-head">
        <h2 id={`${id}-title`}>{title}</h2>
        <span className="tag">1080 × 1080</span>
      </div>
      {note ? <p className="fine">{note}</p> : null}
      <ul className="kit-grid meme-grid">
        {items.map((m) => (
          <li key={m.slug}>
            {/* eslint-disable-next-line @next/next/no-img-element -- a 360 px WebP thumbnail made with the kit; no optimizer needed */}
            <img src={`/memes/${file}-${m.slug}-thumb.webp`} alt={m.alt} width={360} height={360} loading="lazy" decoding="async" />
            <span className="kit-dl">
              <a href={`/memes/${file}-${m.slug}.png`} download>
                Download
              </a>
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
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

      <section className="panel ref-kit" aria-labelledby="rules-title">
        <div className="panel-head">
          <h2 id="rules-title">When you post</h2>
        </div>
        <ul className="meme-rules">
          <li>
            Write <b>$QWOOP</b> and tag <b>@qwoopfun</b>, so we see it and can repost it.
          </li>
          <li>
            Add the link: <b>qwoop.fun</b>. On Telegram, share it in t.me/qwoopfun too.
          </li>
          <li>Keep it fun and true: no price promises, no &quot;guaranteed&quot;, no financial advice.</li>
          <li>Post as yourself. Don&apos;t pretend to be the team, Algorand or Pera.</li>
        </ul>
      </section>

      <Grid id="posts" title="Posts that explain" note="How to buy, Pera, the Window, the burn: ready to post as they are." items={POSTS} file="qwoopy-ai" />
      <Grid id="ai-memes" title="Memes" items={AI_MEMES} file="qwoopy-ai" />
      <Grid id="cards" title="More memes" items={MEMES} file="qwoopy-meme" />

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
