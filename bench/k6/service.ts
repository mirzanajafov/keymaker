import { check } from 'k6'
import http from 'k6/http'
import type { WriteUpdate } from './keys.ts'
import { logEdge, setting } from './measured.ts'

export const serviceUrl = setting('SERVICE_URL')
const authorization = `Bearer ${setting('SERVICE_TOKEN')}`
export const headers = { 'content-type': 'application/json', authorization }

function statsAt(edge: 'before' | 'after'): void {
  const response = http.get(`${serviceUrl}/internal/stats`, { headers: { authorization } })
  logEdge(edge, response.status === 200 && typeof response.body === 'string' ? response.body : '')
}

export function askerFor(prefix: '' | 'DENIED_', allowed: boolean): () => void {
  const question = JSON.stringify({ resource: setting(`${prefix}RESOURCE`), permission: setting(`${prefix}PERMISSION`), subject: setting(`${prefix}SUBJECT`) })
  return () => {
    const response = http.post(`${serviceUrl}/v1/check`, question, { headers })
    check(response, { 'answered as the world says': (answer) => answer.status !== 200 || answer.json('allowed') === allowed })
  }
}

export const ask = askerFor('', setting('ALLOWED') === 'true')

export function toggledWriter(updatesFor: (present: boolean) => WriteUpdate[]): () => void {
  let present = false
  return () => {
    const response = http.post(`${serviceUrl}/v1/write`, JSON.stringify({ updates: updatesFor(present) }), { headers, tags: { kind: 'write' } })
    if (response.status === 200) present = !present
  }
}

export function edgeBefore(): void {
  statsAt('before')
}

export function edgeAfter(): void {
  statsAt('after')
}
