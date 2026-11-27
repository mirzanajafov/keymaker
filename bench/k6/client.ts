import { check } from 'k6'
import http from 'k6/http'
import { Counter } from 'k6/metrics'
import { type Answer, answeredAs, type CheckQuestion, type FreshConsistency, type WriteUpdate } from './keys.ts'
import { logEdge, type Protocol, setting } from './measured.ts'

export interface Written {
  ok: boolean
  writtenAt: string | undefined
  timedOut: boolean
}

export interface Target {
  protocol: Protocol
  connect(): void
  check(question: CheckQuestion, asked: FreshConsistency | undefined, tags?: Record<string, string>): Answer
  checkAll(questions: readonly CheckQuestion[]): Promise<Answer[]>
  write(updates: readonly WriteUpdate[], tags: Record<string, string>): Written
  edge(edge: 'before' | 'after'): void
}

export interface ExpectedQuestion {
  question: CheckQuestion
  allowed: boolean
}

const timedOutWrites = new Counter('timed_out_writes')

export function questionFrom(prefix: '' | 'DENIED_'): ExpectedQuestion {
  return {
    question: { resource: setting(`${prefix}RESOURCE`), permission: setting(`${prefix}PERMISSION`), subject: setting(`${prefix}SUBJECT`) },
    allowed: setting(`${prefix}ALLOWED`) === 'true',
  }
}

export function askerFor(target: Target, { question, allowed }: ExpectedQuestion): () => void {
  return () => {
    check(target.check(question, undefined), { 'answered as the world says': (answer) => answeredAs(answer, allowed) })
  }
}

export function toggledWriter(
  target: Target,
  updatesFor: (present: boolean) => WriteUpdate[],
  tags: Record<string, string> = { kind: 'write' },
): () => Written {
  let present = false
  return () => {
    const written = target.write(updatesFor(present), tags)
    if (written.ok) present = !present
    if (written.timedOut) timedOutWrites.add(1, tags)
    return written
  }
}

export function phasesOf(target: Target): { connect: () => void; edgeBefore: () => void; edgeAfter: () => void } {
  return {
    connect: () => {
      target.connect()
    },
    edgeBefore: () => {
      target.edge('before')
    },
    edgeAfter: () => {
      target.edge('after')
    },
  }
}

export function readAtEdge(url: string, params: { headers?: Record<string, string> }, edge: 'before' | 'after'): void {
  const response = http.get(url, params)
  logEdge(edge, response.status === 200 && typeof response.body === 'string' ? response.body : '')
}
