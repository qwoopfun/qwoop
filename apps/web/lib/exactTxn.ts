import algosdk from 'algosdk'

/**
 * Decodes an unsigned transaction and refuses (returns null for) one whose bytes are not exactly
 * what algosdk would write for it. algosdk reads msgpack loosely: it skips keys it does not know and,
 * when a key appears twice, keeps the last one. A wallet that reads the same bytes another way (the
 * first of two "rcv" keys, say) would sign something other than what the guard checked. A lone
 * transaction has no group id to tie the two readings together, so the bytes must be canonical: the
 * API builds every transaction with algosdk, so its bytes always are.
 */
export function decodeExact(blob: Uint8Array): algosdk.Transaction | null {
  let t: algosdk.Transaction
  try {
    t = algosdk.decodeUnsignedTransaction(blob)
  } catch {
    return null
  }
  const again = algosdk.encodeUnsignedTransaction(t)
  if (again.length !== blob.length) return null
  for (let i = 0; i < again.length; i++) if (again[i] !== blob[i]) return null
  return t
}
