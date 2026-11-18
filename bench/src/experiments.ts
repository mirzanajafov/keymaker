import type { Cell } from './cell.ts'
import type { EmptyTarget } from './k6.ts'

export type Run = { check: Cell } | { empty: EmptyTarget }

export interface Experiment {
  name: string
  runs: Run[]
  idleWindow: boolean
}

export const anchor: Cell = { world: 'depth-1', subject: 'allowed', rate: 100, seconds: 70, switches: { checkCaches: true, groupIndex: true } }

const walkOnly = { checkCaches: false, groupIndex: false }

const experiments: Experiment[] = [
  { name: 'smoke', runs: [{ check: { world: 'depth-8', subject: 'denied', rate: 100, seconds: 70, switches: walkOnly } }], idleWindow: false },
  {
    name: 'e0',
    runs: [{ empty: 'nest' }, { empty: 'fastify' }, { check: { world: 'direct', subject: 'allowed', rate: 100, seconds: 70, switches: walkOnly } }],
    idleWindow: true,
  },
]

export function experiment(name: string): Experiment {
  const found = experiments.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`there is no experiment called ${name}, only ${experiments.map((candidate) => candidate.name).join(', ')}`)
  return found
}
