export interface WriteUpdate {
  op: 'touch' | 'delete'
  tuple: string
}

export const churnModes = ['members', 'nesting'] as const

export type ChurnMode = (typeof churnModes)[number]

export function churnModeOf(asked: string): ChurnMode | undefined {
  return churnModes.find((mode) => mode === asked)
}

export function writeUpdates(vu: number, tuples: number, present: boolean): WriteUpdate[] {
  return Array.from({ length: tuples }, (_, n) => ({
    op: present ? 'delete' : 'touch',
    tuple: `document:written-${String(vu)}#viewer@user:writer-${String(n)}`,
  }))
}

export function churnUpdates(mode: ChurnMode, vu: number, group: string, present: boolean): WriteUpdate[] {
  const op = present ? 'delete' : 'touch'
  if (mode === 'members') return [{ op, tuple: `group:${group}#member@user:churner_${String(vu)}` }]
  const side = `side_${String(vu)}`
  const nesting: WriteUpdate = { op, tuple: `group:${group}#member@group:${side}#member` }
  if (present) return [nesting]
  return [nesting, ...[0, 1].map((n): WriteUpdate => ({ op: 'touch', tuple: `group:${side}#member@user:${side}_${String(n)}` }))]
}

export const oracleEvery = 50

export interface CheckQuestion {
  resource: string
  permission: string
  subject: string
}

export type Answer = boolean | 'failed' | 'neither'

export const answeredAs = (answer: Answer, allowed: boolean | null) => answer === 'failed' || answer === allowed

export type OrgPair = readonly [document: string, user: string]

export function orgCheck([document, user]: OrgPair): CheckQuestion {
  return { resource: `document:${document}`, permission: 'view', subject: `user:${user}` }
}

export function orgGrant(user: string, folder: string, present: boolean): WriteUpdate[] {
  return [{ op: present ? 'delete' : 'touch', tuple: `folder:${folder}#viewer@user:${user}` }]
}

export interface OrgAsking {
  rate: number
  freshRate: number
  seconds: number
  warmUpSeconds: number
}

export type QuestionKind = 'plain' | 'fresh'

export const questionKinds: readonly QuestionKind[] = ['plain', 'fresh']

export interface QuestionRange {
  from: number
  count: number
}

export function orgQuestionRange({ rate, freshRate, seconds, warmUpSeconds }: OrgAsking, kind: QuestionKind, phase: 'measured' | 'warmUp'): QuestionRange {
  const plainRate = rate - freshRate
  const phaseSeconds = phase === 'measured' ? seconds : warmUpSeconds
  const from = (phase === 'measured' ? 0 : rate * seconds) + (kind === 'plain' ? 0 : plainRate * phaseSeconds)
  return { from, count: (kind === 'plain' ? plainRate : freshRate) * phaseSeconds }
}

const leastSamples = 100

export function orgSampled(asking: OrgAsking, index: number): boolean {
  if (index % oracleEvery === 0) return true
  return questionKinds.some((kind) => {
    const { from, count } = orgQuestionRange(asking, kind, 'measured')
    const step = Math.max(1, Math.min(oracleEvery, Math.floor(count / leastSamples)))
    return index >= from && index < from + count && (index - from) % step === 0
  })
}

export const settledAfterMs = 200

export const freshSettledAfterMs = 1000

export const orgModes = ['minimize_latency', 'fully_consistent'] as const

export type OrgMode = (typeof orgModes)[number]

export function orgModeOf(asked: string): OrgMode | undefined {
  return orgModes.find((mode) => mode === asked)
}

export type FreshConsistency = { mode: OrgMode } | { mode: 'at_least_as_fresh'; zookie: string }

export function fieldOf(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? new Map<string, unknown>(Object.entries(value)).get(name) : undefined
}

function fieldIn(body: unknown, name: string): unknown {
  if (typeof body !== 'string') return undefined
  try {
    return fieldOf(JSON.parse(body), name)
  } catch {
    return undefined
  }
}

export function writtenAtIn(status: number, body: unknown): string | undefined {
  if (status !== 200) return undefined
  const writtenAt = fieldIn(body, 'writtenAt')
  return typeof writtenAt === 'string' ? writtenAt : undefined
}

export function freshCheckAfter(mode: OrgMode, writtenAt: string | undefined): FreshConsistency | undefined {
  if (writtenAt === undefined) return undefined
  return mode === 'minimize_latency' ? { mode: 'at_least_as_fresh', zookie: writtenAt } : { mode }
}

export const writeTimedOut = (status: number, body: unknown) => status === 504 && fieldIn(body, 'code') === 'deadline_exceeded'

export const hotDocuments = ['d_0', 'd_1', 'd_2', 'd_3', 'd_4']

export const hotWarmUpDocument = 'd_5'

export const hotSubjects = 2000

export const hotWarmUpChecks = 1000

export const hotLeadInMs = 1000

export const hotBurstNames = hotDocuments.map((_, burst) => `burst${String(burst)}`)

export const hotUser = (index: number) => `u_${String(index)}`

export const hotFolder = 'f_49999'

export const hotFolderDocuments = Array.from({ length: 200 }, (_, n) => `hot_${String(n)}`)

export const hotFolderRate = 1

export const hotFolderSeconds = 70

export const hotFolderBatches = hotFolderRate * hotFolderSeconds

export const hotFolderWarmUpBatches = 2

export const hotTargets = ['document', 'folder'] as const

export type HotTarget = (typeof hotTargets)[number]

export function hotTargetOf(asked: string): HotTarget | undefined {
  return hotTargets.find((target) => target === asked)
}
