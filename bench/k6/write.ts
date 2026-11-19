import http from 'k6/http'
import { writeUpdates } from './keys.ts'
import { setting, summarizeWrites, writeOptions } from './measured.ts'
import { headers, serviceUrl } from './service.ts'

export { ask, edgeAfter, edgeBefore } from './service.ts'

const tuples = Number(setting('TUPLES'))
let present = false

export const options = writeOptions()
export const handleSummary = summarizeWrites

export function write(): void {
  const response = http.post(`${serviceUrl}/v1/write`, JSON.stringify({ updates: writeUpdates(__VU, tuples, present) }), { headers, tags: { kind: 'write' } })
  if (response.status === 200) present = !present
}
