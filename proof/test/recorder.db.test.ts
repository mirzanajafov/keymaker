import { readFileSync } from 'node:fs'
import { checkDeadlineMs } from '@keymaker/service/check/checker'
import type { DelayPoint } from '@keymaker/service/planted/planted'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { queryRows } from '@keymaker/service/test-support/databases'
import { aMigratedDatabase, tuple } from '@keymaker/service/test-support/stores'
import { until } from '@keymaker/service/test-support/until'
import type { Update } from '@keymaker/service/store/tuples'
import { describe, expect, it } from 'vitest'
import type { ClockReading, Entry, Moment, RecordSink, RunEnd } from '../src/history.ts'
import { Recorder } from '../src/recorder.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))

describe('the recorder', () => {
  it('closes its connections when it cannot write the world, so a run fails instead of hanging', async () => {
    const url = await aMigratedDatabase()
    const twice: Update = { op: 'touch', tuple: tuple('document:roadmap#viewer@user:bob') }

    await expect(Recorder.start(url, schema, { bugs: [], quantumMs: 3_600_000, delay: () => Promise.resolve(false), world: [twice, twice] })).rejects.toThrow()
    await until(
      async () => (await queryRows(url, 'SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()')).length === 0,
      'the recorder to close its connections',
    )
  })

  it('stamps each entry with the earliest send of the writes still in flight, counting a write as in flight until it is recorded', async () => {
    const url = await aMigratedDatabase()
    const seen: { entry: Entry; moment: Moment }[] = []
    const sink: RecordSink = {
      record(entry, moment) {
        seen.push({ entry, moment })
      },
      pause: () => undefined,
    }
    const held = Promise.withResolvers<undefined>()
    let paused = false
    const delay = async (point: DelayPoint) => {
      if (point !== 'write-after-revision') return false
      paused = true
      await held.promise
      return true
    }
    const recorder = await Recorder.start(url, schema, { bugs: [], quantumMs: 3_600_000, delay, sink })
    try {
      const writing = recorder.write(0, [{ op: 'touch', tuple: tuple('document:roadmap#viewer@user:bob') }])
      await until(() => Promise.resolve(paused), 'the write to take its revision')
      const question = { objectType: 'document', objectId: 'roadmap', permission: 'view', subject: { type: 'user', id: 'ann', relation: '' } }
      await recorder.check(1, question, { mode: 'minimize_latency' })
      held.resolve(undefined)
      await writing
    } finally {
      await recorder.close()
    }

    const write = seen.find(({ entry }) => entry.kind === 'write')
    expect(seen.map(({ entry, moment }) => [entry.kind, moment.inFlightSince])).toEqual([
      ['check', write?.entry.sentAt],
      ['write', Infinity],
    ])
  })

  it("hands its sink the run's end when it closes, even when the run never finished, so a record of a failed run can still be judged", async () => {
    const url = await aMigratedDatabase()
    const ends: RunEnd[] = []
    const sink: RecordSink = { record: () => undefined, pause: () => undefined, end: (end) => ends.push(end) }
    const recorder = await Recorder.start(url, schema, { bugs: [], quantumMs: 3_600_000, delay: () => Promise.resolve(false), sink })

    await recorder.close()

    expect(ends.map(({ clockReadings, overHttp }) => ({ readings: clockReadings.length, overHttp }))).toEqual([{ readings: 1, overHttp: [] }])
  })

  it('hands its sink each clock reading as it is taken, the same readings the end carries', async () => {
    const url = await aMigratedDatabase()
    const readings: ClockReading[] = []
    const ends: RunEnd[] = []
    const sink: RecordSink = { record: () => undefined, pause: () => undefined, clock: (reading) => readings.push(reading), end: (end) => ends.push(end) }
    const recorder = await Recorder.start(url, schema, { bugs: [], quantumMs: 3_600_000, delay: () => Promise.resolve(false), sink })

    await recorder.finish()
    await recorder.close()

    expect(readings).toHaveLength(2)
    expect(ends.map(({ clockReadings }) => clockReadings)).toEqual([readings])
  })

  it("refuses clients over HTTP with a deadline other than the service's, since the served app's lookups and expands keep the service's", async () => {
    const url = await aMigratedDatabase()

    await expect(
      Recorder.start(url, schema, { bugs: [], quantumMs: 3_600_000, delay: () => Promise.resolve(false), deadlineMs: 500, overHttp: [0] }),
    ).rejects.toThrow(
      `clients over HTTP reach the served app's lookups and expands, which keep the service's ${String(checkDeadlineMs)} ms deadline, so a run with them can't take a deadline of 500 ms`,
    )
  })
})
