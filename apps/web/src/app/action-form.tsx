'use client'

import { type ReactNode, useActionState } from 'react'

export function ActionForm<Notice extends string>({
  action,
  notices,
  className,
  children,
}: {
  action: (notice: Notice | undefined, form: FormData) => Promise<Notice | undefined>
  notices: Record<Notice, string>
  className?: string
  children: ReactNode
}) {
  const [notice, submit, pending] = useActionState(action, undefined)
  return (
    <form action={submit} className={className}>
      <fieldset disabled={pending}>{children}</fieldset>
      {notice !== undefined && <p className="notice">{notices[notice]}</p>}
    </form>
  )
}
