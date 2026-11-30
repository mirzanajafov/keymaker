import { createReadStream, createWriteStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { finished } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { type Entry, type History, type Moment, type Pause, replaceBigints, revive } from './history.ts'
import type { RecordSink } from './recorder.ts'

export type RecordEnd = Pick<History, 'clockReadings' | 'cache' | 'gc' | 'lookup' | 'overHttp'>

export type RecordLine =
  { kind: 'start'; quantumMs: number } | { kind: 'entry'; entry: Entry; moment: Moment } | { kind: 'pause'; pause: Pause } | ({ kind: 'end' } & RecordEnd)

export class RecordWriter implements RecordSink {
  private readonly gzip = createGzip()
  private readonly done: Promise<void>

  constructor(file: string, quantumMs: number) {
    this.done = finished(this.gzip.pipe(createWriteStream(file)))
    this.write({ kind: 'start', quantumMs })
  }

  record(entry: Entry, moment: Moment): void {
    this.write({ kind: 'entry', entry, moment })
  }

  pause(pause: Pause): void {
    this.write({ kind: 'pause', pause })
  }

  end({ clockReadings, cache, gc, lookup, overHttp }: RecordEnd): void {
    this.write({ kind: 'end', clockReadings, cache, gc, lookup, overHttp })
  }

  async close(): Promise<void> {
    this.gzip.end()
    await this.done
  }

  private write(line: RecordLine): void {
    this.gzip.write(`${JSON.stringify(line, replaceBigints)}\n`)
  }
}

function isRecordLine(value: unknown): value is RecordLine {
  return typeof value === 'object' && value !== null && 'kind' in value && ['start', 'entry', 'pause', 'end'].includes(String(value.kind))
}

export async function* linesOf(file: string): AsyncGenerator<RecordLine> {
  for await (const text of createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })) {
    if (text === '') continue
    const line: unknown = JSON.parse(text, revive)
    if (!isRecordLine(line)) throw new Error(`${file} holds a line that is not part of a record: ${text.slice(0, 120)}`)
    yield line
  }
}
