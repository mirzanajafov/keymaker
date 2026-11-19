export interface WriteUpdate {
  op: 'touch' | 'delete'
  tuple: string
}

export function writeUpdates(vu: number, tuples: number, present: boolean): WriteUpdate[] {
  return Array.from({ length: tuples }, (_, n) => ({
    op: present ? 'delete' : 'touch',
    tuple: `document:written-${String(vu)}#viewer@user:writer-${String(n)}`,
  }))
}
