import { HomeTerminal, type HomeDemo } from '@/components/HomeTerminal'
import { LIVE } from '@/lib/api'
import { DEMO_NOW, demoTokens } from '@/lib/demo'
import { demoCoinRow } from '@/lib/coins'
import { demoSocial } from '@/lib/demoSocial'

/**
 * Static: the page is built once and served from the CDN; the panels read the API in the browser.
 * Without the API, the demo data is computed here at build time and passed down as plain JSON.
 */
function demo(): HomeDemo {
  const s = demoSocial()
  return { coins: demoTokens().map((t) => demoCoinRow(t, '24h')), calls: s.calls, leaders: s.leaders, hues: Object.fromEntries(demoTokens().map((t) => [t.asset.toString(), t.hue])), now: DEMO_NOW }
}

export default function Home() {
  return LIVE ? <HomeTerminal /> : <HomeTerminal demo={demo()} />
}
