import type { Schema } from '@keymaker/service/schema/schema'
import { clockSlackMs } from '../src/clock.ts'
import type { Entry, History } from '../src/history.ts'
import type { RecordSink } from '../src/recorder.ts'
import { type SettledVerdict, SettledVerifier } from '../src/settled.ts'

function isWrite(entry: Entry): boolean {
  return entry.kind === 'write' || (entry.kind === 'failure' && entry.operation === 'write')
}

export function replayInto(sink: RecordSink, { entries, pauses, clockReadings }: History): void {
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
      sink.pause(pause)
      paused += 1
    }
    sink.record(entry, {
      inFlightSince: inFlight[0]?.sentAt ?? entry.ackAt,
      slackMs: clockSlackMs(clockReadings.filter(({ at }) => at <= entry.ackAt)),
    })
  }
  for (const pause of pauses.slice(paused)) sink.pause(pause)
}

export async function replay(schema: Schema, history: History): Promise<SettledVerdict> {
  const verifier = new SettledVerifier(schema, history.quantumMs)
  replayInto(verifier, history)
  return verifier.finish(history)
}
