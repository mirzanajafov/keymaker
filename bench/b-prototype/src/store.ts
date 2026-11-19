import pg from 'pg'
import { formatSubjectB, formatTupleB, InvalidInput, type TupleB } from './tuples.ts'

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
  deleted_xid xid8,
  PRIMARY KEY (object_type, object_id, relation, subject_type, subject_id, subject_relation, created_xid)
);
CREATE UNIQUE INDEX IF NOT EXISTS tuples_b_live
  ON tuples_b (object_type, object_id, relation, subject_type, subject_id, subject_relation)
  WHERE deleted_xid IS NULL;
CREATE INDEX IF NOT EXISTS tuples_b_by_subject
  ON tuples_b (subject_type, subject_id, subject_relation, object_type, relation);
CREATE INDEX IF NOT EXISTS tuples_b_usersets
  ON tuples_b (object_type, object_id, relation)
  INCLUDE (subject_type, subject_id, subject_relation, created_xid, deleted_xid)
  WHERE subject_relation <> '';
CREATE INDEX IF NOT EXISTS tuples_b_created ON tuples_b (created_xid);
CREATE INDEX IF NOT EXISTS tuples_b_deleted ON tuples_b (deleted_xid) WHERE deleted_xid IS NOT NULL`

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

const snapshotSql = 'SELECT pg_current_snapshot()::text AS snapshot'
const neverTakenSql = `SELECT pg_snapshot_xmax($1::pg_snapshot) > pg_snapshot_xmax(pg_current_snapshot())
  OR EXISTS (SELECT 1 FROM pg_snapshot_xip(pg_current_snapshot()) AS running (xid) WHERE pg_visible_in_snapshot(running.xid, $1::pg_snapshot)) AS never_taken`
const snapshotPattern = /^\d+:\d+:(\d+(,\d+)*)?$/
const invalidTextRepresentation = '22P02'

const notASnapshot = (snapshot: string) => new InvalidInput(`'${snapshot}' isn't a snapshot`)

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

function refuseRepeatedTuples(updates: readonly UpdateB[]): void {
  const named = new Set<string>()
  for (const { tuple } of updates) {
    const key = formatTupleB(tuple)
    if (named.has(key)) throw new InvalidInput(`tuple ${key} is named more than once in one write`)
    named.add(key)
  }
}

export class BStore {
  private readonly pool: pg.Pool

  constructor(url: string, poolSize?: number) {
    this.pool = new pg.Pool({ connectionString: url, max: poolSize })
    this.pool.on('error', (error) => {
      console.error(`idle database connection failed: ${error.message}`)
    })
    const failedInUse = (error: Error) => {
      console.error(`database connection in use failed: ${error.message}`)
    }
    this.pool.on('acquire', (client) => client.on('error', failedInUse))
    this.pool.on('release', (_error, client) => client.removeListener('error', failedInUse))
  }

  async migrate(): Promise<void> {
    await this.pool.query(schemaSql)
  }

  async snapshot(): Promise<string> {
    const [row] = (await this.pool.query<{ snapshot: string }>(snapshotSql)).rows
    if (row === undefined) throw new Error('Postgres returned no snapshot')
    return row.snapshot
  }

  async write(updates: readonly UpdateB[]): Promise<string> {
    refuseRepeatedTuples(updates)
    const client = await this.pool.connect()
    let broken = false
    try {
      await client.query('BEGIN')
      await applyUpdates(client, updates)
      await client.query('COMMIT')
    } catch (error) {
      broken = await client.query('ROLLBACK').then(
        () => false,
        () => true,
      )
      throw error
    } finally {
      client.release(broken)
    }
    return this.snapshot()
  }

  async read(objectType: string, objectId: string, relation: string, snapshot: string): Promise<string[]> {
    if (await this.neverTaken(snapshot)) {
      throw new InvalidInput(`snapshot '${snapshot}' isn't one Postgres took: it is ahead of the current one or counts a running transaction as finished`)
    }
    const { rows } = await this.pool.query<{ subject_type: string; subject_id: string; subject_relation: string }>(readSql, [
      objectType,
      objectId,
      relation,
      snapshot,
    ])
    return rows.map(({ subject_type, subject_id, subject_relation }) => formatSubjectB(subject_type, subject_id, subject_relation))
  }

  async close(): Promise<void> {
    await this.pool.end()
  }

  private async neverTaken(snapshot: string): Promise<boolean> {
    if (!snapshotPattern.test(snapshot)) throw notASnapshot(snapshot)
    try {
      const [row] = (await this.pool.query<{ never_taken: boolean }>(neverTakenSql, [snapshot])).rows
      return row?.never_taken === true
    } catch (error) {
      if (error instanceof pg.DatabaseError && error.code === invalidTextRepresentation) throw notASnapshot(snapshot)
      throw error
    }
  }
}
