import { createServer, type RequestListener, type Server } from 'node:http'
import { describe, expect, it, onTestFinished } from 'vitest'
import { type Admission, visitorHeader } from '../gate/admission.ts'
import { gateServer } from '../gate/server.ts'

async function listening(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the server has no port')
  return address.port
}

async function aGate(admission: Admission, upstream: RequestListener): Promise<string> {
  const upstreamPort = await listening(createServer(upstream))
  const gatePort = await listening(gateServer({ admit: () => Promise.resolve(admission) }, upstreamPort))
  return `http://127.0.0.1:${String(gatePort)}/`
}

const echoingHeaders: RequestListener = (request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(request.headers))
}

const sent = { 'x-forwarded-for': '10.0.0.1, 203.0.113.9', [visitorHeader]: '198.51.100.7' }

describe("the gate's forwarding", () => {
  it('passes an edge request on with the visitor it names in its own header, and returns the answer', async () => {
    const response = await fetch(await aGate('proxy', echoingHeaders), { headers: sent })
    const received: unknown = await response.json()

    expect(response.status).toBe(200)
    expect(received).toMatchObject({ [visitorHeader]: '203.0.113.9' })
    expect(received).not.toHaveProperty('x-forwarded-for')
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

  it('answers 502 when the upstream refuses the connection', async () => {
    const closed = createServer()
    const port = await listening(closed)
    closed.close()
    const gatePort = await listening(gateServer({ admit: () => Promise.resolve('local') }, port))

    expect((await fetch(`http://127.0.0.1:${String(gatePort)}/`)).status).toBe(502)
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
