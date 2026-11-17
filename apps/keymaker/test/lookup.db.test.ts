import { describe, expect, it } from 'vitest'
import { Lookup, maxCandidates } from '../src/lookup/lookup.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { compileSchema } from '../src/schema/compile.ts'
import { aCheckerWith, documentsSchema, subject } from './support/checks.ts'
import { queryRows } from './support/databases.ts'
import { aMigratedDatabase, aStore, create, remove } from './support/stores.ts'

const schema = compileSchema(documentsSchema)

async function aWorld(tuples: readonly string[]) {
  const url = await aMigratedDatabase()
  const store = aStore(url)
  const head = await store.write(tuples.map(create))
  const { checker, reads } = aCheckerWith(url)
  return { url, store, head, lookup: new Lookup(schema, reads, checker, nothingPlanted) }
}

const bobViews = { resourceType: 'document', permission: 'view', subject: subject('user:bob') }

describe('looking up resources', () => {
  it('finds what the subject can reach through groups, nested groups and folders, and leaves out what the check refuses', async () => {
    const { lookup, head } = await aWorld([
      'group:eng#member@user:alice',
      'group:eng#member@group:eng-backend#member',
      'group:eng-backend#member@user:bob',
      'folder:plans#viewer@group:eng#member',
      'folder:plans-2027#parent@folder:plans',
      'document:roadmap#folder@folder:plans-2027',
      'document:budget#folder@folder:plans',
      'document:budget#banned@user:bob',
      'document:notes#viewer@user:bob',
      'document:secret#owner@user:charlie',
    ])

    expect(await lookup.page(bobViews, head, undefined, 100)).toEqual(['notes', 'roadmap'])
    expect(lookup.stats.candidatesRefused).toBe(1)
    expect(await lookup.page({ ...bobViews, resourceType: 'folder' }, head, undefined, 100)).toEqual(['plans', 'plans-2027'])
    expect(await lookup.page({ ...bobViews, subject: subject('group:eng#member') }, head, undefined, 100)).toEqual(['budget', 'roadmap'])
  })

  it('pages in id order, returning one id past the page when there is more', async () => {
    const { lookup, head } = await aWorld(['d1', 'd2', 'd3', 'd4', 'd5'].map((id) => `document:${id}#viewer@user:bob`))

    expect(await lookup.page(bobViews, head, undefined, 2)).toEqual(['d1', 'd2', 'd3'])
    expect(await lookup.page(bobViews, head, 'd2', 2)).toEqual(['d3', 'd4', 'd5'])
    expect(await lookup.page(bobViews, head, 'd4', 2)).toEqual(['d5'])
  })

  it('looks up at the snapshot it is given', async () => {
    const { lookup, store, head } = await aWorld(['document:roadmap#viewer@user:bob'])
    const revoked = await store.write([remove('document:roadmap#viewer@user:bob')])

    expect(await lookup.page(bobViews, head, undefined, 100)).toEqual(['roadmap'])
    expect(await lookup.page(bobViews, revoked, undefined, 100)).toEqual([])
  })

  it('fails with depth_exceeded when the reverse walk goes deeper than the check may', async () => {
    const chain = Array.from({ length: 70 }, (_, level) => `folder:c${String(level)}#parent@folder:c${String(level + 1)}`)
    const { lookup, head } = await aWorld([...chain, 'folder:c70#viewer@user:bob'])

    await expect(lookup.page({ ...bobViews, resourceType: 'folder' }, head, undefined, 100)).rejects.toMatchObject({
      code: 'depth_exceeded',
      message: "the lookup's reverse walk went deeper than 64 steps",
    })
  })

  it(`refuses a reverse walk that reaches more than ${String(maxCandidates)} objects`, async () => {
    const { lookup, url, head } = await aWorld(['document:d0#viewer@user:bob'])
    await queryRows(
      url,
      `INSERT INTO tuples (object_type, object_id, relation, subject_type, subject_id, created_rev)
       SELECT 'document', 'd' || n, 'viewer', 'user', 'bob', ${String(head)} FROM generate_series(1, ${String(maxCandidates)}) AS n`,
    )

    await expect(lookup.page(bobViews, head, undefined, 100)).rejects.toMatchObject({
      code: 'too_many_candidates',
      message: `the lookup's reverse walk reached more than ${String(maxCandidates)} objects`,
    })
  })

  it('refuses a permission the type does not have', async () => {
    const { lookup, head } = await aWorld(['document:roadmap#viewer@user:bob'])

    await expect(lookup.page({ ...bobViews, permission: 'member' }, head, undefined, 100)).rejects.toMatchObject({
      code: 'invalid_argument',
      message: "type 'document' has no relation or permission 'member'",
    })
  })
})
