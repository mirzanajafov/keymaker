import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import type { Schema } from '@keymaker/service/schema/schema'
import {
  type ClockReading,
  type Entry,
  isClockReading,
  isEntry,
  isRecordedEnd,
  type Moment,
  type Pause,
  type RecordedEnd,
  type RecordSink,
  replaceBigints,
  revive,
  type RunEnd,
} from './history.ts'
import { type SettledVerdict, SettledVerifier } from './settled.ts'

export type RecordLine =
  | { kind: 'start'; quantumMs: number }
  | { kind: 'entry'; entry: Entry; moment: Moment }
  | { kind: 'pause'; pause: Pause }
  | { kind: 'clock'; reading: ClockReading }
  | ({ kind: 'end' } & RecordedEnd)

export class RecordWriter implements RecordSink {
  private readonly gzip = createGzip()
  private readonly written: Promise<void>
  private failure: Error | undefined
  private drain: Promise<void> | undefined

  constructor(file: string, quantumMs: number) {
    this.written = pipeline(this.gzip, createWriteStream(file))
    void this.written.catch((error: unknown) => {
      this.failure = error instanceof Error ? error : new Error(String(error))
    })
    this.write({ kind: 'start', quantumMs })
  }

  record(entry: Entry, moment: Moment): void {
    this.write({ kind: 'entry', entry, moment })
  }

  pause(pause: Pause): void {
    this.write({ kind: 'pause', pause })
  }

  clock(reading: ClockReading): void {
    this.write({ kind: 'clock', reading })
  }

  end({ startedAt, versions, quantumMs, cache, gc, lookup, overHttp }: RunEnd): void {
    this.write({ kind: 'end', startedAt, versions, quantumMs, cache, gc, lookup, overHttp })
  }

  async caughtUp(): Promise<void> {
    if (this.gzip.writableNeedDrain) await this.drained()
    if (this.failure) throw this.failure
  }

  async close(): Promise<void> {
    this.gzip.end()
    await this.written
  }

  private drained(): Promise<void> {
    this.drain ??= once(this.gzip, 'drain').then(() => {
      this.drain = undefined
    })
    return this.drain
  }

  private write(line: RecordLine): void {
    if (this.failure) throw this.failure
    this.gzip.write(`${JSON.stringify(line, replaceBigints)}\n`)
  }
}

function momentOf(value: unknown): Moment | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { inFlightSince, slackMs }: Record<string, unknown> = { ...value }
  if (typeof slackMs !== 'number') return undefined
  if (inFlightSince === null) return { inFlightSince: Infinity, slackMs }
  return typeof inFlightSince === 'number' ? { inFlightSince, slackMs } : undefined
}

function pauseOf(value: unknown): Pause | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { write, startedAt, endedAt }: Record<string, unknown> = { ...value }
  return typeof write === 'number' && typeof startedAt === 'number' && typeof endedAt === 'number' ? { write, startedAt, endedAt } : undefined
}

function recordLineOf(value: unknown): RecordLine | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const fields: Record<string, unknown> = { ...value }
  switch (fields.kind) {
    case 'start':
      return typeof fields.quantumMs === 'number' ? { kind: 'start', quantumMs: fields.quantumMs } : undefined
    case 'entry': {
      const moment = momentOf(fields.moment)
      return isEntry(fields.entry) && moment ? { kind: 'entry', entry: fields.entry, moment } : undefined
    }
    case 'pause': {
      const pause = pauseOf(fields.pause)
      return pause ? { kind: 'pause', pause } : undefined
    }
    case 'clock':
      return isClockReading(fields.reading) ? { kind: 'clock', reading: fields.reading } : undefined
    case 'end': {
      if (!isRecordedEnd(value)) return undefined
      const { startedAt, versions, quantumMs, cache, gc, lookup, overHttp } = value
      return { kind: 'end', startedAt, versions, quantumMs, cache, gc, lookup, overHttp }
    }
    default:
      return undefined
  }
}

export async function* linesOf(file: string): AsyncGenerator<RecordLine> {
  for await (const text of createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })) {
    if (text === '') continue
    const line = recordLineOf(JSON.parse(text, revive))
    if (!line) throw new Error(`${file} holds a line that is not a well-formed record line: ${text.slice(0, 120)}`)
    yield line
  }
}

export async function reverifyRecord(schema: Schema, file: string): Promise<SettledVerdict> {
  let verifier: SettledVerifier | undefined
  let end: Extract<RecordLine, { kind: 'end' }> | undefined
  const clockReadings: ClockReading[] = []
  for await (const line of linesOf(file)) {
    if (end !== undefined) throw new Error(`${file} is not one record: it goes on after its end line`)
    if (line.kind === 'start') {
      if (verifier !== undefined) throw new Error(`${file} is not one record: it has a second start line`)
      verifier = new SettledVerifier(schema, line.quantumMs)
    } else if (verifier === undefined) throw new Error(`${file} is not a whole record: it doesn't open with its start line`)
    else if (line.kind === 'entry') verifier.record(line.entry, line.moment)
    else if (line.kind === 'pause') verifier.pause(line.pause)
    else if (line.kind === 'clock') clockReadings.push(line.reading)
    else {
      end = line
      continue
    }
    await verifier.caughtUp()
  }
  if (verifier === undefined || end === undefined) throw new Error(`${file} is not a whole record: it has no end line`)
  if (clockReadings.length === 0) {
    throw new Error(`${file} holds no clock line, as a record written before each reading went in as its own line, so its slack can't be rebuilt`)
  }
  return verifier.finish({ ...end, clockReadings })
}
