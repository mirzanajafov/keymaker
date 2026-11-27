import { readFile } from 'node:fs/promises'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import type { ChurnMode, HotTarget, OrgAsking } from '../k6/keys.ts'
import type { ClockOffset } from './clock.ts'
import { fieldsOf } from './json.ts'
import { type Lab, serviceToken, type SpiceDbArm } from './lab.ts'
import type { Window } from './quiet.ts'
import { rawPath } from './paths.ts'
import { parseSpiceDbMetrics, type SpiceDbStats, spiceDbStatsDuring } from './spicedb-metrics.ts'
import { parseStats, type RunStats, statsDuring } from './stats.ts'
import type { Question } from './worlds.ts'

export interface ExpectedAnswer extends Question {
  allowed: boolean
}

export interface Latencies {
  p50Ms: number
  p99Ms: number
  p999Ms: number
  maxMs: number
}

export interface ClientResult extends Latencies {
  requests: number
  failedRequests: number
  wrongAnswers: number
  dropped: number
}

export interface StatsRead {
  at: number
  stats: ServiceStats | undefined
}

export type Served = 'keymaker' | 'spicedb'

export interface ServiceRun<C> {
  client: C
  before: { at: number }
  after: { at: number }
  startedAt: number
  endedAt: number
  warmUpMs: number
  stats: RunStats | undefined
  spiceDb: SpiceDbStats | undefined
  serverCpuMicros: number | undefined
}

export const edgeReadFailed = ({ stats, spiceDb }: Pick<ServiceRun<unknown>, 'stats' | 'spiceDb'>) => stats === undefined && spiceDb === undefined

export type ChecksRun = ServiceRun<ClientResult>

export interface WriteClient {
  writes: Latencies & { requests: number; failedRequests: number; timedOut: number; dropped: number; succeededWholeRun: number }
  reads: ClientResult | undefined
}

interface WriteShape {
  writers: number
  tuplesPerWrite: number
  seconds: number
}

export type WriteLoad = (WriteShape & { scheme: 'a'; readsRate?: number }) | (WriteShape & { scheme: 'b'; readsRate?: never })

export interface CpuRead {
  at: number
  cpuMicros: number | undefined
}

export type WriteEdges = { scheme: 'a'; before: StatsRead; after: StatsRead } | { scheme: 'b'; before: CpuRead; after: CpuRead }

export type WriteRun = WriteEdges & { client: WriteClient; startedAt: number; endedAt: number; warmUpMs: number }

export interface ChurnLoad {
  world: string
  mode: ChurnMode
  writesRate: number
  questionRate: number
  seconds: number
}

export interface ChurnClient {
  writes: WriteClient['writes']
  allowed: ClientResult
  denied: ClientResult
}

export type ChurnRun = ServiceRun<ChurnClient>

export type Freshness = { quantumMs: number } | 'fully_consistent'

export interface OrgCell {
  rate: number
  seconds: number
  freshness: Freshness
  dedup: boolean
  freshShare: number
  settleMs: number
  spiceDb?: SpiceDbArm
}

export interface HotCell {
  target: HotTarget
  dedup: boolean
  spiceDb?: SpiceDbArm
}

export interface Drain {
  requests: number
  drainMs: number
}

export interface HotClient extends ClientResult {
  warmUp: Drain
  bursts: Drain[]
}

export type HotRun = ServiceRun<HotClient>

export interface FreshClient {
  checks: ClientResult | undefined
  writes: Omit<WriteClient['writes'], 'succeededWholeRun' | 'timedOut'>
}

export interface OrgClient extends WriteClient {
  fresh: FreshClient | undefined
}

export type OrgRun = ServiceRun<OrgClient>

export const orgChecksPerWrite = 100

export const warmUpSeconds = 2

function number(fields: Record<string, unknown>, name: string): number {
  const value = fields[name]
  if (typeof value !== 'number') throw new Error(`k6's summary has no number ${name}: ${JSON.stringify(fields)}`)
  return value
}

function latenciesIn(fields: Record<string, unknown>): Latencies {
  const latency = fieldsOf(fields.latencyMs)
  return { p50Ms: number(latency, 'med'), p99Ms: number(latency, 'p(99)'), p999Ms: number(latency, 'p(99.9)'), maxMs: number(latency, 'max') }
}

function clientIn(fields: Record<string, unknown>): ClientResult {
  return {
    ...latenciesIn(fields),
    requests: number(fields, 'requests'),
    failedRequests: number(fields, 'failedRequests'),
    wrongAnswers: number(fields, 'wrongAnswers'),
    dropped: number(fields, 'dropped'),
  }
}

export function parseK6Summary(text: string): ClientResult {
  const parsed: unknown = JSON.parse(text)
  return clientIn(fieldsOf(parsed))
}

function writesIn(fields: Record<string, unknown>): WriteClient['writes'] {
  return {
    ...latenciesIn(fields),
    requests: number(fields, 'requests'),
    failedRequests: number(fields, 'failedRequests'),
    timedOut: number(fields, 'timedOut'),
    dropped: number(fields, 'dropped'),
    succeededWholeRun: number(fields, 'succeededWholeRun'),
  }
}

const askedIn = (fields: Record<string, unknown>) => (number(fields, 'requests') === 0 ? undefined : clientIn(fields))

function writeClientIn({ writes, reads }: Record<string, unknown>): WriteClient {
  return { writes: writesIn(fieldsOf(writes)), reads: askedIn(fieldsOf(reads)) }
}

export function parseWriteSummary(text: string): WriteClient {
  const parsed: unknown = JSON.parse(text)
  return writeClientIn(fieldsOf(parsed))
}

function freshIn({ checks, writes }: Record<string, unknown>): FreshClient | undefined {
  const written = fieldsOf(writes)
  if (number(written, 'requests') === 0) return undefined
  return {
    checks: askedIn(fieldsOf(checks)),
    writes: {
      ...latenciesIn(written),
      requests: number(written, 'requests'),
      failedRequests: number(written, 'failedRequests'),
      dropped: number(written, 'dropped'),
    },
  }
}

export function parseOrgSummary(text: string): OrgClient {
  const parsed: unknown = JSON.parse(text)
  const fields = fieldsOf(parsed)
  return { ...writeClientIn(fields), fresh: freshIn(fieldsOf(fields.fresh)) }
}

export function parseHotSummary(text: string): HotClient {
  const parsed: unknown = JSON.parse(text)
  const fields = fieldsOf(parsed)
  const { warmUp, bursts } = fields
  if (!Array.isArray(bursts)) throw new Error(`k6's summary has no bursts: ${text}`)
  const drainOf = (burst: unknown): Drain => {
    const counts = fieldsOf(burst)
    return { requests: number(counts, 'requests'), drainMs: number(counts, 'drainMs') }
  }
  return { ...clientIn(fields), warmUp: drainOf(warmUp), bursts: bursts.map(drainOf) }
}

export function parseChurnSummary(text: string): ChurnClient {
  const parsed: unknown = JSON.parse(text)
  const { writes, allowed, denied } = fieldsOf(parsed)
  return { writes: writesIn(fieldsOf(writes)), allowed: clientIn(fieldsOf(allowed)), denied: clientIn(fieldsOf(denied)) }
}

export interface EdgeRead {
  at: number
  payload: string
}

export interface Measured<C> {
  client: C
  before: EdgeRead
  after: EdgeRead
  startedAt: number
  endedAt: number
  warmUpMs: number
}

export type EmptyTarget = 'nest' | 'fastify'

export type RequestLog = 'kept' | 'dropped'

export function edgeLogged(consoleText: string, edge: 'before' | 'after'): EdgeRead {
  const [, at, encoded] = new RegExp(`keymaker-edge ${edge} (\\d+) ([A-Za-z0-9+/=]*)`).exec(consoleText) ?? []
  if (at === undefined || encoded === undefined) throw new Error(`k6 logged no read from ${edge} the measured part:\n${consoleText}`)
  return { at: Number(at), payload: Buffer.from(encoded, 'base64').toString('utf8') }
}

export interface K6Script {
  script: string
  settings: Record<string, string>
  seconds: number
  warmUpSeconds: number
}

export function k6Environment(k6: K6Script): Record<string, string> {
  return { ...k6.settings, SERVICE_TOKEN: serviceToken, WARM_UP_SECONDS: String(k6.warmUpSeconds), SECONDS: String(k6.seconds) }
}

async function runK6<C>(lab: Lab, k6: K6Script, rawDir: string, requests: RequestLog, parse: (summary: string) => C): Promise<Measured<C>> {
  const startedAt = Date.now()
  const output = await lab.k6([
    'run',
    '--quiet',
    ...(requests === 'kept' ? ['--out', `json=/raw/${rawDir}/requests.json.gz`] : []),
    '--console-output',
    `/raw/${rawDir}/k6-console.log`,
    ...Object.entries(k6Environment(k6)).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    `/scripts/${k6.script}`,
  ])
  const consoleText = await readFile(`${rawPath(rawDir)}k6-console.log`, 'utf8')
  return {
    client: parse(output),
    before: edgeLogged(consoleText, 'before'),
    after: edgeLogged(consoleText, 'after'),
    startedAt,
    endedAt: Date.now(),
    warmUpMs: k6.warmUpSeconds * 1000,
  }
}

export function questionSettings({ resource, permission, subject, allowed }: ExpectedAnswer, prefix: '' | 'DENIED_' = ''): Record<string, string> {
  return { [`${prefix}RESOURCE`]: resource, [`${prefix}PERMISSION`]: permission, [`${prefix}SUBJECT`]: subject, [`${prefix}ALLOWED`]: String(allowed) }
}

const statsRead = ({ at, payload }: EdgeRead): StatsRead => ({ at, stats: payload === '' ? undefined : parseStats(payload) })

function withStats<C>(served: Served, { before, after, ...run }: Measured<C>): ServiceRun<C> {
  const edges = { before: { at: before.at }, after: { at: after.at } }
  if (served === 'spicedb') {
    const read = before.payload !== '' && after.payload !== ''
    const spiceDb = read ? spiceDbStatsDuring(parseSpiceDbMetrics(before.payload), parseSpiceDbMetrics(after.payload)) : undefined
    return { ...run, ...edges, stats: undefined, spiceDb, serverCpuMicros: spiceDb === undefined ? undefined : spiceDb.cpuSeconds * 1e6 }
  }
  const stats = statsDuring({ before: statsRead(before), after: statsRead(after) })
  return { ...run, ...edges, stats, spiceDb: undefined, serverCpuMicros: stats?.cpuMicros }
}

export async function runChecks(lab: Lab, served: Served, k6: K6Script, rawDir: string, requests: RequestLog): Promise<ChecksRun> {
  return withStats(served, await runK6(lab, k6, rawDir, requests, parseK6Summary))
}

export function cpuMicrosIn(payload: string): number {
  const parsed: unknown = JSON.parse(payload)
  const { cpuMicros } = fieldsOf(parsed)
  if (typeof cpuMicros !== 'number') throw new Error(`the serving process's CPU read back as ${payload.slice(0, 200)}`)
  return cpuMicros
}

const cpuRead = ({ at, payload }: EdgeRead): CpuRead => ({ at, cpuMicros: payload === '' ? undefined : cpuMicrosIn(payload) })

export function writeEdges(scheme: WriteLoad['scheme'], before: EdgeRead, after: EdgeRead): WriteEdges {
  return scheme === 'a' ? { scheme, before: statsRead(before), after: statsRead(after) } : { scheme, before: cpuRead(before), after: cpuRead(after) }
}

export async function runWrites(lab: Lab, scheme: WriteLoad['scheme'], k6: K6Script, rawDir: string): Promise<WriteRun> {
  const { before, after, ...run } = await runK6(lab, k6, rawDir, 'dropped', parseWriteSummary)
  return { ...run, ...writeEdges(scheme, before, after) }
}

export async function runChurn(lab: Lab, k6: K6Script, rawDir: string): Promise<ChurnRun> {
  return withStats('keymaker', await runK6(lab, k6, rawDir, 'dropped', parseChurnSummary))
}

export function questionsFor({ rate, seconds }: Pick<OrgCell, 'rate' | 'seconds'>): number {
  return rate * (warmUpSeconds + seconds)
}

export function orgAskingOf({ rate, seconds, freshShare }: Pick<OrgCell, 'rate' | 'seconds' | 'freshShare'>): OrgAsking {
  return { rate, freshRate: (rate * freshShare) / 100, seconds, warmUpSeconds }
}

export async function runOrg(lab: Lab, served: Served, k6: K6Script, rawDir: string): Promise<OrgRun> {
  return withStats(served, await runK6(lab, k6, rawDir, 'dropped', parseOrgSummary))
}

export async function runHot(lab: Lab, served: Served, k6: K6Script, rawDir: string): Promise<HotRun> {
  return withStats(served, await runK6(lab, k6, rawDir, 'dropped', parseHotSummary))
}

export function runEmpty(lab: Lab, k6: K6Script, rawDir: string): Promise<Measured<ClientResult>> {
  return runK6(lab, k6, rawDir, 'kept', parseK6Summary)
}

export function measuredWindow(
  run: { before: { at: number }; after: { at: number }; startedAt: number; endedAt: number; warmUpMs: number },
  { offsetMs, uncertaintyMs }: ClockOffset,
): Window {
  const window = { startedAt: run.before.at - offsetMs, endedAt: run.after.at - offsetMs }
  if (window.startedAt < run.startedAt + run.warmUpMs - uncertaintyMs || window.endedAt > run.endedAt + uncertaintyMs) {
    throw new Error(
      `with the VM's clock ${String(Math.round(offsetMs))} ms off Windows', k6's reads at the measured part's edges land at ${String(window.startedAt)} and ${String(window.endedAt)}, outside its run from ${String(run.startedAt)} to ${String(run.endedAt)} and past its warm-up`,
    )
  }
  return window
}
