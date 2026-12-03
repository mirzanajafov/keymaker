import { describe, expect, it } from 'vitest'
import { admissionOf, EdgeProxy, type EdgeProxyOptions, forwardedHeaders } from '../gate/admission.ts'
import { visitorHeader } from '../gate/visitor-header.ts'

const caddy = new Set(['172.21.0.4'])
const gone = Object.assign(new Error('getaddrinfo ENOTFOUND edge-caddy'), { code: 'ENOTFOUND' })
const slow = Object.assign(new Error('getaddrinfo EAI_AGAIN edge-caddy'), { code: 'EAI_AGAIN' })
const refusedByServer = Object.assign(new Error('queryA EREFUSED edge-caddy'), { code: 'EREFUSED' })

function resolving(...answers: (string[] | Error)[]): () => Promise<string[]> {
  let next = 0
  return () => {
    const answer = answers[Math.min(next, answers.length - 1)] ?? []
    next += 1
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
  }
}

function anEdge(options: EdgeProxyOptions): EdgeProxy {
  const unexpected = (line: string) => {
    throw new Error(`the edge proxy logged when the test expected silence: ${line}`)
  }
  return new EdgeProxy('edge-caddy', { log: unexpected, ...options })
}

describe("the gate in front of the demo's pages", () => {
  it('lets the edge proxy through with its X-Forwarded-For, the container itself through without one, and refuses anyone else', () => {
    expect(admissionOf('172.21.0.4', caddy)).toBe('proxy')
    expect(admissionOf('::ffff:172.21.0.4', caddy)).toBe('proxy')
    expect(admissionOf('127.0.0.1', caddy)).toBe('local')
    expect(admissionOf('::1', caddy)).toBe('local')
    expect(admissionOf('172.21.0.9', caddy)).toBe('refused')
    expect(admissionOf('10.88.17.1', caddy)).toBe('refused')
    expect(admissionOf(undefined, caddy)).toBe('refused')
  })

  it('names the visitor by the rightmost X-Forwarded-For entry of an edge request, and strips every incoming copy of either header', () => {
    const headers = { host: 'keymaker.najafov.dev', 'x-forwarded-for': '10.0.0.1, 203.0.113.9', [visitorHeader]: '198.51.100.7' }

    expect(forwardedHeaders(headers, 'proxy')).toEqual({ host: 'keymaker.najafov.dev', [visitorHeader]: '203.0.113.9' })
    expect(forwardedHeaders(headers, 'local')).toEqual({ host: 'keymaker.najafov.dev' })
  })

  it('drops the hop-by-hop headers and any header Connection names before passing a request on', () => {
    const headers = {
      host: 'keymaker.najafov.dev',
      accept: 'text/html',
      connection: 'keep-alive, X-Trace',
      'keep-alive': 'timeout=5',
      'x-trace': '1',
      te: 'trailers',
      upgrade: 'websocket',
      'proxy-connection': 'keep-alive',
      trailer: 'x-checksum',
      'proxy-authorization': 'Basic a2V5bWFrZXI6c2VjcmV0',
      'proxy-authenticate': 'Basic',
    }

    expect(forwardedHeaders(headers, 'local')).toEqual({ host: 'keymaker.najafov.dev', accept: 'text/html' })
  })

  it('passes a body on chunked when it came chunked and with its length when it came with one, whatever Connection names', () => {
    expect(forwardedHeaders({ 'transfer-encoding': 'chunked', connection: 'transfer-encoding' }, 'local')).toEqual({ 'transfer-encoding': 'chunked' })
    expect(forwardedHeaders({ 'content-length': '42', connection: 'content-length' }, 'local')).toEqual({ 'content-length': '42' })
  })

  it('names no visitor for an edge request whose rightmost entry is not an address, or that has none', () => {
    expect(forwardedHeaders({ 'x-forwarded-for': '203.0.113.9, unknown' }, 'proxy')).toEqual({})
    expect(forwardedHeaders({ 'x-forwarded-for': '203.0.113.9:443' }, 'proxy')).toEqual({})
    expect(forwardedHeaders({ [visitorHeader]: '198.51.100.7' }, 'proxy')).toEqual({})
  })

  it("trusts nobody until the proxy's name resolves, and loopback all along", async () => {
    const edge = anEdge({ resolve: resolving(gone) })

    expect(await edge.admit('172.21.0.4')).toBe('refused')
    expect(await edge.admit('127.0.0.1')).toBe('local')
  })

  it('keeps the addresses it last resolved through transient lookup errors for 30 s, and then forgets them', async () => {
    let clock = 0
    const logged: string[] = []
    const edge = anEdge({ resolve: resolving(['::ffff:172.21.0.4'], slow), now: () => clock, log: (line) => logged.push(line) })
    await edge.lookUp()
    clock = 30_000
    await edge.lookUp()

    expect(await edge.admit('172.21.0.4')).toBe('proxy')

    clock = 30_001
    await edge.lookUp()

    expect(await edge.admit('172.21.0.4')).toBe('refused')
    expect(logged).toEqual(['the edge proxy edge-caddy did not resolve: EAI_AGAIN'])
  })

  it("forgets the addresses at once when the proxy's name is gone, so a container that takes its old address is refused", async () => {
    const edge = anEdge({ resolve: resolving(['172.21.0.4'], gone) })
    await edge.lookUp()
    await edge.lookUp()

    expect(await edge.admit('172.21.0.4')).toBe('refused')
  })

  it('logs a failed lookup once each time the failure changes, with the host and the code, and never a name that is gone', async () => {
    const logged: string[] = []
    const edge = anEdge({
      resolve: resolving(slow, slow, refusedByServer, ['172.21.0.4'], slow, gone),
      log: (line) => logged.push(line),
    })
    for (let lookup = 0; lookup < 6; lookup += 1) await edge.lookUp()

    expect(logged).toEqual([
      'the edge proxy edge-caddy did not resolve: EAI_AGAIN',
      'the edge proxy edge-caddy did not resolve: EREFUSED',
      'the edge proxy edge-caddy did not resolve: EAI_AGAIN',
    ])
  })

  it('shares one on-demand lookup between strangers, starts at most one a second, and refuses at once in between', async () => {
    let clock = 0
    let lookups = 0
    const answer = Promise.withResolvers<string[]>()
    const edge = anEdge({
      resolve: () => {
        lookups += 1
        return answer.promise
      },
      now: () => clock,
    })
    const strangers = Promise.all([edge.admit('172.21.0.7'), edge.admit('172.21.0.8'), edge.admit('172.21.0.9')])
    answer.resolve(['172.21.0.4'])

    expect([await strangers, lookups]).toEqual([['refused', 'refused', 'refused'], 1])

    clock = 999
    expect([await edge.admit('172.21.0.9'), lookups]).toEqual(['refused', 1])

    clock = 1000
    expect([await edge.admit('172.21.0.9'), lookups]).toEqual(['refused', 2])
  })

  it('refuses a stranger at once rather than wait for a lookup that started before it arrived', async () => {
    let clock = 0
    const answer = Promise.withResolvers<string[]>()
    const edge = anEdge({ resolve: () => answer.promise, now: () => clock })
    const poll = edge.lookUp()
    clock = 5

    expect(await edge.admit('172.21.0.4')).toBe('refused')

    answer.resolve(['172.21.0.4'])
    await poll
    expect(await edge.admit('172.21.0.4')).toBe('proxy')
  })

  it('looks the name up again before refusing a peer it does not know, so a recreated proxy is let in at once', async () => {
    const edge = anEdge({ resolve: resolving(['172.21.0.4'], ['172.21.0.5']) })
    await edge.lookUp()

    expect(await edge.admit('172.21.0.5')).toBe('proxy')
    expect(await edge.admit('172.21.0.9')).toBe('refused')
  })
})
