'use client'

import { useActionState } from 'react'
import { keymakerUnavailable, type SandboxNotice } from './notices.ts'

const notices: Record<SandboxNotice, string> = {
  busy: 'The demo is busy right now. Try again in a moment.',
  'too-many-opens': 'This address has opened as many sandboxes as an hour allows. Try again later.',
  'keymaker-unavailable': keymakerUnavailable,
}

export function SandboxForm({
  action,
  label,
  className,
  buttonClassName,
}: {
  action: () => Promise<SandboxNotice>
  label: string
  className?: string
  buttonClassName?: string
}) {
  const [notice, submit, pending] = useActionState<SandboxNotice | undefined>(action, undefined)
  return (
    <form action={submit} className={className}>
      <button type="submit" className={buttonClassName} disabled={pending}>
        {label}
      </button>
      {notice !== undefined && <p className="notice">{notices[notice]}</p>}
    </form>
  )
}
