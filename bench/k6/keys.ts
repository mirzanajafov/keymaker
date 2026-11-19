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
