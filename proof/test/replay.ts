import type { Schema } from '@keymaker/service/schema/schema'
import { clockSlackMs } from '../src/clock.ts'
import type { Entry, History, RecordSink } from '../src/history.ts'
import type { RecordLine } from '../src/record.ts'
import { type SettledVerdict, SettledVerifier } from '../src/settled.ts'

function isWrite(entry: Entry): boolean {
  return entry.kind === 'write' || (entry.kind === 'failure' && entry.operation === 'write')
}

function* replayed({ entries, pauses, clockReadings }: History): Generator<Extract<RecordLine, { kind: 'entry' | 'pause' }>> {
  const writes = entries.filter(isWrite).toSorted((a, b) => a.sentAt - b.sentAt)
  let sent = 0
  let paused = 0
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
    const moment = { inFlightSince: inFlight[0]?.sentAt ?? Infinity, slackMs: clockSlackMs(clockReadings.filter(({ at }) => at <= entry.ackAt)) }
    yield { kind: 'entry', entry, moment }
  }
  for (const pause of pauses.slice(paused)) yield { kind: 'pause', pause }
}

export function replayInto(sink: RecordSink, history: History): void {
  for (const line of replayed(history)) {
    if (line.kind === 'entry') sink.record(line.entry, line.moment)
    else sink.pause(line.pause)
  }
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
    if (line.kind === 'pause') {
      verifier.pause(line.pause)
      continue
    }
    verifier.record(line.entry, line.moment)
    await verifier.caughtUp()
    held.push(verifier.held)
  }
  return held
}
