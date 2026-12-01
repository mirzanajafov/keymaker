import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { demoDocuments } from '../../../server/demo.ts'
import { documentNameOf } from '../../../server/documents.ts'
import { revisionOf } from '../../../server/keymaker.ts'
import { personNames } from '../../../server/seed.ts'
import { currentSandbox } from '../../../server/session.ts'
import { Bar } from '../../bar.tsx'
import { VersionForm } from '../../version-form.tsx'
import { Walk } from '../../walk.tsx'

export const dynamic = 'force-dynamic'

export default async function DocumentPage({ params }: { params: Promise<{ name: string }> }) {
  const sandbox = await currentSandbox()
  if (sandbox === undefined) redirect('/')
  const name = documentNameOf((await params).name)
  const opened = name === undefined ? undefined : await demoDocuments().open(sandbox, name)
  if (name === undefined || opened === undefined) notFound()
  const [newest] = opened.versions

  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        <p className="crumbs">
          <Link href="/shared">Shared with me</Link>
          {opened.folder !== null && ` / ${opened.folder}`}
        </p>
        <h1>{opened.title}</h1>
        {newest === undefined ? (
          <p className="no-access">No access: {personNames[sandbox.actingAs]} can't view this document.</p>
        ) : (
          <p className="body">{newest.body}</p>
        )}
        <Walk answer={opened.view} sandbox={sandbox.id} />
        {opened.versions.length > 0 && (
          <details className="versions">
            <summary>
              {opened.versions.length} {opened.versions.length === 1 ? 'version' : 'versions'}
            </summary>
            <ol reversed>
              {opened.versions.map((version) => (
                <li key={version.number}>
                  Version {version.number} by {personNames[version.author]}, at revision {String(revisionOf(version.zookie))}, zookie{' '}
                  <code>{version.zookie}</code>
                </li>
              ))}
            </ol>
          </details>
        )}
        {opened.canEdit && newest !== undefined && <VersionForm document={name} body={newest.body} />}
      </main>
    </>
  )
}
