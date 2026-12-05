/**
 * Who is behind Qwoop: nextry, a digital agency in Romania (a public team, decided 3 Dec 2026; Qwoop keeps its own
 * name and brand). The About page shows the CEO in the middle with his own words, and links to the rest of the
 * team on nextry.ro (5 Dec 2026), the same as the teaser.
 */
export interface Person {
  readonly name: string
  readonly role: string
  readonly photo: string
  readonly linkedin: string
}

export const TEAM_PAGE = 'https://nextry.ro/en'

/** The rest of the team, on nextry's own About page. */
export const TEAM_LINK = 'https://nextry.ro/en/about#team'

export const FOUNDER: Person = {
  name: 'Lucian Budeanu',
  role: 'CEO',
  photo: '/team/lucian.webp',
  linkedin: 'https://www.linkedin.com/in/lucian-mihai-budeanu-69383321a/',
}

/** His words, as he wrote them for the teaser (5 Dec 2026). */
export const FOUNDER_QUOTE =
  "Algorand was my first love. Then I left, because nobody was listening to us, and went to Robinhood Chain and Solana. Now we're taking everything we learned on those chains and bringing it back here, to bring people to Algorand."
