import { API } from './api'

export { cidOfUrl } from '@qwoop/market'

/** The demo tokens' art, in /public/demo. */
export const demoImage = (ticker: string) => `/demo/${ticker.toLowerCase()}.webp`

/**
 * The token image through the API's thumbnail cache (256 x 256 WebP), never straight from a gateway.
 * Given the size it is shown at (CSS px), a smaller copy that still covers a 2x screen.
 */
export const imageSrc = (cid: string | null | undefined, shownAt?: number | '100%'): string | null => (cid && API ? sized(`${API}/v1/img/${cid}`, shownAt) : null)

/** ?s=64 or ?s=128 on an API image (/v1/img, /v1/market/logo) shown at up to 32 or 64 px; anything else as it is. */
export function sized(url: string, shownAt?: number | '100%'): string {
  if (typeof shownAt !== 'number' || !/\/v1\/(img|market\/logo)\//.test(url) || url.includes('?')) return url
  return shownAt <= 32 ? `${url}?s=64` : shownAt <= 64 ? `${url}?s=128` : url
}

export interface ImageUploads {
  uploads: boolean
  maxBytes: number
  kinds: string[]
}

export async function imageUploads(): Promise<ImageUploads> {
  if (!API) return { uploads: false, maxBytes: 0, kinds: [] }
  const r = await fetch(`${API}/v1/images`)
  if (!r.ok) return { uploads: false, maxBytes: 0, kinds: [] }
  return (await r.json()) as ImageUploads
}

/** Pins the file on IPFS through the API (needs a wallet session). Returns ipfs://<cid>. */
export async function uploadImage(file: File): Promise<string> {
  const r = await fetch(`${API}/v1/me/image`, { method: 'POST', body: file, headers: { 'content-type': file.type }, credentials: 'include' })
  const body = (await r.json().catch(() => ({}))) as { url?: string; error?: string; message?: string }
  if (!r.ok || !body.url) throw new Error(body.message ?? (r.status === 401 ? 'Sign in with your wallet first.' : 'The image could not be uploaded. Try again.'))
  return body.url
}
