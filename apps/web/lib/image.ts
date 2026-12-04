import { API } from './api'

export { cidOfUrl } from '@qwoop/market'

/** The demo tokens' art, in /public/demo. */
export const demoImage = (ticker: string) => `/demo/${ticker.toLowerCase()}.webp`

/** The token image through the API's thumbnail cache (256 x 256 WebP), never straight from a gateway. */
export const imageSrc = (cid: string | null | undefined): string | null => (cid && API ? `${API}/v1/img/${cid}` : null)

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
