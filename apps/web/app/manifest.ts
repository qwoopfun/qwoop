import type { MetadataRoute } from 'next'

/** Add to Home Screen (D5): Qwoop opens full screen, in its own colours, with its own icon. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Qwoop',
    short_name: 'Qwoop',
    description: 'Trade any Algorand token, launch your own.',
    id: '/',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#000d1a',
    theme_color: '#000d1a',
    categories: ['finance'],
    icons: [
      { src: '/pwa/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/pwa/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/pwa/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }
}
