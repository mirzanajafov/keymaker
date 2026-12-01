import Link from 'next/link'
import { redirect } from 'next/navigation'
import { demoDocuments } from '../../server/demo.ts'
import { personNames } from '../../server/seed.ts'
import { currentSandbox } from '../../server/session.ts'
import { Bar } from '../bar.tsx'

export const dynamic = 'force-dynamic'

export default async function SharedPage() {
  const sandbox = await currentSandbox()
  if (sandbox === undefined) redirect('/')
  const shared = await demoDocuments().sharedWith(sandbox)
  const folders = Map.groupBy(shared, (document) => document.folder)

  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        <h1>Shared with me</h1>
        <p className="notice">
          What {personNames[sandbox.actingAs]} can view, from one LookupResources call, and where a check says {personNames[sandbox.actingAs]} can edit too.
        </p>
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
