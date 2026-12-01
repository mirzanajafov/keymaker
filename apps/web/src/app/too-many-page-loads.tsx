import type { Sandbox } from '../server/sandboxes.ts'
import { Bar } from './bar.tsx'
import { tooManyPageLoads } from './notices.ts'

export function TooManyPageLoads({ sandbox }: { sandbox: Sandbox }) {
  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        <h1>Slow down</h1>
        <p className="notice">{tooManyPageLoads}</p>
      </main>
    </>
  )
}
