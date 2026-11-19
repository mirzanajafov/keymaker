import type pg from 'pg'
import type { Database } from './database.ts'
import { visibleAt } from './tuple-sql.ts'
import type { Revision, SubjectRef } from './tuples.ts'

export interface HeldSubject {
  objectId: string
  subject: SubjectRef
}

export interface ObjectRef {
  type: string
  id: string
}

export const holdingSql = `SELECT object_id FROM tuples
       WHERE object_type = $1 AND object_id = ANY($2) AND relation = $3 AND ${visibleAt('$4')}
         AND subject_type = $5 AND subject_id = $6 AND subject_relation = $7`

export const containingSql = `WITH RECURSIVE containing(object_id) AS (
         SELECT object_id FROM tuples
          WHERE subject_type = $4 AND subject_id = $5 AND subject_relation = $6
            AND object_type = $1 AND relation = $2 AND ${visibleAt('$3')}
         UNION
         SELECT tuples.object_id FROM tuples JOIN containing
             ON tuples.subject_type = $1 AND tuples.subject_id = containing.object_id AND tuples.subject_relation = $2
          WHERE tuples.object_type = $1 AND tuples.relation = $2 AND ${visibleAt('$3')}
       )
       SELECT object_id FROM containing`

export function subjectsSql(kind: 'usersets' | 'objects'): string {
  return `SELECT object_id, subject_type, subject_id, subject_relation FROM tuples
       WHERE object_type = $1 AND object_id = ANY($2) AND relation = $3 AND ${visibleAt('$4')}
         AND subject_relation ${kind === 'usersets' ? "<> ''" : "= ''"}`
}

export class CheckReads {
  queries = 0

  constructor(private readonly database: Database) {}

  async holding(objectType: string, objectIds: readonly string[], relation: string, subject: SubjectRef, snapshot: Revision): Promise<string[]> {
    const rows = await this.query<{ object_id: string }>(holdingSql, [objectType, objectIds, relation, snapshot, subject.type, subject.id, subject.relation])
    return rows.map((row) => row.object_id)
  }

  async containing(groupType: string, relation: string, subject: SubjectRef, snapshot: Revision): Promise<string[]> {
    const rows = await this.query<{ object_id: string }>(containingSql, [groupType, relation, snapshot, subject.type, subject.id, subject.relation])
    return rows.map((row) => row.object_id)
  }

  async subjects(objectType: string, objectIds: readonly string[], relation: string, snapshot: Revision, kind: 'usersets' | 'objects'): Promise<HeldSubject[]> {
    const rows = await this.query<{ object_id: string; subject_type: string; subject_id: string; subject_relation: string }>(subjectsSql(kind), [
      objectType,
      objectIds,
      relation,
      snapshot,
    ])
    return rows.map((row) => ({ objectId: row.object_id, subject: { type: row.subject_type, id: row.subject_id, relation: row.subject_relation } }))
  }

  async subjectsInOrder(objectType: string, objectIds: readonly string[], relation: string, snapshot: Revision, limit: number): Promise<HeldSubject[]> {
    const rows = await this.query<{ object_id: string; subject_type: string; subject_id: string; subject_relation: string }>(
      `SELECT asked.object_id, subject_type, subject_id, subject_relation
       FROM unnest($2::text[]) WITH ORDINALITY AS asked (object_id, ordinal)
       JOIN tuples ON tuples.object_type = $1 AND tuples.object_id = asked.object_id AND tuples.relation = $3 AND ${visibleAt('$4')}
       ORDER BY asked.ordinal, subject_type COLLATE "C", subject_id COLLATE "C", subject_relation COLLATE "C"
       LIMIT $5`,
      [objectType, objectIds, relation, snapshot, limit],
    )
    return rows.map((row) => ({ objectId: row.object_id, subject: { type: row.subject_type, id: row.subject_id, relation: row.subject_relation } }))
  }

  async objectsNaming(
    objects: readonly ObjectRef[],
    snapshot: Revision,
    { subjects, types, limit }: { subjects: 'plain' | 'any'; types: readonly string[]; limit: number },
  ): Promise<ObjectRef[]> {
    const rows = await this.query<{ object_type: string; object_id: string }>(
      `SELECT DISTINCT object_type, object_id FROM tuples
       WHERE (subject_type, subject_id) IN (SELECT * FROM unnest($1::text[], $2::text[])) AND ${visibleAt('$3')}
         AND object_type = ANY($4) ${subjects === 'plain' ? "AND subject_relation = ''" : ''}
       LIMIT $5`,
      [objects.map(({ type }) => type), objects.map(({ id }) => id), snapshot, types, limit],
    )
    return rows.map((row) => ({ type: row.object_type, id: row.object_id }))
  }

  private async query<Row extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<Row[]> {
    this.queries += 1
    return this.database.query<Row>(sql, params)
  }
}
