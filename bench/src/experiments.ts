import type { Cell } from './cell.ts'

export interface Experiment {
  name: string
  cells: Cell[]
}

export const anchor: Cell = { world: 'depth-1', subject: 'allowed', rate: 100, seconds: 70, switches: { checkCaches: true, groupIndex: true } }

const experiments: Experiment[] = [
  { name: 'smoke', cells: [{ world: 'depth-8', subject: 'denied', rate: 100, seconds: 70, switches: { checkCaches: false, groupIndex: false } }] },
]

export function experiment(name: string): Experiment {
  const found = experiments.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`there is no experiment called ${name}, only ${experiments.map((candidate) => candidate.name).join(', ')}`)
  return found
}
