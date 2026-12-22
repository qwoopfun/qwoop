'use client'

import { useEffect, useState } from 'react'
import { type VoteNote, VOTE_ASSET, firstVoteNote } from './firstVote'
import { LOCKER_ON, lockerApi } from './locker'

/** The note about the first vote for this wallet (its own locks read from the API), null when its time has come, undefined while it is not known (off, or the locks are being read). */
export function useFirstVote(address: string | null | undefined, on = true): VoteNote | null | undefined {
  const [note, setNote] = useState<VoteNote | null | undefined>(undefined)
  useEffect(() => {
    if (!on) return setNote(undefined)
    if (firstVoteNote(Date.now() / 1000) === null) return setNote(null)
    if (!address || !LOCKER_ON) return setNote(firstVoteNote(Date.now() / 1000))
    let alive = true
    setNote(undefined)
    lockerApi.asset(VOTE_ASSET).then(
      (d) => alive && setNote(firstVoteNote(Date.now() / 1000, (d.locks ?? []).filter((l) => l.owner === address && l.withdrawnAt === null).map((l) => ({ unlockAt: l.unlockAt, lockedAt: l.createdAt })))),
      // the locks could not be read: say nothing about them rather than something wrong
      () => alive && setNote(firstVoteNote(Date.now() / 1000)),
    )
    return () => {
      alive = false
    }
  }, [address, on])
  return note
}
