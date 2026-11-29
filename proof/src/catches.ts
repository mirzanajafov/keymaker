import { checkDeadlineMs } from '@keymaker/service/check/checker'
import type { PlantedBug } from '@keymaker/service/planted/planted'
import type { Schema } from '@keymaker/service/schema/schema'
import { type HarnessRun, runHarness } from './harness.ts'
import type { History } from './history.ts'
import { type CatchOutcome, judgeCatch, settledPart, type Symptom, type Violation, verify } from './verify.ts'

export interface PlantedCatch {
  bug: PlantedBug
  capSeconds: number
  slowestInStep9Ms: number
  deadlineMs: number
  symptom?: Symptom
}

export const catches: PlantedCatch[] = [
  { bug: 'sequence-revision', capSeconds: 10, slowestInStep9Ms: 745, deadlineMs: checkDeadlineMs, symptom: 'tuples-check' },
  { bug: 'quantize-ignores-zookie', capSeconds: 20, slowestInStep9Ms: 6658, deadlineMs: checkDeadlineMs },
  { bug: 'cache-no-revision', capSeconds: 10, slowestInStep9Ms: 852, deadlineMs: checkDeadlineMs },
  { bug: 'read-cache-no-revision', capSeconds: 10, slowestInStep9Ms: 2178, deadlineMs: checkDeadlineMs },
  { bug: 'cut-cached', capSeconds: 20, slowestInStep9Ms: 1344, deadlineMs: checkDeadlineMs },
  { bug: 'dedup-across-revisions', capSeconds: 20, slowestInStep9Ms: 2439, deadlineMs: checkDeadlineMs },
  { bug: 'dedup-any-check', capSeconds: 10, slowestInStep9Ms: 197, deadlineMs: 500, symptom: 'check-deadline' },
  { bug: 'cut-shared', capSeconds: 60, slowestInStep9Ms: 27_789, deadlineMs: checkDeadlineMs },
  { bug: 'stale-index', capSeconds: 20, slowestInStep9Ms: 9110, deadlineMs: checkDeadlineMs },
  { bug: 'index-delete-shortcut', capSeconds: 30, slowestInStep9Ms: 10_325, deadlineMs: checkDeadlineMs },
  { bug: 'gc-early', capSeconds: 50, slowestInStep9Ms: 24_324, deadlineMs: checkDeadlineMs },
  { bug: 'gc-past-index', capSeconds: 30, slowestInStep9Ms: 13_971, deadlineMs: checkDeadlineMs },
  { bug: 'expand-reuses-cut', capSeconds: 260, slowestInStep9Ms: 127_368, deadlineMs: checkDeadlineMs },
  { bug: 'lookup-unchecked', capSeconds: 10, slowestInStep9Ms: 1201, deadlineMs: checkDeadlineMs },
  { bug: 'lookup-skips-usersets', capSeconds: 10, slowestInStep9Ms: 4428, deadlineMs: checkDeadlineMs },
  { bug: 'watch-head-read-late', capSeconds: 10, slowestInStep9Ms: 1452, deadlineMs: checkDeadlineMs },
]

export function howCaught(by: Violation, { startedAt }: History): { by: string; atMs: number } {
  return { by: by.kind === 'wrong' ? by.property : by.code, atMs: Math.round(by.at - startedAt) }
}

export async function runCatch(
  url: string,
  schema: Schema,
  seed: number,
  { bug, deadlineMs, symptom = 'violation' }: Pick<PlantedCatch, 'bug' | 'deadlineMs' | 'symptom'>,
  capMs: number,
  clients: Pick<HarnessRun, 'clientsInProcess' | 'clientsOverHttp'> = {},
): Promise<{ history: History; outcome: CatchOutcome }> {
  const history = await runHarness({
    url,
    schema,
    seed,
    durationMs: capMs,
    bugs: [bug],
    deadlineMs,
    stopWhen: (sofar) => judgeCatch(verify(schema, settledPart(sofar)).violations, symptom).kind !== 'missed',
    ...clients,
  })
  return { history, outcome: judgeCatch(verify(schema, history).violations, symptom) }
}
