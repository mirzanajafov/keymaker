import { groupModes } from '@keymaker/service/config'
import { type ChurnMode, churnModes, freshSettledAfterMs, hotTargets, settledAfterMs } from '../k6/keys.ts'
import type { Cell } from './cell.ts'
import type { ChurnLoad, EmptyTarget, Freshness, HotCell, OrgCell, WriteLoad } from './k6.ts'

export type Ladder = { rates: number[] } & ({ cell: Omit<Cell, 'rate'> } | { org: Omit<OrgCell, 'rate'> })

export type MeasuredRun = { check: Cell } | { empty: EmptyTarget } | { write: WriteLoad } | { churn: ChurnLoad } | { org: OrgCell } | { hot: HotCell }

export type Run = MeasuredRun | { ladder: Ladder }

export interface Experiment {
  name: string
  runs: Run[]
  idleWindow: boolean
  relativeTo?: string
}

export const anchor: Cell = { world: 'depth-1', subject: 'allowed', rate: 800, seconds: 70, switches: { checkCaches: true, groupMode: 'index' } }

export const floor = { rate: 100, seconds: 70 }

const walkOnly = { checkCaches: false, groupMode: 'walk' } as const
const subjects = ['allowed', 'denied'] as const
const latencyRate = 50
const ladderRates = [100, 200, 400, 800, 1600, 3200]

const latencyCells = (worlds: readonly string[]): Run[] =>
  worlds.flatMap((world) => subjects.map((subject) => ({ check: { world, subject, rate: latencyRate, seconds: 70, switches: walkOnly } })))

const threeWays = (worlds: readonly string[]): Run[] =>
  worlds.flatMap((world) =>
    subjects.flatMap((subject) =>
      groupModes.map((groupMode) => ({ check: { world, subject, rate: latencyRate, seconds: 70, switches: { checkCaches: false, groupMode } } })),
    ),
  )

const ladders = (worlds: readonly string[]): Run[] =>
  worlds.flatMap((world) => subjects.map((subject) => ({ ladder: { cell: { world, subject, seconds: 70, switches: walkOnly }, rates: ladderRates } })))

const writerCounts = [1, 2, 4, 16, 64]

const writeLadder = (): Run[] => [
  ...(['a', 'b'] as const).flatMap((scheme) =>
    [1, 10, 100].flatMap((tuplesPerWrite) => writerCounts.map((writers) => ({ write: { scheme, writers, tuplesPerWrite, seconds: 70 } }))),
  ),
  ...writerCounts.map((writers) => ({ write: { scheme: 'a' as const, writers, tuplesPerWrite: 10, seconds: 70, readsRate: 100 } })),
]

const churnRate = 10

export const churnLoad = (world: string, mode: ChurnMode): ChurnLoad => ({ world, mode, writesRate: churnRate, questionRate: latencyRate, seconds: 70 })

const churnRuns = (worlds: readonly (readonly [string, readonly ChurnMode[]])[]): Run[] =>
  worlds.flatMap(([world, modes]) => modes.map((mode) => ({ churn: churnLoad(world, mode) })))

const freshnesses: Freshness[] = ['fully_consistent', { quantumMs: 100 }, { quantumMs: 1000 }, { quantumMs: 5000 }, { quantumMs: 10_000 }]

const e4Runs = (rate: number): Run[] => [
  ...freshnesses.map((freshness) => ({ org: { rate, seconds: 70, freshness, dedup: true, freshShare: 0, settleMs: settledAfterMs } })),
  ...hotTargets.flatMap((target) => [true, false].map((dedup) => ({ hot: { target, dedup } }))),
]

const e5Runs = (rate: number): Run[] => [
  ...[0, 1, 10, 50].map((freshShare) => ({
    org: { rate, seconds: 70, freshness: { quantumMs: 1000 }, dedup: true, freshShare, settleMs: freshSettledAfterMs },
  })),
  { org: { rate, seconds: 70, freshness: 'fully_consistent', dedup: true, freshShare: 50, settleMs: freshSettledAfterMs } },
]

const orgCellRate = 100

export const experiments: Experiment[] = [
  { name: 'smoke', runs: [{ check: { world: 'depth-8', subject: 'denied', rate: 100, seconds: 70, switches: walkOnly } }], idleWindow: false },
  {
    name: 'e0',
    runs: [{ empty: 'nest' }, { empty: 'fastify' }, { check: { world: 'direct', subject: 'allowed', ...floor, switches: walkOnly } }],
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
  {
    name: 'e3',
    runs: threeWays(['depth-1', 'depth-8', 'depth-32', 'width-1000', 'fan-in-1000', 'members-100000']),
    idleWindow: false,
    relativeTo: 'depth-1',
  },
  {
    name: 'e3w',
    runs: churnRuns([
      ['depth-8', churnModes],
      ['depth-32', churnModes],
      ['width-1000', churnModes],
      ['fan-in-1000', ['members']],
      ['members-100000', ['members']],
    ]),
    idleWindow: false,
  },
  {
    name: 'e4l',
    runs: [{ ladder: { org: { seconds: 70, freshness: { quantumMs: 1000 }, dedup: true, freshShare: 0, settleMs: settledAfterMs }, rates: ladderRates } }],
    idleWindow: false,
  },
  { name: 'e4', runs: e4Runs(orgCellRate), idleWindow: false },
  { name: 'e5', runs: e5Runs(orgCellRate), idleWindow: false },
  { name: 'e6', runs: writeLadder(), idleWindow: false },
]

export function experiment(name: string): Experiment {
  const found = experiments.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`there is no experiment called ${name}, only ${experiments.map((candidate) => candidate.name).join(', ')}`)
  return found
}
