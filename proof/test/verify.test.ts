import { readFileSync } from 'node:fs'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { describe, expect, it } from 'vitest'
import type { Entry, History } from '../src/history.ts'
import { verify } from '../src/verify.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const tuple = { objectType: 'document', objectId: 'roadmap', relation: 'viewer', subjectType: 'user', subjectId: 'bob', subjectRelation: '' }

function aWrite(revision: bigint, sentAt: number): Entry {
  return { kind: 'write', id: Number(revision), client: 0, sentAt, ackAt: sentAt + 1, updates: [{ op: 'touch', tuple }], revision }
}

function aRefusalOf(exactSnapshot: bigint, ackAt: number): Entry {
  const message = `revision ${String(exactSnapshot)} is below the GC horizon`
  return { kind: 'failure', client: 1, sentAt: ackAt - 1, ackAt, operation: 'check', code: 'revision_expired', message, exactSnapshot }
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

  it('counts as a wrong answer when nothing above it had been written yet', () => {
    const { violations } = verify(schema, aHistoryOf([aWrite(1n, 10), aRefusalOf(1n, 30), aWrite(2n, 40)]))

    expect(violations.map(({ message }) => message)).toEqual(['client 1: a check failed with revision_expired: revision 1 is below the GC horizon'])
  })
})
