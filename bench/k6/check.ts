import { check } from 'k6'
import http from 'k6/http'
import { logEdge, measuredOptions, setting, summarize } from './measured.ts'

const serviceUrl = setting('SERVICE_URL')
const authorization = `Bearer ${setting('SERVICE_TOKEN')}`
const allowed = setting('ALLOWED') === 'true'
const question = JSON.stringify({ resource: setting('RESOURCE'), permission: setting('PERMISSION'), subject: setting('SUBJECT') })

export const options = measuredOptions('ask')
export const handleSummary = summarize

export function ask(): void {
  const response = http.post(`${serviceUrl}/v1/check`, question, { headers: { 'content-type': 'application/json', authorization } })
  check(response, { 'answered as the world says': (answer) => answer.status !== 200 || answer.json('allowed') === allowed })
}

function statsAt(edge: 'before' | 'after'): void {
  const response = http.get(`${serviceUrl}/internal/stats`, { headers: { authorization } })
  logEdge(edge, response.status === 200 && typeof response.body === 'string' ? response.body : '')
}

export function edgeBefore(): void {
  statsAt('before')
}

export function edgeAfter(): void {
  statsAt('after')
}
