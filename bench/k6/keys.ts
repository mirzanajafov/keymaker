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

export function orgGrant(user: string, folder: string, present: boolean): WriteUpdate[] {
  return [{ op: present ? 'delete' : 'touch', tuple: `folder:${folder}#viewer@user:${user}` }]
}

export interface OrgAsking {
  rate: number
  freshRate: number
  seconds: number
  warmUpSeconds: number
}

export function orgQuestionAt(
  { rate, freshRate, seconds, warmUpSeconds }: OrgAsking,
  kind: 'plain' | 'fresh',
  phase: 'measured' | 'warmUp',
  iteration: number,
): number {
  const phaseStart = phase === 'measured' ? 0 : rate * seconds
  const plainBefore = kind === 'plain' ? 0 : (rate - freshRate) * (phase === 'measured' ? seconds : warmUpSeconds)
  return phaseStart + plainBefore + iteration
}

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
