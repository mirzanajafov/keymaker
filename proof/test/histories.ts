import type { ClockReading, Entry, History } from '../src/history.ts'

export function aHistoryOf(
  entries: Entry[],
  { quantumMs = 200, clockReadings = [{ at: 0, offsetMs: 0, roundTripMs: 0 }] }: { quantumMs?: number; clockReadings?: ClockReading[] } = {},
): History {
  return {
    startedAt: 0,
    entries,
    versions: [],
    pauses: [],
    quantumMs,
    clockReadings,
    cache: {
      answerHits: 0,
      readHits: 0,
      inexactRefused: 0,
      joinedAnswers: 0,
      joinsRefused: 0,
      inexactJoinsRedone: 0,
      joinedReads: 0,
      indexAnswers: 0,
      walksPastIndex: 0,
      walksBelowIndex: 0,
      cteAnswers: 0,
    },
    gc: { sweeps: 0, horizonRaises: 0, rowsCollected: 0, heldByInFlight: 0, heldByIndex: 0 },
    lookup: { candidatesRefused: 0 },
    overHttp: [],
  }
}
