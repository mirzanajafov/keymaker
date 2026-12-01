import { serviceToken } from '@keymaker/service/test-support/apps'
import { describe, expect, it } from 'vitest'
import { type CheckAnswer, Keymaker, RevisionExpired } from '../src/server/keymaker.ts'
import { type Lane, type Played, Race, raceSecret } from '../src/server/race.ts'
import { acting, aDemo, aSandbox, type Demo, HoldingItsFirstWrite, idleFor, sweepOverTwoMinutes, tuplesOf, untilOneWaitsOnALockOr } from './support/demo.ts'

class ForgettingOldSnapshots extends Keymaker {
  override check(...asked: Parameters<Keymaker['check']>): Promise<CheckAnswer> {
    const [, consistency] = asked
    if (consistency.mode === 'at_exact_snapshot') return Promise.reject(new RevisionExpired('keymaker answered /v1/check with 410: revision_expired'))
    return super.check(...asked)
  }
}

function playedOf(outcome: Played | string): Played {
  if (typeof outcome === 'string') throw new Error(`the race should have played, not answered ${outcome}`)
  return outcome
}

function answered(lane: Lane): Exclude<Lane, 'revision-expired'> {
  if (lane === 'revision-expired') throw new Error('the lane should have been answered')
  return lane
}

async function folderLabelOf(demo: Demo, sandbox: string): Promise<string | null | undefined> {
  const { rows } = await demo.pool.query<{ folder: string | null }>("SELECT folder FROM demo.documents WHERE sandbox_id = $1 AND name = 'race'", [sandbox])
  return rows[0]?.folder
}

async function raceOf(demo: Demo, sandbox: string): Promise<{ tuples: string[]; versions: number[] }> {
  const { tuples } = await demo.keymaker.tuplesOn({ objectType: 'document', objectId: `${sandbox}/race` })
  const { rows } = await demo.pool.query<{ number: number }>("SELECT number FROM demo.versions WHERE sandbox_id = $1 AND document = 'race' ORDER BY number", [
    sandbox,
  ])
  return { tuples, versions: rows.map(({ number }) => number) }
}

describe('the new enemy race', () => {
  it.each([{ quantumMs: 3_600_000 }, { quantumMs: 1 }])(
    "keeps the secret from Bob with the version's zookie and shows it without, on a real keymaker with a quantum of $quantumMs ms",
    async ({ quantumMs }) => {
      const demo = await aDemo({ service: { quantumMs } })
      const { sandbox } = await aSandbox(demo)

      const played = playedOf(await demo.race.play(sandbox))

      const withZookie = answered(played.withZookie)
      const withoutZookie = answered(played.withoutZookie)
      expect(withZookie.allowed).toBe(false)
      expect(withoutZookie).toMatchObject({ allowed: true, body: raceSecret })
      expect(BigInt(withZookie.revision)).toBeGreaterThanOrEqual(BigInt(played.saved))
      expect(BigInt(played.saved)).toBeGreaterThanOrEqual(BigInt(played.revoked))
      expect(withoutZookie.revision).toBe(played.before)
      expect(BigInt(played.before)).toBeLessThan(BigInt(played.revoked))
    },
  )

  it('restores Bob and drops the secret version before every play, so the second play ends as the first did', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    const first = playedOf(await demo.race.play(sandbox))
    const second = playedOf(await demo.race.play(sandbox))

    expect([answered(second.withZookie).allowed, answered(second.withoutZookie).allowed]).toEqual([false, true])
    expect(BigInt(second.before)).toBeGreaterThan(BigInt(first.revoked))
    expect(await raceOf(demo, sandbox.id)).toEqual({ tuples: [`document:${sandbox.id}/race#owner@user:${sandbox.id}/alice`], versions: [1, 2] })
  })

  it("undoes another tab's sharing of the race before it plays", async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const alice = acting(sandbox, 'alice')
    await demo.sharing.change(alice, 'race', 'touch', { relation: 'banned', subject: { type: 'user', person: 'bob' } })
    await demo.sharing.change(alice, 'race', 'touch', { relation: 'viewer', subject: { type: 'group', group: 'contractors' } })

    const played = playedOf(await demo.race.play(sandbox))

    expect(answered(played.withoutZookie).allowed).toBe(true)
    expect((await raceOf(demo, sandbox.id)).tuples).toEqual([`document:${sandbox.id}/race#owner@user:${sandbox.id}/alice`])
  })

  it('puts the race back in no folder, the label and the tuple alike, before it plays', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    expect(await demo.sharing.move(acting(sandbox, 'alice'), 'race', 'plans')).toBe('changed')

    playedOf(await demo.race.play(sandbox))

    expect(await folderLabelOf(demo, sandbox.id)).toBeNull()
    expect((await raceOf(demo, sandbox.id)).tuples).toEqual([`document:${sandbox.id}/race#owner@user:${sandbox.id}/alice`])
  })

  it('makes a sharing change from another tab wait for the play, so neither lane flips', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const holding = new HoldingItsFirstWrite(demo.keymakerUrl, serviceToken)

    const playing = new Race(demo.pool, holding).play(sandbox)
    await holding.writing.promise
    const sharing = demo.sharing.change(acting(sandbox, 'alice'), 'race', 'touch', { relation: 'viewer', subject: { type: 'group', group: 'eng' } })
    await untilOneWaitsOnALockOr(demo, sharing)
    holding.released.resolve(undefined)

    const played = playedOf(await playing)
    expect([answered(played.withZookie).allowed, answered(played.withoutZookie).allowed]).toEqual([false, true])
    expect(await sharing).toBe('changed')
    expect((await raceOf(demo, sandbox.id)).tuples).toContain(`document:${sandbox.id}/race#viewer@group:${sandbox.id}/eng#member`)
  })

  it('answers busy to a second play of the same sandbox once the first has held the race for two seconds', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const holding = new HoldingItsFirstWrite(demo.keymakerUrl, serviceToken)

    const first = new Race(demo.pool, holding).play(sandbox)
    await holding.writing.promise
    const second = await demo.race.play(sandbox)
    holding.released.resolve(undefined)

    expect(second).toBe('busy')
    expect(answered(playedOf(await first).withoutZookie).allowed).toBe(true)
  })

  it('shows a notice in the lane when keymaker no longer keeps the snapshot from before the revoke', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const forgetting = new ForgettingOldSnapshots(demo.keymakerUrl, serviceToken)

    const played = playedOf(await new Race(demo.pool, forgetting).play(sandbox))

    expect([answered(played.withZookie).allowed, played.withoutZookie]).toEqual([false, 'revision-expired'])
  })

  it('leaves nothing of a played race once its sandbox is reset or expires', async () => {
    const demo = await aDemo()
    const { token, sandbox: reset } = await aSandbox(demo)
    const { sandbox: expired } = await aSandbox(demo)
    for (const sandbox of [reset, expired]) playedOf(await demo.race.play(sandbox))

    await demo.sandboxes.reset(token)
    await idleFor(demo.url, expired.id, '2 hours 1 second')

    expect(await sweepOverTwoMinutes(demo.sandboxes, demo.url)).toEqual([])
    for (const gone of [reset.id, expired.id]) {
      expect(await tuplesOf(demo.keymaker, gone)).toEqual([])
      expect(await raceOf(demo, gone)).toEqual({ tuples: [], versions: [] })
    }
  })
})
