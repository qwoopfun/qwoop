import type { ReactNode } from 'react'
import { type ArtName, LineArt } from './LineArt'

export interface HeroFigure {
  /** The label, short: it stays on one line. */
  readonly k: string
  /** The number. A string re-keys the cell, so a value that arrives or changes fades in (CSS only). */
  readonly v: ReactNode
  readonly note?: ReactNode
}

interface Props {
  readonly art: ArtName
  readonly kicker?: ReactNode
  /** A green live dot before the kicker: only on numbers read live from the chain. */
  readonly live?: boolean
  readonly title: ReactNode
  readonly sub?: ReactNode
  /** The page's numbers, the first one larger. Read from the chain or from the contracts' constants, never made up. */
  readonly figures?: readonly HeroFigure[]
  readonly children?: ReactNode
}

/**
 * The head of the More pages (21 Dec): a kicker, the title, one line, the page's own line drawing and,
 * under them, its numbers in one block of cells. Works in server and client components alike (no hooks).
 */
export function PageHero({ art, kicker, live = false, title, sub, figures, children }: Props) {
  return (
    <header className="mh">
      <div className="mh-text">
        {kicker && (
          <p className="mh-kicker">
            {live && <span className="live-dot" aria-hidden />}
            {kicker}
          </p>
        )}
        <h1>{title}</h1>
        {sub && <p className="mh-sub">{sub}</p>}
        {children}
      </div>
      <div className="mh-art">
        <LineArt name={art} />
      </div>
      {figures && figures.length > 0 && (
        <dl className="mh-figs" data-n={figures.length}>
          {figures.map((f, i) => (
            <div key={f.k} className={i === 0 ? 'mh-fig mh-lead' : 'mh-fig'}>
              <dt>{f.k}</dt>
              <dd key={f.v === '…' ? 'wait' : 'ready'} className="mh-v">
                {f.v}
              </dd>
              {f.note !== undefined && <dd className="mh-note">{f.note}</dd>}
            </div>
          ))}
        </dl>
      )}
    </header>
  )
}
