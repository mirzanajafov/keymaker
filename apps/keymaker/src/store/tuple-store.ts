import { KeymakerError } from '../errors.ts'
import type { Planted } from '../planted/planted.ts'
import type { TupleShape } from '../schema/conformance.ts'
import type { RelationRef } from '../schema/schema.ts'
import { type Database, noStatementTimeout, type Queryable } from './database.ts'
import type { Listener } from './listener.ts'
import { alive, visibleAt } from './tuple-sql.ts'
import { type Change, formatTuple, type Precondition, type Revision, type Tuple, type TupleFilter, type Update } from './tuples.ts'

const tupleColumns = [
  ['objectType', 'object_type'],
  ['objectId', 'object_id'],
  ['relation', 'relation'],
  ['subjectType', 'subject_type'],
  ['subjectId', 'subject_id'],
  ['subjectRelation', 'subject_relation'],
] as const satisfies readonly (readonly [keyof Tuple, string])[]
const columns = tupleColumns.map(([, column]) => column).join(', ')
const byColumns = tupleColumns.map(([, column]) => `${column} COLLATE "C"`).join(', ')
const givenTuples = `unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) AS given (${columns})`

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

export interface Epoch {
  epoch: number
  startedAfter: Revision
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

export interface ChangesRead {
  changes: Change[]
  through: Revision
}

export interface RevisionStamp {
  revision: Revision
  writtenAtMs: number
}

export interface StampedChangesRead extends ChangesRead {
  stamps: RevisionStamp[]
}

async function changesIn(queryable: Queryable, after: Revision, through: Revision, maxChanges: number | undefined): Promise<Change[]> {
  const rows = await queryable.query<TupleRow & { op: Change['op']; revision: string }>(
    `SELECT * FROM (
       SELECT 'delete' AS op, deleted_rev AS revision, ${columns} FROM tuples
       WHERE deleted_rev > $1 AND deleted_rev <= $2 AND deleted_rev <> 9223372036854775807
       UNION ALL
       SELECT 'create', created_rev, ${columns} FROM tuples WHERE created_rev > $1 AND created_rev <= $2
     ) AS changes
     ORDER BY revision, op DESC, ${byColumns}
     LIMIT $3`,
    [after, through, maxChanges === undefined ? null : maxChanges + 1],
  )
  return rows.map((row) => ({ revision: BigInt(row.revision), op: row.op, tuple: toTuple(row) }))
}

async function stampsIn(queryable: Queryable, after: Revision, through: Revision): Promise<RevisionStamp[]> {
  const rows = await queryable.query<{ rev: string; ms: number }>(
    'SELECT rev, extract(epoch FROM written_at)::float8 * 1000 AS ms FROM revisions WHERE rev > $1 AND rev <= $2 ORDER BY rev',
    [after, through],
  )
  return rows.map(({ rev, ms }) => ({ revision: BigInt(rev), writtenAtMs: ms }))
}

async function wholeRevisions(queryable: Queryable, after: Revision, through: Revision, maxChanges: number | undefined): Promise<ChangesRead> {
  const changes = await changesIn(queryable, after, through, maxChanges)
  const firstLeftOut = maxChanges === undefined ? undefined : changes.at(maxChanges)
  if (!firstLeftOut) return { changes, through }
  const whole = changes.filter(({ revision }) => revision < firstLeftOut.revision)
  if (whole.length > 0) return { changes: whole, through: firstLeftOut.revision - 1n }
  return { changes: await changesIn(queryable, after, firstLeftOut.revision, undefined), through: firstLeftOut.revision }
}

function values(tuple: Tuple): string[] {
  return tupleColumns.map(([field]) => tuple[field])
}

function asColumns(tuples: readonly Tuple[]): string[][] {
  return tupleColumns.map(([field]) => tuples.map((tuple) => tuple[field]))
}

function bind(params: unknown[], value: unknown): string {
  params.push(value)
  return `$${String(params.length)}`
}

function filterClause(filter: TupleFilter, params: unknown[]): string {
  return tupleColumns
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

function revisionIn(rows: { rev: string }[], what: string): Revision {
  return BigInt(onlyRow(rows, what).rev)
}

export async function takeRevision(transaction: Queryable): Promise<Revision> {
  return revisionIn(await transaction.query('UPDATE revision_head SET rev = rev + 1 RETURNING rev'), 'taking a revision')
}

export async function recordRevision(transaction: Queryable, revision: Revision): Promise<void> {
  await transaction.query('INSERT INTO revisions (rev, written_at) SELECT $1::bigint, greatest(clock_timestamp(), max(written_at)) FROM revisions', [revision])
  await transaction.query('NOTIFY tuples_changed')
}

function refuseRepeatedTuples(updates: readonly Update[]): void {
  const named = new Set<string>()
  for (const { tuple } of updates) {
    const key = formatTuple(tuple)
    if (named.has(key)) throw new KeymakerError('invalid_argument', `tuple ${key} is named more than once in one write`)
    named.add(key)
  }
}

async function checkPrecondition(transaction: Queryable, { op, filter }: Precondition): Promise<void> {
  const params: unknown[] = []
  const rows = await transaction.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM tuples WHERE ${alive} AND ${filterClause(filter, params)}) AS found`,
    params,
  )
  if (onlyRow(rows, 'a precondition').found !== (op === 'must_exist')) {
    throw new KeymakerError('precondition_failed', `precondition ${op} ${JSON.stringify(filter)} failed`)
  }
}

async function deleteTuples(transaction: Queryable, revision: Revision, tuples: readonly Tuple[]): Promise<void> {
  await transaction.query(
    `UPDATE tuples t SET deleted_rev = $1 FROM ${givenTuples}
     WHERE (t.object_type, t.object_id, t.relation, t.subject_type, t.subject_id, t.subject_relation)
       = (given.object_type, given.object_id, given.relation, given.subject_type, given.subject_id, given.subject_relation)
       AND t.${alive}`,
    [revision, ...asColumns(tuples)],
  )
}

async function addTuples(transaction: Queryable, revision: Revision, updates: readonly Update[]): Promise<void> {
  const rows = await transaction.query<TupleRow>(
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
  private readonly skipsHorizonInRead: boolean
  private readonly readsHeadLate: boolean

  constructor(
    private readonly database: Database,
    private readonly planted: Planted,
  ) {
    this.sequenceRevision = planted.bugs.has('sequence-revision')
    this.skipsHorizonInRead = planted.bugs.has('gc-past-index')
    this.readsHeadLate = planted.bugs.has('watch-head-read-late')
  }

  async head(): Promise<Revision> {
    return this.readHead(this.database)
  }

  async write(updates: readonly Update[], preconditions: readonly Precondition[] = []): Promise<Revision> {
    refuseRepeatedTuples(updates)
    return this.database.transaction('read committed', async (transaction) => {
      const revision = await this.nextRevision(transaction)
      if (this.planted.pause) await this.planted.pause('write-after-revision', String(revision))
      for (const precondition of preconditions) await checkPrecondition(transaction, precondition)
      const deleted = updates.filter(({ op }) => op === 'delete').map(({ tuple }) => tuple)
      if (deleted.length > 0) await deleteTuples(transaction, revision, deleted)
      const added = updates.filter(({ op }) => op !== 'delete')
      if (added.length > 0) await addTuples(transaction, revision, added)
      await recordRevision(transaction, revision)
      return revision
    })
  }

  async read(filter: TupleFilter, snapshot: Revision, { after, limit }: Page): Promise<Tuple[]> {
    const params: unknown[] = [snapshot]
    const conditions = [visibleAt('$1'), filterClause(filter, params)]
    if (after)
      conditions.push(
        `(${columns}) > (${values(after)
          .map((value) => bind(params, value))
          .join(', ')})`,
      )
    const rows = await this.database.query<TupleRow>(
      `SELECT ${columns} FROM tuples WHERE ${conditions.join(' AND ')} ORDER BY ${columns} LIMIT ${bind(params, limit)}`,
      params,
    )
    return rows.map(toTuple)
  }

  async readChanges(after: Revision, maxRevisions: number, stamped: boolean): Promise<StampedChangesRead> {
    return this.changesAfter(after, maxRevisions, undefined, false, async (queryable, read) => ({
      ...read,
      stamps: stamped && read.through > after ? await stampsIn(queryable, after, read.through) : [],
    }))
  }

  async readChangesUpTo(after: Revision, maxRevisions: number, maxChanges: number): Promise<ChangesRead> {
    return this.changesAfter(after, maxRevisions, maxChanges, true, (_queryable, read) => Promise.resolve(read))
  }

  private async changesAfter<T>(
    after: Revision,
    maxRevisions: number,
    maxChanges: number | undefined,
    held: boolean,
    inTheSameRead: (queryable: Queryable, read: ChangesRead) => Promise<T>,
  ): Promise<T> {
    if (this.readsHeadLate) return inTheSameRead(this.database, await this.readChangesThenHead(after, maxRevisions, maxChanges, held))
    return this.database.transaction('repeatable read, read only', async (transaction) => {
      const head = await this.readHead(transaction)
      await this.refuseOutsideTheLog(transaction, after, head)
      if (held && this.planted.pause) await this.planted.pause('during-change-read', String(after))
      if (after === head) return inTheSameRead(transaction, { changes: [], through: head })
      const furthest = after + BigInt(maxRevisions)
      return inTheSameRead(transaction, await wholeRevisions(transaction, after, head < furthest ? head : furthest, maxChanges))
    })
  }

  private async readChangesThenHead(after: Revision, maxRevisions: number, maxChanges: number | undefined, held: boolean): Promise<ChangesRead> {
    const furthest = after + BigInt(maxRevisions)
    const read = await wholeRevisions(this.database, after, furthest, maxChanges)
    if (held && this.planted.pause) await this.planted.pause('during-change-read', String(after))
    const head = await this.readHead(this.database)
    await this.refuseOutsideTheLog(this.database, after, head)
    return read.through < furthest ? read : { changes: read.changes, through: head < furthest ? head : furthest }
  }

  private async refuseOutsideTheLog(queryable: Queryable, after: Revision, head: Revision): Promise<void> {
    if (after > head) throw new KeymakerError('revision_from_future', `revision ${String(after)} is above head ${String(head)}`)
    if (this.skipsHorizonInRead) return
    const horizon = await this.readHorizon(queryable)
    if (after < horizon)
      throw new KeymakerError('revision_expired', `changes after revision ${String(after)} may be gone, since the GC horizon is ${String(horizon)}`)
  }

  async readGroupLike(relations: readonly RelationRef[], timeoutMs: number): Promise<{ tuples: Tuple[]; at: Revision }> {
    return this.database.transaction(
      'repeatable read, read only',
      async (transaction) => {
        const at = await this.readHead(transaction)
        const rows = await transaction.query<TupleRow>(
          `SELECT ${columns} FROM tuples WHERE ${visibleAt('$1')} AND (object_type, relation) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
          [at, relations.map(({ type }) => type), relations.map(({ relation }) => relation)],
        )
        return { tuples: rows.map(toTuple), at }
      },
      timeoutMs,
    )
  }

  async onChanges(notify: () => void): Promise<Listener> {
    return this.database.listen('tuples_changed', notify)
  }

  async storedShapes(): Promise<TupleShape[]> {
    return this.database.transaction(
      'repeatable read, read only',
      async (transaction) => {
        const rows = await transaction.query<{ object_type: string; relation: string; subject_type: string; subject_relation: string }>(
          'SELECT DISTINCT object_type, relation, subject_type, subject_relation FROM tuples ORDER BY 1, 2, 3, 4',
        )
        return rows.map((row) => ({
          objectType: row.object_type,
          relation: row.relation,
          subjectType: row.subject_type,
          subjectRelation: row.subject_relation,
        }))
      },
      noStatementTimeout,
    )
  }

  async quantizedRevision(quantumMs: number): Promise<{ boundary: Date; now: Date; revision: Revision }> {
    const rows = await this.database.query<{ boundary: Date; now: Date; rev: string }>(
      `WITH n AS (SELECT clock_timestamp() AS now),
            w AS (SELECT now, date_bin($1::interval, now, timestamptz 'epoch') AS boundary FROM n)
       SELECT w.boundary, w.now, (SELECT coalesce(max(rev), 0) FROM revisions WHERE written_at <= w.boundary) AS rev FROM w`,
      [`${String(quantumMs)} milliseconds`],
    )
    const { boundary, now, rev } = onlyRow(rows, 'the quantized revision')
    return { boundary, now, revision: BigInt(rev) }
  }

  async horizon(): Promise<Revision> {
    return this.readHorizon(this.database)
  }

  async newestWrittenBefore(windowMs: number): Promise<Revision> {
    const rows = await this.database.query<{ rev: string }>(
      'SELECT coalesce(max(rev), 0) AS rev FROM revisions WHERE written_at <= clock_timestamp() - $1::interval',
      [`${String(windowMs)} milliseconds`],
    )
    return revisionIn(rows, 'the newest revision older than the GC window')
  }

  async raiseHorizon(to: Revision): Promise<void> {
    await this.database.query('UPDATE gc_horizon SET rev = $1 WHERE rev < $1', [to])
  }

  async collectTuples(horizon: Revision, limit: number): Promise<number> {
    const rows = await this.database.query(
      `DELETE FROM tuples WHERE ctid = ANY(ARRAY(SELECT ctid FROM tuples WHERE deleted_rev <= $1 AND NOT (${alive}) LIMIT $2)) RETURNING 1`,
      [horizon, limit],
    )
    return rows.length
  }

  async collectRevisions(horizon: Revision, limit: number): Promise<number> {
    const rows = await this.database.query(
      'DELETE FROM revisions WHERE rev = ANY(ARRAY(SELECT rev FROM revisions WHERE rev < $1 ORDER BY rev LIMIT $2)) RETURNING 1',
      [horizon, limit],
    )
    return rows.length
  }

  async epochs(): Promise<Epoch[]> {
    const rows = await this.database.query<{ epoch: number; started_after_rev: string }>('SELECT epoch, started_after_rev FROM epochs ORDER BY epoch')
    return rows.map((row) => ({ epoch: row.epoch, startedAfter: BigInt(row.started_after_rev) }))
  }

  private async nextRevision(transaction: Queryable): Promise<Revision> {
    if (!this.sequenceRevision) return takeRevision(transaction)
    await transaction.query('CREATE SEQUENCE IF NOT EXISTS planted_revision_sequence')
    return revisionIn(await transaction.query("SELECT nextval('planted_revision_sequence') AS rev"), 'taking a revision from the planted sequence')
  }

  private async readHorizon(queryable: Queryable): Promise<Revision> {
    return revisionIn(await queryable.query('SELECT rev FROM gc_horizon'), 'reading the GC horizon')
  }

  private async readHead(queryable: Queryable): Promise<Revision> {
    const sql = this.sequenceRevision ? 'SELECT coalesce(max(rev), 0) AS rev FROM revisions' : 'SELECT rev FROM revision_head'
    return revisionIn(await queryable.query(sql), 'reading head')
  }
}
