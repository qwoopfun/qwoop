import type { CSSProperties, ReactNode } from 'react'

/**
 * The line drawings of the More pages (21 Dec): the empty states' wireframe style at hero size. 1px hairlines,
 * one accent in the link blue (the flame in the burn colour), drawn once on load and then one small motion,
 * all in CSS (app/more-v3.css). Decoration only: hidden from screen readers.
 */
export type ArtName = 'leaderboard' | 'burn' | 'vote' | 'referral' | 'compete' | 'docs' | 'me' | 'start' | 'real'

// every shape gets pathLength 1, so one dash rule draws a circle, a box or a path the same way
// the draw's delay as a variable, not an inline animation-delay: that would override every animation
// of the element, the pulse's own 1.4 s included (.la .d.pulse)
const at = (i: number): CSSProperties => ({ '--la-delay': `${i * 70}ms` }) as CSSProperties

function Shapes({ name }: { name: ArtName }): ReactNode {
  switch (name) {
    case 'leaderboard':
      return (
        <>
          <path className="d" pathLength={1} style={at(0)} d="M10.5 120.5h180" />
          <rect className="d" pathLength={1} style={at(1)} x="25.5" y="82.5" width="50" height="38" />
          <rect className="d a" pathLength={1} style={at(2)} x="75.5" y="62.5" width="50" height="58" />
          <rect className="d" pathLength={1} style={at(3)} x="125.5" y="94.5" width="50" height="26" />
          <path className="d" pathLength={1} style={at(4)} d="M44.5 98.5h12M44.5 105.5h12M144.5 105.5h12M144.5 110.5h12M144.5 115.5h12" />
          <path className="d a" pathLength={1} style={at(5)} d="M100.5 78.5v24" />
          <g className="float">
            <path className="d a" pathLength={1} style={at(6)} d="M88.5 22.5h24v9a12 12 0 0 1-24 0zM88.5 26.5h-5a6 6 0 0 0 6 8M112.5 26.5h5a6 6 0 0 1-6 8M100.5 43.5v7M93.5 52.5h14" />
          </g>
          <circle className="dot pulse" cx="68" cy="34" r="1.5" />
          <circle className="dot pulse late" cx="134" cy="22" r="1.5" />
        </>
      )
    case 'burn':
      return (
        <>
          <rect className="d" pathLength={1} style={at(0)} x="96.5" y="38.5" width="84" height="82" rx="4" />
          <circle className="d" pathLength={1} style={at(1)} cx="138.5" cy="79.5" r="24" />
          <path className="d" pathLength={1} style={at(2)} d="M138.5 61.5v6M138.5 91.5v6M120.5 79.5h6M150.5 79.5h6M104.5 120.5v6M172.5 120.5v6" />
          <circle className="dot" cx="138.5" cy="79.5" r="3" />
          <path className="d" pathLength={1} style={at(3)} d="M18.5 86.5h68" />
          <path className="flow a" d="M18.5 86.5h68" />
          <path className="d a" pathLength={1} style={at(4)} d="M80.5 80.5l6 6-6 6" />
          <g className="flicker">
            <path className="d fire" pathLength={1} style={at(5)} d="M40.5 74.5c-11-9-6-23 4-32 0 10 12 13 9 24-1.6 5.6-7.4 8-13 8z" />
            <path className="d fire" pathLength={1} style={at(6)} d="M44.5 74.5c-4-3-3-9 1-13 1 5 5 6 3 10-.6 1.6-2.4 3-4 3z" />
          </g>
        </>
      )
    case 'vote':
      return (
        <>
          <path className="d" pathLength={1} style={at(0)} d="M50.5 70.5h100v52h-100z" />
          <path className="d" pathLength={1} style={at(1)} d="M44.5 62.5h112v8h-112z" />
          <path className="d a" pathLength={1} style={at(2)} d="M78.5 66.5h44" />
          <path className="d" pathLength={1} style={at(3)} d="M64.5 86.5h22M64.5 96.5h34" />
          <path className="d a" pathLength={1} style={at(4)} d="M64.5 106.5h56" />
          <g className="drop">
            <rect className="d" pathLength={1} style={at(5)} x="82.5" y="14.5" width="36" height="42" rx="2" />
            <path className="d a" pathLength={1} style={at(6)} d="M90.5 35.5l6 6 13-14" />
          </g>
        </>
      )
    case 'real':
      return (
        <>
          <path className="d" pathLength={1} style={at(0)} d="M20.5 118.5h160" />
          <path className="d" pathLength={1} style={at(1)} d="M34.5 114.5l8-22h44l8 22z" />
          <path className="d a" pathLength={1} style={at(2)} d="M60.5 88.5l8-22h44l8 22z" />
          <path className="d" pathLength={1} style={at(3)} d="M102.5 114.5l8-22h44l8 22z" />
          <g className="float">
            <circle className="d" pathLength={1} style={at(4)} cx="148.5" cy="44.5" r="20" />
            <circle className="d a" pathLength={1} style={at(5)} cx="148.5" cy="44.5" r="13" />
            <circle className="dot" cx="148.5" cy="44.5" r="3" />
          </g>
          <path className="flow a" d="M128.5 44.5h-44M84.5 44.5v18" />
        </>
      )
    case 'referral':
      return (
        <>
          <path className="d" pathLength={1} style={at(0)} d="M100.5 31.5l-45 33M100.5 31.5l45 33M55.5 76.5l-25 34M55.5 76.5l25 34M145.5 76.5l-25 34M145.5 76.5l25 34" />
          <path className="flow a" d="M30.5 110.5l25-34M80.5 110.5l-25-34M120.5 110.5l25-34M170.5 110.5l-25-34M55.5 64.5l45-33M145.5 64.5l-45-33" />
          <circle className="d" pathLength={1} style={at(1)} cx="55.5" cy="70.5" r="6" />
          <circle className="d" pathLength={1} style={at(2)} cx="145.5" cy="70.5" r="6" />
          <circle className="d" pathLength={1} style={at(3)} cx="30.5" cy="115.5" r="4" />
          <circle className="d" pathLength={1} style={at(4)} cx="80.5" cy="115.5" r="4" />
          <circle className="d" pathLength={1} style={at(5)} cx="120.5" cy="115.5" r="4" />
          <circle className="d" pathLength={1} style={at(6)} cx="170.5" cy="115.5" r="4" />
          <circle className="d a" pathLength={1} style={at(7)} cx="100.5" cy="23.5" r="8" />
          <circle className="dot pulse" cx="100.5" cy="23.5" r="3" />
        </>
      )
    case 'compete':
      return (
        <>
          <path className="d" pathLength={1} style={at(0)} d="M70.5 18.5h60v22a30 30 0 0 1-60 0z" />
          <path className="d" pathLength={1} style={at(1)} d="M70.5 26.5h-12a12 12 0 0 0 13 23M130.5 26.5h12a12 12 0 0 1-13 23" />
          <path className="d" pathLength={1} style={at(2)} d="M100.5 70.5v18M82.5 88.5h36v10h-36zM72.5 108.5h56v12h-56z" />
          <path className="d a" pathLength={1} style={at(3)} d="M100.5 28.5l3.2 6.4 7 1-5.1 5 1.2 7-6.3-3.3-6.3 3.3 1.2-7-5.1-5 7-1z" />
          <path className="d a pulse" pathLength={1} style={at(4)} d="M44.5 22.5l-12-5M42.5 40.5h-14M156.5 22.5l12-5M158.5 40.5h14" />
          <path className="d" pathLength={1} style={at(5)} d="M20.5 120.5h160" />
        </>
      )
    case 'docs':
      return (
        <>
          <rect className="d" pathLength={1} style={at(0)} x="66.5" y="14.5" width="88" height="104" rx="3" />
          <rect className="d" pathLength={1} style={at(1)} x="50.5" y="26.5" width="88" height="106" rx="3" />
          <path className="d" pathLength={1} style={at(2)} d="M64.5 46.5h52M64.5 57.5h62M64.5 68.5h40M64.5 102.5h56M64.5 113.5h34" />
          <path className="d a" pathLength={1} style={at(3)} d="M72.5 80.5l-6 5 6 5M94.5 80.5l6 5-6 5M87.5 78.5l-6 14" />
          <rect className="caret" x="102" y="107" width="2" height="11" />
        </>
      )
    case 'start':
      // a phone (the wallet), a coin (the first ALGO), the swap arrows: the guide's three moves, left to right
      return (
        <>
          <rect className="d" pathLength={1} style={at(0)} x="18.5" y="38.5" width="42" height="74" rx="7" />
          <path className="d" pathLength={1} style={at(1)} d="M33.5 46.5h12M35.5 104.5h8" />
          <path className="d" pathLength={1} style={at(2)} d="M66.5 75.5h20" />
          <circle className="d" pathLength={1} style={at(3)} cx="106.5" cy="75.5" r="17" />
          <circle className="d" pathLength={1} style={at(4)} cx="106.5" cy="75.5" r="10" />
          <path className="d" pathLength={1} style={at(5)} d="M127.5 75.5h16" />
          <path className="d a" pathLength={1} style={at(6)} d="M150.5 64.5h32l-7-7M182.5 86.5h-32l7 7" />
          <circle className="dot" cx="106.5" cy="75.5" r="2.5" />
          <circle className="dot pulse" cx="39.5" cy="75.5" r="1.5" />
          <circle className="dot pulse late" cx="166.5" cy="34" r="1.5" />
        </>
      )
    case 'me':
      return (
        <>
          <rect className="d" pathLength={1} style={at(0)} x="34.5" y="52.5" width="116" height="70" rx="6" />
          <path className="d" pathLength={1} style={at(1)} d="M34.5 64.5l84-28v16" />
          <rect className="d a" pathLength={1} style={at(2)} x="118.5" y="76.5" width="40" height="24" rx="4" />
          <circle className="dot" cx="130.5" cy="88.5" r="3" />
          <ellipse className="d" pathLength={1} style={at(3)} cx="164.5" cy="44.5" rx="15" ry="5" />
          <path className="d" pathLength={1} style={at(4)} d="M149.5 44.5v6c0 2.8 6.7 5 15 5s15-2.2 15-5v-6" />
          <g className="float">
            <ellipse className="d a" pathLength={1} style={at(5)} cx="164.5" cy="28.5" rx="15" ry="5" />
          </g>
        </>
      )
  }
}

export function LineArt({ name }: { name: ArtName }) {
  return (
    <svg className={`la la-${name}`} viewBox="0 0 200 140" width="200" height="140" aria-hidden focusable="false">
      <Shapes name={name} />
    </svg>
  )
}
