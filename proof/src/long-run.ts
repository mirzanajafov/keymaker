import { rm } from 'node:fs/promises'
import { getHeapStatistics } from 'node:v8'
import { checkDeadlineMs } from '@keymaker/service/check/checker'
import type { Schema } from '@keymaker/service/schema/schema'
import { type HarnessRun, quantumMs, runHarnessInto } from './harness.ts'
import { type ClockReading, isSent, type RecordSink, type RunEnd, tee } from './history.ts'
import { linesOf, RecordWriter } from './record.ts'
import { type Retained, type SettledVerdict, SettledVerifier } from './settled.ts'

export interface LongRun extends Omit<HarnessRun, 'stopWhen'> {
  record: string
}

export interface Sample extends Retained {
  at: string
  atSeconds: number
  heapUsedMib: number
  heapTotalMib: number
  externalMib: number
  arrayBuffersMib: number
  mallocedMib: number
  peakMallocedMib: number
  detachedContexts: number
  rssMib: number
  operations: number
}

export interface LongRunResult extends SettledVerdict {
  operations: Record<string, number>
  samples: Sample[]
  clockReadings: ClockReading[]
  finishMs: number
  record: string | undefined
  recordFailure: string | undefined
}

export const longestSliceAllowedMs = checkDeadlineMs / 5
const sampleEveryMs = 60_000
const mib = 2 ** 20

function mibOf(bytes: number): number {
  return Math.round(bytes / mib)
}

async function failureOf(work: Promise<void>): Promise<Error | undefined> {
  try {
    await work
    return undefined
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

export async function runLong({ record, ...run }: LongRun): Promise<LongRunResult> {
  const writer = new RecordWriter(record, quantumMs)
  const verifier = new SettledVerifier(run.schema, quantumMs)
  const operations: Record<string, number> = {}
  const startedAt = performance.now()
  const samples: Sample[] = []
  const sample = () => {
    const { heapUsed, heapTotal, external, arrayBuffers, rss } = process.memoryUsage()
    const heap = getHeapStatistics()
    samples.push({
      at: new Date().toISOString(),
      atSeconds: Math.round((performance.now() - startedAt) / 1000),
      heapUsedMib: mibOf(heapUsed),
      heapTotalMib: mibOf(heapTotal),
      externalMib: mibOf(external),
      arrayBuffersMib: mibOf(arrayBuffers),
      mallocedMib: mibOf(heap.malloced_memory),
      peakMallocedMib: mibOf(heap.peak_malloced_memory),
      detachedContexts: heap.number_of_detached_contexts,
      rssMib: mibOf(rss),
      operations: Object.values(operations).reduce((sum, count) => sum + count, 0),
      ...verifier.retained,
    })
  }
  const counter: RecordSink = {
    record(entry) {
      if (isSent(entry)) operations[entry.kind] = (operations[entry.kind] ?? 0) + 1
    },
    pause: () => undefined,
  }
  sample()
  const sampler = setInterval(sample, sampleEveryMs)
  let end: RunEnd
  try {
    end = await runHarnessInto(run, tee(writer, verifier, counter))
  } catch (error) {
    const closeFailure = await failureOf(writer.close())
    if (!closeFailure) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new AggregateError([error, closeFailure], `${message}, and closing the record failed too: ${closeFailure.message}`, { cause: error })
  } finally {
    clearInterval(sampler)
  }
  const recordFailure = (await failureOf(writer.close()))?.message
  const finishing = performance.now()
  const verdict = await verifier.finish(end)
  const finishMs = Math.round(performance.now() - finishing)
  sample()
  const keep = verdict.violations.length > 0 || recordFailure !== undefined
  if (!keep) await rm(record)
  return { ...verdict, operations, samples, clockReadings: end.clockReadings, finishMs, record: keep ? record : undefined, recordFailure }
}

export async function reverifyRecord(schema: Schema, file: string): Promise<SettledVerdict> {
  let verifier: SettledVerifier | undefined
  const clockReadings: ClockReading[] = []
  for await (const line of linesOf(file)) {
    if (line.kind === 'start') verifier = new SettledVerifier(schema, line.quantumMs)
    else if (verifier === undefined) throw new Error(`${file} is not a whole record: it doesn't open with its start line`)
    else if (line.kind === 'entry') verifier.record(line.entry, line.moment)
    else if (line.kind === 'pause') verifier.pause(line.pause)
    else if (line.kind === 'clock') clockReadings.push(line.reading)
    else if (clockReadings.length === 0)
      throw new Error(`${file} holds no clock line, as a record written before each reading went in as its own line, so its slack can't be rebuilt`)
    else return verifier.finish({ ...line, clockReadings })
    await verifier.caughtUp()
  }
  throw new Error(`${file} is not a whole record: it has no end line`)
}
