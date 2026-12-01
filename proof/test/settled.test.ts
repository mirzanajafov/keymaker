import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import type { Revision } from '@keymaker/service/store/tuples'
import { tuple as parsed } from '@keymaker/service/test-support/stores'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { type CheckEntry, type ClockReading, type Entry, type History, type RecordedConsistency, replaceBigints, type Version } from '../src/history.ts'
import { linesOf, type RecordLine, RecordWriter, reverifyRecord } from '../src/record.ts'
import { SettledVerifier } from '../src/settled.ts'
import { verify } from '../src/verify.ts'
import { aHistoryOf } from './histories.ts'
import { heldAfterEach, replay, replayInto } from './replay.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const root = fileURLToPath(new URL('../../', import.meta.url))
const bobViewsTheRoadmap = 'document:roadmap#viewer@user:bob'

function aWrite(revision: Revision, sentAt: number, ackAt: number, op: 'touch' | 'delete' = 'touch', text = bobViewsTheRoadmap): Entry {
  return { kind: 'write', id: Number(revision), client: 0, sentAt, ackAt, updates: [{ op, tuple: parsed(text) }], revision }
}

function bobsCheck(
  { snapshot, sentAt, ackAt, allowed }: { snapshot: Revision; sentAt: number; ackAt: number; allowed: boolean },
  consistency: RecordedConsistency = { mode: 'at_least_as_fresh', zookie: snapshot },
  version?: Version,
): CheckEntry {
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
  it('holds a check at a snapshot whose write is still in flight, and judges and drops it once that write is recorded', async () => {
    const history = aHistoryOf([aWrite(1n, 10, 11), bobsCheck({ snapshot: 2n, sentAt: 30, ackAt: 31, allowed: false }), aWrite(2n, 20, 40, 'delete')])

    const { violations, coverage, heldAtFinish } = await replay(schema, history)

    expect(await heldAfterEach(schema, history)).toEqual([0, 1, 0])
    expect(heldAtFinish).toBe(0)
    expect(violations).toEqual([])
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('holds a watch through a revision recorded after it until that revision is recorded', async () => {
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

    const { violations, coverage, heldAtFinish } = await replay(schema, history)

    expect(await heldAfterEach(schema, history)).toEqual([0, 1, 0])
    expect(heldAtFinish).toBe(0)
    expect(violations).toEqual([])
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('holds a refused snapshot until the write above it, sent before the refusal and acknowledged after it, is recorded, and then accepts it', async () => {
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

    const { violations, coverage, heldAtFinish } = await replay(schema, history)

    expect(await heldAfterEach(schema, history)).toEqual([0, 1, 0])
    expect(heldAtFinish).toBe(0)
    expect(violations).toEqual([])
    expect(coverage.expiredRefused).toBe(1)
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('holds a new enemy case whose check reads a grant still in flight, counts it once the grant is recorded, and finds no leak', async () => {
    const version = { document: 'roadmap', zookie: 2n, checkStartedAt: 25 }
    const history = aHistoryOf([
      aWrite(1n, 10, 11),
      aWrite(2n, 20, 21, 'delete'),
      bobsCheck({ snapshot: 3n, sentAt: 35, ackAt: 40, allowed: true }, { mode: 'at_least_as_fresh', zookie: 2n }, version),
      aWrite(3n, 30, 50),
    ])

    const { violations, coverage, heldAtFinish } = await replay(schema, history)

    expect(await heldAfterEach(schema, history)).toEqual([0, 0, 2, 0])
    expect(heldAtFinish).toBe(0)
    expect(violations).toEqual([])
    expect(coverage.newEnemyCases).toBe(1)
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('finds the leak at once when that check sees the version below the grant', async () => {
    const version = { document: 'roadmap', zookie: 2n, checkStartedAt: 25 }
    const history = aHistoryOf([
      aWrite(1n, 10, 11),
      aWrite(2n, 20, 21, 'delete'),
      bobsCheck({ snapshot: 2n, sentAt: 35, ackAt: 40, allowed: true }, { mode: 'at_least_as_fresh', zookie: 2n }, version),
      aWrite(3n, 30, 50),
    ])

    const { violations, coverage } = await replay(schema, history)

    expect(await heldAfterEach(schema, history)).toEqual([0, 0, 0, 0])
    expect(violations).toMatchObject([{ property: 'answer' }, { property: 'new-enemy' }])
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('keeps a default-mode check that the slack measured so far would fail until the end, and passes it with the final slack', async () => {
    const clockReadings: ClockReading[] = [
      { at: 0, offsetMs: 0, roundTripMs: 1 },
      { at: 1000, offsetMs: 30, roundTripMs: 2 },
    ]
    const check = bobsCheck({ snapshot: 0n, sentAt: 11 + 200 + 34, ackAt: 246, allowed: false }, { mode: 'minimize_latency' })
    const history = aHistoryOf([aWrite(1n, 10, 11), check], { clockReadings })

    const { violations, coverage, heldAtFinish } = await replay(schema, history)

    expect(heldAtFinish).toBe(1)
    expect(violations).toEqual([])
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('fails a write whose revision is not above one acknowledged before it was sent, the same way as verify(), since the settled rule assumes revisions grow with time', async () => {
    const history = aHistoryOf([aWrite(5n, 10, 11), aWrite(3n, 20, 21, 'touch', 'document:roadmap#viewer@user:ann')])

    const { violations, coverage } = await replay(schema, history)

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
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('fails a write that reaches it below a revision it already judged, as when a moment leaves out a write still in flight', async () => {
    const verifier = new SettledVerifier(schema, 200)
    verifier.record(aWrite(2n, 20, 21), { inFlightSince: Infinity, slackMs: 3 })
    verifier.record(aWrite(1n, 10, 30, 'touch', 'document:roadmap#viewer@user:ann'), { inFlightSince: Infinity, slackMs: 3 })

    const { violations } = await verifier.finish(aHistoryOf([]))

    expect(violations).toEqual([
      {
        kind: 'failed',
        at: 10,
        message:
          'client 0: write 1 at revision 1 reached the settled verifier after it had judged through revision 2, so the settled rule broke and verdicts were given on a state without it',
        operation: 'write',
        code: 'settled_order',
      },
    ])
  })

  it('refuses writes fed out of acknowledgement order, since every floor it computes depends on that order', async () => {
    const verifier = new SettledVerifier(schema, 200)
    verifier.record(aWrite(1n, 10, 30), { inFlightSince: Infinity, slackMs: 3 })
    verifier.record(aWrite(2n, 15, 20, 'touch', 'document:roadmap#viewer@user:ann'), { inFlightSince: Infinity, slackMs: 3 })

    await expect(verifier.finish(aHistoryOf([]))).rejects.toThrow('revision 2 came at 20, before the last one at 30: points must arrive in time order')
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

    const { violations, coverage, modelsRebuilt, heldAtFinish } = await replay(schema, history)

    expect(modelsRebuilt).toBe(0)
    expect(heldAtFinish).toBe(0)
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it('yields to other work between slices while it catches up, and still gives the whole verdict', async () => {
    const writes = 2000
    const verifier = new SettledVerifier(schema, 200)
    for (let revision = 1; revision <= writes; revision += 1) {
      const write = aWrite(BigInt(revision), revision * 10, revision * 10 + 1, 'touch', `document:roadmap#viewer@user:u${String(revision)}`)
      verifier.record(write, { inFlightSince: Infinity, slackMs: 3 })
    }
    const backlogSeenBetweenSlices = new Promise<number>((resolve) => {
      setImmediate(() => {
        resolve(verifier.backlog)
      })
    })

    const verdict = await verifier.finish(aHistoryOf([]))

    expect(await backlogSeenBetweenSlices).toBeGreaterThan(0)
    expect(await backlogSeenBetweenSlices).toBeLessThan(writes)
    expect(verdict).toMatchObject({ violations: [], coverage: { writes }, peakBacklog: writes, heldAtFinish: 0 })
    expect(verdict.longestSliceMs).toBeGreaterThanOrEqual(5)
  })

  it('surfaces an error from inside a slice through finish(), not as an unhandled rejection', async () => {
    const check = bobsCheck({ snapshot: 0n, sentAt: 10, ackAt: 11, allowed: false })
    const nowhere = { ...check, question: { ...check.question, objectType: 'nowhere' } }

    await expect(replay(schema, aHistoryOf([nowhere]))).rejects.toThrow("type 'nowhere' has no relation or permission 'view'")
  })
})

describe('a streamed record', () => {
  let directory = ''

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keymaker-record-'))
  })

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  async function written(history: History, name = 'run'): Promise<string> {
    const file = join(directory, `${name}.jsonl.gz`)
    const writer = new RecordWriter(file, history.quantumMs)
    replayInto(writer, history)
    writer.end(history)
    await writer.close()
    return file
  }

  async function linesIn(file: string): Promise<string[]> {
    return gunzipSync(await readFile(file))
      .toString('utf8')
      .trimEnd()
      .split('\n')
  }

  async function rewritten(file: string, lines: readonly string[]): Promise<void> {
    await writeFile(file, gzipSync(`${lines.join('\n')}\n`))
  }

  const bobsReadAfterHisRevoke = (allowed: boolean): History => ({
    ...aHistoryOf([aWrite(1n, 10, 11), bobsCheck({ snapshot: 2n, sentAt: 30, ackAt: 31, allowed }), aWrite(2n, 20, 40, 'delete')]),
    pauses: [{ write: 7, startedAt: 15, endedAt: 25 }],
  })

  it('verifies again to the verdict the whole history gets', async () => {
    const history = bobsReadAfterHisRevoke(true)
    const file = await written(history)

    const { violations, coverage } = await reverifyRecord(schema, file)

    expect(violations).toMatchObject([{ property: 'answer' }])
    expect(coverage.writesThatWaited).toBe(1)
    expect({ violations, coverage }).toEqual(verify(schema, history))
  })

  it("rebuilds the clock readings from the record's own clock lines, so its end line carries none", async () => {
    const clockReadings: ClockReading[] = [
      { at: 0, offsetMs: 0, roundTripMs: 1 },
      { at: 500, failure: 'connection terminated' },
    ]
    const history = aHistoryOf([aWrite(1n, 10, 11)], { clockReadings })
    const file = await written(history)

    const { violations, coverage } = await reverifyRecord(schema, file)
    const lines: RecordLine[] = []
    for await (const line of linesOf(file)) lines.push(line)

    expect(violations).toMatchObject([{ operation: 'clock', code: 'unmeasured' }])
    expect({ violations, coverage }).toEqual(verify(schema, history))
    expect(lines.flatMap((line) => (line.kind === 'clock' ? [line.reading] : []))).toEqual(clockReadings)
    expect(lines.at(-1)).toMatchObject({ kind: 'end' })
    expect(lines.at(-1)).not.toHaveProperty('clockReadings')
  })

  it('refuses a record with no clock line, such as one written before readings went in line by line, rather than judge it without its slack', async () => {
    const file = join(directory, 'run.jsonl.gz')
    const { quantumMs, entries, pauses, ...end } = aHistoryOf([aWrite(1n, 10, 11)])
    const lines = [
      { kind: 'start', quantumMs },
      ...entries.map((entry) => ({ kind: 'entry', entry, moment: { inFlightSince: null, slackMs: 3 } })),
      ...pauses.map((pause) => ({ kind: 'pause', pause })),
      { kind: 'end', quantumMs, ...end },
    ].map((line) => JSON.stringify(line, replaceBigints))
    await writeFile(file, gzipSync(`${lines.join('\n')}\n`))

    await expect(reverifyRecord(schema, file)).rejects.toThrow(`${file} holds no clock line`)
  })

  it('refuses a record with a second start line, as two records run together have, rather than judge only the second', async () => {
    const file = await written(aHistoryOf([aWrite(1n, 10, 11)]))
    const [start = '', ...rest] = await linesIn(file)
    await rewritten(file, [start, ...rest.slice(0, 1), start, ...rest.slice(1)])

    await expect(reverifyRecord(schema, file)).rejects.toThrow(`${file} is not one record: it has a second start line`)
  })

  it('refuses a record that goes on after its end line, rather than judge only the part before it', async () => {
    const file = await written(aHistoryOf([aWrite(1n, 10, 11)]))
    const lines = await linesIn(file)
    await rewritten(file, [...lines, ...lines])

    await expect(reverifyRecord(schema, file)).rejects.toThrow(`${file} is not one record: it goes on after its end line`)
  })

  it('reaches the same verdicts through proof:reverify run by Node, which unlike vitest cannot load a decorated module', async () => {
    const reverified = (file: string) => spawnSync(`pnpm -s proof:reverify "${file}"`, { cwd: root, encoding: 'utf8', shell: true })

    const violating = reverified(await written(bobsReadAfterHisRevoke(true), 'violating'))
    const clean = reverified(await written(bobsReadAfterHisRevoke(false), 'clean'))

    expect([violating.status, clean.status]).toEqual([1, 0])
    expect(violating.stdout).toContain('document:roadmap#view@user:bob at 2 answered true, and the reference says false')
    expect(clean.stdout).not.toContain('the reference says')
  }, 60_000)

  it('lets every client waiting for the drain share one wait, so twenty of them warn of no listener leak', async () => {
    const writer = new RecordWriter(join(directory, 'run.jsonl.gz'), 200)
    const warnings: string[] = []
    const warned = ({ name }: Error) => warnings.push(name)
    process.on('warning', warned)
    onTestFinished(() => {
      process.off('warning', warned)
    })
    for (let id = 1; id <= 5000; id += 1) writer.record(aWrite(BigInt(id), id, id + 1), { inFlightSince: Infinity, slackMs: 3 })

    await Promise.all(Array.from({ length: 20 }, () => writer.caughtUp()))
    await writer.close()

    expect(warnings).not.toContain('MaxListenersExceededWarning')
  })

  it('refuses a line that is not well formed, such as an entry without its moment', async () => {
    const file = join(directory, 'run.jsonl.gz')
    const lines = [
      { kind: 'start', quantumMs: 200 },
      { kind: 'entry', entry: aWrite(1n, 10, 11) },
    ].map((line) => JSON.stringify(line, replaceBigints))
    await writeFile(file, gzipSync(`${lines.join('\n')}\n`))

    await expect(reverifyRecord(schema, file)).rejects.toThrow(`${file} holds a line that is not a well-formed record line`)
  })

  it('surfaces a failed write to the record through close() and then at once', async () => {
    const writer = new RecordWriter(join(directory, 'missing', 'run.jsonl.gz'), 200)

    await expect(writer.close()).rejects.toThrow('ENOENT')
    expect(() => {
      writer.record(aWrite(1n, 10, 11), { inFlightSince: Infinity, slackMs: 3 })
    }).toThrow('ENOENT')
  })
})
