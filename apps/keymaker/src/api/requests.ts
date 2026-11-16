import { createHash } from 'node:crypto'
import type { CheckQuestion } from '../check/checker.ts'
import type { Consistency } from '../check/snapshots.ts'
import { decodeZookie } from '../check/zookie.ts'
import { KeymakerError } from '../errors.ts'
import { namePattern } from '../schema/schema.ts'
import type { Precondition, SubjectRef, Tuple, TupleFilter, Update } from '../store/tuples.ts'

type Body = Record<string, unknown>

const idPattern = /^[A-Za-z0-9_/-]{1,128}$/
const maxUpdates = 1000
const maxPreconditions = 100
const defaultReadLimit = 100
const maxReadLimit = 1000

export interface CheckRequest {
  question: CheckQuestion
  consistency: Consistency
  trace: boolean
}

export interface WriteRequest {
  updates: Update[]
  preconditions: Precondition[]
}

export interface ReadRequest {
  filter: TupleFilter
  consistency: Consistency
  after: Tuple | undefined
  limit: number
}

function invalid(message: string): KeymakerError {
  return new KeymakerError('invalid_argument', message)
}

function isBody(value: unknown): value is Body {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function body(value: unknown, what: string, fields: readonly string[]): Body {
  if (!isBody(value)) throw invalid(`${what} must be a JSON object`)
  const unknown = Object.keys(value).find((field) => !fields.includes(field))
  if (unknown !== undefined) throw invalid(`${what} has an unknown field '${unknown}'`)
  return value
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string') throw invalid(`${what} must be a string`)
  return value
}

function name(value: string, what: string): string {
  if (!namePattern.test(value)) throw invalid(`${what} '${value}' is not a valid name`)
  return value
}

function id(value: string, what: string): string {
  if (!idPattern.test(value)) throw invalid(`${what} '${value}' is not a valid object id`)
  return value
}

function list(value: unknown, what: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw invalid(`${what} must be an array`)
  if (value.length > max) throw invalid(`${what} can hold at most ${String(max)} items, got ${String(value.length)}`)
  return value
}

function parseObject(value: string, what: string): { type: string; id: string } {
  const [type, objectId, ...rest] = value.split(':')
  if (type === undefined || objectId === undefined || rest.length > 0) throw invalid(`${what} '${value}' must look like type:id`)
  return { type: name(type, `${what}'s type`), id: id(objectId, `${what}'s id`) }
}

function parseSubject(value: string): SubjectRef {
  const [object = '', relation, ...rest] = value.split('#')
  if (rest.length > 0) throw invalid(`subject '${value}' must look like type:id or type:id#relation`)
  return { ...parseObject(object, 'subject'), relation: relation === undefined ? '' : name(relation, "subject's relation") }
}

function parseTuple(value: unknown): Tuple {
  const tuple = text(value, 'tuple')
  const [resource = '', subject, ...rest] = tuple.split('@')
  const [object = '', relation, ...more] = resource.split('#')
  if (subject === undefined || relation === undefined || rest.length > 0 || more.length > 0) {
    throw invalid(`tuple '${tuple}' must look like type:id#relation@type:id or type:id#relation@type:id#relation`)
  }
  const { type: objectType, id: objectId } = parseObject(object, 'resource')
  const { type: subjectType, id: subjectId, relation: subjectRelation } = parseSubject(subject)
  return { objectType, objectId, relation: name(relation, 'relation'), subjectType, subjectId, subjectRelation }
}

function parseConsistency(value: unknown): Consistency {
  if (value === undefined) return { mode: 'minimize_latency' }
  const consistency = body(value, 'consistency', ['mode', 'zookie'])
  const mode = text(consistency.mode, 'consistency.mode')
  if (mode === 'minimize_latency' || mode === 'fully_consistent') {
    if (consistency.zookie !== undefined) throw invalid(`consistency mode ${mode} takes no zookie`)
    return { mode }
  }
  if (mode === 'at_least_as_fresh' || mode === 'at_exact_snapshot') return { mode, zookie: decodeZookie(text(consistency.zookie, 'consistency.zookie')) }
  throw invalid(`consistency mode '${mode}' isn't one of minimize_latency, at_least_as_fresh, fully_consistent, at_exact_snapshot`)
}

function parseFilter(value: unknown): TupleFilter {
  const filter = body(value, 'filter', ['objectType', 'objectId', 'relation', 'subjectType', 'subjectId', 'subjectRelation'])
  const optional = (field: string, check: (raw: string, what: string) => string) =>
    filter[field] === undefined ? undefined : check(text(filter[field], `filter.${field}`), `filter.${field}`)
  return {
    objectType: name(text(filter.objectType, 'filter.objectType'), 'filter.objectType'),
    objectId: optional('objectId', id),
    relation: optional('relation', name),
    subjectType: optional('subjectType', name),
    subjectId: optional('subjectId', id),
    subjectRelation: optional('subjectRelation', (raw, what) => (raw === '' ? raw : name(raw, what))),
  }
}

export function parseCheck(value: unknown): CheckRequest {
  const request = body(value, 'the check', ['resource', 'permission', 'subject', 'consistency', 'trace'])
  const { type: objectType, id: objectId } = parseObject(text(request.resource, 'resource'), 'resource')
  if (request.trace !== undefined && typeof request.trace !== 'boolean') throw invalid('trace must be true or false')
  return {
    question: {
      objectType,
      objectId,
      permission: name(text(request.permission, 'permission'), 'permission'),
      subject: parseSubject(text(request.subject, 'subject')),
    },
    consistency: parseConsistency(request.consistency),
    trace: request.trace === true,
  }
}

export function parseWrite(value: unknown): WriteRequest {
  const request = body(value, 'the write', ['updates', 'preconditions'])
  const updates = list(request.updates, 'updates', maxUpdates).map((item): Update => {
    const update = body(item, 'an update', ['op', 'tuple'])
    const op = text(update.op, 'update.op')
    if (op !== 'create' && op !== 'touch' && op !== 'delete') throw invalid(`update op '${op}' isn't one of create, touch, delete`)
    return { op, tuple: parseTuple(update.tuple) }
  })
  if (updates.length === 0) throw invalid('updates must hold at least one update')
  const preconditions = list(request.preconditions ?? [], 'preconditions', maxPreconditions).map((item): Precondition => {
    const precondition = body(item, 'a precondition', ['op', 'filter'])
    const op = text(precondition.op, 'precondition.op')
    if (op !== 'must_exist' && op !== 'must_not_exist') throw invalid(`precondition op '${op}' isn't one of must_exist, must_not_exist`)
    return { op, filter: parseFilter(precondition.filter) }
  })
  return { updates, preconditions }
}

function filterDigest({ objectType, objectId, relation, subjectType, subjectId, subjectRelation }: TupleFilter): string {
  const fields = [objectType, objectId, relation, subjectType, subjectId, subjectRelation].map((value) => value ?? null)
  return createHash('sha256').update(JSON.stringify(fields)).digest('base64url').slice(0, 22)
}

export function encodeCursor(readAt: string, last: string, filter: TupleFilter): string {
  return Buffer.from(JSON.stringify({ readAt, after: last, filter: filterDigest(filter) })).toString('base64url')
}

function decodeCursor(value: unknown, filter: TupleFilter): { consistency: Consistency; after: Tuple } {
  const cursorText = text(value, 'cursor')
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(cursorText, 'base64url').toString('utf8'))
  } catch {
    throw invalid(`'${cursorText}' is not a cursor`)
  }
  const cursor = body(decoded, 'the cursor', ['readAt', 'after', 'filter'])
  if (cursor.filter !== filterDigest(filter)) throw invalid('the cursor was made for a different filter')
  return { consistency: { mode: 'at_exact_snapshot', zookie: decodeZookie(text(cursor.readAt, 'cursor.readAt')) }, after: parseTuple(cursor.after) }
}

export function parseRead(value: unknown): ReadRequest {
  const request = body(value, 'the read', ['filter', 'consistency', 'cursor', 'limit'])
  const limit = request.limit ?? defaultReadLimit
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > maxReadLimit) {
    throw invalid(`limit must be an integer from 1 to ${String(maxReadLimit)}`)
  }
  const filter = parseFilter(request.filter)
  if (request.cursor === undefined) return { filter, consistency: parseConsistency(request.consistency), after: undefined, limit }
  if (request.consistency !== undefined) throw invalid('a read with a cursor reads the snapshot of the first page, so it takes no consistency')
  return { filter, ...decodeCursor(request.cursor, filter), limit }
}
