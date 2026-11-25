import { v1 } from '@authzed/authzed-node'
import { describe, expect, it } from 'vitest'
import { relationshipOf } from '../src/spicedb.ts'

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
