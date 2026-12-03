import { lookup } from 'node:dns/promises'
import type { IncomingHttpHeaders } from 'node:http'
import { isIP } from 'node:net'
import { visitorHeader } from './visitor-header.ts'

export type Admission = 'proxy' | 'local' | 'refused'

const loopback = new Set(['127.0.0.1', '::1'])
const hopByHop = ['connection', 'proxy-connection', 'keep-alive', 'te', 'transfer-encoding', 'upgrade', 'trailer', 'proxy-authenticate', 'proxy-authorization']

const plain = (address: string) => address.replace(/^::ffff:/, '')

export function admissionOf(peer: string | undefined, proxies: ReadonlySet<string>): Admission {
  if (peer === undefined) return 'refused'
  const address = plain(peer)
  if (loopback.has(address)) return 'local'
  return proxies.has(address) ? 'proxy' : 'refused'
}

export function forwardedHeaders(headers: IncomingHttpHeaders, admission: Exclude<Admission, 'refused'>): IncomingHttpHeaders {
  const kept = Object.fromEntries(Object.entries(endToEnd(headers)).filter(([name]) => name !== 'x-forwarded-for' && name !== visitorHeader))
  const framed = { ...kept, ...framingOf(headers) }
  const visitor = admission === 'proxy' ? addressTheEdgeSaw(headers['x-forwarded-for']) : undefined
  return visitor === undefined ? framed : { ...framed, [visitorHeader]: visitor }
}

export function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const named = typeof headers.connection === 'string' ? headers.connection.split(',').map((name) => name.trim().toLowerCase()) : []
  const dropped = new Set([...hopByHop, ...named])
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.has(name)))
}

function framingOf(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  if (headers['transfer-encoding'] !== undefined) return { 'transfer-encoding': 'chunked' }
  return headers['content-length'] === undefined ? {} : { 'content-length': headers['content-length'] }
}

function addressTheEdgeSaw(forwardedFor: string | string[] | undefined): string | undefined {
  const entry = typeof forwardedFor === 'string' ? forwardedFor.split(',').at(-1)?.trim() : undefined
  return entry !== undefined && isIP(entry) !== 0 ? entry : undefined
}

const resolved = async (host: string) => (await lookup(host, { all: true })).map((entry) => entry.address)

const keepThroughTransientFailuresMs = 30_000
const onDemandLookupEveryMs = 1000

export interface EdgeProxyOptions {
  resolve?: (host: string) => Promise<string[]>
  now?: () => number
  log?: (line: string) => void
}

export class EdgeProxy {
  private addresses: ReadonlySet<string> = new Set()
  private resolvedAt = Number.NEGATIVE_INFINITY
  private looking: { startedAt: number; done: Promise<void> } | undefined
  private onDemandAt = Number.NEGATIVE_INFINITY
  private failing: string | undefined
  private readonly host: string
  private readonly resolve: (host: string) => Promise<string[]>
  private readonly now: () => number
  private readonly log: (line: string) => void

  constructor(host: string, { resolve = resolved, now = Date.now, log = console.error }: EdgeProxyOptions = {}) {
    this.host = host
    this.resolve = resolve
    this.now = now
    this.log = log
  }

  lookUp(): Promise<void> {
    if (this.looking === undefined) {
      const startedAt = this.now()
      const done = this.resolveOnce().finally(() => {
        this.looking = undefined
      })
      this.looking = { startedAt, done }
    }
    return this.looking.done
  }

  async admit(peer: string | undefined): Promise<Admission> {
    const arrivedAt = this.now()
    const admission = admissionOf(peer, this.addresses)
    if (admission !== 'refused' || peer === undefined) return admission
    const lookup = this.lookupStartedSince(arrivedAt)
    if (lookup === undefined) return admission
    await lookup
    return admissionOf(peer, this.addresses)
  }

  private lookupStartedSince(arrivedAt: number): Promise<void> | undefined {
    if (this.looking !== undefined) return this.looking.startedAt >= arrivedAt ? this.looking.done : undefined
    if (arrivedAt - this.onDemandAt < onDemandLookupEveryMs) return undefined
    this.onDemandAt = arrivedAt
    return this.lookUp()
  }

  private async resolveOnce(): Promise<void> {
    try {
      this.addresses = new Set((await this.resolve(this.host)).map(plain))
      this.resolvedAt = this.now()
      this.failing = undefined
    } catch (error) {
      const code = codeOf(error)
      if (code === 'ENOTFOUND' || this.now() - this.resolvedAt > keepThroughTransientFailuresMs) this.addresses = new Set()
      if (code !== 'ENOTFOUND' && code !== this.failing) this.log(`the edge proxy ${this.host} did not resolve: ${code}`)
      this.failing = code
    }
  }
}

function codeOf(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown'
}
