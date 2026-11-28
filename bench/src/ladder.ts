import { type CellResult, serverStatsMissing } from './cell.ts'
import { generatorCpus } from './lab.ts'
import type { QuietRun } from './sampling.ts'
import { generatorNotValidBecause, joinedReasons, notValidBecause } from './stage.ts'

export interface StepReading {
  notValid: string | undefined
  p99Ms: number
  generatorCores: number
  generatorShortOfMemory: boolean
}

export type ClimbOutcome =
  { kind: 'knee'; rate: number; reason: string; byGenerator: boolean; heldRate: number | undefined } | { kind: 'top' } | { kind: 'contaminated'; rate: number }

const kneeFactor = 3
const saturatedShare = 0.9

export function generatorReading(notValid: string | undefined, quiet: QuietRun): Pick<StepReading, 'notValid' | 'generatorShortOfMemory'> {
  const shortOfMemory = generatorNotValidBecause(quiet)
  return { notValid: joinedReasons([notValid, shortOfMemory]), generatorShortOfMemory: shortOfMemory !== undefined }
}

export function stepReading(result: CellResult): StepReading {
  return {
    ...generatorReading(notValidBecause(result.client, serverStatsMissing(result)), result.quiet),
    p99Ms: result.client.p99Ms,
    generatorCores: result.generatorCores,
  }
}

export function kneeReason(step: StepReading, bestP99Ms: number | undefined): string | undefined {
  if (step.notValid !== undefined) return `it was not valid: ${step.notValid}`
  if (bestP99Ms !== undefined && step.p99Ms > kneeFactor * bestP99Ms) {
    return `its p99 of ${step.p99Ms.toFixed(3)} ms is over ${String(kneeFactor)} times the best p99 below it, ${bestP99Ms.toFixed(3)} ms`
  }
  return undefined
}

export async function climb(rates: readonly number[], step: (rate: number) => Promise<StepReading | undefined>): Promise<ClimbOutcome> {
  let bestP99Ms: number | undefined
  let heldRate: number | undefined
  for (const rate of rates) {
    const reading = await step(rate)
    if (reading === undefined) return { kind: 'contaminated', rate }
    const reason = kneeReason(reading, bestP99Ms)
    if (reason !== undefined) {
      return { kind: 'knee', rate, reason, byGenerator: reading.generatorShortOfMemory || reading.generatorCores >= saturatedShare * generatorCpus, heldRate }
    }
    heldRate = rate
    bestP99Ms = Math.min(bestP99Ms ?? reading.p99Ms, reading.p99Ms)
  }
  return { kind: 'top' }
}
