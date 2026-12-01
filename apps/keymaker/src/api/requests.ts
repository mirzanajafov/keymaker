import { createHash } from 'node:crypto'
import { decodeZookie, InvalidZookie, type Zookie } from '@keymaker/zookie'
import type { CheckQuestion } from '../check/checker.ts'
import type { Consistency } from '../check/snapshots.ts'
import { KeymakerError } from '../errors.ts'
import type { LookupQuestion } from '../lookup/lookup.ts'
import { namePattern } from '../schema/schema.ts'
import type { Precondition, SubjectRef, Tuple, TupleFilter, Update } from '../store/tuples.ts'
import { longestWaitMs } from '../watch/watch.ts'

type Body = Record<string, unknown>

const idPattern = /^[A-Za-z0-9_/-]{1,128}$/
const maxUpdates = 1000
const maxPreconditions = 100
const defaultPageLimit = 100
const maxPageLimit = 1000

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

export interface ExpandRequest {
  objectType: string
  objectId: string
  permission: string
  consistency: Consistency
}

export interface WatchRequest {
  after: Zookie
  waitMs: number
}

export interface LookupRequest {
  question: LookupQuestion
  consistency: Consistency
  after: string | undefined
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

function zookie(value: unknown, what: string): Zookie {
  const token = text(value, what)
  try {
    return decodeZookie(token)
  } catch (error) {
    if (error instanceof InvalidZookie) throw invalid(error.message)
    throw error
  }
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

export function parseTuple(value: unknown): Tuple {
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
  if (mode === 'at_least_as_fresh' || mode === 'at_exact_snapshot') return { mode, zookie: zookie(consistency.zookie, 'consistency.zookie') }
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

function digestOf(fields: readonly (string | undefined)[]): string {
  return createHash('sha256')
    .update(JSON.stringify(fields.map((value) => value ?? null)))
    .digest('base64url')
    .slice(0, 22)
}

function filterDigest({ objectType, objectId, relation, subjectType, subjectId, subjectRelation }: TupleFilter): string {
  return digestOf([objectType, objectId, relation, subjectType, subjectId, subjectRelation])
}

function questionDigest({ resourceType, permission, subject }: LookupQuestion): string {
  return digestOf([resourceType, permission, subject.type, subject.id, subject.relation])
}

function encodeCursor(at: string, after: string, digest: string): string {
  return Buffer.from(JSON.stringify({ at, after, digest })).toString('base64url')
}

export function readCursor(readAt: string, last: string, filter: TupleFilter): string {
  return encodeCursor(readAt, last, filterDigest(filter))
}

export function lookupCursor(lookedUpAt: string, last: string, question: LookupQuestion): string {
  return encodeCursor(lookedUpAt, last, questionDigest(question))
}

function decodeCursor(value: unknown, digest: string, madeFor: string): { consistency: Consistency; after: string } {
  const cursorText = text(value, 'cursor')
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(cursorText, 'base64url').toString('utf8'))
  } catch {
    throw invalid(`'${cursorText}' is not a cursor`)
  }
  const cursor = body(decoded, 'the cursor', ['at', 'after', 'digest'])
  if (cursor.digest !== digest) throw invalid(`the cursor was made for a different ${madeFor}`)
  return { consistency: { mode: 'at_exact_snapshot', zookie: zookie(cursor.at, 'cursor.at') }, after: text(cursor.after, 'cursor.after') }
}

function pageLimit(value: unknown): number {
  const limit = value ?? defaultPageLimit
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > maxPageLimit) {
    throw invalid(`limit must be an integer from 1 to ${String(maxPageLimit)}`)
  }
  return limit
}

export function parseRead(value: unknown): ReadRequest {
  const request = body(value, 'the read', ['filter', 'consistency', 'cursor', 'limit'])
  const limit = pageLimit(request.limit)
  const filter = parseFilter(request.filter)
  if (request.cursor === undefined) return { filter, consistency: parseConsistency(request.consistency), after: undefined, limit }
  if (request.consistency !== undefined) throw invalid('a read with a cursor reads the snapshot of the first page, so it takes no consistency')
  const { consistency, after } = decodeCursor(request.cursor, filterDigest(filter), 'filter')
  return { filter, consistency, after: parseTuple(after), limit }
}

export function parseWatch(value: unknown): WatchRequest {
  const request = body(value, 'the watch', ['after', 'waitMs'])
  const raw = request.waitMs === undefined ? String(longestWaitMs) : text(request.waitMs, 'waitMs')
  const waitMs = Number(raw)
  if (!/^\d+$/.test(raw) || waitMs > longestWaitMs) throw invalid(`waitMs must be an integer from 0 to ${String(longestWaitMs)}`)
  return { after: zookie(request.after, 'after'), waitMs }
}

export function parseExpand(value: unknown): ExpandRequest {
  const request = body(value, 'the expand', ['resource', 'permission', 'consistency'])
  const { type: objectType, id: objectId } = parseObject(text(request.resource, 'resource'), 'resource')
  return { objectType, objectId, permission: name(text(request.permission, 'permission'), 'permission'), consistency: parseConsistency(request.consistency) }
}

export function parseLookup(value: unknown): LookupRequest {
  const request = body(value, 'the lookup', ['resourceType', 'permission', 'subject', 'consistency', 'cursor', 'limit'])
  const limit = pageLimit(request.limit)
  const question = {
    resourceType: name(text(request.resourceType, 'resourceType'), 'resourceType'),
    permission: name(text(request.permission, 'permission'), 'permission'),
    subject: parseSubject(text(request.subject, 'subject')),
  }
  if (request.cursor === undefined) return { question, consistency: parseConsistency(request.consistency), after: undefined, limit }
  if (request.consistency !== undefined) throw invalid('a lookup with a cursor reads the snapshot of the first page, so it takes no consistency')
  const { consistency, after } = decodeCursor(request.cursor, questionDigest(question), 'question')
  return { question, consistency, after: id(after, 'cursor.after'), limit }
}
