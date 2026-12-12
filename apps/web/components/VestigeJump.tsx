'use client'

import { useRouter } from 'next/navigation'
import { useId, useState } from 'react'
import { assetIdFrom } from '@/lib/vestige'

export function VestigeJump() {
  const router = useRouter()
  const inputId = useId()
  const [value, setValue] = useState('')
  const [bad, setBad] = useState(false)

  function go(e: React.FormEvent) {
    e.preventDefault()
    const id = assetIdFrom(value)
    if (!id) {
      setBad(true)
      return
    }
    router.push(`/m/${id}`)
  }

  return (
    <form className="vj" onSubmit={go}>
      <label htmlFor={inputId}>Paste a Vestige link or an asset ID</label>
      <div className="vj-row">
        <div className="mk-search vj-field">
          <input
            id={inputId}
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              setBad(false)
            }}
            placeholder="vestige.fi/asset/31566704"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={bad}
            aria-describedby={bad ? `${inputId}-err` : undefined}
          />
        </div>
        <button type="submit" className="btn btn-brand">
          Open chart
        </button>
      </div>
      {bad && (
        <p id={`${inputId}-err`} className="vj-err">
          That is not a Vestige asset link or an asset ID. An asset ID is a number, like 31566704.
        </p>
      )}
    </form>
  )
}
