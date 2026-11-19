import { check } from 'k6'
import { SharedArray } from 'k6/data'
import exec from 'k6/execution'
import http from 'k6/http'
import { oracleEvery, orgCheck, orgGrant, type OrgPair } from './keys.ts'
import { isAnswer, itemAt, listIn } from './lists.ts'
import { countSetting, orgOptions, setting, summarizeWrites, warmUpOf } from './measured.ts'
import { headers, serviceUrl, toggledWriter } from './service.ts'

export { edgeAfter, edgeBefore } from './service.ts'

const readsDir = setting('READS_DIR')

const questions = new SharedArray('questions', () =>
  listIn(readsDir, 'questions.json', (item): item is OrgPair => Array.isArray(item) && item.length === 2 && item.every((part) => typeof part === 'string')),
)
const expected = new SharedArray('expected', () => listIn(readsDir, 'expected.json', isAnswer))
const folders = new SharedArray('folders', () => listIn(readsDir, 'folders.json', (item) => typeof item === 'string'))
const mode = setting('CONSISTENCY')
if (mode !== 'minimize_latency' && mode !== 'fully_consistent') throw new Error(`CONSISTENCY must be minimize_latency or fully_consistent, got "${mode}"`)
const consistency = { mode }
const warmUpFrom = countSetting('RATE') * countSetting('SECONDS')

export const options = orgOptions()
export const handleSummary = summarizeWrites

export function ask(): void {
  const index = ((exec.scenario.name === warmUpOf('reads') ? warmUpFrom : 0) + exec.scenario.iterationInTest) % questions.length
  const response = http.post(`${serviceUrl}/v1/check`, JSON.stringify({ ...orgCheck(itemAt(questions, index)), consistency }), { headers })
  if (index % oracleEvery !== 0) return
  const allowed = itemAt(expected, index / oracleEvery)
  check(response, { 'answered as the oracle says': (answer) => answer.status !== 200 || answer.json('allowed') === allowed })
}

let granted = ''

export const write = toggledWriter((present) => {
  if (!present) granted = itemAt(folders, exec.scenario.iterationInTest % folders.length)
  return orgGrant(__VU, granted, present)
})
