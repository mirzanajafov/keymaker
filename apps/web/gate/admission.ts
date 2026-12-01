import { lookup } from 'node:dns/promises'
import type { IncomingHttpHeaders } from 'node:http'
import { isIP } from 'node:net'

export type Admission = 'proxy' | 'local' | 'refused'

export const visitorHeader = 'x-keymaker-visitor'

const loopback = new Set(['127.0.0.1', '::1'])

const plain = (address: string) => address.replace(/^::ffff:/, '')

export function admissionOf(peer: string | undefined, proxies: ReadonlySet<string>): Admission {
  if (peer === undefined) return 'refused'
  const address = plain(peer)
  if (loopback.has(address)) return 'local'
  return proxies.has(address) ? 'proxy' : 'refused'
}

export function forwardedHeaders(headers: IncomingHttpHeaders, admission: Exclude<Admission, 'refused'>): IncomingHttpHeaders {
  const kept = Object.fromEntries(Object.entries(headers).filter(([name]) => name !== 'x-forwarded-for' && name !== visitorHeader))
  const visitor = admission === 'proxy' ? addressTheEdgeSaw(headers['x-forwarded-for']) : undefined
  return visitor === undefined ? kept : { ...kept, [visitorHeader]: visitor }
}

function addressTheEdgeSaw(forwardedFor: string | string[] | undefined): string | undefined {
  const entry = typeof forwardedFor === 'string' ? forwardedFor.split(',').at(-1)?.trim() : undefined
  return entry !== undefined && isIP(entry) !== 0 ? entry : undefined
}

const resolved = async (host: string) => (await lookup(host, { all: true })).map((entry) => entry.address)

export async function proxiesOf(host: string, resolve: (host: string) => Promise<string[]> = resolved): Promise<ReadonlySet<string>> {
  const addresses = await resolve(host).catch(() => [])
  return new Set(addresses.map(plain))
}
