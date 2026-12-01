import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { Fragment } from 'react'
import { demoSharing } from '../../../../server/demo.ts'
import { pageLoads } from '../../../../server/limits.ts'
import { nameOf, shown } from '../../../../server/names.ts'
import { isPerson, personNames } from '../../../../server/people.ts'
import type { PersonsAccess } from '../../../../server/reasons.ts'
import { currentSession } from '../../../../server/session.ts'
import { type DocumentSharing, sharedRelations } from '../../../../server/sharing.ts'
import { ActionForm } from '../../../action-form.tsx'
import { changeSharing, moveDocument } from '../../../actions.ts'
import { Bar } from '../../../bar.tsx'
import { documentNotices, type SharingNotice, writeNotices } from '../../../notices.ts'
import { SubjectOptions } from '../../../subject-options.tsx'
import { TooManyPageLoads } from '../../../too-many-page-loads.tsx'

export const dynamic = 'force-dynamic'

const notices: Record<SharingNotice, string> = {
  ...documentNotices,
  ...writeNotices,
  invalid: 'Pick a relation and a person or group of this sandbox, or one of its folders.',
  'folder-refused': "The person you act as can't edit that folder, so can't move the document into it.",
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

function TupleText({ text }: { text: string }) {
  return (
    <code>
      {text.split(/(?<=[:#@])/).map((part, place) => (
        <Fragment key={place}>
          {place > 0 && <wbr />}
          {part}
        </Fragment>
      ))}
    </code>
  )
}

function Panel({ document, sharing }: { document: string; sharing: DocumentSharing }) {
  return (
    <>
      <h1>Sharing {sharing.title}</h1>
      <section>
        <h2>Who can view, and why</h2>
        <p className="notice">From one Expand of the document's view permission, at the same snapshot as its tuples below.</p>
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
              <TupleText text={text} />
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
          <select key={sharing.folder ?? ''} name="folder" aria-label="Folder" defaultValue={sharing.folder ?? ''}>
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
  const session = await currentSession()
  if (session === undefined) redirect('/')
  if (pageLoads.take(session.key) === undefined) return <TooManyPageLoads sandbox={session.sandbox} />
  const { sandbox } = session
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
            <p className="no-access">{personNames[sandbox.actingAs]} can't edit this document, so can't see or change its sharing.</p>
            <p className="notice">Group membership changes who has access too, and anyone in this sandbox can edit a group.</p>
          </>
        ) : (
          <Panel document={name} sharing={sharing} />
        )}
      </main>
    </>
  )
}
