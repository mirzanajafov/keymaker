import Link from 'next/link'
import type { Sandbox } from '../server/sandboxes.ts'
import { Bar } from './bar.tsx'

export function PageNotFound({ sandbox }: { sandbox: Sandbox | undefined }) {
  return (
    <>
      {sandbox !== undefined && <Bar sandbox={sandbox} now={new Date()} />}
      <main>
        <h1>Not found</h1>
        <p className="notice">There is no page at this address.</p>
        <p>{sandbox === undefined ? <Link href="/">Back to the front page</Link> : <Link href="/shared">Back to Shared with me</Link>}</p>
      </main>
    </>
  )
}
