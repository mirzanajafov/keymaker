import { check } from 'k6'
import { SharedArray } from 'k6/data'
import exec from 'k6/execution'
import { Trend } from 'k6/metrics'
import { phasesOf } from './client.ts'
import { answeredAs, hotDocuments, hotFolderBatches, hotFolderDocuments, hotUser, hotWarmUpDocument, oracleEvery, orgCheck } from './keys.ts'
import { isAnswer, itemAt, listIn } from './lists.ts'
import { countSetting, hotOptions, hotTarget, setting, summarizeHot } from './measured.ts'
import { targetFromSettings } from './target.ts'

const target = targetFromSettings()
const hot = hotTarget()
const readsDir = setting('READS_DIR')
const burstMs = new Trend('burst_ms', true)
const documentAnswers = new SharedArray('hot-document', () =>
  listIn(readsDir, 'hot-document.json', (item): item is boolean[] => Array.isArray(item) && item.every(isAnswer)),
)
const folderAnswers = new SharedArray('hot-folder', () => listIn(readsDir, 'hot-folder.json', isAnswer))

export const { connect, edgeBefore, edgeAfter } = phasesOf(target)

export const options = hotOptions(hot, target.protocol)
export const handleSummary = summarizeHot(hot, target.protocol)

const questionOf = (document: string, user: number) => orgCheck([document, hotUser(user)])

export function warmUpHotDocument(): void {
  target.check(questionOf(hotWarmUpDocument, exec.scenario.iterationInTest), undefined)
  burstMs.add(Date.now() - exec.scenario.startTime)
}

export function askHotDocument(): void {
  const burst = countSetting('HOT_BURST')
  const user = exec.scenario.iterationInTest
  const answer = target.check(questionOf(itemAt(hotDocuments, burst), user), undefined)
  burstMs.add(Date.now() - exec.scenario.startTime)
  if (user % oracleEvery !== 0) return
  const allowed = itemAt(itemAt(documentAnswers, burst), user / oracleEvery)
  check(answer, { 'answered as the oracle says': (given) => answeredAs(given, allowed) })
}

export async function askHotFolder(): Promise<void> {
  const measured = exec.scenario.name === 'measured'
  const user = (measured ? 0 : hotFolderBatches) + exec.scenario.iterationInTest
  const answers = (await target.checkAll(hotFolderDocuments.map((document) => questionOf(document, user)))).filter((answer) => answer !== 'failed')
  if (!measured) burstMs.add(Date.now() - exec.scenario.startTime)
  const allowed = measured ? itemAt(folderAnswers, user) : answers[0]
  check(answers, {
    'answered alike for every document in the folder, as the oracle says': (all) => all.every((answer) => answer === allowed && answer !== 'neither'),
  })
}
