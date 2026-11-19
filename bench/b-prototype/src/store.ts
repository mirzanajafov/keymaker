import type pg from 'pg'

export interface TupleB {
  objectType: string
  objectId: string
  relation: string
  subjectType: string
  subjectId: string
  subjectRelation: string
}

export interface UpdateB {
  op: 'touch' | 'delete'
  tuple: TupleB
}

export const schemaSql = `CREATE TABLE IF NOT EXISTS tuples_b (
  object_type text NOT NULL,
  object_id text NOT NULL,
  relation text NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  subject_relation text NOT NULL DEFAULT '',
  created_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  deleted_xid xid8
);
CREATE UNIQUE INDEX IF NOT EXISTS tuples_b_live ON tuples_b (object_type, object_id, relation, subject_type, subject_id, subject_relation) WHERE deleted_xid IS NULL;
CREATE INDEX IF NOT EXISTS tuples_b_by_object ON tuples_b (object_type, object_id, relation)`

const key = 'object_type, object_id, relation, subject_type, subject_id, subject_relation'
const given = `unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS given(${key})`

export const deleteSql = `UPDATE tuples_b SET deleted_xid = pg_current_xact_id() FROM ${given}
  WHERE (tuples_b.object_type, tuples_b.object_id, tuples_b.relation, tuples_b.subject_type, tuples_b.subject_id, tuples_b.subject_relation)
    = (given.object_type, given.object_id, given.relation, given.subject_type, given.subject_id, given.subject_relation)
    AND tuples_b.deleted_xid IS NULL`

export const touchSql = `INSERT INTO tuples_b (${key}) SELECT ${key} FROM ${given}
  ON CONFLICT (${key}) WHERE deleted_xid IS NULL DO NOTHING`

export const readSql = `SELECT subject_type, subject_id, subject_relation FROM tuples_b
  WHERE object_type = $1 AND object_id = $2 AND relation = $3
    AND pg_visible_in_snapshot(created_xid, $4::pg_snapshot)
    AND (deleted_xid IS NULL OR NOT pg_visible_in_snapshot(deleted_xid, $4::pg_snapshot))
  ORDER BY subject_type, subject_id, subject_relation`

const tuplePattern = /^([^:#@]+):([^#@]+)#([^@]+)@([^:#@]+):([^#@]+)(?:#(.+))?$/

export function parseTupleB(text: string): TupleB {
  const [, objectType, objectId, relation, subjectType, subjectId, subjectRelation = ''] = tuplePattern.exec(text) ?? []
  if (objectType === undefined || objectId === undefined || relation === undefined || subjectType === undefined || subjectId === undefined) {
    throw new Error(`"${text}" isn't a tuple of the form type:id#relation@type:id`)
  }
  return { objectType, objectId, relation, subjectType, subjectId, subjectRelation }
}

function columns(tuples: readonly TupleB[]): string[][] {
  return [
    tuples.map(({ objectType }) => objectType),
    tuples.map(({ objectId }) => objectId),
    tuples.map(({ relation }) => relation),
    tuples.map(({ subjectType }) => subjectType),
    tuples.map(({ subjectId }) => subjectId),
    tuples.map(({ subjectRelation }) => subjectRelation),
  ]
}

export async function applyUpdates(client: pg.ClientBase, updates: readonly UpdateB[]): Promise<void> {
  const deleted = updates.filter(({ op }) => op === 'delete').map(({ tuple }) => tuple)
  const touched = updates.filter(({ op }) => op === 'touch').map(({ tuple }) => tuple)
  if (deleted.length > 0) await client.query(deleteSql, columns(deleted))
  if (touched.length > 0) await client.query(touchSql, columns(touched))
}

export async function snapshotNow(client: pg.ClientBase): Promise<string> {
  const { rows } = await client.query<{ snapshot: string }>('SELECT pg_current_snapshot()::text AS snapshot')
  const [row] = rows
  if (row === undefined) throw new Error('Postgres returned no snapshot')
  return row.snapshot
}

export class BStore {
  constructor(private readonly pool: pg.Pool) {}

  async migrate(): Promise<void> {
    await this.pool.query(schemaSql)
  }

  async write(updates: readonly UpdateB[]): Promise<string> {
    const client = await this.pool.connect()
    let broken = false
    try {
      await client.query('BEGIN')
      await applyUpdates(client, updates)
      await client.query('COMMIT')
      return await snapshotNow(client)
    } catch (error) {
      broken = await client.query('ROLLBACK').then(
        () => false,
        () => true,
      )
      throw error
    } finally {
      client.release(broken)
    }
  }

  async read(objectType: string, objectId: string, relation: string, snapshot: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ subject_type: string; subject_id: string; subject_relation: string }>(readSql, [
      objectType,
      objectId,
      relation,
      snapshot,
    ])
    return rows.map(({ subject_type, subject_id, subject_relation }) => `${subject_type}:${subject_id}${subject_relation === '' ? '' : `#${subject_relation}`}`)
  }
}
