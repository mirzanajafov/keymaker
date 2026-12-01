'use client'

import { useActionState } from 'react'
import { createGroup } from './actions.ts'
import type { GroupNotice } from './notices.ts'

export function CreateGroupForm({ notices }: { notices: Record<GroupNotice, string> }) {
  const [refusal, submit, pending] = useActionState(createGroup, undefined)
  return (
    <form action={submit} className="change">
      <fieldset disabled={pending}>
        <input name="name" aria-label="Name" placeholder="designers" defaultValue={refusal?.name} required maxLength={40} pattern="[a-z0-9\-]{1,40}" />
        <button type="submit">Create group</button>
      </fieldset>
      {refusal !== undefined && <p className="notice">{notices[refusal.notice]}</p>}
    </form>
  )
}
