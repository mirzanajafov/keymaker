import { encodeZookie } from '@keymaker/zookie'
import { describe, expect, it } from 'vitest'
import type { TraceNode } from '../src/server/keymaker.ts'
import { shownWalkOf } from '../src/server/trace.ts'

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

const walkOf = (trace: TraceNode | undefined, allowed = true, revision = 42n) => shownWalkOf({ allowed, checkedAt: atRevision(revision), trace }, 'k7f2q9')

describe('the walk as the pages tell it', () => {
  it('sums a check up by its answer, revision, time and the steps a cache answered', () => {
    const children = [aStep({ cached: ['k7f2q9/eng'] }), aStep({ readCached: ['k7f2q9/plans'] }), aStep({ direct: ['k7f2q9/roadmap'] })]

    expect(walkOf(aStep({ ms: 1.84, children })).summary).toBe('allowed at revision 42 in 1.8\u00a0ms, 2 of 4 steps from a cache')
    expect(walkOf(aStep({ ms: 0.31 }), false, 7n).summary).toBe('denied at revision 7 in 0.3\u00a0ms, 0 of 1 step from a cache')
    expect(walkOf(undefined, false, 7n)).toEqual({ summary: 'denied at revision 7', root: undefined })
  })

  it('names where each step got its answer, and keeps each time on one line with its unit', () => {
    expect(walkOf(aStep({ direct: ['k7f2q9/eng'], index: 'covered', cut: ['k7f2q9/eng'] })).root?.where).toBe(
      'from a tuple, the group index, a cut cycle, 0.25\u00a0ms',
    )
    expect(walkOf(aStep({ joined: ['k7f2q9/eng'], readJoined: ['k7f2q9/eng'], index: 'behind', cte: true })).root?.where).toBe(
      'from a check in flight, a read in flight, a walk while the group index catches up, the group query, 0.25\u00a0ms',
    )
  })

  it("asks and answers each step without the sandbox's prefix", () => {
    const asked = (step: TraceNode) => [walkOf(step).root?.question, walkOf(step).root?.answer]

    expect(asked(aStep({ type: 'group', relation: 'member', objectIds: ['k7f2q9/eng', 'k7f2q9/eng-backend'], allowed: ['k7f2q9/eng'] }))).toEqual([
      'group:{eng, eng-backend}#member',
      'yes for eng',
    ])
    expect([asked(aStep({ allowed: ['k7f2q9/roadmap'] })), asked(aStep())]).toEqual([
      ['document:roadmap#view', 'yes'],
      ['document:roadmap#view', 'no'],
    ])
  })

  it('builds the walk as plain text on the server, so no page needs the zookie codec to show it', () => {
    const group = aStep({ type: 'group', relation: 'member', objectIds: ['k7f2q9/eng'], allowed: ['k7f2q9/eng'], index: 'covered', ms: 0.2 })
    const trace = aStep({ allowed: ['k7f2q9/roadmap'], ms: 1.84, children: [group] })

    expect(shownWalkOf({ allowed: true, checkedAt: atRevision(42n), trace }, 'k7f2q9')).toEqual({
      summary: 'allowed at revision 42 in 1.8\u00a0ms, 0 of 2 steps from a cache',
      root: {
        question: 'document:roadmap#view',
        answer: 'yes',
        where: '1.84\u00a0ms',
        children: [{ question: 'group:eng#member', answer: 'yes', where: 'from the group index, 0.20\u00a0ms', children: [] }],
      },
    })
  })
})
