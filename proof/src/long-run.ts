import { rm } from 'node:fs/promises'
import type { Schema } from '@keymaker/service/schema/schema'
import { type HarnessRun, quantumMs, runHarness } from './harness.ts'
import { type ClockReading, isSent, type RecordSink } from './history.ts'
import { linesOf, RecordWriter } from './record.ts'
import { type Retained, type SettledVerdict, SettledVerifier } from './settled.ts'

export interface LongRun extends Omit<HarnessRun, 'stopWhen' | 'sink'> {
  record: string
}

export interface Sample extends Retained {
  atSeconds: number
  heapUsedMib: number
  rssMib: number
  operations: number
}

export interface LongRunResult extends SettledVerdict {
  operations: Record<string, number>
  samples: Sample[]
  clockReadings: ClockReading[]
  finishMs: number
  record: string | undefined
}

export const backlogLimit = 10_000
const sampleEveryMs = 60_000
const mib = 2 ** 20

export async function runLong({ record, ...run }: LongRun): Promise<LongRunResult> {
  const writer = new RecordWriter(record, quantumMs)
  const verifier = new SettledVerifier(run.schema, quantumMs)
  const operations: Record<string, number> = {}
  const startedAt = performance.now()
  const samples: Sample[] = []
  const sample = () => {
    const { heapUsed, rss } = process.memoryUsage()
    samples.push({
      atSeconds: Math.round((performance.now() - startedAt) / 1000),
      heapUsedMib: Math.round(heapUsed / mib),
      rssMib: Math.round(rss / mib),
      operations: Object.values(operations).reduce((sum, count) => sum + count, 0),
      ...verifier.retained,
    })
  }
  const sink: RecordSink = {
    record(entry, moment) {
      writer.record(entry, moment)
      verifier.record(entry, moment)
      if (isSent(entry)) operations[entry.kind] = (operations[entry.kind] ?? 0) + 1
    },
    pause(pause) {
      writer.pause(pause)
      verifier.pause(pause)
    },
    end(end) {
      writer.end(end)
    },
    async caughtUp() {
      if (verifier.backlog > backlogLimit) await verifier.caughtUp()
      await writer.caughtUp()
    },
  }
  sample()
  const sampler = setInterval(sample, sampleEveryMs)
  const history = await runHarness({ ...run, sink }).finally(async () => {
    clearInterval(sampler)
    await writer.close()
  })
  const finishing = performance.now()
  const verdict = await verifier.finish(history)
  const finishMs = Math.round(performance.now() - finishing)
  sample()
  const clean = verdict.violations.length === 0
  if (clean) await rm(record)
  return { ...verdict, operations, samples, clockReadings: history.clockReadings, finishMs, record: clean ? undefined : record }
}

export async function reverifyRecord(schema: Schema, file: string): Promise<SettledVerdict> {
  let verifier: SettledVerifier | undefined
  for await (const line of linesOf(file)) {
    if (line.kind === 'start') verifier = new SettledVerifier(schema, line.quantumMs)
    else if (verifier === undefined) throw new Error(`${file} is not a whole record: it doesn't open with its start line`)
    else if (line.kind === 'entry') verifier.record(line.entry, line.moment)
    else if (line.kind === 'pause') verifier.pause(line.pause)
    else return verifier.finish(line)
    if (verifier.backlog > backlogLimit) await verifier.caughtUp()
  }
  throw new Error(`${file} is not a whole record: it has no end line`)
}
