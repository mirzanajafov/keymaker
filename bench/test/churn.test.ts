import { readFileSync } from 'node:fs'
import { evaluate } from '@keymaker/proof/reference'
import { parseTuple } from '@keymaker/service/api/requests'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { Histogram } from '@keymaker/service/stats/histogram'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { formatTuple, type Tuple } from '@keymaker/service/store/tuples'
import { describe, expect, it } from 'vitest'
import { churnModeOf, churnModes, churnUpdates } from '../k6/keys.ts'
import { indexSummaryOf } from '../src/churn.ts'
import { experiment } from '../src/experiments.ts'
import { measureCells, newSession } from '../src/session.ts'
import { runName } from '../src/session-rules.ts'
import { type Question, smallWorld } from '../src/worlds.ts'
import { aCellResult, aChurnResult, aMeasurer } from './builders.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const loads = experiment('e3w').runs.flatMap((run) => ('churn' in run ? [run.churn] : []))

function answersIn(tuples: Iterable<Tuple>, questions: readonly Question[]): boolean[] {
  const model = evaluate(schema, [...tuples])
  return questions.map(({ resource, permission, subject }) => {
    const [objectType = '', objectId = ''] = resource.split(':')
    const [type = '', id = ''] = subject.split(':')
    return model.allows(objectType, objectId, permission, { type, id, relation: '' })
  })
}

function histogramOf(ms: readonly number[]) {
  const histogram = new Histogram()
  for (const value of ms) histogram.record(value)
  return histogram.snapshot()
}

describe('the churn load', () => {
  it('churns the depth and width worlds both ways and the fan-in and members worlds by membership only, at 10 writes and 50 checks a second for each question', () => {
    expect(loads.map((churn) => runName({ churn }))).toEqual([
      ...['depth-8', 'depth-32', 'width-1000'].flatMap((world) => churnModes.map((mode) => `churn-${mode}-${world}`)),
      'churn-members-fan-in-1000',
      'churn-members-members-100000',
    ])
    expect(loads.every(({ writesRate, questionRate, seconds }) => writesRate === 10 && questionRate === 50 && seconds === 70)).toBe(true)
  })

  it('churns a group on the path that grants the asked question in every world it runs on, the deepest one in a chain', () => {
    for (const world of new Set(loads.map((load) => load.world))) {
      const { tuples, asked, churnGroup } = smallWorld(world)
      const withoutIt = tuples.filter(({ objectType, objectId }) => objectType !== 'group' || objectId !== churnGroup)

      expect(answersIn(tuples, [asked.allowed]), world).toEqual([true])
      expect(answersIn(withoutIt, [asked.allowed]), `${world} without ${String(churnGroup)}`).toEqual([false])
    }
    expect([smallWorld('depth-32').churnGroup, smallWorld('fan-in-1000').churnGroup]).toEqual(['level_31', 'fan_999'])
  })

  it('leaves both asked answers as they were through every write of every writer, by the reference evaluator', () => {
    for (const { world, mode } of loads) {
      const { tuples, asked, churnGroup } = smallWorld(world)
      const live = new Map(tuples.map((tuple) => [formatTuple(tuple), tuple]))
      const answers = () => answersIn(live.values(), [asked.allowed, asked.denied])

      expect(answers(), world).toEqual([true, false])
      for (const present of [false, true]) {
        for (const vu of [1, 2, 5]) {
          for (const { op, tuple } of churnUpdates(mode, vu, churnGroup ?? '', present)) {
            if (op === 'delete') live.delete(tuple)
            else live.set(tuple, parseTuple(tuple))
          }
          expect(answers(), `${mode} on ${world} after writer ${String(vu)} ${present ? 'removed' : 'added'}`).toEqual([true, false])
        }
      }
    }
  })

  it('nests a side group with its two users, then removes only the nesting, and gives every writer a member of its own', () => {
    expect(churnUpdates('nesting', 3, 'top', false)).toEqual([
      { op: 'touch', tuple: 'group:top#member@group:side_3#member' },
      { op: 'touch', tuple: 'group:side_3#member@user:side_3_0' },
      { op: 'touch', tuple: 'group:side_3#member@user:side_3_1' },
    ])
    expect(churnUpdates('nesting', 3, 'top', true)).toEqual([{ op: 'delete', tuple: 'group:top#member@group:side_3#member' }])
    expect(churnUpdates('members', 3, 'top', true)).toEqual([{ op: 'delete', tuple: 'group:top#member@user:churner_3' }])
    expect([churnModeOf('nesting'), churnModeOf('nest')]).toEqual(['nesting', undefined])
  })

  it("reports each apply kind's mean beside its p50 and p99 with its count, and leaves out a kind that never applied", () => {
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

    const { apply, lag, lagsBelowZero } = indexSummaryOf(stats)
    expect([apply.member?.p50Ms, apply.member?.p99Ms, apply.member?.count]).toEqual([0.01, 0.01, 3])
    expect(apply.member?.meanMs).toBeCloseTo(0.003)
    expect(apply.nest).toBeUndefined()
    expect([apply.unnest?.count, lag?.count, lagsBelowZero]).toEqual([1, 2, 1])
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
