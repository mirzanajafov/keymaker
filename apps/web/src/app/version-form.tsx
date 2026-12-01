'use client'

import { useActionState } from 'react'
import type { SaveNotice } from '../server/documents.ts'
import { saveVersion } from './actions.ts'

const notices: Record<SaveNotice, string> = {
  invalid: 'A version is plain text of 1 to 4,000 characters.',
  unknown: 'This document is no longer in your sandbox, perhaps after a reset in another tab.',
  refused: 'The person you act as can no longer edit this document.',
  busy: 'Another save of this document is still running. Try again in a moment.',
  'keymaker-unavailable': 'Keymaker is not answering right now. Try again in a moment.',
}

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
