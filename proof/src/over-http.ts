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

export class OverHttp implements Transport {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly epoch: number,
  ) {}

  async write(updates: Update[]): Promise<Revision> {
    const body = await this.post('/v1/write', { updates: updates.map(({ op, tuple }) => ({ op, tuple: formatTuple(tuple) })) })
    return revisionOf(body.writtenAt, 'writtenAt')
  }

  async check({ objectType, objectId, permission, subject }: CheckQuestion, consistency: RecordedConsistency): Promise<Checked> {
    const body = await this.post('/v1/check', {
      resource: `${objectType}:${objectId}`,
      permission,
      subject: formatSubject(subject),
      consistency: apiConsistency(consistency, this.epoch),
    })
    if (typeof body.allowed !== 'boolean') throw new Error(`a check answered without allowed: ${JSON.stringify(body)}`)
    return { allowed: body.allowed, snapshot: revisionOf(body.checkedAt, 'checkedAt'), chosenBy: undefined }
  }

  async read(filter: TupleFilter, consistency: RecordedConsistency, limit: number): Promise<Read> {
    const body = await this.post('/v1/read', { filter, consistency: apiConsistency(consistency, this.epoch), limit })
    return { snapshot: revisionOf(body.readAt, 'readAt'), tuples: textsOf(body.tuples, 'tuples').map(parseTuple) }
  }

  async expand({ objectType, objectId, permission }: ExpandQuestion, consistency: RecordedConsistency): Promise<Expanded> {
    const body = await this.post('/v1/expand', { resource: `${objectType}:${objectId}`, permission, consistency: apiConsistency(consistency, this.epoch) })
    if (typeof body.truncated !== 'boolean') throw new Error(`an expand answered without truncated: ${JSON.stringify(body)}`)
    return { snapshot: revisionOf(body.expandedAt, 'expandedAt'), tree: expandNodeOf(body.tree), truncated: body.truncated }
  }

  async lookupPage(request: Record<string, unknown>): Promise<LookupPage> {
    const body = await this.post('/v1/lookup-resources', request)
    const cursor = body.cursor === null ? null : textOf(body.cursor, 'cursor')
    return { resourceIds: textsOf(body.resourceIds, 'resourceIds'), lookedUpAt: textOf(body.lookedUpAt, 'lookedUpAt'), cursor }
  }

  async watch(query: WatchQuery): Promise<Watched> {
    const body = await this.answer(
      await fetch(`${this.url}/v1/watch?${new URLSearchParams({ after: query.after, waitMs: query.waitMs }).toString()}`, { headers: this.headers() }),
    )
    const changes = listOf(body.changes, 'changes').map((item) => {
      const change = fieldsOf(item, 'a change')
      return { revision: textOf(change.revision, "a change's revision"), op: changeOpOf(change.op), tuple: textOf(change.tuple, "a change's tuple") }
    })
    return { page: { changes, next: textOf(body.next, 'next') }, woken: undefined }
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}` }
  }

  private async post(path: string, request: unknown): Promise<Fields> {
    const response = await fetch(`${this.url}${path}`, {
      method: 'POST',
      headers: { ...this.headers(), 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    return this.answer(response)
  }

  private async answer(response: Response): Promise<Fields> {
    const body = fieldsOf(await response.json(), `the answer to ${response.url}`)
    if (response.ok) return body
    throw new ServiceFailure(textOf(body.code, "a failure's code"), textOf(body.message, "a failure's message"))
  }
}
