import { decodeEmptySignature } from '@txnlab/use-wallet'

/**
 * Whether an account signs with a Falcon-1024 signature (pqsig): natively, or inside a
 * logicsig that carries a pqsig. Only these accounts get the API's Falcon fee surcharge;
 * a plain logicsig account that asks for it is refused ('not_falcon').
 */
export function isFalconSignature(emptySignature: string | undefined): boolean {
  if (emptySignature === undefined) return false
  try {
    const fields = decodeEmptySignature(emptySignature)
    return fields.pqsig !== undefined || fields.lsig?.pqsig !== undefined
  } catch {
    return false
  }
}
