import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { demoSharing } from '../../../../server/demo.ts'
import { nameOf, shown } from '../../../../server/names.ts'
import { isPerson, personNames } from '../../../../server/people.ts'
import type { PersonsAccess } from '../../../../server/reasons.ts'
import { currentSandbox } from '../../../../server/session.ts'
import { type DocumentSharing, sharedRelations, type SharingNotice } from '../../../../server/sharing.ts'
import { ActionForm } from '../../../action-form.tsx'
import { changeSharing, moveDocument } from '../../../actions.ts'
import { Bar } from '../../../bar.tsx'
import { SubjectOptions } from '../../../subject-options.tsx'

export const dynamic = 'force-dynamic'

const notices: Record<SharingNotice, string> = {
  invalid: 'Pick a relation and a person or group of this sandbox, or one of its folders.',
  unknown: 'This document is no longer in your sandbox, perhaps after a reset in another tab.',
  refused: 'The person you act as can no longer edit this document.',
  'folder-refused': "The person you act as can't edit that folder, so can't move the document into it.",
  busy: 'Another change to this document is still running. Try again in a moment.',
  'keymaker-unavailable': 'Keymaker is not answering right now. Try again in a moment.',
}

function AccessLine({ access: { person, granted, banned } }: { access: PersonsAccess }) {
  const named = isPerson(person) ? personNames[person] : person
  return (
    <li>
      {named} {granted.length > 0 && banned.length === 0 ? 'can view' : "can't view"}
      <ul className="reasons">
        {granted.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
        {banned.map((reason) => (
          <li key={reason} className="banned">
            {reason}
          </li>
        ))}
      </ul>
    </li>
  )
}

function Panel({ document, sharing }: { document: string; sharing: DocumentSharing }) {
  return (
    <>
      <h1>Sharing {sharing.title}</h1>
      <section>
        <h2>Who can view, and why</h2>
        <p className="notice">From one Expand of the document's view permission, at least as fresh as this sandbox's newest write.</p>
        <ul className="people">
          {sharing.access.people.map((access) => (
            <AccessLine key={access.person} access={access} />
          ))}
        </ul>
        {sharing.access.notes.map((note) => (
          <p key={note} className="notice">
            Note: {note}.
          </p>
        ))}
      </section>
      <section>
        <h2>Its tuples</h2>
        <ul className="tuples">
          {sharing.tuples.map(({ text, grant }) => (
            <li key={text}>
              <code>{text}</code>
              {grant !== undefined && (
                <ActionForm action={changeSharing} notices={notices} className="inline">
                  <input type="hidden" name="document" value={document} />
                  <input type="hidden" name="op" value="delete" />
                  <input type="hidden" name="relation" value={grant.relation} />
                  <input type="hidden" name="subject" value={shown(grant.subject)} />
                  <button type="submit" className="quiet">
                    Remove
                  </button>
                </ActionForm>
              )}
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2>Share</h2>
        <ActionForm action={changeSharing} notices={notices} className="change">
          <input type="hidden" name="document" value={document} />
          <input type="hidden" name="op" value="touch" />
          <select name="subject" aria-label="Who">
            <SubjectOptions groups={sharing.groups} />
          </select>
          <select name="relation" aria-label="As">
            {sharedRelations.map((relation) => (
              <option key={relation} value={relation}>
                {relation}
              </option>
            ))}
          </select>
          <button type="submit">Add</button>
        </ActionForm>
      </section>
      <section>
        <h2>Folder</h2>
        <ActionForm action={moveDocument} notices={notices} className="change">
          <input type="hidden" name="document" value={document} />
          <select name="folder" aria-label="Folder" defaultValue={sharing.folder ?? ''}>
            <option value="">No folder</option>
            {sharing.folders.map((folder) => (
              <option key={folder} value={folder}>
                {folder}
              </option>
            ))}
          </select>
          <button type="submit">Move</button>
        </ActionForm>
      </section>
    </>
  )
}

export default async function SharingPage({ params }: { params: Promise<{ name: string }> }) {
  const sandbox = await currentSandbox()
  if (sandbox === undefined) redirect('/')
  const name = nameOf((await params).name)
  const sharing = name === undefined ? 'unknown' : await demoSharing().of(sandbox, name)
  if (name === undefined || sharing === 'unknown') notFound()

  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        <p className="crumbs">
          <Link href="/shared">Shared with me</Link> / <Link href={`/documents/${name}`}>{name}</Link>
        </p>
        {sharing === 'refused' ? (
          <>
            <h1>Sharing {name}</h1>
            <p className="no-access">Only an editor sees and changes who has access, and {personNames[sandbox.actingAs]} can't edit this document.</p>
          </>
        ) : (
          <Panel document={name} sharing={sharing} />
        )}
      </main>
    </>
  )
}
