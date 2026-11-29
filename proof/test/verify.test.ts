import { readFileSync } from 'node:fs'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import type { ExpandNode } from '@keymaker/service/lookup/expander'
import type { Change } from '@keymaker/service/store/tuples'
import { tuple as parsed } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import type { ClockReading, Entry, Operation } from '../src/history.ts'
import { judgeCatch, settledPart, verify } from '../src/verify.ts'
import { aHistoryOf } from './histories.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const tuple = { objectType: 'document', objectId: 'roadmap', relation: 'viewer', subjectType: 'user', subjectId: 'bob', subjectRelation: '' }

function aWrite(revision: bigint, sentAt: number): Entry {
  return { kind: 'write', id: Number(revision), client: 0, sentAt, ackAt: sentAt + 1, updates: [{ op: 'touch', tuple }], revision }
}

function aRefusalOf(exactSnapshot: bigint, ackAt: number): Entry {
  const message = `revision ${String(exactSnapshot)} is below the GC horizon`
  return { kind: 'failure', client: 1, sentAt: ackAt - 1, ackAt, operation: 'check', code: 'revision_expired', message, exactSnapshot }
}

function aDeadlineOn(operation: Operation, ackAt: number): Entry {
  return {
    kind: 'failure',
    client: 2,
    sentAt: ackAt - 5000,
    ackAt,
    operation,
    code: 'deadline_exceeded',
    message: 'it ran past its deadline',
    exactSnapshot: undefined,
  }
}

function bobDeniedTheRoadmapAt(snapshot: bigint, sentAt: number): Entry {
  return {
    kind: 'check',
    client: 3,
    sentAt,
    ackAt: sentAt + 1,
    question: { objectType: 'document', objectId: 'roadmap', permission: 'view', subject: { type: 'user', id: 'bob', relation: '' } },
    consistency: { mode: 'at_exact_snapshot', zookie: snapshot },
    snapshot,
    chosenBy: 'exact',
    allowed: false,
    version: undefined,
  }
}

describe('a refused exact snapshot', () => {
  it('is accepted once a write above it was sent before the refusal came back, since a horizon above it needs one', () => {
    const { violations, coverage } = verify(schema, aHistoryOf([aWrite(1n, 10), aWrite(2n, 20), aRefusalOf(1n, 30)]))

    expect(violations).toEqual([])
    expect(coverage.expiredRefused).toBe(1)
  })

  it('is a failed check when nothing above it had been written yet', () => {
    const { violations } = verify(schema, aHistoryOf([aWrite(1n, 10), aRefusalOf(1n, 30), aWrite(2n, 40)]))

    expect(violations).toEqual([
      {
        kind: 'failed',
        at: 29,
        message: 'client 1: a check failed with revision_expired: revision 1 is below the GC horizon',
        operation: 'check',
        code: 'revision_expired',
      },
    ])
  })
})

describe('a planted run', () => {
  it('that ends on a deadline is a harness failure, not a catch', () => {
    const { violations } = verify(schema, aHistoryOf([aWrite(1n, 10), aDeadlineOn('write', 6000)]))

    expect(judgeCatch(violations, 'violation')).toMatchObject({ kind: 'failed', by: { operation: 'write', code: 'deadline_exceeded' } })
  })

  it('is a harness failure when an error was sent before its first wrong answer', () => {
    const { violations } = verify(schema, aHistoryOf([aWrite(1n, 10), bobDeniedTheRoadmapAt(1n, 20), aDeadlineOn('check', 5015)]))

    expect(judgeCatch(violations, 'violation')).toMatchObject({ kind: 'failed', by: { at: 15, operation: 'check', code: 'deadline_exceeded' } })
  })

  it('stays caught when an error comes after its first wrong answer', () => {
    const { violations } = verify(schema, aHistoryOf([aWrite(1n, 10), bobDeniedTheRoadmapAt(1n, 20), aDeadlineOn('check', 6000)]))

    expect(judgeCatch(violations, 'violation')).toMatchObject({ kind: 'caught', by: { kind: 'wrong', at: 20 } })
  })

  it('is caught by a wrong answer', () => {
    const { violations } = verify(schema, aHistoryOf([aWrite(1n, 10), bobDeniedTheRoadmapAt(1n, 20)]))

    expect(judgeCatch(violations, 'violation')).toEqual({
      kind: 'caught',
      by: { kind: 'wrong', at: 20, message: 'client 3: document:roadmap#view@user:bob at 1 answered false, and the reference says true', property: 'answer' },
    })
  })

  it('is caught by a check past its deadline only when that is how its bug shows', () => {
    const { violations } = verify(schema, aHistoryOf([aWrite(1n, 10), aDeadlineOn('check', 600)]))

    expect(judgeCatch(violations, 'check-deadline')).toMatchObject({ kind: 'caught', by: { operation: 'check', code: 'deadline_exceeded' } })
    expect(judgeCatch(violations, 'violation')).toMatchObject({ kind: 'failed' })
  })

  it('counts a lookup past its deadline as the same symptom, since its candidates are confirmed by the checker', () => {
    const { violations } = verify(schema, aHistoryOf([aWrite(1n, 10), aDeadlineOn('lookup', 600)]))

    expect(judgeCatch(violations, 'check-deadline')).toMatchObject({ kind: 'caught', by: { operation: 'lookup', code: 'deadline_exceeded' } })
    expect(judgeCatch(verify(schema, aHistoryOf([aWrite(1n, 10), aDeadlineOn('expand', 600)])).violations, 'check-deadline')).toMatchObject({ kind: 'failed' })
  })

  it('leaves a refusal out of the stop check until the write above it has had time to be acknowledged', () => {
    const sofar = aHistoryOf([aWrite(1n, 10), aRefusalOf(1n, 30)])

    expect(settledPart(sofar).entries.map(({ kind }) => kind)).toEqual(['write'])
    expect(judgeCatch(verify(schema, settledPart(sofar)).violations, 'violation')).toEqual({ kind: 'missed' })
  })

  it('is missed when nothing went wrong', () => {
    expect(judgeCatch(verify(schema, aHistoryOf([aWrite(1n, 10)])).violations, 'violation')).toEqual({ kind: 'missed' })
  })
})

function aWorldWritten(...tuples: string[]): Entry {
  return { kind: 'write', id: 1, client: 0, sentAt: 10, ackAt: 11, updates: tuples.map((text) => ({ op: 'touch', tuple: parsed(text) })), revision: 1n }
}

function relation(object: string, name: string, subjects: string[], usersets: ExpandNode[] = []): ExpandNode {
  return { kind: 'relation', object, relation: name, subjects, usersets }
}

function anExpandOfEng(tree: ExpandNode, truncated = false): Entry {
  return {
    kind: 'expand',
    client: 4,
    sentAt: 20,
    ackAt: 21,
    question: { objectType: 'group', objectId: 'eng', permission: 'member' },
    snapshot: 1n,
    tree,
    truncated,
  }
}

function aLookupPage(after: string | undefined, limit: number, resourceIds: string[], more: boolean, snapshot = 1n): Entry {
  const question = { resourceType: 'document', permission: 'view', subject: { type: 'user', id: 'bob', relation: '' } }
  return { kind: 'lookup', client: 5, sentAt: 30, ackAt: 31, question, snapshot, first: 1n, after, limit, resourceIds, more }
}

describe('an expand', () => {
  const eng = aWorldWritten('group:eng#member@user:ann', 'group:eng#member@group:ops#member', 'group:ops#member@user:bob')

  it('agrees with the reference when every relation lists what is stored and the tree gives the reference members', () => {
    const tree = relation('group:eng', 'member', ['user:ann'], [relation('group:ops', 'member', ['user:bob'])])

    expect(verify(schema, aHistoryOf([eng, anExpandOfEng(tree)])).violations).toEqual([])
  })

  it('is wrong when a relation lists other subjects than the ones stored', () => {
    const { violations } = verify(schema, aHistoryOf([eng, anExpandOfEng(relation('group:eng', 'member', ['user:ann']))]))

    expect(violations.map(({ message }) => message)).toEqual([
      'client 4: an expand of group:eng#member at 1 lists [user:ann] for group:eng#member, and the reference has [group:ops#member, user:ann]',
    ])
  })

  it('accepts a cut relation that lists part of what is stored, and evaluates nothing when truncated', () => {
    const cut: ExpandNode = { kind: 'relation', object: 'group:eng', relation: 'member', subjects: ['user:ann'], usersets: [], truncated: true }

    expect(verify(schema, aHistoryOf([eng, anExpandOfEng(cut, true)])).violations).toEqual([])
  })

  it('is wrong when it says it was truncated and nothing in its tree was cut, or the other way round', () => {
    const whole = relation('group:eng', 'member', ['user:ann'], [relation('group:ops', 'member', ['user:bob'])])
    const cut = relation('group:eng', 'member', ['user:ann'], [{ kind: 'truncated', object: 'group:ops', relation: 'member' }])

    expect(verify(schema, aHistoryOf([eng, anExpandOfEng(whole, true), anExpandOfEng(cut, false)])).violations.map(({ message }) => message)).toEqual([
      'client 4: an expand of group:eng#member at 1 says truncated is true, and its tree has no cut',
      'client 4: an expand of group:eng#member at 1 says truncated is false, and its tree has a cut',
    ])
  })

  it('is wrong when its tree gives a member the reference does not, as when a cut shows up where no cycle is', () => {
    const tree = relation('group:eng', 'member', ['user:ann'], [{ kind: 'cycle', object: 'group:ops', relation: 'member' }])

    expect(verify(schema, aHistoryOf([eng, anExpandOfEng(tree)])).violations.map(({ message }) => message)).toEqual([
      'client 4: an expand of group:eng#member at 1 gives false for user:bob, and the reference says true',
    ])
  })
})

describe('a lookup', () => {
  const shared = aWorldWritten('document:d1#viewer@user:bob', 'document:d2#viewer@user:bob', 'document:d3#viewer@user:bob', 'document:d3#banned@user:bob')

  it('agrees with the reference page by page', () => {
    const pages = [aLookupPage(undefined, 1, ['d1'], true), aLookupPage('d1', 1, ['d2'], false)]

    expect(verify(schema, aHistoryOf([shared, ...pages])).violations).toEqual([])
  })

  it('is wrong when a page holds an id the reference refuses', () => {
    const { violations } = verify(schema, aHistoryOf([shared, aLookupPage(undefined, 2, ['d1', 'd3'], false)]))

    expect(violations.map(({ message }) => message)).toEqual([
      'client 5: a lookup of document#view for user:bob at 1 returned [d1, d3], and the reference has [d1, d2]',
    ])
  })

  it('is wrong when a later page is read at another snapshot than the first page', () => {
    const { violations } = verify(schema, aHistoryOf([shared, aLookupPage('d1', 1, ['d2'], false, 2n)]))

    expect(violations.map(({ message }) => message)).toEqual([
      "client 5: a lookup of document#view for user:bob at 2 after 'd1' was read at 2, not at its first page's snapshot 1",
    ])
  })

  it('is wrong when a page does not move past its cursor', () => {
    const { violations } = verify(schema, aHistoryOf([shared, aLookupPage('d2', 1, ['d1'], true)]))

    expect(violations.map(({ message }) => message)).toEqual([
      "client 5: a lookup of document#view for user:bob at 1 after 'd2' returned [d1], which doesn't move past its cursor",
    ])
  })

  it('is wrong when it stops before the reference does', () => {
    const { violations } = verify(schema, aHistoryOf([shared, aLookupPage(undefined, 1, ['d1'], false)]))

    expect(violations.map(({ message }) => message)).toEqual([
      'client 5: a lookup of document#view for user:bob at 1 said no more pages follow, and the reference has 2 ids from there',
    ])
  })
})

describe('a watch', () => {
  const grant = (revision: bigint, sentAt: number, text: string): Entry => ({
    kind: 'write',
    id: Number(revision),
    client: 0,
    sentAt,
    ackAt: sentAt + 1,
    updates: [{ op: 'touch', tuple: parsed(text) }],
    revision,
  })
  const created = (revision: bigint, text: string) => ({ revision, op: 'create' as const, tuple: parsed(text) })
  const aWatch = (after: bigint, next: bigint, changes: Change[], sentAt = 40): Entry => ({
    kind: 'watch',
    client: 6,
    sentAt,
    ackAt: sentAt + 1,
    after,
    next,
    changes,
    woken: false,
  })
  const writes = [
    grant(1n, 10, 'document:roadmap#viewer@user:ann'),
    grant(2n, 20, 'document:roadmap#viewer@user:bob'),
    grant(3n, 30, 'document:roadmap#viewer@user:ann'),
  ]

  it('agrees with the reference when it lists every change after its start, and nothing for a touch of a tuple already there', () => {
    expect(verify(schema, aHistoryOf([...writes, aWatch(1n, 3n, [created(2n, 'document:roadmap#viewer@user:bob')])])).violations).toEqual([])
  })

  it('is wrong when it skips a change in the revisions it says it covered', () => {
    const { violations } = verify(schema, aHistoryOf([...writes, aWatch(1n, 3n, [])]))

    expect(violations).toEqual([
      { kind: 'wrong', at: 40, message: 'client 6: a watch after 1 through 3 misses [2 create document:roadmap#viewer@user:bob]', property: 'watch' },
    ])
  })

  it('is wrong when it lists a change the reference does not have, or one change twice', () => {
    const twice = created(2n, 'document:roadmap#viewer@user:bob')
    const { violations } = verify(schema, aHistoryOf([...writes, aWatch(1n, 3n, [twice, twice])]))

    expect(violations.map(({ message }) => message)).toEqual([
      'client 6: a watch after 1 through 3 has [2 create document:roadmap#viewer@user:bob], which the reference does not',
    ])
  })

  it('is wrong when it lists its changes out of order', () => {
    const revoked = { revision: 4n, op: 'delete' as const, tuple: parsed('document:roadmap#viewer@user:ann') }
    const regranted = created(4n, 'document:roadmap#viewer@user:cat')
    const moved: Entry = {
      kind: 'write',
      id: 4,
      client: 0,
      sentAt: 35,
      ackAt: 36,
      updates: [
        { op: 'delete', tuple: revoked.tuple },
        { op: 'touch', tuple: regranted.tuple },
      ],
      revision: 4n,
    }
    const late = created(2n, 'document:roadmap#viewer@user:bob')

    expect(verify(schema, aHistoryOf([...writes, moved, aWatch(1n, 4n, [late, regranted, revoked])])).violations.map(({ message }) => message)).toEqual([
      'client 6: a watch after 1 through 4 lists its changes out of order',
    ])
  })

  it('is wrong when it stops below a revision acknowledged before it was sent', () => {
    const { violations } = verify(schema, aHistoryOf([...writes, aWatch(1n, 1n, [])]))

    expect(violations.map(({ message }) => message)).toEqual(['client 6: a watch after 1 stopped at 1, below revision 3, acknowledged before it was sent'])
  })
})

describe("the default mode's window", () => {
  const first: ClockReading = { at: 0, offsetMs: 0, roundTripMs: 1 }
  const readings: ClockReading[] = [
    first,
    { at: 100, failure: 'connection terminated' },
    { at: 200, offsetMs: 50, roundTripMs: 3 },
    { at: 300, offsetMs: 40, roundTripMs: 1 },
  ]
  const bobAtTheWindow = (sentAt: number): Entry => ({
    kind: 'check',
    client: 7,
    sentAt,
    ackAt: sentAt + 1,
    question: { objectType: 'document', objectId: 'roadmap', permission: 'view', subject: { type: 'user', id: 'bob', relation: '' } },
    consistency: { mode: 'minimize_latency' },
    snapshot: 0n,
    chosenBy: 'window',
    allowed: false,
    version: undefined,
  })

  it('allows the longest round trip plus 2 ms plus the largest move between measured readings, past a failed one', () => {
    const slackMs = 3 + 2 + 50
    const writtenAt = 11

    expect(verify(schema, aHistoryOf([aWrite(1n, 10), bobAtTheWindow(writtenAt + 200 + slackMs)], { clockReadings: readings })).violations).toEqual([])
    expect(verify(schema, aHistoryOf([aWrite(1n, 10), bobAtTheWindow(writtenAt + 200 + slackMs + 2)], { clockReadings: readings })).violations).toMatchObject([
      { kind: 'wrong', property: 'freshness' },
    ])
  })

  it('fails a run whose last clock reading failed, since its slack does not cover the end of the run', () => {
    const clockReadings: ClockReading[] = [first, { at: 500, failure: 'connection terminated' }]

    expect(verify(schema, aHistoryOf([aWrite(1n, 10)], { clockReadings })).violations).toEqual([
      {
        kind: 'failed',
        at: 500,
        operation: 'clock',
        code: 'unmeasured',
        message: "the last clock reading failed with connection terminated, so the slack doesn't cover the run's end",
      },
    ])
  })
})
