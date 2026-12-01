export interface TupleUpdate {
  op: 'touch' | 'delete'
  tuple: string
}

export interface ObjectFilter {
  objectType: string
  objectId: string
}

export const largestWrite = 1000
const largestReadPage = 1000
const callTimeoutMs = 10_000

export class KeymakerUnavailable extends Error {}

export class Keymaker {
  constructor(
    private readonly url: string,
    private readonly serviceToken: string,
    private readonly timeoutMs = callTimeoutMs,
  ) {}

  async write(updates: readonly TupleUpdate[]): Promise<string> {
    const answer = await this.call('/v1/write', { updates })
    if (typeof answer === 'object' && answer !== null && 'writtenAt' in answer && typeof answer.writtenAt === 'string') return answer.writtenAt
    throw new Error('keymaker answered a write without writtenAt')
  }

  async tuplesOn(filter: ObjectFilter): Promise<string[]> {
    const tuples: string[] = []
    let page = readPage(await this.call('/v1/read', { filter, consistency: { mode: 'fully_consistent' }, limit: largestReadPage }))
    tuples.push(...page.tuples)
    while (page.cursor !== null) {
      page = readPage(await this.call('/v1/read', { filter, cursor: page.cursor, limit: largestReadPage }))
      tuples.push(...page.tuples)
    }
    return tuples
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

function readPage(answer: unknown): { tuples: string[]; cursor: string | null } {
  if (typeof answer === 'object' && answer !== null && 'tuples' in answer && 'cursor' in answer && isStrings(answer.tuples)) {
    if (answer.cursor === null || typeof answer.cursor === 'string') return { tuples: answer.tuples, cursor: answer.cursor }
  }
  throw new Error('keymaker answered a read without its tuples and cursor')
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function failureOf(answer: unknown): string {
  if (typeof answer === 'object' && answer !== null && 'code' in answer && 'message' in answer) return `${String(answer.code)}, ${String(answer.message)}`
  return 'a body that is not a keymaker error'
}
