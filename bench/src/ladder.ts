export interface StepReading {
  rate: number
  valid: boolean
  p99Ms: number
}

export interface Climb {
  knee: { rate: number; reason: string } | undefined
  heldRate: number | undefined
  contaminatedAt: number | undefined
}

const kneeFactor = 3

export function kneeReason(step: StepReading, first: StepReading): string | undefined {
  if (!step.valid) return 'it was not valid'
  if (step.p99Ms > kneeFactor * first.p99Ms) {
    return `its p99 of ${step.p99Ms.toFixed(3)} ms is over ${String(kneeFactor)} times the first step's ${first.p99Ms.toFixed(3)} ms`
  }
  return undefined
}

export async function climb(rates: readonly number[], step: (rate: number) => Promise<StepReading | undefined>): Promise<Climb> {
  let first: StepReading | undefined
  let heldRate: number | undefined
  for (const rate of rates) {
    const reading = await step(rate)
    if (reading === undefined) return { knee: undefined, heldRate, contaminatedAt: rate }
    first ??= reading
    const reason = kneeReason(reading, first)
    if (reason !== undefined) return { knee: { rate, reason }, heldRate, contaminatedAt: undefined }
    heldRate = rate
  }
  return { knee: undefined, heldRate, contaminatedAt: undefined }
}
