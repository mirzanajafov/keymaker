import type { Sandbox } from '../server/sandboxes.ts'
import { Bar } from './bar.tsx'

export function TooManyPageLoads({ sandbox }: { sandbox: Sandbox }) {
  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        <h1>Slow down</h1>
        <p className="notice">This session has loaded 120 pages that ask keymaker in the last minute. Wait a moment and reload.</p>
      </main>
    </>
  )
}
