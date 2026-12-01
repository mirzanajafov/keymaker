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

const keepThroughTransientFailuresMs = 30_000

interface EdgeProxyOptions {
  resolve?: (host: string) => Promise<string[]>
  now?: () => number
}

export class EdgeProxy {
  private addresses: ReadonlySet<string> = new Set()
  private resolvedAt = Number.NEGATIVE_INFINITY
  private readonly host: string
  private readonly resolve: (host: string) => Promise<string[]>
  private readonly now: () => number

  constructor(host: string, { resolve = resolved, now = Date.now }: EdgeProxyOptions = {}) {
    this.host = host
    this.resolve = resolve
    this.now = now
  }

  async lookUp(): Promise<void> {
    try {
      this.addresses = new Set((await this.resolve(this.host)).map(plain))
      this.resolvedAt = this.now()
    } catch (error) {
      if (codeOf(error) === 'ENOTFOUND' || this.now() - this.resolvedAt > keepThroughTransientFailuresMs) this.addresses = new Set()
    }
  }

  async admit(peer: string | undefined): Promise<Admission> {
    const admission = admissionOf(peer, this.addresses)
    if (admission !== 'refused' || peer === undefined) return admission
    await this.lookUp()
    return admissionOf(peer, this.addresses)
  }
}

function codeOf(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown'
}
