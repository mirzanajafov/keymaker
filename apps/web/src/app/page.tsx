import { demoSandboxes } from '../server/demo.ts'
import { idleLimitSeconds, lifeLimitSeconds } from '../server/sandboxes.ts'
import { sessionToken } from '../server/session.ts'
import { openSandbox } from './actions.ts'
import { Bar } from './bar.tsx'

export const dynamic = 'force-dynamic'

const busyNotice = <p className="notice">The demo is busy right now. Try again in a moment.</p>

export default async function FrontPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const busy = (await searchParams).busy !== undefined
  const token = await sessionToken()
  const sandbox = token === undefined ? undefined : await demoSandboxes().ofSession(token)

  if (sandbox === undefined) {
    return (
      <main>
        <h1>Keymaker</h1>
        <p>
          Keymaker answers one question for many people and deeply nested groups: can this person see this document? It stores sharing as relationship tuples,
          walks them on every check, and never lets someone who lost access read what was written after the revoke.
        </p>
        <p>
          In a sandbox of your own you share and revoke documents in a small company, see the walk behind every answer, and replay the race that an app loses
          when it skips the consistency token.
        </p>
        {busy && busyNotice}
        {token !== undefined && (
          <p className="notice">
            Your last sandbox has ended. It went quiet for {String(idleLimitSeconds / 3600)} hours, reached {String(lifeLimitSeconds / 3600)} hours, or made
            room for another visitor.
          </p>
        )}
        <form action={openSandbox}>
          <button type="submit">Open a sandbox</button>
        </form>
      </main>
    )
  }

  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        {busy && busyNotice}
        <h1>Your company</h1>
        <p>
          Four people work here. Alice owns the plans folder, and plans-2027 sits inside it. Bob is in eng-backend, a group inside eng, and Charlie is in eng.
          Dana is a contractor, banned from the budget.
        </p>
      </main>
    </>
  )
}
