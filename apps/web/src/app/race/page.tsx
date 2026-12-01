import { redirect } from 'next/navigation'
import { currentSandbox } from '../../server/session.ts'
import { Bar } from '../bar.tsx'
import { RacePlayer } from '../race-player.tsx'

export const dynamic = 'force-dynamic'

export default async function RacePage() {
  const sandbox = await currentSandbox()
  if (sandbox === undefined) redirect('/')

  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main className="race">
        <h1>The new enemy race</h1>
        <p>
          Alice removes Bob from the race document and then saves a secret in it. A moment later Bob opens it, once with the version's zookie and once without.
        </p>
        <p className="notice">
          Each play first gives Bob his view back and removes every version after the first, saves of your own included, so every play starts the same way.
        </p>
        <RacePlayer />
        <h2>What changed between the lanes</h2>
        <p>The engine is the same in both. What changes is whether the app checks with the version's zookie, which is how this goes wrong in real apps.</p>
        <p>
          An app that skips the token usually gets an older snapshot through the quantum too, but not always this one. The lane without it is pinned to the
          snapshot just before the revoke, so every play shows the same thing.
        </p>
        <p>
          This is the contract zookies give: content written after a revoke is protected, and the instant of the revoke isn't. Bob may still see what was there
          before the revoke for up to one quantum.
        </p>
      </main>
    </>
  )
}
