export interface WriteUpdate {
  op: 'touch' | 'delete'
  tuple: string
}

export const churnModes = ['members', 'nesting'] as const

export type ChurnMode = (typeof churnModes)[number]

export function churnMode(asked: string): ChurnMode {
  const mode = churnModes.find((candidate) => candidate === asked)
  if (mode === undefined) throw new Error(`the churn mode must be one of ${churnModes.join(', ')}, got "${asked}"`)
  return mode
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
