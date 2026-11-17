import { readFileSync } from 'node:fs'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { describe, expect, it } from 'vitest'
import type { Entry, History, Operation } from '../src/history.ts'
import { judgeCatch, settledPart, verify } from '../src/verify.ts'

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

function aHistoryOf(entries: Entry[]): History {
  return {
    startedAt: 0,
    entries,
    versions: [],
    pauses: [],
    quantumMs: 200,
    clockSlackMs: 2,
    cache: {
      answerHits: 0,
      readHits: 0,
      inexactRefused: 0,
      joinedAnswers: 0,
      joinsRefused: 0,
      inexactJoinsRedone: 0,
      joinedReads: 0,
      indexAnswers: 0,
      walksPastIndex: 0,
      walksBelowIndex: 0,
    },
    gc: { sweeps: 0, horizonRaises: 0, rowsCollected: 0, heldByInFlight: 0, heldByIndex: 0 },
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
      by: { kind: 'wrong', at: 20, message: 'client 3: document:roadmap#view@user:bob at 1 answered false, and the reference says true' },
    })
  })

  it('is caught by a check past its deadline only when that is how its bug shows', () => {
    const { violations } = verify(schema, aHistoryOf([aWrite(1n, 10), aDeadlineOn('check', 600)]))

    expect(judgeCatch(violations, 'check-deadline')).toMatchObject({ kind: 'caught', by: { operation: 'check', code: 'deadline_exceeded' } })
    expect(judgeCatch(violations, 'violation')).toMatchObject({ kind: 'failed' })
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
