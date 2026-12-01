'use client'

import { useActionState } from 'react'
import type { SaveNotice } from '../server/documents.ts'
import { saveVersion } from './actions.ts'

const notices: Record<SaveNotice, string> = {
  invalid: 'A version is plain text of 1 to 4,000 characters.',
  refused: 'The person you act as can no longer edit this document.',
  'keymaker-unavailable': 'Keymaker is not answering right now. Try again in a moment.',
}

export function VersionForm({ document, body }: { document: string; body: string }) {
  const [notice, submit, pending] = useActionState(saveVersion, undefined)
  return (
    <form action={submit} className="new-version">
      <input type="hidden" name="document" value={document} />
      <label htmlFor="body">New version</label>
      <textarea id="body" name="body" defaultValue={body} rows={6} required />
      <button type="submit" disabled={pending}>
        Save version
      </button>
      {notice !== undefined && <p className="notice">{notices[notice]}</p>}
    </form>
  )
}
