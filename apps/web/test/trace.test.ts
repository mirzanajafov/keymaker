import { encodeZookie } from '@keymaker/zookie'
import { describe, expect, it } from 'vitest'
import type { TraceNode } from '../src/server/keymaker.ts'
import { answerOf, questionOf, shownWalkOf, sourcesOf, summaryOf } from '../src/server/trace.ts'

function aStep(step: Partial<TraceNode> = {}): TraceNode {
  return {
    type: 'document',
    relation: 'view',
    objectIds: ['k7f2q9/roadmap'],
    allowed: [],
    direct: [],
    cached: [],
    joined: [],
    readCached: [],
    readJoined: [],
    index: undefined,
    cte: false,
    cut: [],
    children: [],
    ms: 0.25,
    ...step,
  }
}

const atRevision = (revision: bigint): string => encodeZookie({ epoch: 1, revision })

describe('the walk as the document page tells it', () => {
  it('sums a check up by its answer, revision, time and the steps a cache answered', () => {
    const children = [aStep({ cached: ['k7f2q9/eng'] }), aStep({ readCached: ['k7f2q9/plans'] }), aStep({ direct: ['k7f2q9/roadmap'] })]
    const trace = aStep({ ms: 1.84, children })
    const lone = aStep({ ms: 0.31 })

    expect(summaryOf({ allowed: true, checkedAt: atRevision(42n), trace })).toBe('allowed at revision 42 in 1.8 ms, 2 of 4 steps from a cache')
    expect(summaryOf({ allowed: false, checkedAt: atRevision(7n), trace: lone })).toBe('denied at revision 7 in 0.3 ms, 0 of 1 step from a cache')
    expect(summaryOf({ allowed: false, checkedAt: atRevision(7n), trace: undefined })).toBe('denied at revision 7')
  })

  it('names where each step got its answer', () => {
    expect(sourcesOf(aStep({ direct: ['k7f2q9/eng'], index: 'covered', cut: ['k7f2q9/eng'] }))).toEqual(['a tuple', 'the group index', 'a cut cycle'])
    expect(sourcesOf(aStep({ joined: ['k7f2q9/eng'], readJoined: ['k7f2q9/eng'], index: 'behind', cte: true }))).toEqual([
      'a check in flight',
      'a read in flight',
      'a walk while the group index catches up',
      'the group query',
    ])
  })

  it("asks and answers each step without the sandbox's prefix", () => {
    const step = aStep({ type: 'group', relation: 'member', objectIds: ['k7f2q9/eng', 'k7f2q9/eng-backend'], allowed: ['k7f2q9/eng'] })

    expect([questionOf(step, 'k7f2q9'), answerOf(step, 'k7f2q9')]).toEqual(['group:{eng, eng-backend}#member', 'yes for eng'])
    expect([questionOf(aStep({ allowed: ['k7f2q9/roadmap'] }), 'k7f2q9'), answerOf(aStep({ allowed: ['k7f2q9/roadmap'] }), 'k7f2q9')]).toEqual([
      'document:roadmap#view',
      'yes',
    ])
    expect(answerOf(aStep(), 'k7f2q9')).toBe('no')
  })

  it('builds the walk as plain text on the server, so no page needs the zookie codec to show it', () => {
    const group = aStep({ type: 'group', relation: 'member', objectIds: ['k7f2q9/eng'], allowed: ['k7f2q9/eng'], index: 'covered', ms: 0.2 })
    const trace = aStep({ allowed: ['k7f2q9/roadmap'], ms: 1.84, children: [group] })

    expect(shownWalkOf({ allowed: true, checkedAt: atRevision(42n), trace }, 'k7f2q9')).toEqual({
      summary: 'allowed at revision 42 in 1.8 ms, 0 of 2 steps from a cache',
      root: {
        question: 'document:roadmap#view',
        answer: 'yes',
        where: '1.84 ms',
        children: [{ question: 'group:eng#member', answer: 'yes', where: 'from the group index, 0.20 ms', children: [] }],
      },
    })
    expect(shownWalkOf({ allowed: false, checkedAt: atRevision(7n), trace: undefined }, 'k7f2q9')).toEqual({ summary: 'denied at revision 7', root: undefined })
  })
})
