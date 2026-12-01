import Link from 'next/link'
import { redirect } from 'next/navigation'
import { demoDocuments } from '../../server/demo.ts'
import { pageLoads } from '../../server/limits.ts'
import { personNames } from '../../server/people.ts'
import { currentSession } from '../../server/session.ts'
import { Bar } from '../bar.tsx'
import { TooManyPageLoads } from '../too-many-page-loads.tsx'

export const dynamic = 'force-dynamic'

export default async function SharedPage() {
  const session = await currentSession()
  if (session === undefined) redirect('/')
  if (pageLoads.take(session.key) === undefined) return <TooManyPageLoads sandbox={session.sandbox} />
  const { sandbox } = session
  const shared = await demoDocuments().sharedWith(sandbox)
  const folders = Map.groupBy(shared, (document) => document.folder)

  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        <h1>Shared with me</h1>
        <p className="notice">What {personNames[sandbox.actingAs]} can view and can edit, from two LookupResources calls at one snapshot.</p>
        {shared.length === 0 && <p>Nothing is shared with {personNames[sandbox.actingAs]}.</p>}
        {[...folders].map(([folder, documents]) => (
          <section key={folder ?? ''}>
            <h2>{folder === null ? 'In no folder' : `Folder ${folder}`}</h2>
            <ul className="documents">
              {documents.map((document) => (
                <li key={document.name}>
                  <Link href={`/documents/${document.name}`}>{document.title}</Link>
                  {document.canEdit && <span className="tag">can edit</span>}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </main>
    </>
  )
}
