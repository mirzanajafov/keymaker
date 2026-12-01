import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { demoDocuments } from '../../../server/demo.ts'
import { documentNameOf, type Version } from '../../../server/documents.ts'
import { revisionOf } from '../../../server/keymaker.ts'
import { personNames } from '../../../server/seed.ts'
import { currentSandbox } from '../../../server/session.ts'
import { Bar } from '../../bar.tsx'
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
            Version {version.number} by {personNames[version.author]}, at revision {String(revisionOf(version.zookie))}, zookie{' '}
            <code>{version.zookie}</code>
          </li>
        ))}
      </ol>
    </details>
  )
}

export default async function DocumentPage({ params }: { params: Promise<{ name: string }> }) {
  const sandbox = await currentSandbox()
  if (sandbox === undefined) redirect('/')
  const name = documentNameOf((await params).name)
  const opened = name === undefined ? undefined : await demoDocuments().open(sandbox, name)
  if (name === undefined || opened === undefined) notFound()
  const { view, readable } = opened

  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        <p className="crumbs">
          <Link href="/shared">Shared with me</Link>
          {readable !== undefined && readable.folder !== null && ` / ${readable.folder}`}
        </p>
        {readable === undefined ? (
          <>
            <h1>{name}</h1>
            <p className="no-access">No access: {personNames[sandbox.actingAs]} can't view this document.</p>
          </>
        ) : (
          <>
            <h1>{readable.title}</h1>
            <p className="body">{readable.body}</p>
          </>
        )}
        <Walk answer={view} sandbox={sandbox.id} />
        {readable !== undefined && <Versions versions={readable.versions} />}
        {readable?.canEdit === true && <VersionForm document={name} body={readable.body} />}
      </main>
    </>
  )
}
