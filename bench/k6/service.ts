import http, { type Response } from 'k6/http'
import { readAtEdge, type Target } from './client.ts'
import { type Answer, type CheckQuestion, type FreshConsistency, writeTimedOut, writtenAtIn } from './keys.ts'
import { setting } from './measured.ts'

function answerIn(response: Response): Answer {
  if (response.status !== 200) return 'failed'
  const allowed = response.json('allowed')
  return typeof allowed === 'boolean' ? allowed : 'neither'
}

const bodyOf = (question: CheckQuestion, asked: FreshConsistency | undefined) =>
  JSON.stringify(asked === undefined ? question : { ...question, consistency: asked })

export function keymaker(): Target {
  const serviceUrl = setting('SERVICE_URL')
  const authorization = `Bearer ${setting('SERVICE_TOKEN')}`
  const headers = { 'content-type': 'application/json', authorization }
  const checkUrl = `${serviceUrl}/v1/check`
  return {
    protocol: 'http',
    connect: () => undefined,
    check: (question, asked, tags = {}) => answerIn(http.post(checkUrl, bodyOf(question, asked), { headers, tags })),
    checkAll: (questions) =>
      Promise.resolve(
        http.batch(questions.map((question) => ({ method: 'POST', url: checkUrl, body: bodyOf(question, undefined), params: { headers } }))).map(answerIn),
      ),
    write: (updates, tags) => {
      const response = http.post(`${serviceUrl}/v1/write`, JSON.stringify({ updates }), { headers, tags })
      return { ok: response.status === 200, writtenAt: writtenAtIn(response.status, response.body), timedOut: writeTimedOut(response.status, response.body) }
    },
    edge: (edge) => {
      readAtEdge(`${serviceUrl}/internal/stats`, { headers: { authorization } }, edge)
    },
  }
}
