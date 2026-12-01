import { decodeZookie } from '@keymaker/zookie'
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { demoDocuments } from '../../../server/demo.ts'
import type { Version } from '../../../server/documents.ts'
import { pageLoads } from '../../../server/limits.ts'
import { nameOf } from '../../../server/names.ts'
import { personNames } from '../../../server/people.ts'
import { currentSession } from '../../../server/session.ts'
import { shownWalkOf } from '../../../server/trace.ts'
import { Bar } from '../../bar.tsx'
import { TooManyPageLoads } from '../../too-many-page-loads.tsx'
import { VersionForm } from '../../version-form.tsx'
import { Walk } from '../../walk.tsx'

export const dynamic = 'force-dynamic'

function Versions({ versions }: { versions: Version[] }) {
  return (
    <details className="versions">
      <summary>
        {versions.length} {versions.length === 1 ? 'version' : 'versions'}
      </summary>
      <ol reversed>
        {versions.map((version) => (
          <li key={version.number}>
            Version {version.number} by {personNames[version.author]}, at revision {String(decodeZookie(version.zookie).revision)}, zookie{' '}
            <code>{version.zookie}</code>
          </li>
        ))}
      </ol>
    </details>
  )
}

export default async function DocumentPage({ params }: { params: Promise<{ name: string }> }) {
  const session = await currentSession()
  if (session === undefined) redirect('/')
  if (pageLoads.take(session.key) === undefined) return <TooManyPageLoads sandbox={session.sandbox} />
  const { sandbox } = session
  const name = nameOf((await params).name)
  const opened = name === undefined ? undefined : await demoDocuments().open(sandbox, name)
  if (name === undefined || opened === undefined) notFound()
  const { view, readable } = opened
  const folder = readable?.folder ?? null

  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        <p className="crumbs">
          <Link href="/shared">Shared with me</Link>
          {folder !== null && ` / ${folder}`}
        </p>
        {readable === undefined ? (
          <>
            <h1>{name}</h1>
            <p className="no-access">No access: {personNames[sandbox.actingAs]} can't view this document.</p>
          </>
        ) : (
          <>
            <h1>{readable.title}</h1>
            {readable.canEdit && (
              <p>
                <Link href={`/documents/${name}/sharing`}>Sharing</Link>
              </p>
            )}
            <p className="body">{readable.body}</p>
          </>
        )}
        <Walk walk={shownWalkOf(view, sandbox.id)} />
        {readable !== undefined && <Versions versions={readable.versions} />}
        {readable?.canEdit === true && <VersionForm document={name} body={readable.body} />}
      </main>
    </>
  )
}
