import { idleLimitSeconds, lifeLimitSeconds } from '../server/sandboxes.ts'
import { currentSandbox, sessionToken } from '../server/session.ts'
import { openSandbox } from './actions.ts'
import { Bar } from './bar.tsx'
import { SandboxForm } from './sandbox-form.tsx'

export const dynamic = 'force-dynamic'

export default async function FrontPage() {
  const sandbox = await currentSandbox()

  if (sandbox === undefined) {
    const ended = (await sessionToken()) !== undefined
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
        <p>
          The code, the proof and the benchmarks are on <a href="https://github.com/mirzanajafov/keymaker">GitHub</a>.
        </p>
        {ended && (
          <p className="notice">
            Your last sandbox has ended. It went quiet for {String(idleLimitSeconds / 3600)} hours, reached {String(lifeLimitSeconds / 3600)} hours, or made
            room for another visitor.
          </p>
        )}
        <SandboxForm action={openSandbox} label="Open a sandbox" />
      </main>
    )
  }

  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        <h1>Your company</h1>
        <p>
          Four people work here. Alice owns the plans folder, and plans-2027 sits inside it. Bob is in eng-backend, a group inside eng, and Charlie is in eng.
          Dana is a contractor, banned from the budget.
        </p>
      </main>
    </>
  )
}
