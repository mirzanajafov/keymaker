'use client'

import { useActionState } from 'react'

export function SandboxForm({ action, label, className }: { action: () => Promise<boolean>; label: string; className?: string }) {
  const [busy, submit, pending] = useActionState(action, false)
  return (
    <form action={submit}>
      <button type="submit" className={className} disabled={pending}>
        {label}
      </button>
      {busy && <p className="notice">The demo is busy right now. Try again in a moment.</p>}
    </form>
  )
}
