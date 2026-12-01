import { idleLimitSeconds, lifeLimitSeconds, type Sandbox } from '../server/sandboxes.ts'
import { type Person, people } from '../server/seed.ts'
import { actAs, resetSandbox } from './actions.ts'

const names: Record<Person, string> = { alice: 'Alice', bob: 'Bob', charlie: 'Charlie', dana: 'Dana' }

function hoursAndMinutes(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000))
  return `${String(Math.floor(minutes / 60))} h ${String(minutes % 60)} min`
}

export function Bar({ sandbox, now }: { sandbox: Sandbox; now: Date }) {
  const lifeLeft = sandbox.createdAt.getTime() + lifeLimitSeconds * 1000 - now.getTime()
  return (
    <header className="bar">
      <form action={actAs} className="acting">
        <span>Acting as</span>
        {people.map((person) => (
          <button key={person} type="submit" name="person" value={person} aria-pressed={person === sandbox.actingAs}>
            {names[person]}
          </button>
        ))}
      </form>
      <p className="lasts">
        This sandbox ends after {String(idleLimitSeconds / 3600)} hours without a request, and in {hoursAndMinutes(lifeLeft)} at the latest.
      </p>
      <form action={resetSandbox}>
        <button type="submit" className="quiet">
          Reset sandbox
        </button>
      </form>
    </header>
  )
}
