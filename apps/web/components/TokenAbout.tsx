import Link from 'next/link'
import type { TokenAbout as About } from '@/lib/about'

/** The token in words, under the live page and in the HTML the server sends (lib/about.ts). */
export function TokenAbout({ a, at }: { a: About; at: number }) {
  return (
    <section className="wrap wide t-about" aria-labelledby="t-about-h">
      <div className="panel">
        <h2 id="t-about-h">
          About <bdi>{a.name}</bdi>
        </h2>
        <div className="t-about-g">
          <div>
            {a.paragraphs.map((p) => (
              <p key={p}>
                <bdi>{p}</bdi>
              </p>
            ))}
            <p className="fine">
              Anyone can make a token with any name: compare the asset ID before you buy. New here? <Link href="/start">Your first swap in 4 steps</Link>. These are facts from the chain, not advice.
            </p>
          </div>
          <dl>
            {a.facts.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd className="tnum">{v}</dd>
              </div>
            ))}
            <div>
              <dt>Read at</dt>
              <dd className="tnum">{new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC</dd>
            </div>
          </dl>
        </div>
      </div>
    </section>
  )
}
