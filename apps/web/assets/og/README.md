# Share card fonts

The share cards (`lib/og.tsx`) are set in Geist, the site's own family. `geist-400.ttf`, `geist-600.ttf` and `geist-mono-500.ttf` are static instances of the site's variable files (`app/fonts/Geist-Variable.woff2` and `app/fonts/GeistMono-Variable.woff2`, Geist 1.900), cut at weights 400, 600 and 500 with fontTools (`varLib.instancer`). The share card renderer (next/og) reads neither WOFF2 nor variable fonts, hence the TTF files.

Geist and Geist Mono (Vercel, with basement.studio) are licensed under the SIL Open Font License 1.1: `app/fonts/LICENSE.txt`, https://openfontlicense.org

`nunito-700.ttf` and `nunito-900.ttf` are the fonts of the cards before 19 Dec (Nunito, SIL OFL 1.1); no code reads them any more.
