import Link from 'next/link'
import { idleLimitSeconds, lifeLimitSeconds, type Sandbox } from '../server/sandboxes.ts'
import { people, personNames } from '../server/people.ts'
import { actAs, resetSandbox } from './actions.ts'
import { SandboxForm } from './sandbox-form.tsx'

function hoursAndMinutes(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000))
  return `${String(Math.floor(minutes / 60))}\u00a0h ${String(minutes % 60)}\u00a0min`
}

export function Bar({ sandbox, now }: { sandbox: Sandbox; now: Date }) {
  const lifeLeft = sandbox.createdAt.getTime() + lifeLimitSeconds * 1000 - now.getTime()
  return (
    <header className="bar">
      <nav className="places">
        <Link href="/">Your company</Link>
        <Link href="/shared">Shared with me</Link>
        <Link href="/groups">Groups</Link>
        <Link href="/race">Race</Link>
      </nav>
      <form action={actAs} className="acting">
        <span>Acting as</span>
        {people.map((person) => (
          <button key={person} type="submit" name="person" value={person} aria-pressed={person === sandbox.actingAs}>
            {personNames[person]}
          </button>
        ))}
      </form>
      <p className="lasts">
        This sandbox ends after {String(idleLimitSeconds / 3600)} hours without a request, and in {hoursAndMinutes(lifeLeft)} at the latest.
      </p>
      <SandboxForm action={resetSandbox} label="Reset sandbox" className="reset" buttonClassName="quiet" />
    </header>
  )
}
