import { describe, expect, it } from 'vitest'
import { deserialize, type History, serialize } from '../src/history.ts'

describe('a recorded history', () => {
  it('comes back from its file with every revision still a bigint', () => {
    const tuple = { objectType: 'document', objectId: 'roadmap', relation: 'viewer', subjectType: 'user', subjectId: 'bob', subjectRelation: '' }
    const history: History = {
      startedAt: 1000,
      entries: [
        { kind: 'write', id: 1, client: 0, sentAt: 1001, ackAt: 1002, updates: [{ op: 'touch', tuple }], revision: 1n },
        {
          kind: 'check',
          client: 1,
          sentAt: 1003,
          ackAt: 1004,
          question: { objectType: 'document', objectId: 'roadmap', permission: 'view', subject: { type: 'user', id: 'bob', relation: '' } },
          consistency: { mode: 'at_least_as_fresh', zookie: 1n },
          snapshot: 1n,
          chosenBy: 'zookie',
          allowed: true,
          version: { document: 'roadmap', zookie: 1n, checkStartedAt: 1003 },
        },
      ],
      versions: [{ document: 'roadmap', zookie: 1n, checkStartedAt: 1003 }],
      pauses: [{ write: 1, startedAt: 1001, endedAt: 1002 }],
      quantumMs: 200,
      clockSlackMs: 3,
      clockReadings: [
        { at: 1000, offsetMs: -0.5, roundTripMs: 1 },
        { at: 1500, failure: 'connection terminated' },
      ],
      cache: {
        answerHits: 4,
        readHits: 2,
        inexactRefused: 1,
        joinedAnswers: 3,
        joinsRefused: 1,
        inexactJoinsRedone: 1,
        joinedReads: 2,
        indexAnswers: 0,
        walksPastIndex: 0,
        walksBelowIndex: 0,
        cteAnswers: 0,
      },
      gc: { sweeps: 2, horizonRaises: 1, rowsCollected: 3, heldByInFlight: 1, heldByIndex: 0 },
      lookup: { candidatesRefused: 2 },
    }

    expect(deserialize(serialize(history))).toEqual(history)
  })

  it('refuses a file that is not a recorded history', () => {
    expect(() => deserialize('{"entries": "nope"}')).toThrow('the file is not a recorded harness history')
  })
})
