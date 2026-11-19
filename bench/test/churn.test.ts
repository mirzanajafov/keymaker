import { Histogram } from '@keymaker/service/stats/histogram'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { describe, expect, it } from 'vitest'
import { churnModes, churnUpdates } from '../k6/keys.ts'
import { indexSummaryOf } from '../src/churn.ts'
import { experiment } from '../src/experiments.ts'
import { measureCells, newSession } from '../src/session.ts'
import { runName } from '../src/session-rules.ts'
import { smallWorld } from '../src/worlds.ts'
import { aCellResult, aChurnResult, aMeasurer } from './builders.ts'

const loads = experiment('e3w').runs.flatMap((run) => ('churn' in run ? [run.churn] : []))

describe('the churn load', () => {
  it('churns five worlds both ways, at 10 writes and 50 checks a second for 70 s, each run named by its mode and world', () => {
    expect(loads.map(runName)).toEqual(
      ['depth-8', 'depth-32', 'width-1000', 'fan-in-1000', 'members-100000'].flatMap((world) => churnModes.map((mode) => `churn-${mode}-${world}`)),
    )
    expect(loads.every(({ writesRate, readsRate, seconds }) => writesRate === 10 && readsRate === 50 && seconds === 70)).toBe(true)
  })

  it("changes a group in the middle of each world and never a user the checks ask about, so the checks' answers hold through the churn", () => {
    for (const { world, mode } of loads) {
      const { tuples, asked, churnGroup } = smallWorld(world)
      const askedUsers = [asked.allowed.subject, asked.denied.subject]
      const updates = [false, true].flatMap((present) => [1, 2].flatMap((vu) => churnUpdates(mode, vu, churnGroup ?? '', present)))

      expect(
        tuples.some(({ objectType, objectId }) => objectType === 'group' && objectId === churnGroup),
        `${world}'s churn group`,
      ).toBe(true)
      expect(
        updates.filter(({ tuple }) => askedUsers.some((user) => tuple.endsWith(`@${user}`))),
        `${mode} on ${world}`,
      ).toEqual([])
    }
    expect(smallWorld('depth-32').churnGroup).toBe('level_16')
  })

  it('nests a side group with its two users, then removes only the nesting, and gives every writer a member of its own', () => {
    expect(churnUpdates('nesting', 3, 'top', false)).toEqual([
      { op: 'touch', tuple: 'group:top#member@group:side_3#member' },
      { op: 'touch', tuple: 'group:side_3#member@user:side_3_0' },
      { op: 'touch', tuple: 'group:side_3#member@user:side_3_1' },
    ])
    expect(churnUpdates('nesting', 3, 'top', true)).toEqual([{ op: 'delete', tuple: 'group:top#member@group:side_3#member' }])
    expect(churnUpdates('members', 3, 'top', true)).toEqual([{ op: 'delete', tuple: 'group:top#member@user:churner_3' }])
  })

  it("reports each apply kind's mean beside its p50 and p99, since a membership change applies under the histogram's floor", () => {
    const histogramOf = (ms: number[]) => {
      const histogram = new Histogram()
      for (const value of ms) histogram.record(value)
      return histogram.snapshot()
    }
    const empty = histogramOf([])
    const stats: ServiceStats = {
      checks: { evaluation: empty, cache: {} },
      database: { checkQueries: 0, poolWait: empty },
      groupIndex: {
        apply: { member: histogramOf([0.002, 0.003, 0.004]), nest: empty, unnest: histogramOf([1.5]) },
        lag: histogramOf([4, 6]),
        lagsBelowZero: 1,
        entries: { memberships: 2, descendantPairs: 28, history: 7 },
        builtInMs: 15,
      },
      eventLoopDelay: empty,
      cpuMicros: 0,
    }

    const { apply, lagsBelowZero, entries, builtInMs } = indexSummaryOf(stats)
    expect([apply.member.p50Ms, apply.member.p99Ms]).toEqual([0.01, 0.01])
    expect(apply.member.meanMs).toBeCloseTo(0.003)
    expect([lagsBelowZero, entries, builtInMs]).toEqual([1, { memberships: 2, descendantPairs: 28, history: 7 }, 15])
  })

  it('names the churn runs that were not valid and sends the session back, without stopping it', async () => {
    const record = newSession(experiment('e3w'), { next: 2, firstStood: undefined })
    const { measurer } = aMeasurer(
      (cell) => aCellResult(cell),
      undefined,
      (load) => aChurnResult(load, { valid: load.mode !== 'members' }),
    )

    expect(
      await measureCells(
        measurer,
        record,
        loads.slice(0, 2).map((churn) => ({ churn })),
        undefined,
      ),
    ).toBe(true)
    expect(record.problems).toEqual(["these churn runs weren't valid: churn-members-depth-8"])
  })

  it('stops the session at a contaminated churn run', async () => {
    const record = newSession(experiment('e3w'), { next: 2, firstStood: undefined })
    const { measurer } = aMeasurer(
      (cell) => aCellResult(cell),
      undefined,
      (load) => (load.world === 'depth-32' ? undefined : aChurnResult(load)),
    )

    expect(
      await measureCells(
        measurer,
        record,
        loads.slice(0, 4).map((churn) => ({ churn })),
        undefined,
      ),
    ).toBe(false)
    expect(record.problems).toEqual(['churn-members-depth-32 was contaminated, so the session stopped there'])
    expect(record.cells.map(({ name }) => name)).toEqual(['churn-members-depth-8', 'churn-nesting-depth-8', 'churn-members-depth-32'])
  })
})
