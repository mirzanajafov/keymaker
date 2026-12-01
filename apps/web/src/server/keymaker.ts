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

interface Page {
  items: string[]
  cursor: string | null
}

export const largestWrite = 1000
const largestPage = 1000
const callTimeoutMs = 10_000
const zookieBytes = 13
const zookieRevisionAt = 5

export class KeymakerUnavailable extends Error {}

export function revisionOf(zookie: string): bigint {
  const bytes = Buffer.from(zookie, 'base64url')
  if (bytes.length !== zookieBytes) throw new Error(`'${zookie}' is not a zookie`)
  return bytes.readBigUInt64BE(zookieRevisionAt)
}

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

  tuplesOn(filter: ObjectFilter): Promise<string[]> {
    return this.everyPage('/v1/read', { filter }, { mode: 'fully_consistent' }, 'tuples')
  }

  lookupResources(resourceType: string, permission: string, subject: string, consistency: Consistency): Promise<string[]> {
    return this.everyPage('/v1/lookup-resources', { resourceType, permission, subject }, consistency, 'resourceIds')
  }

  async check(question: CheckQuestion, consistency: Consistency, { trace = false }: { trace?: boolean } = {}): Promise<CheckAnswer> {
    const answer = await this.call('/v1/check', { ...question, consistency, trace })
    if (isRecord(answer) && typeof answer.allowed === 'boolean' && typeof answer.checkedAt === 'string') {
      return { allowed: answer.allowed, checkedAt: answer.checkedAt, trace: answer.trace === undefined ? undefined : traceNode(answer.trace) }
    }
    throw new Error('keymaker answered a check without allowed and checkedAt')
  }

  private async everyPage(path: string, question: Record<string, unknown>, consistency: Consistency, field: 'tuples' | 'resourceIds'): Promise<string[]> {
    const items: string[] = []
    let page = pageOf(await this.call(path, { ...question, consistency, limit: largestPage }), path, field)
    items.push(...page.items)
    while (page.cursor !== null) {
      page = pageOf(await this.call(path, { ...question, cursor: page.cursor, limit: largestPage }), path, field)
      items.push(...page.items)
    }
    return items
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
      throw response.status >= 500 ? new KeymakerUnavailable(failure) : new Error(failure)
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

function pageOf(answer: unknown, path: string, field: 'tuples' | 'resourceIds'): Page {
  if (isRecord(answer)) {
    const items = answer[field]
    const cursor = answer.cursor
    if (isStrings(items) && (cursor === null || typeof cursor === 'string')) return { items, cursor }
  }
  throw new Error(`keymaker answered ${path} without its ${field} and cursor`)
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
    objectIds: strings(value.objectIds),
    allowed: strings(value.allowed),
    direct: strings(value.direct),
    cached: strings(value.cached),
    joined: strings(value.joined),
    readCached: strings(value.readCached),
    readJoined: strings(value.readJoined),
    index: coverage,
    cte,
    cut: strings(value.cut),
    children: children.map((child: unknown) => traceNode(child)),
    ms,
  }
}

function strings(value: unknown): string[] {
  if (isStrings(value)) return value
  throw notATraceNode()
}

function notATraceNode(): Error {
  return new Error('keymaker answered a check with a trace node that is not one')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function failureOf(answer: unknown): string {
  if (isRecord(answer) && answer.code !== undefined && answer.message !== undefined) return `${String(answer.code)}, ${String(answer.message)}`
  return 'a body that is not a keymaker error'
}
