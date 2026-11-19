import type { Cell } from './cell.ts'
import type { EmptyTarget } from './k6.ts'

export interface Ladder {
  cell: Omit<Cell, 'rate'>
  rates: number[]
}

export type MeasuredRun = { check: Cell } | { empty: EmptyTarget }

export type Run = MeasuredRun | { ladder: Ladder }

export interface Experiment {
  name: string
  runs: Run[]
  idleWindow: boolean
  relativeTo?: string
}

export const anchor: Cell = { world: 'depth-1', subject: 'allowed', rate: 100, seconds: 70, switches: { checkCaches: true, groupIndex: true } }

const walkOnly = { checkCaches: false, groupIndex: false }
const subjects = ['allowed', 'denied'] as const
const latencyRate = 50
const ladderRates = [50, 100, 200, 400, 800, 1600, 3200]

const latencyCells = (worlds: readonly string[]): Run[] =>
  worlds.flatMap((world) => subjects.map((subject) => ({ check: { world, subject, rate: latencyRate, seconds: 70, switches: walkOnly } })))

const ladders = (worlds: readonly string[]): Run[] =>
  worlds.flatMap((world) => subjects.map((subject) => ({ ladder: { cell: { world, subject, seconds: 70, switches: walkOnly }, rates: ladderRates } })))

const experiments: Experiment[] = [
  { name: 'smoke', runs: [{ check: { world: 'depth-8', subject: 'denied', rate: 100, seconds: 70, switches: walkOnly } }], idleWindow: false },
  {
    name: 'e0',
    runs: [{ empty: 'nest' }, { empty: 'fastify' }, { check: { world: 'direct', subject: 'allowed', rate: 100, seconds: 70, switches: walkOnly } }],
    idleWindow: true,
  },
  {
    name: 'e1',
    runs: [...latencyCells(['depth-1', 'depth-2', 'depth-4', 'depth-8', 'depth-16', 'depth-32']), ...ladders(['depth-1', 'depth-8', 'depth-32'])],
    idleWindow: false,
    relativeTo: 'depth-1',
  },
  {
    name: 'e2',
    runs: [
      ...latencyCells(['width-10', 'width-100', 'width-1000', 'width-10000', 'fan-in-10', 'fan-in-1000', 'members-1000', 'members-10000', 'members-100000']),
      ...ladders(['width-1000', 'fan-in-1000', 'members-100000']),
    ],
    idleWindow: false,
    relativeTo: 'width-10',
  },
]

export function experiment(name: string): Experiment {
  const found = experiments.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`there is no experiment called ${name}, only ${experiments.map((candidate) => candidate.name).join(', ')}`)
  return found
}
