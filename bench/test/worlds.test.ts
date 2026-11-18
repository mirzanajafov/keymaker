import { readFileSync } from 'node:fs'
import { compileSchema } from '@keymaker/service/schema/compile'
import { shapeProblem } from '@keymaker/service/schema/conformance'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { formatTuple, type Tuple } from '@keymaker/service/store/tuples'
import { describe, expect, it } from 'vitest'
import { depthWorld, directWorld, fanInWorld, membersWorld, type OrgSizes, orgWorld, smallWorld, smallWorldNames, widthWorld } from '../src/worlds.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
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

    expect([...worlds, ...orgWorld(7, smallOrg)].flatMap((tuple) => shapeProblem(schema, tuple) ?? [])).toEqual([])
  })
})
