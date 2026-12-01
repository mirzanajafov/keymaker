'use client'

import { useActionState } from 'react'
import type { Lane, Played } from '../server/race.ts'
import { playRace } from './actions.ts'
import { keymakerUnavailable, type RaceNotice, type RaceState, versionsFull } from './notices.ts'
import { Walk } from './walk.tsx'

const notices: Record<RaceNotice, string> = {
  unknown: 'This sandbox has no race document, since it is older than the race. Reset it to get one.',
  refused: 'Alice can no longer edit the race document, so the secret was not saved.',
  busy: 'Another play, or a change to the race document from another tab, is still running. Try again in a moment.',
  'versions-full': versionsFull,
  'too-many-plays': 'This session has played the race 10 times in the last minute. Wait a moment and play again.',
  'keymaker-unavailable': keymakerUnavailable,
}

function Answer({ lane, revoked }: { lane: Lane; revoked: string }) {
  if (lane === 'revision-expired') return <p className="notice">Keymaker no longer keeps the snapshot from before the revoke, so this lane has no answer.</p>
  return (
    <>
      <p className="verdict">
        Answered at revision {lane.revision}, {BigInt(lane.revision) < BigInt(revoked) ? 'before' : 'after'} the revoke at {revoked}.
      </p>
      {lane.allowed ? <p className="body">{lane.body}</p> : <p className="no-access">No access: Bob can't view the race document.</p>}
      <Walk walk={lane.walk} />
    </>
  )
}

function Lanes({ played }: { played: Played }) {
  return (
    <>
      <ol className="race-steps">
        <li>Alice removed Bob from the race document at revision {played.revoked}.</li>
        <li>Alice saved the secret. Her fully consistent edit check answered at revision {played.saved}, and its zookie became the version's.</li>
        <li>Bob opened the document twice, once with the version's zookie and once without it.</li>
      </ol>
      <div className="lanes">
        <section className="lane">
          <h2>Protection on</h2>
          <p className="notice">Checked at least as fresh as the version's zookie, revision {played.saved}.</p>
          <Answer lane={played.withZookie} revoked={played.revoked} />
        </section>
        <section className="lane">
          <h2>Protection off</h2>
          <p className="notice">Checked at exactly revision {played.before}, from before the revoke: what a cache 2 s behind would answer.</p>
          <Answer lane={played.withoutZookie} revoked={played.revoked} />
        </section>
      </div>
    </>
  )
}

export function RacePlayer() {
  const [state, play, pending] = useActionState<RaceState | undefined>(playRace, undefined)
  return (
    <>
      <form action={play}>
        <button type="submit" disabled={pending}>
          {state === undefined ? 'Play the race' : 'Play it again'}
        </button>
      </form>
      {state !== undefined && ('notice' in state ? <p className="notice">{notices[state.notice]}</p> : <Lanes played={state.played} />)}
    </>
  )
}
