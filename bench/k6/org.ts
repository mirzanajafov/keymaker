import { check } from 'k6'
import { SharedArray } from 'k6/data'
import exec from 'k6/execution'
import http from 'k6/http'
import { oracleEvery, orgCheck, orgGrant, type OrgPair, orgQuestionAt } from './keys.ts'
import { isAnswer, itemAt, listIn } from './lists.ts'
import { countSetting, orgOptions, setting, summarizeOrg, warmUpOf } from './measured.ts'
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
const asking = {
  rate: countSetting('RATE'),
  freshRate: countSetting('FRESH_RATE'),
  seconds: countSetting('SECONDS'),
  warmUpSeconds: countSetting('WARM_UP_SECONDS'),
}

export const options = orgOptions()
export const handleSummary = summarizeOrg

const scenarios = { plain: 'reads', fresh: 'fresh' } as const

function askAt(kind: 'plain' | 'fresh', asked: Record<string, unknown>, tags: Record<string, string>): void {
  const phase = exec.scenario.name === warmUpOf(scenarios[kind]) ? 'warmUp' : 'measured'
  const index = orgQuestionAt(asking, kind, phase, exec.scenario.iterationInTest) % questions.length
  const response = http.post(`${serviceUrl}/v1/check`, JSON.stringify({ ...orgCheck(itemAt(questions, index)), consistency: asked }), { headers, tags })
  if (index % oracleEvery !== 0) return
  const allowed = itemAt(expected, index / oracleEvery)
  check(response, { 'answered as the oracle says': (answer) => answer.status !== 200 || answer.json('allowed') === allowed })
}

export function ask(): void {
  askAt('plain', consistency, {})
}

function grantingIn(writer: 'writer' | 'fresh', tags?: Record<string, string>) {
  let folder = ''
  return toggledWriter((present) => {
    if (!present) folder = itemAt(folders, exec.scenario.iterationInTest % folders.length)
    return orgGrant(`${writer}_${String(__VU)}`, folder, present)
  }, tags)
}

export const write = grantingIn('writer')

const freshWrite = grantingIn('fresh', { fresh: 'write' })

export function askFresh(): void {
  const written = freshWrite()
  if (written.status !== 200) return
  const asked = mode === 'minimize_latency' ? { mode: 'at_least_as_fresh', zookie: written.json('writtenAt') } : consistency
  askAt('fresh', asked, { fresh: 'check' })
}
