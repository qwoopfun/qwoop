'use client'

import { useEffect } from 'react'
import { captureRef } from '@/lib/referral'

/** Keeps a referral code as if the visitor had opened qwoop.fun/?ref=<code> (the first link still wins). */
export function RefCapture({ code }: { code: string }) {
  useEffect(() => captureRef(`?ref=${code}`), [code])
  return null
}
