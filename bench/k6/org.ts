import { check } from 'k6'
import { SharedArray } from 'k6/data'
import exec from 'k6/execution'
import { phasesOf, toggledWriter } from './client.ts'
import {
  answeredAs,
  type FreshConsistency,
  freshCheckAfter,
  orgCheck,
  orgGrant,
  type OrgPair,
  orgQuestionRange,
  orgSampled,
  type QuestionKind,
} from './keys.ts'
import { isSample, itemAt, listIn } from './lists.ts'
import { countSetting, orgMode, orgOptions, setting, summarizeOrg, warmUpOf } from './measured.ts'
import { targetFromSettings } from './target.ts'

const target = targetFromSettings()
const readsDir = setting('READS_DIR')

const questions = new SharedArray('questions', () =>
  listIn(readsDir, 'questions.json', (item): item is OrgPair => Array.isArray(item) && item.length === 2 && item.every((part) => typeof part === 'string')),
)
const expected = new SharedArray('expected', () => listIn(readsDir, 'expected.json', isSample))
const folders = new SharedArray('folders', () => listIn(readsDir, 'folders.json', (item) => typeof item === 'string'))
const mode = orgMode()
const consistency = { mode }
const asking = {
  rate: countSetting('RATE'),
  freshRate: countSetting('FRESH_RATE'),
  seconds: countSetting('SECONDS'),
  warmUpSeconds: countSetting('WARM_UP_SECONDS'),
}

export const { connect, edgeBefore, edgeAfter } = phasesOf(target)

export const options = orgOptions(asking, target.protocol)
export const handleSummary = summarizeOrg(target.protocol)

const scenarios = { plain: 'reads', fresh: 'fresh' } as const

function askAt(kind: QuestionKind, asked: FreshConsistency, tags: Record<string, string>): void {
  const phase = exec.scenario.name === warmUpOf(scenarios[kind]) ? 'warmUp' : 'measured'
  const index = (orgQuestionRange(asking, kind, phase).from + exec.scenario.iterationInTest) % questions.length
  const answer = target.check(orgCheck(itemAt(questions, index)), asked, tags)
  if (!orgSampled(asking, index)) return
  const allowed = itemAt(expected, index)
  check(answer, { 'answered as the oracle says': (given) => answeredAs(given, allowed) })
}

export function ask(): void {
  askAt('plain', consistency, {})
}

function grantingIn(writer: 'writer' | 'fresh', tags?: Record<string, string>) {
  let folder = ''
  return toggledWriter(
    target,
    (present) => {
      if (!present) folder = itemAt(folders, exec.scenario.iterationInTest % folders.length)
      return orgGrant(`${writer}_${String(__VU)}`, folder, present)
    },
    tags,
  )
}

export const write = grantingIn('writer')

const freshWrite = grantingIn('fresh', { fresh: 'write' })

export function askFresh(): void {
  const asked = freshCheckAfter(mode, freshWrite().writtenAt)
  if (asked !== undefined) askAt('fresh', asked, { fresh: 'check' })
}
