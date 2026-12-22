import type { Metadata } from 'next'
import { EmbedBuilder } from '@/components/EmbedBuilder'
import './embed.css'

export const metadata: Metadata = {
  title: 'Embed a token card',
  description: 'Put any Algorand token on your site: price, 7-day chart, liquidity and who controls it, in one line of HTML. No JavaScript, no wallet. Earn 20% of the Terminal fee on the trades it brings.',
}

export default function EmbedPage() {
  return (
    <main className="wrap embed-page">
      <header className="page-head">
        <div>
          <h1>Put a token on your site</h1>
          <p className="lead">
            Any Algorand token with a Tinyman v2 or Pact pool: its price, its week, its pool and who controls it. One line of HTML, free, no key. The card runs no JavaScript and never asks for a wallet: its button opens Qwoop in a new tab.
          </p>
        </div>
      </header>
      <EmbedBuilder />
    </main>
  )
}
