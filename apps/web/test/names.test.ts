import { describe, expect, it } from 'vitest'
import { nameOf, shown, subjectIn, subjectOf, writtenSubjectOf } from '../src/server/names.ts'

describe('the names a visitor sends for documents, groups, folders and the people and groups they share with', () => {
  it('takes a name only in the shape the seed gives one', () => {
    expect(['roadmap', 'plans-2027', 'a'.repeat(40)].map(nameOf)).toEqual(['roadmap', 'plans-2027', 'a'.repeat(40)])
    expect(['', 'Roadmap', '../budget', 'k7f2q9/roadmap', 'a'.repeat(41), 42, undefined].map(nameOf)).toEqual(new Array<undefined>(7).fill(undefined))
  })

  it('takes one of the four people or a group by its name', () => {
    expect(['user:bob', 'group:eng-backend'].map(subjectOf)).toEqual([
      { type: 'user', person: 'bob' },
      { type: 'group', group: 'eng-backend' },
    ])
    const refused = ['user:mallory', 'user:Bob', 'group:Eng', 'group:eng#member', 'group:k7f2q9/eng', 'folder:plans', 'user:bob:alice', 'bob', 7]
    expect(refused.map(subjectOf)).toEqual(new Array<undefined>(refused.length).fill(undefined))
  })

  it("writes a subject inside its sandbox and reads it back from a tuple, but only from its own sandbox's", () => {
    const bob = { type: 'user', person: 'bob' } as const
    const eng = { type: 'group', group: 'eng' } as const

    expect([subjectIn('k7f2q9', bob), subjectIn('k7f2q9', eng)]).toEqual(['user:k7f2q9/bob', 'group:k7f2q9/eng#member'])
    expect([writtenSubjectOf('k7f2q9', 'user:k7f2q9/bob'), writtenSubjectOf('k7f2q9', 'group:k7f2q9/eng#member')]).toEqual([bob, eng])
    const strangers = ['user:x2b8w1/bob', 'group:k7f2q9/eng', 'user:k7f2q9/bob#member', 'folder:k7f2q9/plans']
    expect(strangers.map((written) => writtenSubjectOf('k7f2q9', written))).toEqual(new Array<undefined>(strangers.length).fill(undefined))
    expect([shown(bob), shown(eng)]).toEqual(['user:bob', 'group:eng'])
  })
})
