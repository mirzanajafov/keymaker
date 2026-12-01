export interface TupleUpdate {
  op: 'touch' | 'delete'
  tuple: string
}

export interface ObjectFilter {
  objectType: string
  objectId: string
}

export type Consistency = { mode: 'minimize_latency' | 'fully_consistent' } | { mode: 'at_least_as_fresh' | 'at_exact_snapshot'; zookie: string }

export interface CheckQuestion {
  resource: string
  permission: string
  subject: string
}

const coverages = ['covered', 'behind', 'pruned'] as const

export interface TraceNode {
  type: string
  relation: string
  objectIds: string[]
  allowed: string[]
  direct: string[]
  cached: string[]
  joined: string[]
  readCached: string[]
  readJoined: string[]
  index: (typeof coverages)[number] | undefined
  cte: boolean
  cut: string[]
  children: TraceNode[]
  ms: number
}

export interface CheckAnswer {
  allowed: boolean
  checkedAt: string
  trace: TraceNode | undefined
}

export type ExpandNode =
  | { kind: 'union' | 'intersection'; children: ExpandNode[] }
  | { kind: 'exclusion'; base: ExpandNode; subtracted: ExpandNode }
  | { kind: 'relation'; object: string; relation: string; subjects: string[]; usersets: ExpandNode[]; truncated: boolean }
  | { kind: 'permission'; object: string; permission: string; rewrite: ExpandNode }
  | { kind: 'arrow'; tupleset: string; target: string; through: ExpandNode[]; truncated: boolean }
  | { kind: 'cycle' | 'truncated'; object: string; relation: string }

export interface Read {
  tuples: string[]
  readAt: string
}

export interface Lookup {
  resourceIds: string[]
  lookedUpAt: string
}

interface Paging {
  items: 'tuples' | 'resourceIds'
  at: 'readAt' | 'lookedUpAt'
}

interface Page {
  items: string[]
  at: string
  cursor: string | null
}

const readPaging: Paging = { items: 'tuples', at: 'readAt' }
const lookupPaging: Paging = { items: 'resourceIds', at: 'lookedUpAt' }

export const largestWrite = 1000
const largestPage = 1000
const callTimeoutMs = 10_000

export class KeymakerUnavailable extends Error {}

export class RevisionExpired extends Error {}

export class Keymaker {
  constructor(
    private readonly url: string,
    private readonly serviceToken: string,
    private readonly timeoutMs = callTimeoutMs,
  ) {}

  async write(updates: readonly TupleUpdate[]): Promise<string> {
    const answer = await this.call('/v1/write', { updates })
    if (isRecord(answer) && typeof answer.writtenAt === 'string') return answer.writtenAt
    throw new Error('keymaker answered a write without writtenAt')
  }

  async tuplesOn(filter: ObjectFilter, consistency: Consistency = { mode: 'fully_consistent' }): Promise<Read> {
    const { items, at } = await this.everyPage('/v1/read', { filter }, consistency, readPaging)
    return { tuples: items, readAt: at }
  }

  async expand(resource: string, permission: string, consistency: Consistency): Promise<ExpandNode> {
    const answer = await this.call('/v1/expand', { resource, permission, consistency })
    if (isRecord(answer)) return expandNode(answer.tree)
    throw new Error('keymaker answered an expand without its tree')
  }

  async lookupResources(resourceType: string, permission: string, subject: string, consistency: Consistency): Promise<Lookup> {
    const { items, at } = await this.everyPage('/v1/lookup-resources', { resourceType, permission, subject }, consistency, lookupPaging)
    return { resourceIds: items, lookedUpAt: at }
  }

  async check(question: CheckQuestion, consistency: Consistency, { trace = false }: { trace?: boolean } = {}): Promise<CheckAnswer> {
    const answer = await this.call('/v1/check', { ...question, consistency, trace })
    if (isRecord(answer) && typeof answer.allowed === 'boolean' && typeof answer.checkedAt === 'string') {
      return { allowed: answer.allowed, checkedAt: answer.checkedAt, trace: answer.trace === undefined ? undefined : traceNode(answer.trace) }
    }
    throw new Error('keymaker answered a check without allowed and checkedAt')
  }

  private async everyPage(path: string, question: Record<string, unknown>, consistency: Consistency, paging: Paging): Promise<Omit<Page, 'cursor'>> {
    const first = pageOf(await this.call(path, { ...question, consistency, limit: largestPage }), path, paging)
    const items = [...first.items]
    let page = first
    while (page.cursor !== null) {
      page = pageOf(await this.call(path, { ...question, cursor: page.cursor, limit: largestPage }), path, paging)
      items.push(...page.items)
    }
    return { items, at: first.at }
  }

  private async call(path: string, body: unknown): Promise<unknown> {
    const timeout = new AbortController()
    const timer = setTimeout(() => {
      timeout.abort()
    }, this.timeoutMs)
    let response: Response
    let text: string
    try {
      response = await fetch(`${this.url}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.serviceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: timeout.signal,
      })
      text = await response.text()
    } catch (error) {
      const failure = timeout.signal.aborted ? `did not answer ${path} within ${String(this.timeoutMs)} ms` : `could not be reached for ${path}`
      throw new KeymakerUnavailable(`keymaker ${failure}`, { cause: error })
    } finally {
      clearTimeout(timer)
    }
    const answer = parsed(text)
    if (!response.ok) {
      const failure = `keymaker answered ${path} with ${String(response.status)}: ${failureOf(answer)}`
      if (response.status >= 500) throw new KeymakerUnavailable(failure)
      throw isRecord(answer) && answer.code === 'revision_expired' ? new RevisionExpired(failure) : new Error(failure)
    }
    if (answer === undefined) throw new Error(`keymaker answered ${path} with ${String(response.status)} and a body that is not JSON`)
    return answer
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function pageOf(answer: unknown, path: string, paging: Paging): Page {
  if (isRecord(answer)) {
    const items = answer[paging.items]
    const at = answer[paging.at]
    const cursor = answer.cursor
    if (isStrings(items) && typeof at === 'string' && (cursor === null || typeof cursor === 'string')) return { items, at, cursor }
  }
  throw new Error(`keymaker answered ${path} without its ${paging.items}, ${paging.at} and cursor`)
}

function traceNode(value: unknown): TraceNode {
  if (!isRecord(value)) throw notATraceNode()
  const { type, relation, index, cte, children, ms } = value
  if (typeof type !== 'string' || typeof relation !== 'string' || typeof cte !== 'boolean' || typeof ms !== 'number' || !Array.isArray(children)) {
    throw notATraceNode()
  }
  const coverage = coverages.find((known) => known === index)
  if (index !== undefined && coverage === undefined) throw notATraceNode()
  return {
    type,
    relation,
    objectIds: strings(value.objectIds, notATraceNode),
    allowed: strings(value.allowed, notATraceNode),
    direct: strings(value.direct, notATraceNode),
    cached: strings(value.cached, notATraceNode),
    joined: strings(value.joined, notATraceNode),
    readCached: strings(value.readCached, notATraceNode),
    readJoined: strings(value.readJoined, notATraceNode),
    index: coverage,
    cte,
    cut: strings(value.cut, notATraceNode),
    children: children.map((child: unknown) => traceNode(child)),
    ms,
  }
}

function expandNode(value: unknown): ExpandNode {
  if (!isRecord(value)) throw notAnExpandNode()
  const nodes = (list: unknown): ExpandNode[] => {
    if (!Array.isArray(list)) throw notAnExpandNode()
    return list.map((item: unknown) => expandNode(item))
  }
  switch (value.kind) {
    case 'union':
    case 'intersection':
      return { kind: value.kind, children: nodes(value.children) }
    case 'exclusion':
      return { kind: 'exclusion', base: expandNode(value.base), subtracted: expandNode(value.subtracted) }
    case 'relation':
      return {
        kind: 'relation',
        object: text(value.object, notAnExpandNode),
        relation: text(value.relation, notAnExpandNode),
        subjects: strings(value.subjects, notAnExpandNode),
        usersets: nodes(value.usersets),
        truncated: value.truncated === true,
      }
    case 'permission':
      return {
        kind: 'permission',
        object: text(value.object, notAnExpandNode),
        permission: text(value.permission, notAnExpandNode),
        rewrite: expandNode(value.rewrite),
      }
    case 'arrow':
      return {
        kind: 'arrow',
        tupleset: text(value.tupleset, notAnExpandNode),
        target: text(value.target, notAnExpandNode),
        through: nodes(value.through),
        truncated: value.truncated === true,
      }
    case 'cycle':
    case 'truncated':
      return { kind: value.kind, object: text(value.object, notAnExpandNode), relation: text(value.relation, notAnExpandNode) }
    default:
      throw notAnExpandNode()
  }
}

function strings(value: unknown, failure: () => Error): string[] {
  if (isStrings(value)) return value
  throw failure()
}

function text(value: unknown, failure: () => Error): string {
  if (typeof value === 'string') return value
  throw failure()
}

function notATraceNode(): Error {
  return new Error('keymaker answered a check with a trace node that is not one')
}

function notAnExpandNode(): Error {
  return new Error('keymaker answered an expand with a node that is not one')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function failureOf(answer: unknown): string {
  if (isRecord(answer) && typeof answer.code === 'string' && typeof answer.message === 'string') return `${answer.code}, ${answer.message}`
  return 'a body that is not a keymaker error'
}
