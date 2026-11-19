import http from 'k6/http'
import { type ChurnMode, churnModes, churnUpdates } from './keys.ts'
import { churnOptions, setting, summarizeWrites } from './measured.ts'
import { headers, serviceUrl } from './service.ts'

export { ask, edgeAfter, edgeBefore } from './service.ts'

function churnMode(asked: string): ChurnMode {
  const mode = churnModes.find((candidate) => candidate === asked)
  if (mode === undefined) throw new Error(`CHURN must be one of ${churnModes.join(', ')}, got ${asked}`)
  return mode
}

const mode = churnMode(setting('CHURN'))
const group = setting('CHURN_GROUP')
let present = false

export const options = churnOptions()
export const handleSummary = summarizeWrites

export function write(): void {
  const response = http.post(`${serviceUrl}/v1/write`, JSON.stringify({ updates: churnUpdates(mode, __VU, group, present) }), {
    headers,
    tags: { kind: 'write' },
  })
  if (response.status === 200) present = !present
}
