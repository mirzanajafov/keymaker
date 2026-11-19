import type { SharedIterationsScenario } from 'k6/options'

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

export type OrgPair = readonly [document: string, user: string]

export function orgCheck([document, user]: OrgPair): { resource: string; permission: string; subject: string } {
  return { resource: `document:${document}`, permission: 'view', subject: `user:${user}` }
}

export function orgGrant(vu: number, folder: string, present: boolean): WriteUpdate[] {
  return [{ op: present ? 'delete' : 'touch', tuple: `folder:${folder}#viewer@user:writer_${String(vu)}` }]
}

export const hotDocuments = ['d_0', 'd_1', 'd_2', 'd_3', 'd_4']

export const hotWarmUpDocument = 'd_5'

export const hotSubjects = 10_000

export const hotWarmUpChecks = 1000

const hotLeadInMs = 1000

const hotSlotMs = 10_000

export const hotDocumentSeconds = (hotLeadInMs + hotDocuments.length * hotSlotMs) / 1000

export const hotBurstNames = hotDocuments.map((_, burst) => `burst${String(burst)}`)

export function hotDocumentBursts(warmUpMs: number, vus: number): Record<string, SharedIterationsScenario> {
  const burst = (startMs: number, durationMs: number, iterations: number): SharedIterationsScenario => ({
    executor: 'shared-iterations',
    vus,
    iterations,
    startTime: `${String(startMs)}ms`,
    maxDuration: `${String(durationMs)}ms`,
    gracefulStop: '0s',
  })
  return {
    warmUp: { ...burst(0, warmUpMs, hotWarmUpChecks), exec: 'warmUpHotDocument', tags: { phase: 'warmUp' } },
    ...Object.fromEntries(
      hotBurstNames.map((name, index) => [
        name,
        {
          ...burst(warmUpMs + hotLeadInMs + index * hotSlotMs, hotSlotMs, hotSubjects),
          exec: 'askHotDocument',
          env: { HOT_BURST: String(index) },
          tags: { phase: 'measured' },
        },
      ]),
    ),
  }
}

export const hotFolder = 'f_49999'

export const hotFolderDocuments = Array.from({ length: 200 }, (_, n) => `hot_${String(n)}`)

export const hotTargets = ['document', 'folder'] as const

export type HotTarget = (typeof hotTargets)[number]

export function hotTargetOf(asked: string): HotTarget | undefined {
  return hotTargets.find((target) => target === asked)
}
