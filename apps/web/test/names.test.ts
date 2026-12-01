import { describe, expect, it } from 'vitest'
import {
  idIn,
  nameIn,
  nameOf,
  objectIn,
  outOfSandbox,
  partsOf,
  referenceIn,
  shortNameOf,
  shown,
  subjectIn,
  subjectOf,
  tupleIn,
  writtenSubjectOf,
} from '../src/server/names.ts'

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

  it('puts names, references and tuples inside a sandbox and takes them out again, only for that sandbox', () => {
    const banned = 'document:k7f2q9/budget#banned@group:k7f2q9/contractors#member'

    expect([idIn('k7f2q9', 'eng'), objectIn('k7f2q9', 'folder', 'plans')]).toEqual(['k7f2q9/eng', 'folder:k7f2q9/plans'])
    const references = ['group:eng-backend#member', 'user:charlie'].map((reference) => referenceIn('k7f2q9', reference))
    expect(references).toEqual(['group:k7f2q9/eng-backend#member', 'user:k7f2q9/charlie'])
    expect(tupleIn('k7f2q9', 'document', 'budget', 'banned', 'group:k7f2q9/contractors#member')).toBe(banned)
    expect(['k7f2q9/eng', 'x2b8w1/eng', 'k7f2q9eng'].map((id) => nameIn('k7f2q9', id))).toEqual(['eng', undefined, undefined])
    const shortNames = ['group:k7f2q9/eng', 'k7f2q9/roadmap', 'group:x2b8w1/eng'].map((reference) => shortNameOf('k7f2q9', reference))
    expect(shortNames).toEqual(['eng', 'roadmap', 'x2b8w1/eng'])
    expect(outOfSandbox('k7f2q9', banned)).toBe('document:budget#banned@group:contractors#member')
    expect(partsOf(banned)).toEqual({ object: 'document:k7f2q9/budget', relation: 'banned', subject: 'group:k7f2q9/contractors#member' })
  })
})
