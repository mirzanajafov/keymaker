import { shapeProblem } from '@keymaker/service/schema/conformance'
import { formatTuple, type Tuple } from '@keymaker/service/store/tuples'
import { describe, expect, it } from 'vitest'
import { parseTuple } from '@keymaker/service/api/requests'
import { Random } from '@keymaker/service/test-support/random'
import { orgGrant } from '../k6/keys.ts'
import {
  depthWorld,
  directWorld,
  fanInWorld,
  membersWorld,
  type OrgQuestion,
  orgReads,
  orgSeed,
  type OrgSizes,
  orgWorld,
  smallWorld,
  smallWorldNames,
  ties,
  widthWorld,
  zipf,
} from '../src/worlds.ts'
import { documentsSchema, referenceAnswers } from './builders.ts'

const smallOrg: OrgSizes = { users: 200, groups: 50, folders: 100, documents: 1000 }

function deepest(edges: readonly [string, string][]): number {
  const parentOf = new Map(edges)
  const depthOf = (id: string): number => {
    const parent = parentOf.get(id)
    return parent === undefined ? 1 : 1 + depthOf(parent)
  }
  return Math.max(...edges.map(([child]) => depthOf(child)))
}

describe('the worlds', () => {
  it('builds direct as one document viewed by one user, the floor for a check', () => {
    expect(directWorld().tuples.map(formatTuple)).toEqual(['document:doc#viewer@user:alice'])
  })

  it('names every small world of the plan and builds each from its name', () => {
    expect(smallWorldNames).toHaveLength(16)
    for (const name of smallWorldNames) expect(smallWorld(name).name).toBe(name)
    for (const name of ['depth-3', 'constructor', 'org-1']) expect(() => smallWorld(name)).toThrow(`there is no small world called ${name}`)
  })

  it('builds depth-d as a chain of nested groups, the user at the bottom and the document shared with the top', () => {
    expect(depthWorld(3).tuples.map(formatTuple)).toEqual([
      'document:doc#viewer@group:level_0#member',
      'group:level_0#member@group:level_1#member',
      'group:level_1#member@group:level_2#member',
      'group:level_2#member@user:alice',
    ])
  })

  it('builds width-w as one group with w subgroups of 10 users, and asks about a user in the last one', () => {
    const { tuples, asked } = widthWorld(3)

    expect(tuples).toHaveLength(1 + 3 + 30)
    expect(asked).toEqual({
      allowed: { resource: 'document:doc', permission: 'view', subject: 'user:sub_2_9' },
      denied: { resource: 'document:doc', permission: 'view', subject: 'user:outsider' },
    })
  })

  it('builds fan-in as a user in m groups, asked about a document only the last group views and one none of them does', () => {
    const { tuples, asked } = fanInWorld(10)

    expect(tuples).toHaveLength(10 + 3)
    expect(tuples.map(formatTuple)).toContain('document:doc#viewer@group:fan_9#member')
    expect(tuples.filter(({ subjectId }) => subjectId === 'fan')).toHaveLength(10)
    expect(asked).toEqual({
      allowed: { resource: 'document:doc', permission: 'view', subject: 'user:fan' },
      denied: { resource: 'document:locked', permission: 'view', subject: 'user:fan' },
    })
  })

  it('builds members-m as one group of m users and 2 subgroups, and asks about a user only a subgroup reaches', () => {
    const { tuples, asked } = membersWorld(1000)

    expect(tuples).toHaveLength(1 + 1000 + 4)
    expect(asked.allowed.subject).toBe('user:deep_1_user')
  })

  it('nests every group below the top layer in one above it, even when a thin layer rounds to nothing', () => {
    const groups = 20
    const nestings = [...orgWorld(7, { users: 10, groups, folders: 10, documents: 10 })].filter(
      ({ objectType, subjectType }) => objectType === 'group' && subjectType === 'group',
    )

    expect(nestings).toHaveLength(groups - Math.round(groups * 0.3))
  })

  it('builds org from its seed, the same every time, with groups at most 8 deep and folders at most 6', () => {
    const tuples = [...orgWorld(7, smallOrg)]
    const counted = (objectType: string, relation: string) => tuples.filter((tuple) => tuple.objectType === objectType && tuple.relation === relation)
    const nesting = (objectType: string, relation: string, nested: (tuple: Tuple) => boolean): [string, string][] =>
      counted(objectType, relation)
        .filter(nested)
        .map(({ objectId, subjectId }) => (objectType === 'group' ? [subjectId, objectId] : [objectId, subjectId]))

    expect([...orgWorld(7, smallOrg)].map(formatTuple)).toEqual(tuples.map(formatTuple))
    expect([...orgWorld(8, smallOrg)].map(formatTuple)).not.toEqual(tuples.map(formatTuple))
    expect(new Set(tuples.map(formatTuple)).size).toBe(tuples.length)
    expect([counted('document', 'folder').length, counted('document', 'owner').length, counted('folder', 'owner').length]).toEqual([1000, 1000, 100])
    expect(deepest(nesting('group', 'member', ({ subjectRelation }) => subjectRelation === 'member'))).toBeLessThanOrEqual(8)
    expect(deepest(nesting('folder', 'parent', () => true))).toBeLessThanOrEqual(6)
  })

  it('stays inside the documents schema', () => {
    const worlds = [depthWorld(4), widthWorld(5), fanInWorld(10), membersWorld(100)].flatMap(({ tuples }) => tuples)

    expect([...worlds, ...orgWorld(7, smallOrg)].flatMap((tuple) => shapeProblem(documentsSchema, tuple) ?? [])).toEqual([])
  })
})

describe("org's reads", () => {
  function viewsIn(tuples: Iterable<Tuple>, questions: readonly OrgQuestion[]): boolean[] {
    const answer = referenceAnswers(tuples)
    return questions.map(({ document, user }) => answer(document, 'view', user))
  }

  it('draws ranks by Zipf, the first about once in H(n) draws and the second about half as often', () => {
    const rank = zipf(1000, new Random(3))
    const counts = new Map<number, number>()
    for (let draw = 0; draw < 100_000; draw += 1) {
      const drawn = rank()
      counts.set(drawn, (counts.get(drawn) ?? 0) + 1)
    }
    const harmonic = Array.from({ length: 1000 }, (_, n) => 1 / (n + 1)).reduce((sum, term) => sum + term)
    const [first = 0, second = 0] = [counts.get(0), counts.get(1)]

    expect(first / 100_000).toBeCloseTo(1 / harmonic, 2)
    expect(second / first).toBeCloseTo(0.5, 1)
    expect(Math.max(...counts.keys())).toBeLessThan(1000)
  })

  it('draws the same questions every time, the first ones the same however many are drawn, about documents and users of the world', () => {
    const { questions, writerFolders } = orgReads(2000, smallOrg)
    const fewer = orgReads(500, smallOrg)

    expect(orgReads(2000, smallOrg)).toEqual({ questions, writerFolders })
    expect(fewer).toEqual({ questions: questions.slice(0, 500), writerFolders })
    expect(questions.every(({ document, user }) => Number(document.slice(2)) < smallOrg.documents && Number(user.slice(2)) < smallOrg.users)).toBe(true)
    expect(writerFolders.every((folder) => Number(folder.slice(2)) < smallOrg.folders)).toBe(true)
  })

  it('ties half the questions to their document, by each of the four paths, and every tie grants unless the document bans its user', () => {
    const answer = referenceAnswers(orgWorld(orgSeed, smallOrg))
    const { questions } = orgReads(2000, smallOrg)
    const tied = questions.filter(({ tiedBy }) => tiedBy !== undefined)

    expect(new Set(tied.map(({ tiedBy }) => tiedBy))).toEqual(new Set(ties))
    expect(tied.length / questions.length).toBeCloseTo(0.5, 1)
    expect(tied.filter(({ document, user }) => !answer(document, 'view', user) && !answer(document, 'banned', user))).toEqual([])
  })

  it('leaves every asked answer as it was when writers, in the background or before a fresh check, grant themselves Zipf-picked folders', () => {
    const tuples = [...orgWorld(orgSeed, smallOrg)]
    const { questions, writerFolders } = orgReads(2000, smallOrg)
    const granted = writerFolders
      .slice(0, 40)
      .flatMap((folder, n) => orgGrant(`${n % 2 === 0 ? 'writer' : 'fresh'}_${String(1 + (n % 10))}`, folder, false).map(({ tuple }) => parseTuple(tuple)))

    expect(viewsIn([...tuples, ...granted], questions)).toEqual(viewsIn(tuples, questions))
  })
})
