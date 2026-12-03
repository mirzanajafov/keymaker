import { createServer, type OutgoingHttpHeaders, request, type RequestListener } from 'node:http'
import { connect, type Socket } from 'node:net'
import { text } from 'node:stream/consumers'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { Admission } from '../gate/admission.ts'
import { gateServer } from '../gate/server.ts'
import { visitorHeader } from '../gate/visitor-header.ts'
import { listening } from './support/servers.ts'

async function aGate(admission: Admission, upstream: RequestListener): Promise<string> {
  const upstreamPort = await listening(createServer(upstream))
  const gatePort = await listening(gateServer({ admit: () => Promise.resolve(admission) }, upstreamPort))
  return `http://127.0.0.1:${String(gatePort)}/`
}

async function aGateToADroppingUpstream(): Promise<string> {
  const dropping = createServer()
  dropping.on('connection', (socket) => socket.destroy())
  const port = await listening(dropping)
  const gatePort = await listening(gateServer({ admit: () => Promise.resolve('local') }, port))
  return `http://127.0.0.1:${String(gatePort)}/`
}

const echoingHeaders: RequestListener = (request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(request.headers))
}

const sent = { 'x-forwarded-for': '10.0.0.1, 203.0.113.9', [visitorHeader]: '198.51.100.7' }

const lookingLikeARequest = `GET /smuggled HTTP/1.1\r\nHost: localhost\r\n${visitorHeader}: 192.0.2.1\r\n\r\n`
const oneDeletionWithThatBody = [{ method: 'DELETE', url: '/', body: lookingLikeARequest }]

async function requestsTheUpstreamReceives(headers: OutgoingHttpHeaders): Promise<unknown[]> {
  const received: unknown[] = []
  const gate = await aGate('proxy', (request, answer) => {
    void text(request).then((body) => {
      received.push({ method: request.method, url: request.url, body })
      answer.end()
    })
  })
  await new Promise((resolve, reject) => {
    const deletion = request(gate, { method: 'DELETE', headers }, (answer) => answer.resume().once('end', resolve))
    deletion.on('error', reject)
    deletion.end(lookingLikeARequest)
  })
  return received
}

function aVisitor(gate: string): Socket {
  const { hostname, port } = new URL(gate)
  const visitor = connect(Number(port), hostname)
  visitor.on('error', () => undefined)
  onTestFinished(() => {
    visitor.destroy()
  })
  visitor.setEncoding('utf8')
  return visitor
}

function nextStatusLine(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    if (socket.readableEnded || socket.destroyed) {
      reject(new Error('the connection had already ended before the wait for a status line'))
      return
    }
    let received = ''
    const stop = () => {
      socket.off('data', read).off('end', ended).off('close', ended).off('error', failed)
    }
    const read = (data: string) => {
      received += data
      const line = /HTTP\/1\.1 [^\r]*(?=\r\n)/.exec(received)
      if (line === null) return
      stop()
      resolve(line[0])
    }
    const ended = () => {
      stop()
      reject(new Error(`the connection ended before a status line, after ${JSON.stringify(received)}`))
    }
    const failed = (error: Error) => {
      stop()
      reject(error)
    }
    socket.on('data', read).once('end', ended).once('close', ended).once('error', failed)
  })
}

async function answersToAHalfSentBodyAndTheNextRequest(gate: string): Promise<string[]> {
  const half = Buffer.alloc(512 * 1024)
  const visitor = aVisitor(gate)
  visitor.write(`POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${String(2 * half.length)}\r\n\r\n`)
  visitor.write(half)
  const first = await nextStatusLine(visitor)
  visitor.write(half)
  visitor.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
  return [first, await nextStatusLine(visitor)]
}

describe("the gate's forwarding", () => {
  it('passes an edge request on with the visitor it names in its own header, and returns the answer', async () => {
    const response = await fetch(await aGate('proxy', echoingHeaders), { headers: sent })
    const received: unknown = await response.json()

    expect(response.status).toBe(200)
    expect(received).toMatchObject({ [visitorHeader]: '203.0.113.9' })
    expect(received).not.toHaveProperty('x-forwarded-for')
  })

  it('drops the hop-by-hop headers and any header Connection names from the answer', async () => {
    const response = await fetch(
      await aGate('local', (_request, answer) => {
        answer
          .writeHead(200, { 'x-kept': '1', 'x-trace': '1', connection: 'x-trace', 'proxy-connection': 'keep-alive', 'proxy-authenticate': 'Basic' })
          .end('fine')
      }),
    )

    expect(['x-kept', 'x-trace', 'proxy-connection', 'proxy-authenticate'].map((name) => response.headers.get(name))).toEqual(['1', null, null, null])
    expect(await response.text()).toBe('fine')
  })

  it("passes the container's own request on with neither header", async () => {
    const received: unknown = await (await fetch(await aGate('local', echoingHeaders), { headers: sent })).json()

    expect(received).not.toHaveProperty(visitorHeader)
    expect(received).not.toHaveProperty('x-forwarded-for')
  })

  it('refuses a peer the edge does not vouch for with 403, before reaching the upstream', async () => {
    let reached = 0
    const response = await fetch(
      await aGate('refused', (request, answer) => {
        reached += 1
        echoingHeaders(request, answer)
      }),
    )

    expect([response.status, reached]).toEqual([403, 0])
  })

  it('passes a chunked body that looks like a request on as the body of one request', async () => {
    expect(await requestsTheUpstreamReceives({ 'transfer-encoding': 'chunked' })).toEqual(oneDeletionWithThatBody)
  })

  it('passes a body that looks like a request on as the body of one request when Connection names its Content-Length', async () => {
    const headers = { 'content-length': Buffer.byteLength(lookingLikeARequest), connection: 'content-length' }

    expect(await requestsTheUpstreamReceives(headers)).toEqual(oneDeletionWithThatBody)
  })

  it('answers 502 when the upstream drops the connection before its headers', async () => {
    expect((await fetch(await aGateToADroppingUpstream())).status).toBe(502)
  })

  it('answers 502 when the upstream drops a request half through its body, and answers the next request on that connection once the body ends', async () => {
    const gate = await aGateToADroppingUpstream()

    expect(await answersToAHalfSentBodyAndTheNextRequest(gate)).toEqual(['HTTP/1.1 502 Bad Gateway', 'HTTP/1.1 502 Bad Gateway'])
  })

  it('reads the rest of a body the upstream answered before it ended, and answers the next request on that connection', async () => {
    const gate = await aGate('local', (_request, answer) => {
      answer.end()
    })

    expect(await answersToAHalfSentBodyAndTheNextRequest(gate)).toEqual(['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK'])
  })

  it('answers 400 to a path with a TAB, which the upstream request would refuse, and keeps serving', async () => {
    const gate = await aGate('local', echoingHeaders)
    const visitor = aVisitor(gate)
    visitor.write('GET /a\tb HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')

    expect(await nextStatusLine(visitor)).toBe('HTTP/1.1 400 Bad Request')
    expect((await fetch(gate)).status).toBe(200)
  })

  it('forwards nothing for a visitor who left while the gate was still deciding', async () => {
    let connections = 0
    const upstream = createServer(echoingHeaders)
    upstream.on('connection', () => (connections += 1))
    const upstreamPort = await listening(upstream)
    const asked = Promise.withResolvers<undefined>()
    const decision = Promise.withResolvers<Admission>()
    const gate = gateServer(
      {
        admit: () => {
          asked.resolve(undefined)
          return decision.promise
        },
      },
      upstreamPort,
    )
    const gatePort = await listening(gate)
    const leftTheGate = new Promise((resolve) => gate.once('connection', (socket) => socket.once('close', resolve)))
    const visitor = connect(gatePort, '127.0.0.1', () => visitor.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n'))
    await asked.promise
    visitor.destroy()
    await leftTheGate
    decision.resolve('local')
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(connections).toBe(0)
  })

  it('answers 502 when forwarding throws, and keeps serving', async () => {
    const gatePort = await listening(gateServer({ admit: () => Promise.resolve('local') }, 70_000))
    const gate = `http://127.0.0.1:${String(gatePort)}/`

    expect([(await fetch(gate)).status, (await fetch(gate)).status]).toEqual([502, 502])
  })

  it('cuts the response short instead of finishing it when the upstream resets after its headers', async () => {
    const response = await fetch(
      await aGate('local', (_request, answer) => {
        answer.writeHead(200, { 'content-type': 'text/plain' })
        answer.write('the first half', () => answer.socket?.destroy())
      }),
    )

    expect(response.status).toBe(200)
    await expect(response.text()).rejects.toThrow()
  })
})
