import http from 'k6/http'
import { writeUpdates } from './keys.ts'
import { setting, summarizeWrites, writeOptions } from './measured.ts'
import { askOnce, headers, serviceUrl, statsAt } from './service.ts'

const tuples = Number(setting('TUPLES'))
let present = false

export const options = writeOptions()
export const handleSummary = summarizeWrites

export function write(): void {
  const response = http.post(`${serviceUrl}/v1/write`, JSON.stringify({ updates: writeUpdates(__VU, tuples, present) }), { headers, tags: { kind: 'write' } })
  if (response.status === 200) present = !present
}

export function ask(): void {
  askOnce()
}

export function edgeBefore(): void {
  statsAt('before')
}

export function edgeAfter(): void {
  statsAt('after')
}
