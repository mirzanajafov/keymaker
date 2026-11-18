import http from 'k6/http'
import { logEdge, measuredOptions, setting, summarize } from './measured.ts'

const url = setting('URL')
const authorization = `Bearer ${setting('SERVICE_TOKEN')}`

export const options = measuredOptions('hit')
export const handleSummary = summarize

export function hit(): void {
  http.get(url, { headers: { authorization } })
}

export function edgeBefore(): void {
  logEdge('before', '')
}

export function edgeAfter(): void {
  logEdge('after', '')
}
