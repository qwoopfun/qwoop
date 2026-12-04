'use client'

import { useRef } from 'react'

/** Horizontal scroller with two arrow buttons. Scrolls with the trackpad or by touch without them. */
export function Carousel({ title, children }: { title: string; children: React.ReactNode }) {
  const row = useRef<HTMLDivElement>(null)
  const go = (dir: number) => row.current?.scrollBy({ left: dir * row.current.clientWidth * 0.8, behavior: 'smooth' })
  return (
    <section className="carousel">
      <div className="carousel-head">
        <h2>{title}</h2>
        <div className="arrows">
          <button onClick={() => go(-1)} aria-label="Scroll left">
            ‹
          </button>
          <button onClick={() => go(1)} aria-label="Scroll right">
            ›
          </button>
        </div>
      </div>
      <div className="carousel-row" ref={row}>
        {children}
      </div>
    </section>
  )
}
