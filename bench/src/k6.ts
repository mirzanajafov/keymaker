import { readFile } from 'node:fs/promises'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { type ChurnMode, hotDocumentSeconds, type HotTarget } from '../k6/keys.ts'
import type { ClockOffset } from './clock.ts'
import { fieldsOf } from './json.ts'
import { bareUrlInLab, bPrototypeUrlInLab, type Lab, serviceToken, serviceUrlInLab } from './lab.ts'
import type { Window } from './quiet.ts'
import { rawPath } from './paths.ts'
import { parseStats, type RunStats, statsDuring } from './stats.ts'
import type { Asked, Question } from './worlds.ts'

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

export interface ServiceRun<C> {
  client: C
  before: StatsRead
  after: StatsRead
  startedAt: number
  endedAt: number
  stats: RunStats | undefined
  serverCpuMicros: number | undefined
}

export type ChecksRun = ServiceRun<ClientResult>

export interface WriteClient {
  writes: Latencies & { requests: number; failedRequests: number; dropped: number; succeededWholeRun: number }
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

export type WriteRun = WriteEdges & { client: WriteClient; startedAt: number; endedAt: number }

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
}

export interface HotCell {
  target: HotTarget
  dedup: boolean
}

export interface Drain {
  requests: number
  drainMs: number
}

export interface HotClient extends ClientResult {
  warmUp: Drain | undefined
  bursts: Drain[]
}

export type HotRun = ServiceRun<HotClient>

export const hotFolderRate = 2

export const hotFolderSeconds = 70

export type OrgRun = ServiceRun<WriteClient>

export const orgChecksPerWrite = 100

const warmUpSeconds = 2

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
    dropped: number(fields, 'dropped'),
    succeededWholeRun: number(fields, 'succeededWholeRun'),
  }
}

export function parseWriteSummary(text: string): WriteClient {
  const parsed: unknown = JSON.parse(text)
  const { writes, reads } = fieldsOf(parsed)
  const asked = fieldsOf(reads)
  return { writes: writesIn(fieldsOf(writes)), reads: number(asked, 'requests') === 0 ? undefined : clientIn(asked) }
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
  return { ...clientIn(fields), warmUp: warmUp === undefined ? undefined : drainOf(warmUp), bursts: bursts.map(drainOf) }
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
}

export type EmptyTarget = 'nest' | 'fastify'

export type RequestLog = 'kept' | 'dropped'

export function edgeLogged(consoleText: string, edge: 'before' | 'after'): EdgeRead {
  const [, at, encoded] = new RegExp(`keymaker-edge ${edge} (\\d+) ([A-Za-z0-9+/=]*)`).exec(consoleText) ?? []
  if (at === undefined || encoded === undefined) throw new Error(`k6 logged no read from ${edge} the measured part:\n${consoleText}`)
  return { at: Number(at), payload: Buffer.from(encoded, 'base64').toString('utf8') }
}

async function runK6<C>(
  lab: Lab,
  script: string,
  settings: Record<string, string>,
  seconds: number,
  rawDir: string,
  requests: RequestLog,
  parse: (summary: string) => C,
): Promise<Measured<C>> {
  const all = { ...settings, SERVICE_TOKEN: serviceToken, WARM_UP_SECONDS: String(warmUpSeconds), SECONDS: String(seconds) }
  const startedAt = Date.now()
  const output = await lab.k6([
    'run',
    '--quiet',
    ...(requests === 'kept' ? ['--out', `json=/raw/${rawDir}/requests.json.gz`] : []),
    '--console-output',
    `/raw/${rawDir}/k6-console.log`,
    ...Object.entries(all).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    `/scripts/${script}`,
  ])
  const consoleText = await readFile(`${rawPath(rawDir)}k6-console.log`, 'utf8')
  return { client: parse(output), before: edgeLogged(consoleText, 'before'), after: edgeLogged(consoleText, 'after'), startedAt, endedAt: Date.now() }
}

function questionSettings({ resource, permission, subject, allowed }: ExpectedAnswer, prefix: '' | 'DENIED_' = ''): Record<string, string> {
  return { [`${prefix}RESOURCE`]: resource, [`${prefix}PERMISSION`]: permission, [`${prefix}SUBJECT`]: subject, [`${prefix}ALLOWED`]: String(allowed) }
}

const statsRead = ({ at, payload }: EdgeRead): StatsRead => ({ at, stats: payload === '' ? undefined : parseStats(payload) })

function withStats<C>({ before, after, ...run }: Measured<C>): ServiceRun<C> {
  const edges = { before: statsRead(before), after: statsRead(after) }
  const stats = statsDuring(edges)
  return { ...run, ...edges, stats, serverCpuMicros: stats?.cpuMicros }
}

export async function runChecks(lab: Lab, question: ExpectedAnswer, rate: number, seconds: number, rawDir: string, requests: RequestLog): Promise<ChecksRun> {
  const settings = { SERVICE_URL: serviceUrlInLab, ...questionSettings(question), RATE: String(rate) }
  return withStats(await runK6(lab, 'check.ts', settings, seconds, rawDir, requests, parseK6Summary))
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

export async function runWrites(lab: Lab, load: WriteLoad, question: ExpectedAnswer, rawDir: string): Promise<WriteRun> {
  const settings = {
    ...questionSettings(question),
    SERVICE_URL: load.scheme === 'a' ? serviceUrlInLab : bPrototypeUrlInLab,
    WRITERS: String(load.writers),
    TUPLES: String(load.tuplesPerWrite),
    READS_RATE: String(load.readsRate ?? 0),
  }
  const { before, after, ...run } = await runK6(lab, 'write.ts', settings, load.seconds, rawDir, 'dropped', parseWriteSummary)
  return { ...run, ...writeEdges(load.scheme, before, after) }
}

export async function runChurn(lab: Lab, load: ChurnLoad, asked: Asked, churnGroup: string, rawDir: string): Promise<ChurnRun> {
  const settings = {
    SERVICE_URL: serviceUrlInLab,
    ...questionSettings({ ...asked.allowed, allowed: true }),
    ...questionSettings({ ...asked.denied, allowed: false }, 'DENIED_'),
    CHURN: load.mode,
    CHURN_GROUP: churnGroup,
    WRITES_RATE: String(load.writesRate),
    QUESTION_RATE: String(load.questionRate),
  }
  return withStats(await runK6(lab, 'churn.ts', settings, load.seconds, rawDir, 'dropped', parseChurnSummary))
}

export function questionsFor({ rate, seconds }: Pick<OrgCell, 'rate' | 'seconds'>): number {
  return rate * (warmUpSeconds + seconds)
}

export async function runOrg(lab: Lab, { rate, seconds, freshness }: OrgCell, readsDir: string, rawDir: string): Promise<OrgRun> {
  if (rate % orgChecksPerWrite !== 0) {
    throw new Error(
      `an org run's rate must be a multiple of ${String(orgChecksPerWrite)}, so its writes come to a whole number a second, and ${String(rate)} isn't`,
    )
  }
  const settings = {
    SERVICE_URL: serviceUrlInLab,
    READS_DIR: `/raw/${readsDir}`,
    RATE: String(rate),
    WRITES_RATE: String(rate / orgChecksPerWrite),
    CONSISTENCY: freshness === 'fully_consistent' ? 'fully_consistent' : 'minimize_latency',
  }
  return withStats(await runK6(lab, 'org.ts', settings, seconds, rawDir, 'dropped', parseWriteSummary))
}

export async function runHot(lab: Lab, { target }: HotCell, readsDir: string, rawDir: string): Promise<HotRun> {
  const settings = { SERVICE_URL: serviceUrlInLab, READS_DIR: `/raw/${readsDir}`, HOT: target, RATE: String(hotFolderRate) }
  const seconds = target === 'document' ? hotDocumentSeconds : hotFolderSeconds
  return withStats(await runK6(lab, 'hot.ts', settings, seconds, rawDir, 'dropped', parseHotSummary))
}

export function runEmpty(lab: Lab, target: EmptyTarget, rate: number, seconds: number, rawDir: string): Promise<Measured<ClientResult>> {
  const urls =
    target === 'nest'
      ? { URL: `${serviceUrlInLab}/internal/empty`, CPU_URL: `${serviceUrlInLab}/internal/stats` }
      : { URL: `${bareUrlInLab}/empty`, CPU_URL: `${bareUrlInLab}/cpu` }
  return runK6(lab, 'empty.ts', { ...urls, RATE: String(rate) }, seconds, rawDir, 'kept', parseK6Summary)
}

export function measuredWindow(
  run: { before: { at: number }; after: { at: number }; startedAt: number; endedAt: number },
  { offsetMs, uncertaintyMs }: ClockOffset,
): Window {
  const window = { startedAt: run.before.at - offsetMs, endedAt: run.after.at - offsetMs }
  const warmUpMs = warmUpSeconds * 1000
  if (window.startedAt < run.startedAt + warmUpMs - uncertaintyMs || window.endedAt > run.endedAt + uncertaintyMs) {
    throw new Error(
      `with the VM's clock ${String(Math.round(offsetMs))} ms off Windows', k6's reads at the measured part's edges land at ${String(window.startedAt)} and ${String(window.endedAt)}, outside its run from ${String(run.startedAt)} to ${String(run.endedAt)} and past its warm-up`,
    )
  }
  return window
}
