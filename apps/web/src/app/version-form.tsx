'use client'

import { useActionState } from 'react'
import type { SaveNotice } from '../server/documents.ts'
import { saveVersion } from './actions.ts'
import { documentNotices } from './notices.ts'

const notices: Record<SaveNotice, string> = { ...documentNotices, invalid: 'A version is plain text of 1 to 4,000 characters.' }

export function VersionForm({ document, body }: { document: string; body: string }) {
  const [refusal, submit, pending] = useActionState(saveVersion, undefined)
  return (
    <form action={submit} className="new-version">
      <input type="hidden" name="document" value={document} />
      <label htmlFor="body">New version</label>
      <textarea id="body" name="body" defaultValue={refusal?.body ?? body} rows={6} required />
      <button type="submit" disabled={pending}>
        Save version
      </button>
      {refusal !== undefined && <p className="notice">{notices[refusal.notice]}</p>}
    </form>
  )
}
