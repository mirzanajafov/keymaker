import http from 'k6/http'
import { logEdge, measuredOptions, setting, summarize } from './measured.ts'

const url = setting('URL')
const cpuUrl = setting('CPU_URL')
const authorization = `Bearer ${setting('SERVICE_TOKEN')}`

export const options = measuredOptions('hit', 'http')
export const handleSummary = summarize('http')

export const connect = () => undefined

export function hit(): void {
  http.get(url, { headers: { authorization } })
}

function cpuAt(edge: 'before' | 'after'): void {
  const response = http.get(cpuUrl, { headers: { authorization } })
  logEdge(edge, typeof response.body === 'string' ? response.body : '')
}

export function edgeBefore(): void {
  cpuAt('before')
}

export function edgeAfter(): void {
  cpuAt('after')
}
