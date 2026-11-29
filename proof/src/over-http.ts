import type { LookupPage } from '@keymaker/service/api/lookup-page'
import { parseTuple } from '@keymaker/service/api/requests'
import type { CheckQuestion } from '@keymaker/service/check/checker'
import { decodeZookie } from '@keymaker/service/check/zookie'
import type { ExpandNode } from '@keymaker/service/lookup/expander'
import { type Change, formatSubject, formatTuple, type Revision, type TupleFilter, type Update } from '@keymaker/service/store/tuples'
import type { ExpandQuestion, RecordedConsistency } from './history.ts'
import { apiConsistency, type Checked, type Expanded, type Read, type Transport, type Watched, type WatchQuery } from './transport.ts'

export class ServiceFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ServiceFailure'
  }
}

type Fields = Record<string, unknown>

function fieldsOf(value: unknown, what: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} is not an object: ${JSON.stringify(value)}`)
  return { ...value }
}

function textOf(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new Error(`${what} is not a string: ${JSON.stringify(value)}`)
  return value
}

function listOf(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what} is not a list: ${JSON.stringify(value)}`)
  return value
}

function textsOf(value: unknown, what: string): string[] {
  return listOf(value, what).map((item) => textOf(item, `an item of ${what}`))
}

function revisionOf(value: unknown, what: string): Revision {
  return decodeZookie(textOf(value, what)).revision
}

function truncatedOf(fields: Fields): { truncated?: true } {
  return fields.truncated === true ? { truncated: true } : {}
}

function expandNodeOf(value: unknown): ExpandNode {
  const fields = fieldsOf(value, 'an expand node')
  const nodes = (field: string) => listOf(fields[field], `an expand node's ${field}`).map(expandNodeOf)
  const text = (field: string) => textOf(fields[field], `an expand node's ${field}`)
  const kind = fields.kind
  switch (kind) {
    case 'union':
    case 'intersection':
      return { kind, children: nodes('children') }
    case 'exclusion':
      return { kind, base: expandNodeOf(fields.base), subtracted: expandNodeOf(fields.subtracted) }
    case 'relation':
      return {
        kind,
        object: text('object'),
        relation: text('relation'),
        subjects: textsOf(fields.subjects, 'subjects'),
        usersets: nodes('usersets'),
        ...truncatedOf(fields),
      }
    case 'permission':
      return { kind, object: text('object'), permission: text('permission'), rewrite: expandNodeOf(fields.rewrite) }
    case 'arrow':
      return { kind, tupleset: text('tupleset'), target: text('target'), through: nodes('through'), ...truncatedOf(fields) }
    case 'cycle':
    case 'truncated':
      return { kind, object: text('object'), relation: text('relation') }
    default:
      throw new Error(`an expand node has no known kind: ${JSON.stringify(value)}`)
  }
}

function changeOpOf(value: unknown): Change['op'] {
  if (value === 'create' || value === 'delete') return value
  throw new Error(`a change's op is neither create nor delete: ${JSON.stringify(value)}`)
}

function fromAnswer<T>(path: string, read: () => T): T {
  try {
    return read()
  } catch (error) {
    throw new Error(`the answer to ${path} is malformed: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

export class OverHttp implements Transport {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly epoch: number,
  ) {}

  async write(updates: Update[]): Promise<Revision> {
    return this.ask('/v1/write', { updates: updates.map(({ op, tuple }) => ({ op, tuple: formatTuple(tuple) })) }, (body) =>
      revisionOf(body.writtenAt, 'writtenAt'),
    )
  }

  async check({ objectType, objectId, permission, subject }: CheckQuestion, consistency: RecordedConsistency): Promise<Checked> {
    const request = { resource: `${objectType}:${objectId}`, permission, subject: formatSubject(subject), consistency: apiConsistency(consistency, this.epoch) }
    return this.ask('/v1/check', request, (body) => {
      if (typeof body.allowed !== 'boolean') throw new Error(`allowed is not true or false: ${JSON.stringify(body.allowed)}`)
      return { allowed: body.allowed, snapshot: revisionOf(body.checkedAt, 'checkedAt'), chosenBy: undefined }
    })
  }

  async read(filter: TupleFilter, consistency: RecordedConsistency, limit: number): Promise<Read> {
    return this.ask('/v1/read', { filter, consistency: apiConsistency(consistency, this.epoch), limit }, (body) => ({
      snapshot: revisionOf(body.readAt, 'readAt'),
      tuples: textsOf(body.tuples, 'tuples').map(parseTuple),
    }))
  }

  async expand({ objectType, objectId, permission }: ExpandQuestion, consistency: RecordedConsistency): Promise<Expanded> {
    const request = { resource: `${objectType}:${objectId}`, permission, consistency: apiConsistency(consistency, this.epoch) }
    return this.ask('/v1/expand', request, (body) => {
      if (typeof body.truncated !== 'boolean') throw new Error(`truncated is not true or false: ${JSON.stringify(body.truncated)}`)
      return { snapshot: revisionOf(body.expandedAt, 'expandedAt'), tree: expandNodeOf(body.tree), truncated: body.truncated }
    })
  }

  async lookupPage(request: Record<string, unknown>): Promise<LookupPage> {
    return this.ask('/v1/lookup-resources', request, (body) => ({
      resourceIds: textsOf(body.resourceIds, 'resourceIds'),
      lookedUpAt: textOf(body.lookedUpAt, 'lookedUpAt'),
      cursor: body.cursor === null ? null : textOf(body.cursor, 'cursor'),
    }))
  }

  async watch({ after, waitMs }: WatchQuery): Promise<Watched> {
    return this.ask(`/v1/watch?${new URLSearchParams({ after, waitMs }).toString()}`, undefined, (body) => {
      const changes = listOf(body.changes, 'changes').map((item) => {
        const change = fieldsOf(item, 'a change')
        return { revision: textOf(change.revision, "a change's revision"), op: changeOpOf(change.op), tuple: textOf(change.tuple, "a change's tuple") }
      })
      return { page: { changes, next: textOf(body.next, 'next') }, woken: undefined }
    })
  }

  private async ask<T>(path: string, request: unknown, read: (body: Fields) => T): Promise<T> {
    const headers = { authorization: `Bearer ${this.token}` }
    const response = await fetch(
      `${this.url}${path}`,
      request === undefined ? { headers } : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(request) },
    )
    const answer = await response.text()
    const route = path.split('?')[0] ?? path
    const body = fromAnswer(route, () => {
      const parsed: unknown = JSON.parse(answer)
      return fieldsOf(parsed, 'its body')
    })
    if (!response.ok) throw fromAnswer(route, () => new ServiceFailure(textOf(body.code, 'its code'), textOf(body.message, 'its message')))
    return fromAnswer(route, () => read(body))
  }
}
