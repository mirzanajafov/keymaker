import type { Database } from './database.ts'
import type { Revision, SubjectRef } from './tuples.ts'

export interface Userset {
  objectId: string
  subject: SubjectRef
}

export interface Pointer {
  objectId: string
  type: string
  id: string
}

const atSnapshot = 'created_rev <= $4 AND deleted_rev > $4'

export class CheckReads {
  constructor(private readonly database: Database) {}

  async holding(objectType: string, objectIds: readonly string[], relation: string, subject: SubjectRef, snapshot: Revision): Promise<string[]> {
    const rows = await this.database.query<{ object_id: string }>(
      `SELECT object_id FROM tuples
       WHERE object_type = $1 AND object_id = ANY($2) AND relation = $3 AND ${atSnapshot}
         AND subject_type = $5 AND subject_id = $6 AND subject_relation = $7`,
      [objectType, objectIds, relation, snapshot, subject.type, subject.id, subject.relation],
    )
    return rows.map((row) => row.object_id)
  }

  async usersets(objectType: string, objectIds: readonly string[], relation: string, snapshot: Revision): Promise<Userset[]> {
    const rows = await this.database.query<{ object_id: string; subject_type: string; subject_id: string; subject_relation: string }>(
      `SELECT object_id, subject_type, subject_id, subject_relation FROM tuples
       WHERE object_type = $1 AND object_id = ANY($2) AND relation = $3 AND ${atSnapshot} AND subject_relation <> ''`,
      [objectType, objectIds, relation, snapshot],
    )
    return rows.map((row) => ({ objectId: row.object_id, subject: { type: row.subject_type, id: row.subject_id, relation: row.subject_relation } }))
  }

  async pointers(objectType: string, objectIds: readonly string[], relation: string, snapshot: Revision): Promise<Pointer[]> {
    const rows = await this.database.query<{ object_id: string; subject_type: string; subject_id: string }>(
      `SELECT object_id, subject_type, subject_id FROM tuples
       WHERE object_type = $1 AND object_id = ANY($2) AND relation = $3 AND ${atSnapshot}`,
      [objectType, objectIds, relation, snapshot],
    )
    return rows.map((row) => ({ objectId: row.object_id, type: row.subject_type, id: row.subject_id }))
  }
}
