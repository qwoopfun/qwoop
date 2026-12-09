import type { Metadata } from 'next'
import { VerifyForm } from '@/components/VerifyForm'

export const metadata: Metadata = {
  title: 'Verify your project',
  description: 'Ask the Qwoop team to check your token by hand: links, code, team and a short call with the lead. Verified projects get a badge on their token page.',
}

export default function VerifyPage() {
  return (
    <main className="wrap narrow">
      <header className="page-head">
        <h1>Verify your project</h1>
      </header>
      <p className="fine">
        Launched a token on Qwoop and building something real with it? Tell us about it. The team checks every request by hand: the links, the code, the
        team and its wallets, and a short video call with the project lead. Verified projects get the <b>Verified by Qwoop</b> badge on their token page,
        and the best ones get our support on X and Telegram.
      </p>
      <section className="panel" aria-labelledby="what-title">
        <div className="panel-head">
          <h2 id="what-title">What we check</h2>
        </div>
        <ul className="meme-rules">
          <li>The token does something in a product that exists: a site, an app, a bot, a game</li>
          <li>The code or a demo we can look at</li>
          <li>Who the team is, and every wallet it holds the token in</li>
          <li>A short video call with the lead: face and ID on screen, never recorded, no copy of any document</li>
        </ul>
        <p className="fine">The badge says we checked the project. It is not a promise about the token&apos;s price, and we can remove it if things change.</p>
      </section>
      <VerifyForm />
    </main>
  )
}
