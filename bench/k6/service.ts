import { check } from 'k6'
import http, { type Response } from 'k6/http'
import { Counter } from 'k6/metrics'
import { type WriteUpdate, writeTimedOut } from './keys.ts'
import { logEdge, setting } from './measured.ts'

export const serviceUrl = setting('SERVICE_URL')
const authorization = `Bearer ${setting('SERVICE_TOKEN')}`
export const headers = { 'content-type': 'application/json', authorization }
const timedOutWrites = new Counter('timed_out_writes')

function statsAt(edge: 'before' | 'after'): void {
  const response = http.get(`${serviceUrl}/internal/stats`, { headers: { authorization } })
  logEdge(edge, response.status === 200 && typeof response.body === 'string' ? response.body : '')
}

export interface Question {
  body: string
  allowed: boolean
}

export function questionFrom(prefix: '' | 'DENIED_'): Question {
  return {
    body: JSON.stringify({ resource: setting(`${prefix}RESOURCE`), permission: setting(`${prefix}PERMISSION`), subject: setting(`${prefix}SUBJECT`) }),
    allowed: setting(`${prefix}ALLOWED`) === 'true',
  }
}

export function askerFor({ body, allowed }: Question): () => void {
  return () => {
    const response = http.post(`${serviceUrl}/v1/check`, body, { headers })
    check(response, { 'answered as the world says': (answer) => answer.status !== 200 || answer.json('allowed') === allowed })
  }
}

export function toggledWriter(updatesFor: (present: boolean) => WriteUpdate[], tags: Record<string, string> = { kind: 'write' }): () => Response {
  let present = false
  return () => {
    const response = http.post(`${serviceUrl}/v1/write`, JSON.stringify({ updates: updatesFor(present) }), { headers, tags })
    if (response.status === 200) present = !present
    if (writeTimedOut(response.status, response.body)) timedOutWrites.add(1, tags)
    return response
  }
}

export function edgeBefore(): void {
  statsAt('before')
}

export function edgeAfter(): void {
  statsAt('after')
}
