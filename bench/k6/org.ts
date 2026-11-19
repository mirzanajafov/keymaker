import { check } from 'k6'
import { SharedArray } from 'k6/data'
import exec from 'k6/execution'
import http from 'k6/http'
import { oracleEvery, orgCheck, orgGrant, type OrgPair } from './keys.ts'
import { numberSetting, orgOptions, setting, summarizeWrites, warmUpOf } from './measured.ts'
import { headers, serviceUrl, toggledWriter } from './service.ts'

export { edgeAfter, edgeBefore } from './service.ts'

const readsDir = setting('READS_DIR')

function listIn<T>(file: string, is: (item: unknown) => item is T): T[] {
  const parsed: unknown = JSON.parse(open(`${readsDir}/${file}`))
  if (!Array.isArray(parsed) || !parsed.every(is)) throw new Error(`${readsDir}/${file} isn't the list the runner writes`)
  return parsed
}

function itemAt<T>(items: readonly T[], index: number): T {
  const item = items[index]
  if (item === undefined) throw new Error(`there is no item ${String(index)} among ${String(items.length)}`)
  return item
}

const questions = new SharedArray('questions', () =>
  listIn('questions.json', (item): item is OrgPair => Array.isArray(item) && item.length === 2 && item.every((part) => typeof part === 'string')),
)
const expected = new SharedArray('expected', () => listIn('expected.json', (item) => typeof item === 'boolean'))
const folders = new SharedArray('folders', () => listIn('folders.json', (item) => typeof item === 'string'))
const warmUpFrom = numberSetting('RATE') * numberSetting('SECONDS')

export const options = orgOptions()
export const handleSummary = summarizeWrites

export function ask(): void {
  const index = ((exec.scenario.name === warmUpOf('reads') ? warmUpFrom : 0) + exec.scenario.iterationInTest) % questions.length
  const response = http.post(`${serviceUrl}/v1/check`, JSON.stringify(orgCheck(itemAt(questions, index))), { headers })
  if (index % oracleEvery !== 0) return
  const allowed = itemAt(expected, index / oracleEvery)
  check(response, { 'answered as the oracle says': (answer) => answer.status !== 200 || answer.json('allowed') === allowed })
}

let granted = ''

export const write = toggledWriter((present) => {
  if (!present) granted = itemAt(folders, exec.scenario.iterationInTest % folders.length)
  return orgGrant(__VU, granted, present)
})
