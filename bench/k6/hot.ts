import { check } from 'k6'
import { SharedArray } from 'k6/data'
import exec from 'k6/execution'
import http from 'k6/http'
import { Trend } from 'k6/metrics'
import { hotDocuments, hotFolderDocuments, hotWarmUpDocument, oracleEvery, orgCheck } from './keys.ts'
import { isAnswer, itemAt, listIn } from './lists.ts'
import { countSetting, hotOptions, hotTarget, setting, summarizeHot } from './measured.ts'
import { headers, serviceUrl } from './service.ts'

export { edgeAfter, edgeBefore } from './service.ts'

const target = hotTarget()
const readsDir = setting('READS_DIR')
const warmUpUsersFrom = target === 'folder' ? countSetting('RATE') * countSetting('SECONDS') : 0
const burstMs = new Trend('burst_ms', true)
const documentAnswers = new SharedArray('hot-document', () =>
  listIn(readsDir, 'hot-document.json', (item): item is boolean[] => Array.isArray(item) && item.every(isAnswer)),
)
const folderAnswers = new SharedArray('hot-folder', () => listIn(readsDir, 'hot-folder.json', isAnswer))

export const options = hotOptions(target)
export const handleSummary = summarizeHot(target)

const checkOf = (document: string, user: number) => JSON.stringify(orgCheck([document, `u_${String(user)}`]))

export function warmUpHotDocument(): void {
  http.post(`${serviceUrl}/v1/check`, checkOf(hotWarmUpDocument, exec.scenario.iterationInTest), { headers })
  burstMs.add(Date.now() - exec.scenario.startTime)
}

export function askHotDocument(): void {
  const burst = countSetting('HOT_BURST')
  const user = exec.scenario.iterationInTest
  const response = http.post(`${serviceUrl}/v1/check`, checkOf(itemAt(hotDocuments, burst), user), { headers })
  burstMs.add(Date.now() - exec.scenario.startTime)
  if (user % oracleEvery !== 0) return
  const allowed = itemAt(itemAt(documentAnswers, burst), user / oracleEvery)
  check(response, { 'answered as the oracle says': (answer) => answer.status !== 200 || answer.json('allowed') === allowed })
}

export function askHotFolder(): void {
  const measured = exec.scenario.name === 'measured'
  const user = (measured ? 0 : warmUpUsersFrom) + exec.scenario.iterationInTest
  const responses = http.batch(
    hotFolderDocuments.map((document) => ({ method: 'POST', url: `${serviceUrl}/v1/check`, body: checkOf(document, user), params: { headers } })),
  )
  const answers = responses.filter((response) => response.status === 200).map((response) => response.json('allowed'))
  const allowed = measured ? itemAt(folderAnswers, user) : answers[0]
  check(answers, { 'answered alike for every document in the folder, as the oracle says': (all) => all.every((answer) => answer === allowed) })
}
