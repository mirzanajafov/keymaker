import { appendFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { getHeapStatistics, writeHeapSnapshot } from 'node:v8'
import { checkDeadlineMs } from '@keymaker/service/check/checker'
import type { Schema } from '@keymaker/service/schema/schema'
import { type HarnessRun, quantumMs, runHarnessInto } from './harness.ts'
import { type ClockReading, isSent, type RecordSink, type RunEnd, tee } from './history.ts'
import { linesOf, RecordWriter } from './record.ts'
import { type Retained, type SettledStats, type SettledVerdict, SettledVerifier } from './settled.ts'

export interface HeapSnapshot {
  atMinute: number
  file: string
}

export interface LongRun extends Omit<HarnessRun, 'stopWhen'> {
  record: string
  samples: string
  heapSnapshots: readonly HeapSnapshot[]
}

interface Sample extends Retained, SettledStats {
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

export interface HeapSnapshotFailure {
  atMinute: number
  message: string
}

export interface LongRunResult extends SettledVerdict {
  operations: Record<string, number>
  clockReadings: ClockReading[]
  finishMs: number
  record: string | undefined
  recordFailure: string | undefined
  samplesFailure: string | undefined
  heapSnapshotFailures: HeapSnapshotFailure[]
}

export const longestSliceAllowedMs = checkDeadlineMs / 5
const minuteMs = 60_000
const mib = 2 ** 20

function mibOf(bytes: number): number {
  return Math.round(bytes / mib)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function failureOf(work: Promise<void>): Promise<Error | undefined> {
  try {
    await work
    return undefined
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

export async function runLong({ record, samples, heapSnapshots, ...run }: LongRun): Promise<LongRunResult> {
  const writer = new RecordWriter(record, quantumMs)
  const verifier = new SettledVerifier(run.schema, quantumMs)
  const operations: Record<string, number> = {}
  const startedAt = performance.now()
  let samplesFailure: string | undefined
  const sample = () => {
    if (samplesFailure !== undefined) return
    const { heapUsed, heapTotal, external, arrayBuffers, rss } = process.memoryUsage()
    const heap = getHeapStatistics()
    const taken: Sample = {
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
      ...verifier.stats,
    }
    try {
      appendFileSync(samples, `${JSON.stringify(taken)}\n`)
    } catch (error) {
      samplesFailure = messageOf(error)
    }
  }
  const heapSnapshotFailures: HeapSnapshotFailure[] = []
  const snapshot = ({ atMinute, file }: HeapSnapshot) => {
    try {
      writeHeapSnapshot(file)
    } catch (error) {
      heapSnapshotFailures.push({ atMinute, message: messageOf(error) })
    }
  }
  const counter: RecordSink = {
    record(entry) {
      if (isSent(entry)) operations[entry.kind] = (operations[entry.kind] ?? 0) + 1
    },
    pause: () => undefined,
  }
  const sampler = setInterval(sample, minuteMs)
  const snapshots = heapSnapshots.map((due) =>
    setTimeout(() => {
      snapshot(due)
    }, due.atMinute * minuteMs),
  )
  let end: RunEnd
  try {
    sample()
    end = await runHarnessInto(run, tee(writer, verifier, counter))
  } catch (error) {
    const closeFailure = await failureOf(writer.close())
    if (!closeFailure) throw error
    throw new AggregateError([error, closeFailure], `${messageOf(error)}, and closing the record failed too: ${closeFailure.message}`, { cause: error })
  } finally {
    clearInterval(sampler)
    for (const snapshot of snapshots) clearTimeout(snapshot)
  }
  const recordFailure = (await failureOf(writer.close()))?.message
  const finishing = performance.now()
  const verdict = await verifier.finish(end)
  const finishMs = Math.round(performance.now() - finishing)
  sample()
  const keep = verdict.violations.length > 0 || recordFailure !== undefined
  if (!keep) await rm(record)
  return {
    ...verdict,
    operations,
    clockReadings: end.clockReadings,
    finishMs,
    record: keep ? record : undefined,
    recordFailure,
    samplesFailure,
    heapSnapshotFailures,
  }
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
