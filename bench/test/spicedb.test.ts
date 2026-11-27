import { Writable } from 'node:stream'
import { v1 } from '@authzed/authzed-node'
import type { Tuple } from '@keymaker/service/store/tuples'
import { describe, expect, it } from 'vitest'
import { type BulkImporter, importRelationships, relationshipOf } from '../src/spicedb.ts'

const viewers = (count: number): Tuple[] =>
  Array.from({ length: count }, (_, n) => ({
    objectType: 'document',
    objectId: `d_${String(n)}`,
    relation: 'viewer',
    subjectType: 'user',
    subjectId: 'u_1',
    subjectRelation: '',
  }))

function aSpiceDb({ refusesMessage, loadsFewer = 0 }: { refusesMessage?: number; loadsFewer?: number } = {}): { client: BulkImporter; messages: number[] } {
  const messages: number[] = []
  const client: BulkImporter = {
    importBulkRelationships: (answered) =>
      new Writable({
        objectMode: true,
        highWaterMark: 1,
        write(request: v1.ImportBulkRelationshipsRequest, _encoding, written) {
          if (messages.length === refusesMessage) {
            answered(new Error('SpiceDB refused the stream'))
            return
          }
          messages.push(request.relationships.length)
          setImmediate(written)
        },
        final(finished) {
          const loaded = messages.reduce((sum, size) => sum + size, 0) - loadsFewer
          answered(null, v1.ImportBulkRelationshipsResponse.create({ numLoaded: String(loaded) }))
          finished()
        },
      }),
  }
  return { client, messages }
}

describe("SpiceDB's view of a tuple", () => {
  it('names a plain subject without a relation and keeps a userset subject whole', () => {
    expect(relationshipOf({ objectType: 'document', objectId: 'd_1', relation: 'viewer', subjectType: 'user', subjectId: 'u_7', subjectRelation: '' })).toEqual(
      v1.Relationship.create({
        resource: { objectType: 'document', objectId: 'd_1' },
        relation: 'viewer',
        subject: { object: { objectType: 'user', objectId: 'u_7' }, optionalRelation: '' },
      }),
    )
    expect(
      relationshipOf({ objectType: 'folder', objectId: 'f_2', relation: 'editor', subjectType: 'group', subjectId: 'g_3', subjectRelation: 'member' }).subject,
    ).toEqual(v1.SubjectReference.create({ object: { objectType: 'group', objectId: 'g_3' }, optionalRelation: 'member' }))
  })
})

describe('the bulk import', () => {
  it.each([
    { count: 0, sizes: [] },
    { count: 1000, sizes: [1000] },
    { count: 1001, sizes: [1000, 1] },
  ])('sends $count relationships in one stream, in messages of at most 1,000', async ({ count, sizes }) => {
    const { client, messages } = aSpiceDb()

    await expect(importRelationships(client, viewers(count))).resolves.toBe(count)
    expect(messages).toEqual(sizes)
  })

  it('refuses an import SpiceDB loaded only part of', async () => {
    await expect(importRelationships(aSpiceDb({ loadsFewer: 1 }).client, viewers(1000))).rejects.toThrow('SpiceDB loaded 999 of the 1000 relationships sent')
  })

  it('rejects when SpiceDB refuses the stream while the import waits for it to drain, rather than hanging or exiting', async () => {
    await expect(importRelationships(aSpiceDb({ refusesMessage: 1 }).client, viewers(3000))).rejects.toThrow('SpiceDB refused the stream')
  })
})
