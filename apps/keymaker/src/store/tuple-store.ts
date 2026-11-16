import type pg from 'pg'
import { KeymakerError } from '../errors.ts'
import type { Planted } from '../planted/planted.ts'
import type { Database } from './database.ts'
import { type Change, formatTuple, type Precondition, type Revision, type Tuple, type TupleFilter, type Update } from './tuples.ts'

const columns = 'object_type, object_id, relation, subject_type, subject_id, subject_relation'
const alive = 'deleted_rev = 9223372036854775807'
const givenTuples = `unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) AS given (${columns})`
const filterColumns: [keyof TupleFilter, string][] = [
  ['objectType', 'object_type'],
  ['objectId', 'object_id'],
  ['relation', 'relation'],
  ['subjectType', 'subject_type'],
  ['subjectId', 'subject_id'],
  ['subjectRelation', 'subject_relation'],
]

interface TupleRow {
  object_type: string
  object_id: string
  relation: string
  subject_type: string
  subject_id: string
  subject_relation: string
}

export interface Page {
  after?: Tuple | undefined
  limit: number
}

function toTuple(row: TupleRow): Tuple {
  return {
    objectType: row.object_type,
    objectId: row.object_id,
    relation: row.relation,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    subjectRelation: row.subject_relation,
  }
}

function values(tuple: Tuple): string[] {
  return [tuple.objectType, tuple.objectId, tuple.relation, tuple.subjectType, tuple.subjectId, tuple.subjectRelation]
}

function asColumns(tuples: readonly Tuple[]): string[][] {
  return [
    tuples.map((tuple) => tuple.objectType),
    tuples.map((tuple) => tuple.objectId),
    tuples.map((tuple) => tuple.relation),
    tuples.map((tuple) => tuple.subjectType),
    tuples.map((tuple) => tuple.subjectId),
    tuples.map((tuple) => tuple.subjectRelation),
  ]
}

function bind(params: unknown[], value: unknown): string {
  params.push(value)
  return `$${String(params.length)}`
}

function filterClause(filter: TupleFilter, params: unknown[]): string {
  return filterColumns
    .flatMap(([field, column]) => {
      const value = filter[field]
      return value === undefined ? [] : [`${column} = ${bind(params, value)}`]
    })
    .join(' AND ')
}

function onlyRow<Row>(rows: Row[], what: string): Row {
  const [row] = rows
  if (!row) throw new Error(`${what} returned no row`)
  return row
}

function refuseRepeatedTuples(updates: readonly Update[]): void {
  const named = new Set<string>()
  for (const { tuple } of updates) {
    const key = formatTuple(tuple)
    if (named.has(key)) throw new KeymakerError('invalid_argument', `tuple ${key} is named more than once in one write`)
    named.add(key)
  }
}

async function checkPrecondition(client: pg.ClientBase, { op, filter }: Precondition): Promise<void> {
  const params: unknown[] = []
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM tuples WHERE ${alive} AND ${filterClause(filter, params)}) AS found`,
    params,
  )
  if (onlyRow(rows, 'a precondition').found !== (op === 'must_exist')) {
    throw new KeymakerError('precondition_failed', `precondition ${op} ${JSON.stringify(filter)} failed`)
  }
}

async function deleteTuples(client: pg.ClientBase, revision: Revision, tuples: readonly Tuple[]): Promise<void> {
  await client.query(
    `UPDATE tuples t SET deleted_rev = $1 FROM ${givenTuples}
     WHERE (t.object_type, t.object_id, t.relation, t.subject_type, t.subject_id, t.subject_relation)
       = (given.object_type, given.object_id, given.relation, given.subject_type, given.subject_id, given.subject_relation)
       AND t.${alive}`,
    [revision, ...asColumns(tuples)],
  )
}

async function addTuples(client: pg.ClientBase, revision: Revision, updates: readonly Update[]): Promise<void> {
  const { rows } = await client.query<TupleRow>(
    `INSERT INTO tuples (${columns}, created_rev) SELECT ${columns}, $1::bigint FROM ${givenTuples}
     ON CONFLICT (${columns}) WHERE ${alive} DO NOTHING
     RETURNING ${columns}`,
    [revision, ...asColumns(updates.map(({ tuple }) => tuple))],
  )
  const inserted = new Set(rows.map((row) => formatTuple(toTuple(row))))
  const existing = updates.find(({ op, tuple }) => op === 'create' && !inserted.has(formatTuple(tuple)))
  if (existing) throw new KeymakerError('already_exists', `tuple ${formatTuple(existing.tuple)} already exists`)
}

export class TupleStore {
  private readonly sequenceRevision: boolean

  constructor(
    private readonly database: Database,
    private readonly planted: Planted,
  ) {
    this.sequenceRevision = planted.bugs.has('sequence-revision')
  }

  async prepare(): Promise<void> {
    if (this.sequenceRevision) await this.database.pool.query('CREATE SEQUENCE IF NOT EXISTS planted_revision_sequence')
  }

  async head(): Promise<Revision> {
    return this.readHead(this.database.pool)
  }

  async write(updates: readonly Update[], preconditions: readonly Precondition[] = []): Promise<Revision> {
    refuseRepeatedTuples(updates)
    return this.database.transaction('BEGIN ISOLATION LEVEL READ COMMITTED', async (client) => {
      const revision = await this.takeRevision(client)
      await this.planted.pause('write-after-revision')
      for (const precondition of preconditions) await checkPrecondition(client, precondition)
      const deleted = updates.filter(({ op }) => op === 'delete').map(({ tuple }) => tuple)
      if (deleted.length > 0) await deleteTuples(client, revision, deleted)
      const added = updates.filter(({ op }) => op !== 'delete')
      if (added.length > 0) await addTuples(client, revision, added)
      await client.query('INSERT INTO revisions (rev, written_at) SELECT $1::bigint, greatest(clock_timestamp(), max(written_at)) FROM revisions', [revision])
      await client.query('NOTIFY tuples_changed')
      return revision
    })
  }

  async read(filter: TupleFilter, snapshot: Revision, { after, limit }: Page): Promise<Tuple[]> {
    const params: unknown[] = [snapshot]
    const conditions = ['created_rev <= $1', 'deleted_rev > $1', filterClause(filter, params)]
    if (after)
      conditions.push(
        `(${columns}) > (${values(after)
          .map((value) => bind(params, value))
          .join(', ')})`,
      )
    const { rows } = await this.database.pool.query<TupleRow>(
      `SELECT ${columns} FROM tuples WHERE ${conditions.join(' AND ')} ORDER BY ${columns} LIMIT ${bind(params, limit)}`,
      params,
    )
    return rows.map(toTuple)
  }

  async readChanges(after: Revision, maxRevisions: number): Promise<{ changes: Change[]; through: Revision }> {
    return this.database.transaction('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', async (client) => {
      const head = await this.readHead(client)
      const furthest = after + BigInt(maxRevisions)
      const through = head < furthest ? head : furthest
      const { rows } = await client.query<TupleRow & { op: Change['op']; revision: string }>(
        `SELECT 'delete' AS op, deleted_rev AS revision, ${columns} FROM tuples
         WHERE deleted_rev > $1 AND deleted_rev <= $2 AND deleted_rev <> 9223372036854775807
         UNION ALL
         SELECT 'create', created_rev, ${columns} FROM tuples WHERE created_rev > $1 AND created_rev <= $2
         ORDER BY revision, op DESC, ${columns}`,
        [after, through],
      )
      return { changes: rows.map((row) => ({ revision: BigInt(row.revision), op: row.op, tuple: toTuple(row) })), through }
    })
  }

  private async takeRevision(client: pg.ClientBase): Promise<Revision> {
    const sql = this.sequenceRevision ? "SELECT nextval('planted_revision_sequence') AS rev" : 'UPDATE revision_head SET rev = rev + 1 RETURNING rev'
    const { rows } = await client.query<{ rev: string }>(sql)
    return BigInt(onlyRow(rows, 'taking a revision').rev)
  }

  private async readHead(queryable: pg.Pool | pg.ClientBase): Promise<Revision> {
    const sql = this.sequenceRevision ? 'SELECT coalesce(max(rev), 0) AS rev FROM revisions' : 'SELECT rev FROM revision_head'
    const { rows } = await queryable.query<{ rev: string }>(sql)
    return BigInt(onlyRow(rows, 'reading head').rev)
  }
}
