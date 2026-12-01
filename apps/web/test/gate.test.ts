import { describe, expect, it } from 'vitest'
import { admissionOf, EdgeProxy, forwardedHeaders, visitorHeader } from '../gate/admission.ts'

const caddy = new Set(['172.21.0.4'])

function resolving(...answers: (string[] | Error)[]): () => Promise<string[]> {
  let next = 0
  return () => {
    const answer = answers[Math.min(next, answers.length - 1)] ?? []
    next += 1
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
  }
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

  it('names no visitor for an edge request whose rightmost entry is not an address, or that has none', () => {
    expect(forwardedHeaders({ 'x-forwarded-for': '203.0.113.9, unknown' }, 'proxy')).toEqual({})
    expect(forwardedHeaders({ 'x-forwarded-for': '203.0.113.9:443' }, 'proxy')).toEqual({})
    expect(forwardedHeaders({ [visitorHeader]: '198.51.100.7' }, 'proxy')).toEqual({})
  })

  it("trusts nobody until the proxy's name resolves, and loopback all along", async () => {
    const edge = new EdgeProxy('edge-caddy', resolving(new Error('no such host')))

    expect(await edge.admit('172.21.0.4')).toBe('refused')
    expect(await edge.admit('127.0.0.1')).toBe('local')
  })

  it('keeps the addresses it last resolved when a lookup fails, so one failed lookup refuses no one', async () => {
    const edge = new EdgeProxy('edge-caddy', resolving(['::ffff:172.21.0.4'], new Error('timed out')))
    await edge.lookUp()
    await edge.lookUp()

    expect(await edge.admit('172.21.0.4')).toBe('proxy')
  })

  it('looks the name up again before refusing a peer it does not know, so a recreated proxy is let in at once', async () => {
    const edge = new EdgeProxy('edge-caddy', resolving(['172.21.0.4'], ['172.21.0.5']))
    await edge.lookUp()

    expect(await edge.admit('172.21.0.5')).toBe('proxy')
    expect(await edge.admit('172.21.0.9')).toBe('refused')
  })
})
