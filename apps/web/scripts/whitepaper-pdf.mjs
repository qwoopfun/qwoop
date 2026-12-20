// Prints /whitepaper to public/qwoop-whitepaper.pdf with Chrome headless, from a running build of the site
// (the page's print styles give the paper layout). Usage: node scripts/whitepaper-pdf.mjs [origin]
// The origin defaults to http://localhost:3191. Run it after any change to the whitepaper and commit the PDF.
import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const origin = (process.argv[2] ?? 'http://localhost:3191').replace(/\/$/, '')
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'qwoop-whitepaper.pdf')

if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME} (set CHROME)`)
execFileSync(
  CHROME,
  ['--headless=new', '--disable-gpu', '--no-pdf-header-footer', '--virtual-time-budget=8000', `--print-to-pdf=${out}`, `${origin}/whitepaper`],
  { stdio: 'inherit' },
)
console.log(`${out}: ${Math.round(statSync(out).size / 1024)} KB`)
