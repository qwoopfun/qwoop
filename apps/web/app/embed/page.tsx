import type { Metadata } from 'next'
import { EmbedBuilder } from '@/components/EmbedBuilder'
import './embed.css'

export const metadata: Metadata = {
  title: 'Embed a token card',
  description: 'Embed an Algorand token on your site: price, 7-day chart, liquidity and control status in one line of HTML. No JS, no wallet. Get 20% of the Terminal fee.',
}

export default function EmbedPage() {
  return (
    <main className="wrap embed-page">
      <header className="page-head">
        <div>
          <h1>Put a token on your site</h1>
          <p className="lead">
            Any Algorand token on our Market: its price, 7-day chart, liquidity and control status. One line of HTML, free, no API key. The card runs no JavaScript and never asks for a wallet: its button opens Qwoop in a new tab.
          </p>
        </div>
      </header>
      <EmbedBuilder />
    </main>
  )
}
