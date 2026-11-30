import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import type { Revision } from '@keymaker/service/store/tuples'
import { tuple as parsed } from '@keymaker/service/test-support/stores'
import { afterEach, describe, expect, it } from 'vitest'
import type { ClockReading, Entry, RecordedConsistency, Version } from '../src/history.ts'
import { reverifyRecord } from '../src/long-run.ts'
import { RecordWriter } from '../src/record.ts'
import { SettledVerifier } from '../src/settled.ts'
import { verify } from '../src/verify.ts'
import { aHistoryOf } from './histories.ts'
import { replay, replayInto } from './replay.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const bobViewsTheRoadmap = 'document:roadmap#viewer@user:bob'

function aWrite(revision: Revision, sentAt: number, ackAt: number, op: 'touch' | 'delete' = 'touch', text = bobViewsTheRoadmap): Entry {
  return { kind: 'write', id: Number(revision), client: 0, sentAt, ackAt, updates: [{ op, tuple: parsed(text) }], revision }
}

function bobsCheck(
  { snapshot, sentAt, ackAt, allowed }: { snapshot: Revision; sentAt: number; ackAt: number; allowed: boolean },
  consistency: RecordedConsistency = { mode: 'at_least_as_fresh', zookie: snapshot },
  version?: Version,
): Entry {
  return {
    kind: 'check',
    client: 3,
    sentAt,
    ackAt,
    question: { objectType: 'document', objectId: 'roadmap', permission: 'view', subject: { type: 'user', id: 'bob', relation: '' } },
    consistency,
    snapshot,
    chosenBy: consistency.mode === 'minimize_latency' ? 'window' : 'zookie',
    allowed,
    version,
  }
}

describe('the settled verifier', () => {
  it('judges a check at a snapshot whose write was still in flight only once that write is recorded', async () => {
    const history = aHistoryOf([aWrite(1n, 10, 11), bobsCheck({ snapshot: 2n, sentAt: 30, ackAt: 31, allowed: false }), aWrite(2n, 20, 40, 'delete')])

    const { violations, coverage } = await replay(schema, history)

    expect(violations).toEqual([])
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('judges a watch through a revision recorded after it against that revision', async () => {
    const watch: Entry = {
      kind: 'watch',
      client: 6,
      sentAt: 30,
      ackAt: 31,
      after: 1n,
      next: 2n,
      changes: [{ revision: 2n, op: 'create', tuple: parsed('document:roadmap#viewer@user:ann') }],
      woken: false,
    }
    const history = aHistoryOf([aWrite(1n, 10, 11), watch, aWrite(2n, 20, 40, 'touch', 'document:roadmap#viewer@user:ann')])

    const { violations, coverage } = await replay(schema, history)

    expect(violations).toEqual([])
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('accepts a refused snapshot once the write above it, sent before the refusal and acknowledged after it, is recorded', async () => {
    const refusal: Entry = {
      kind: 'failure',
      client: 1,
      sentAt: 29,
      ackAt: 30,
      operation: 'check',
      code: 'revision_expired',
      message: 'revision 1 is below the GC horizon',
      exactSnapshot: 1n,
    }
    const history = aHistoryOf([aWrite(1n, 10, 11), refusal, aWrite(2n, 20, 40, 'touch', 'document:roadmap#viewer@user:ann')])

    const { violations, coverage } = await replay(schema, history)

    expect(violations).toEqual([])
    expect(coverage.expiredRefused).toBe(1)
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('counts a new enemy case whose check reads a grant recorded after it, and finds no leak', async () => {
    const version = { document: 'roadmap', zookie: 2n, checkStartedAt: 25 }
    const history = aHistoryOf([
      aWrite(1n, 10, 11),
      aWrite(2n, 20, 21, 'delete'),
      bobsCheck({ snapshot: 3n, sentAt: 35, ackAt: 40, allowed: true }, { mode: 'at_least_as_fresh', zookie: 2n }, version),
      aWrite(3n, 30, 50),
    ])

    const { violations, coverage } = await replay(schema, history)

    expect(violations).toEqual([])
    expect(coverage.newEnemyCases).toBe(1)
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('finds the leak when that check sees the version below the grant', async () => {
    const version = { document: 'roadmap', zookie: 2n, checkStartedAt: 25 }
    const history = aHistoryOf([
      aWrite(1n, 10, 11),
      aWrite(2n, 20, 21, 'delete'),
      bobsCheck({ snapshot: 2n, sentAt: 35, ackAt: 40, allowed: true }, { mode: 'at_least_as_fresh', zookie: 2n }, version),
      aWrite(3n, 30, 50),
    ])

    const { violations, coverage } = await replay(schema, history)

    expect(violations).toMatchObject([{ property: 'answer' }, { property: 'new-enemy' }])
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('passes a default-mode check that the slack measured so far would fail but the final slack covers', async () => {
    const clockReadings: ClockReading[] = [
      { at: 0, offsetMs: 0, roundTripMs: 1 },
      { at: 1000, offsetMs: 30, roundTripMs: 2 },
    ]
    const history = aHistoryOf(
      [aWrite(1n, 10, 11), bobsCheck({ snapshot: 0n, sentAt: 11 + 200 + 34, ackAt: 246, allowed: false }, { mode: 'minimize_latency' })],
      {
        clockReadings,
      },
    )

    const { violations, coverage } = await replay(schema, history)

    expect(violations).toEqual([])
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('fails a write whose revision is not above one acknowledged before it was sent, since the settled rule assumes revisions grow with time', async () => {
    const { violations } = await replay(schema, aHistoryOf([aWrite(5n, 10, 11), aWrite(3n, 20, 21, 'touch', 'document:roadmap#viewer@user:ann')]))

    expect(violations).toEqual([
      {
        kind: 'failed',
        at: 20,
        message:
          "client 0: write 3 took revision 3, not above revision 5 acknowledged before it was sent, so revisions don't grow with time as the settled rule assumes",
        operation: 'write',
        code: 'revision_order',
      },
    ])
  })

  it('judges what waits on a stalled write before the writes piled up behind it push its snapshot out of the kept models', async () => {
    const piled = Array.from({ length: 1100 }, (_, index) =>
      aWrite(BigInt(index + 2), 20 + index, 21 + index, 'touch', `document:roadmap#viewer@user:u${String(index)}`),
    )
    const history = aHistoryOf([
      ...piled.slice(0, 2),
      bobsCheck({ snapshot: 2n, sentAt: 22.2, ackAt: 22.5, allowed: true }),
      ...piled.slice(2),
      aWrite(1n, 10, 100_000),
    ])

    const { violations, coverage, modelsRebuilt } = await replay(schema, history)

    expect(modelsRebuilt).toBe(0)
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('yields to other work between slices while it catches up, and still gives the whole verdict', async () => {
    const writes = 2000
    const verifier = new SettledVerifier(schema, 200)
    for (let revision = 1; revision <= writes; revision += 1) {
      verifier.record(aWrite(BigInt(revision), revision * 10, revision * 10 + 1, 'touch', `document:roadmap#viewer@user:u${String(revision)}`), {
        inFlightSince: revision * 10 + 1,
        slackMs: 3,
      })
    }
    const backlogSeenBetweenSlices = new Promise<number>((resolve) => {
      setImmediate(() => {
        resolve(verifier.backlog)
      })
    })

    const verdict = await verifier.finish(aHistoryOf([]))

    expect(await backlogSeenBetweenSlices).toBeGreaterThan(0)
    expect(await backlogSeenBetweenSlices).toBeLessThan(writes)
    expect(verdict).toMatchObject({ violations: [], coverage: { writes }, peakBacklog: writes })
    expect(verdict.longestSliceMs).toBeGreaterThanOrEqual(5)
  })
})

describe('a streamed record', () => {
  let directory: string | undefined

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  it('verifies again to the verdict the whole history gets', async () => {
    directory = await mkdtemp(join(tmpdir(), 'keymaker-record-'))
    const file = join(directory, 'run.jsonl.gz')
    const history = {
      ...aHistoryOf([aWrite(1n, 10, 11), bobsCheck({ snapshot: 2n, sentAt: 30, ackAt: 31, allowed: true }), aWrite(2n, 20, 40, 'delete')]),
      pauses: [{ write: 7, startedAt: 15, endedAt: 25 }],
    }
    const writer = new RecordWriter(file, history.quantumMs)
    replayInto(writer, history)
    writer.end(history)
    await writer.close()

    const { violations, coverage } = await reverifyRecord(schema, file)

    expect(violations).toMatchObject([{ property: 'answer' }])
    expect(coverage.writesThatWaited).toBe(1)
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })
})
