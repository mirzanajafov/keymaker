import { createServer, type RequestListener } from 'node:http'
import { text } from 'node:stream/consumers'
import { encodeZookie } from '@keymaker/service/check/zookie'
import { describe, expect, it } from 'vitest'
import { Keymaker, KeymakerUnavailable, revisionOf } from '../src/server/keymaker.ts'
import { listening } from './support/servers.ts'

const serviceToken = 'a-service-token-only-these-tests-use'

async function aKeymakerAnswering(answer: RequestListener, timeoutMs?: number): Promise<Keymaker> {
  return new Keymaker(`http://127.0.0.1:${String(await listening(createServer(answer)))}`, serviceToken, timeoutMs)
}

async function anUnreachableKeymaker(): Promise<Keymaker> {
  const dropping = createServer()
  dropping.on('connection', (socket) => socket.destroy())
  return new Keymaker(`http://127.0.0.1:${String(await listening(dropping))}`, serviceToken)
}

function answeringInTurn(answers: readonly unknown[], received: unknown[]): RequestListener {
  return (request, response) => {
    void text(request).then((body) => {
      received.push(JSON.parse(body))
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answers[received.length - 1]))
    })
  }
}

const noSources = { direct: [], cached: [], joined: [], readCached: [], readJoined: [], cte: false, cut: [] }
const groupStep = {
  type: 'group',
  relation: 'member',
  objectIds: ['k7f2q9/eng'],
  allowed: ['k7f2q9/eng'],
  ...noSources,
  index: 'covered',
  children: [],
  ms: 0.2,
}
const walk = { type: 'document', relation: 'view', objectIds: ['k7f2q9/roadmap'], allowed: ['k7f2q9/roadmap'], ...noSources, children: [groupStep], ms: 1.8 }
const bobViewsRoadmap = { resource: 'document:k7f2q9/roadmap', permission: 'view', subject: 'user:k7f2q9/bob' }

function answering(status: number, body: string): RequestListener {
  return (_request, response) => {
    response.writeHead(status).end(body)
  }
}

describe("the demo's keymaker client", () => {
  it.each([
    {
      what: 'an HTML page',
      answer: answering(502, '<html>Bad Gateway</html>'),
      failure: 'keymaker answered /v1/write with 502: a body that is not a keymaker error',
    },
    { what: 'an empty body', answer: answering(503, ''), failure: 'keymaker answered /v1/write with 503: a body that is not a keymaker error' },
    {
      what: 'its own error',
      answer: answering(400, JSON.stringify({ code: 'invalid_argument', message: 'updates must hold at least one update' })),
      failure: 'keymaker answered /v1/write with 400: invalid_argument, updates must hold at least one update',
    },
    { what: 'a success that is not JSON', answer: answering(200, 'ok'), failure: 'keymaker answered /v1/write with 200 and a body that is not JSON' },
  ])('names the path and the status when keymaker answers with $what', async ({ answer, failure }) => {
    const keymaker = await aKeymakerAnswering(answer)

    await expect(keymaker.write([])).rejects.toThrow(failure)
  })

  it('names the path and the timeout when keymaker does not answer in time', async () => {
    const keymaker = await aKeymakerAnswering(() => undefined, 50)

    await expect(keymaker.write([])).rejects.toThrow('keymaker did not answer /v1/write within 50 ms')
  })

  it('names the path when keymaker cannot be reached', async () => {
    await expect((await anUnreachableKeymaker()).write([])).rejects.toThrow('keymaker could not be reached for /v1/write')
  })

  it('asks for a check at its consistency and reads back the walk that answered it', async () => {
    const received: unknown[] = []
    const keymaker = await aKeymakerAnswering(answeringInTurn([{ allowed: true, checkedAt: 'AQ', trace: walk }], received))

    const answer = await keymaker.check(bobViewsRoadmap, { mode: 'at_least_as_fresh', zookie: 'AQ' }, { trace: true })

    expect(answer).toEqual({ allowed: true, checkedAt: 'AQ', trace: walk })
    expect(received).toEqual([{ ...bobViewsRoadmap, consistency: { mode: 'at_least_as_fresh', zookie: 'AQ' }, trace: true }])
  })

  it('refuses a walk with a step that is not one', async () => {
    const broken = { ...walk, children: [{ ...groupStep, cut: 'none' }] }
    const keymaker = await aKeymakerAnswering(answeringInTurn([{ allowed: true, checkedAt: 'AQ', trace: broken }], []))

    await expect(keymaker.check(bobViewsRoadmap, { mode: 'fully_consistent' }, { trace: true })).rejects.toThrow('a trace node that is not one')
  })

  it('follows every page of a lookup, sending its consistency only with the first', async () => {
    const received: unknown[] = []
    const pages = [
      { resourceIds: ['k7f2q9/budget'], lookedUpAt: 'AQ', cursor: 'next' },
      { resourceIds: ['k7f2q9/roadmap'], lookedUpAt: 'AQ', cursor: null },
    ]
    const keymaker = await aKeymakerAnswering(answeringInTurn(pages, received))
    const question = { resourceType: 'document', permission: 'view', subject: 'user:k7f2q9/bob' }

    expect(await keymaker.lookupResources('document', 'view', 'user:k7f2q9/bob', { mode: 'minimize_latency' })).toEqual(['k7f2q9/budget', 'k7f2q9/roadmap'])
    expect(received).toEqual([
      { ...question, consistency: { mode: 'minimize_latency' }, limit: 1000 },
      { ...question, cursor: 'next', limit: 1000 },
    ])
  })

  it('reads the revision out of a zookie the service made', () => {
    expect(revisionOf(encodeZookie({ epoch: 3, revision: 42n }))).toBe(42n)
    expect(() => revisionOf('AQ')).toThrow("'AQ' is not a zookie")
  })

  it('counts a 5xx, a timeout and an unreachable keymaker as keymaker being unavailable, and no answer below 500', async () => {
    await expect((await aKeymakerAnswering(answering(503, ''))).write([])).rejects.toBeInstanceOf(KeymakerUnavailable)
    await expect((await aKeymakerAnswering(() => undefined, 50)).write([])).rejects.toBeInstanceOf(KeymakerUnavailable)
    await expect((await anUnreachableKeymaker()).write([])).rejects.toBeInstanceOf(KeymakerUnavailable)
    await expect((await aKeymakerAnswering(answering(400, ''))).write([])).rejects.not.toBeInstanceOf(KeymakerUnavailable)
  })
})
