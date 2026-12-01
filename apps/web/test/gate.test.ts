import { describe, expect, it } from 'vitest'
import { admissionOf, forwardedHeaders, proxiesOf, visitorHeader } from '../gate/admission.ts'

const caddy = new Set(['172.21.0.4'])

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

  it("reads the proxy's addresses by its name, and trusts nobody when the name doesn't resolve", async () => {
    expect(await proxiesOf('edge-caddy', () => Promise.resolve(['::ffff:172.21.0.4']))).toEqual(new Set(['172.21.0.4']))
    expect(await proxiesOf('edge-caddy', () => Promise.reject(new Error('no such host')))).toEqual(new Set())
  })
})
