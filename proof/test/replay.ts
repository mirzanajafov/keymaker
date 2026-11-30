import type { Schema } from '@keymaker/service/schema/schema'
import { clockSlackMs } from '../src/clock.ts'
import type { Entry, History, RecordSink } from '../src/history.ts'
import type { RecordLine } from '../src/record.ts'
import { type SettledVerdict, SettledVerifier } from '../src/settled.ts'

function isWrite(entry: Entry): boolean {
  return entry.kind === 'write' || (entry.kind === 'failure' && entry.operation === 'write')
}

type ReplayedLine = Extract<RecordLine, { kind: 'entry' | 'pause' | 'clock' }>

function* replayed({ entries, pauses, clockReadings }: History): Generator<ReplayedLine> {
  const writes = entries.filter(isWrite).toSorted((a, b) => a.sentAt - b.sentAt)
  let sent = 0
  let paused = 0
  let read = 0
  let inFlight: Entry[] = []
  for (const entry of entries) {
    for (let write = writes[sent]; write !== undefined && write.sentAt < entry.ackAt; write = writes[sent]) {
      inFlight.push(write)
      sent += 1
    }
    inFlight = inFlight.filter(({ ackAt }) => ackAt > entry.ackAt)
    for (let pause = pauses[paused]; pause !== undefined && pause.endedAt <= entry.ackAt; pause = pauses[paused]) {
      yield { kind: 'pause', pause }
      paused += 1
    }
    for (let reading = clockReadings[read]; reading !== undefined && reading.at <= entry.ackAt; reading = clockReadings[read]) {
      yield { kind: 'clock', reading }
      read += 1
    }
    const moment = { inFlightSince: inFlight[0]?.sentAt ?? Infinity, slackMs: clockSlackMs(clockReadings.filter(({ at }) => at <= entry.ackAt)) }
    yield { kind: 'entry', entry, moment }
  }
  for (const pause of pauses.slice(paused)) yield { kind: 'pause', pause }
  for (const reading of clockReadings.slice(read)) yield { kind: 'clock', reading }
}

function feed(sink: RecordSink, line: ReplayedLine): void {
  if (line.kind === 'entry') sink.record(line.entry, line.moment)
  else if (line.kind === 'pause') sink.pause(line.pause)
  else sink.clock?.(line.reading)
}

export function replayInto(sink: RecordSink, history: History): void {
  for (const line of replayed(history)) feed(sink, line)
}

export async function replay(schema: Schema, history: History): Promise<SettledVerdict> {
  const verifier = new SettledVerifier(schema, history.quantumMs)
  replayInto(verifier, history)
  return verifier.finish(history)
}

export async function heldAfterEach(schema: Schema, history: History): Promise<number[]> {
  const verifier = new SettledVerifier(schema, history.quantumMs)
  const held: number[] = []
  for (const line of replayed(history)) {
    feed(verifier, line)
    if (line.kind !== 'entry') continue
    await verifier.drained()
    held.push(verifier.held)
  }
  return held
}
