import { createServer, type RequestListener } from 'node:http'
import { describe, expect, it } from 'vitest'
import { Keymaker, KeymakerUnavailable } from '../src/server/keymaker.ts'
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

  it('counts a 5xx, a timeout and an unreachable keymaker as keymaker being unavailable, and no answer below 500', async () => {
    await expect((await aKeymakerAnswering(answering(503, ''))).write([])).rejects.toBeInstanceOf(KeymakerUnavailable)
    await expect((await aKeymakerAnswering(() => undefined, 50)).write([])).rejects.toBeInstanceOf(KeymakerUnavailable)
    await expect((await anUnreachableKeymaker()).write([])).rejects.toBeInstanceOf(KeymakerUnavailable)
    await expect((await aKeymakerAnswering(answering(400, ''))).write([])).rejects.not.toBeInstanceOf(KeymakerUnavailable)
  })
})
