import { lookup } from 'node:dns/promises'
import type { IncomingHttpHeaders } from 'node:http'

export type Admission = 'proxy' | 'local' | 'refused'

const loopback = new Set(['127.0.0.1', '::1'])

const plain = (address: string) => address.replace(/^::ffff:/, '')

export function admissionOf(peer: string | undefined, proxies: ReadonlySet<string>): Admission {
  if (peer === undefined) return 'refused'
  const address = plain(peer)
  if (loopback.has(address)) return 'local'
  return proxies.has(address) ? 'proxy' : 'refused'
}

export function forwardedHeaders(headers: IncomingHttpHeaders, admission: Exclude<Admission, 'refused'>): IncomingHttpHeaders {
  return admission === 'proxy' ? headers : Object.fromEntries(Object.entries(headers).filter(([name]) => name !== 'x-forwarded-for'))
}

const resolved = async (host: string) => (await lookup(host, { all: true })).map((entry) => entry.address)

export async function proxiesOf(host: string, resolve: (host: string) => Promise<string[]> = resolved): Promise<ReadonlySet<string>> {
  const addresses = await resolve(host).catch(() => [])
  return new Set(addresses.map(plain))
}
