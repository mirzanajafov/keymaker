import { describe, expect, it } from 'vitest'
import type { Cell } from '../src/cell.ts'
import { experiment } from '../src/experiments.ts'
import { climb, kneeReason, type StepReading } from '../src/ladder.ts'
import { relativeTo, runName, stepName } from '../src/session-rules.ts'
import { smallWorldNames } from '../src/worlds.ts'

const aStep = (rate: number, p99Ms: number, valid = true): StepReading => ({ rate, valid, p99Ms })

function aLadderOf(readings: Record<number, StepReading | undefined>) {
  const asked: number[] = []
  return {
    asked,
    step: (rate: number) => {
      asked.push(rate)
      return Promise.resolve(readings[rate])
    },
  }
}

const walkOnly = { checkCaches: false, groupIndex: false }
const aCell = (world: string, subject: 'allowed' | 'denied'): Cell => ({ world, subject, rate: 50, seconds: 70, switches: walkOnly })

describe('a rate ladder', () => {
  it('calls a step the knee when it is not valid or its p99 passes three times the first step', () => {
    expect(kneeReason(aStep(400, 3.0), aStep(50, 1))).toBeUndefined()
    expect(kneeReason(aStep(400, 3.1), aStep(50, 1))).toBe("its p99 of 3.100 ms is over 3 times the first step's 1.000 ms")
    expect(kneeReason(aStep(400, 1, false), aStep(50, 1))).toBe('it was not valid')
  })

  it('climbs in order, stops at the knee and holds the rate below it', async () => {
    const ladder = aLadderOf({ 50: aStep(50, 1), 100: aStep(100, 1.2), 200: aStep(200, 2.5), 400: aStep(400, 4), 800: aStep(800, 9) })

    expect(await climb([50, 100, 200, 400, 800], ladder.step)).toEqual({
      knee: { rate: 400, reason: "its p99 of 4.000 ms is over 3 times the first step's 1.000 ms" },
      heldRate: 200,
      contaminatedAt: undefined,
    })
    expect(ladder.asked).toEqual([50, 100, 200, 400])
  })

  it('holds no rate when the first step is already the knee, and the top rate when no step is', async () => {
    expect(await climb([50, 100], aLadderOf({ 50: aStep(50, 1, false) }).step)).toEqual({
      knee: { rate: 50, reason: 'it was not valid' },
      heldRate: undefined,
      contaminatedAt: undefined,
    })
    expect(await climb([50, 100], aLadderOf({ 50: aStep(50, 1), 100: aStep(100, 2) }).step)).toEqual({
      knee: undefined,
      heldRate: 100,
      contaminatedAt: undefined,
    })
  })

  it('stops at a contaminated step without deciding a knee, since the rest would build on noise', async () => {
    const ladder = aLadderOf({ 50: aStep(50, 1), 100: undefined })

    expect(await climb([50, 100, 200], ladder.step)).toEqual({ knee: undefined, heldRate: 50, contaminatedAt: 100 })
    expect(ladder.asked).toEqual([50, 100])
  })

  it('names a ladder and each of its steps by the cell it climbs', () => {
    const ladder = { cell: { world: 'depth-8', subject: 'denied' as const, seconds: 70, switches: walkOnly }, rates: [50, 100] }

    expect(runName({ ladder })).toBe('depth-8-denied-no-caches-no-index-ladder')
    expect(stepName(ladder, 100)).toBe('depth-8-denied-no-caches-no-index-at-100')
  })
})

describe('the relative curve', () => {
  it("reads each cell against the same session's reference cell for its subject, and skips a cell whose reference didn't count", () => {
    const counted = (world: string, subject: 'allowed' | 'denied', p50Ms: number, p99Ms: number) => ({
      name: `${world}-${subject}`,
      cell: aCell(world, subject),
      p50Ms,
      p99Ms,
    })

    expect(relativeTo('depth-1', [counted('depth-1', 'allowed', 2, 4), counted('depth-8', 'allowed', 6, 10), counted('depth-8', 'denied', 7, 12)])).toEqual({
      'depth-1-allowed': { p50: 1, p99: 1 },
      'depth-8-allowed': { p50: 3, p99: 2.5 },
    })
  })
})

describe('E1 and E2', () => {
  it('measure every world both ways at 50 a second, walk only, and ladder three worlds each from 50 to 3,200 a second', () => {
    for (const [name, latencyWorlds, ladderWorlds] of [
      ['e1', 6, ['depth-1', 'depth-8', 'depth-32']],
      ['e2', 9, ['width-1000', 'fan-in-1000', 'members-100000']],
    ] as const) {
      const { runs, relativeTo: reference } = experiment(name)
      const cells = runs.flatMap((run) => ('check' in run ? [run.check] : []))
      const ladders = runs.flatMap((run) => ('ladder' in run ? [run.ladder] : []))

      expect(cells).toHaveLength(latencyWorlds * 2)
      expect(cells.every(({ rate, switches }) => rate === 50 && !switches.checkCaches && !switches.groupIndex)).toBe(true)
      expect([...new Set(ladders.map(({ cell }) => cell.world))]).toEqual(ladderWorlds)
      expect(ladders.every(({ rates }) => rates.join(' ') === '50 100 200 400 800 1600 3200')).toBe(true)
      expect([...cells.map(({ world }) => world), ...ladders.map(({ cell }) => cell.world)].every((world) => smallWorldNames.includes(world))).toBe(true)
      expect(cells.filter(({ world }) => world === reference).map(({ subject }) => subject)).toEqual(['allowed', 'denied'])
    }
  })
})
