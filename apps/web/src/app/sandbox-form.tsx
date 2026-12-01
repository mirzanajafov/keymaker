'use client'

import { useActionState } from 'react'
import type { Notice } from '../server/desk.ts'
import { keymakerUnavailable } from './notices.ts'

const notices: Record<Notice, string> = {
  busy: 'The demo is busy right now. Try again in a moment.',
  'too-many-opens': 'This address has opened as many sandboxes as an hour allows. Try again later.',
  'keymaker-unavailable': keymakerUnavailable,
}

export function SandboxForm({ action, label, className }: { action: () => Promise<Notice>; label: string; className?: string }) {
  const [notice, submit, pending] = useActionState<Notice | undefined>(action, undefined)
  return (
    <form action={submit}>
      <button type="submit" className={className} disabled={pending}>
        {label}
      </button>
      {notice !== undefined && <p className="notice">{notices[notice]}</p>}
    </form>
  )
}
