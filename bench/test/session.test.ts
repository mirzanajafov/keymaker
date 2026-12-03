import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, expect, it, onTestFinished } from 'vitest'
import { checkArchiveRoom, moveToArchive, sameContent } from '../src/archive.ts'
import { anchor, experiment, floor } from '../src/experiments.ts'
import type { SessionRoots } from '../src/paths.ts'
import { keepingTheRecord, newSession, type SessionRecord, sessionHistory, stoodSessions } from '../src/session.ts'
import { cellName, closingProblems, nextSessionNumber, openingProblems, shuffled } from '../src/session-rules.ts'
import { parseLeftoverProcesses } from '../src/stopped.ts'

async function aTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'keymaker-session-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function aFile(path: string, content: string | Buffer): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
}

async function someRoots(): Promise<SessionRoots> {
  const [results, raw, archive] = await Promise.all([aTemporaryDirectory(), aTemporaryDirectory(), aTemporaryDirectory()])
  return { results, raw, archive }
}

function aStartedSession(): SessionRecord {
  return { ...newSession(experiment('smoke'), { next: 4, firstStood: undefined }), startedAt: '2026-11-19T01:00:00.000Z', commit: 'abc123' }
}

describe('a session', () => {
  it('runs its cells in an order fixed by its number, and a different one for another number', () => {
    const cells = ['a', 'b', 'c', 'd', 'e', 'f']

    expect(shuffled(cells, 1)).toEqual(shuffled(cells, 1))
    expect(shuffled(cells, 1)).not.toEqual(shuffled(cells, 2))
    expect([...shuffled(cells, 3)].sort()).toEqual(cells)
  })

  it('names a cell by its world, its subject, the caches it turns off and how it answers groups', () => {
    expect(cellName(anchor)).toBe('depth-1-allowed')
    expect(cellName({ ...anchor, world: 'depth-8', subject: 'denied', switches: { checkCaches: false, groupMode: 'walk' } })).toBe(
      'depth-8-denied-no-caches-no-index',
    )
    expect(cellName({ ...anchor, switches: { checkCaches: false, groupMode: 'cte' } })).toBe('depth-1-allowed-no-caches-cte')
  })

  it('runs the anchor at 800 a second to keep the cores boosted, while the floors stay at their light 100 a second', () => {
    expect(anchor).toMatchObject({ world: 'depth-1', subject: 'allowed', rate: 800, seconds: 70, switches: { checkCaches: true, groupMode: 'index' } })
    expect(floor).toEqual({ rate: 100, seconds: 70 })
    expect(experiment('e0').runs.flatMap((run) => ('check' in run ? [run.check.rate] : []))).toEqual([floor.rate])
  })

  it('takes the next number after every session it finds, stood or sent back', () => {
    expect(nextSessionNumber(['2026-11-19', 'session-1.json', 'session-3', 'anchor-opening', 'session-2'])).toBe(4)
    expect(nextSessionNumber([])).toBe(1)
  })

  it('runs its cells only when the opening anchor is quiet, valid and within 10% of the first session that stood', () => {
    expect(openingProblems({ p50Ms: 0.7 }, 0.66)).toEqual([])
    expect(openingProblems({ p50Ms: 0.7 }, undefined)).toEqual([])
    expect(openingProblems({ p50Ms: 0.8 }, 0.7)).toEqual([
      "the opening anchor's client p50 of 0.800 ms is 14.3% from the first session that stood (0.700 ms), so no cell ran",
    ])
    expect(openingProblems({ failure: 'was contaminated' }, 0.7)).toEqual(['the opening anchor was contaminated, so no cell ran'])
    expect(openingProblems({ failure: "wasn't valid, with 12 dropped iterations and 0 failed requests" }, undefined)).toEqual([
      "the opening anchor wasn't valid, with 12 dropped iterations and 0 failed requests, so no cell ran",
    ])
  })

  it('is sent back when the closing anchor drifted more than 10% from the opening one, failed or was contaminated', () => {
    expect(closingProblems(0.7, { p50Ms: 0.75 })).toEqual([])
    expect(closingProblems(0.8, { p50Ms: 0.9 })).toEqual(["the closing anchor's client p50 of 0.900 ms is 12.5% from the opening one (0.800 ms)"])
    expect(closingProblems(0.7, { failure: 'was contaminated' })).toEqual(['the closing anchor was contaminated'])
  })

  it("numbers itself from results, raw and the archive together, and reads the anchor and each cell's and ladder step's clock from the first session that stood", async () => {
    const at = await someRoots()
    const stood = (session: number, p50Ms: number, clock: number) =>
      JSON.stringify({
        experiment: 'smoke',
        session,
        stood: true,
        anchors: { opening: { outcome: { p50Ms } } },
        cells: [
          { name: 'depth-8-denied-no-caches-no-index', clock },
          { name: 'noisy', clock: undefined },
          {
            name: 'depth-1-allowed-no-caches-no-index-ladder',
            steps: [
              { name: 'depth-1-allowed-no-caches-no-index-at-800', clock: clock + 3 },
              { name: 'depth-1-allowed-no-caches-no-index-at-1600', clock: undefined },
            ],
          },
        ],
      })
    await aFile(join(at.results, 'smoke', '2026-11-19', 'session-3.json'), stood(3, 0.71, 168))
    await aFile(join(at.results, 'smoke', '2026-11-20', 'session-5.json'), stood(5, 0.9, 150))
    await aFile(join(at.raw, 'smoke', '2026-11-20', 'session-6', 'session.json'), '{}')
    await aFile(join(at.archive, 'smoke', '2026-11-19', 'session-4', 'session.json.gz'), '')

    expect(await sessionHistory('smoke', at)).toEqual({
      next: 7,
      firstStood: { anchorP50Ms: 0.71, clocks: { 'depth-8-denied-no-caches-no-index': 168, 'depth-1-allowed-no-caches-no-index-at-800': 171 } },
    })
    expect(await sessionHistory('unknown', at)).toEqual({ next: 1, firstStood: undefined })
  })

  it('reads the sessions that stood in the order of their numbers, and refuses a file that holds no session that stood', async () => {
    const at = await someRoots()
    const stood = (session: number) => JSON.stringify({ experiment: 'e7s', session, stood: true, anchors: {}, cells: [] })
    await aFile(join(at.results, 'e7s', '2026-11-29', 'session-10.json'), stood(10))
    await aFile(join(at.results, 'e7s', '2026-11-28', 'session-2.json'), stood(2))

    const sessions = await stoodSessions('e7s', at)
    expect(sessions.map(({ file, record }) => [file, record.session])).toEqual([
      [join('e7s', '2026-11-28', 'session-2.json'), 2],
      [join('e7s', '2026-11-29', 'session-10.json'), 10],
    ])

    await aFile(
      join(at.results, 'e7s', '2026-11-30', 'session-11.json'),
      JSON.stringify({ experiment: 'e7s', session: 11, stood: false, anchors: {}, cells: [] }),
    )
    await expect(stoodSessions('e7s', at)).rejects.toThrow(/session-11\.json does not hold a session that stood/)
  })

  it('keeps a record and archives its raws when it stops on an error, with the error as the reason it was sent back', async () => {
    const at = await someRoots()
    const record = aStartedSession()
    const run = async () => {
      await aFile(join(at.raw, record.dir, 'anchor-opening', 'attempt-1', 'summary.json'), '{}')
      throw new Error('k6 exited with 137')
    }

    await expect(keepingTheRecord(record, at, run, () => Promise.resolve())).rejects.toThrow('k6 exited with 137')
    const archived = gunzipSync(await readFile(join(at.archive, record.dir, 'session.json.gz'))).toString()
    expect(JSON.parse(archived)).toMatchObject({ stood: false, problems: ['the session stopped on an error: k6 exited with 137'] })
    expect(await readdir(at.raw, { recursive: true })).not.toContain(join(record.dir, 'session.json'))
  })

  it('writes and archives a session before checking that the lab stopped, so a leftover never costs the session', async () => {
    const at = await someRoots()
    const record = aStartedSession()
    const run = async () => {
      await aFile(join(at.raw, record.dir, 'anchor-opening', 'attempt-1', 'summary.json'), '{}')
      record.stood = true
    }

    await expect(keepingTheRecord(record, at, run, () => Promise.reject(new Error('process 4120 typeperf is still there')))).rejects.toThrow(
      'typeperf is still there',
    )
    expect(JSON.parse(await readFile(join(at.results, `${record.dir}.json`), 'utf8'))).toMatchObject({ session: 4, stood: true })
    expect(await readdir(join(at.archive, record.dir, 'anchor-opening', 'attempt-1'))).toEqual(['summary.json.gz'])
  })

  it('keeps no record when it fails before it began, such as the lab refusing to start', async () => {
    const at = await someRoots()
    const record = newSession(experiment('smoke'), { next: 1, firstStood: undefined })

    await expect(
      keepingTheRecord(
        record,
        at,
        () => Promise.reject(new Error('the lab runs alone')),
        () => Promise.resolve(),
      ),
    ).rejects.toThrow('the lab runs alone')
    expect(await readdir(at.archive)).toEqual([])
  })
})

describe('the archive', () => {
  it('moves a session to the archive, gzipping what is not gzipped yet, and deletes the source only once every copy matches', async () => {
    const [from, to] = await Promise.all([aTemporaryDirectory(), aTemporaryDirectory()])
    const summary = JSON.stringify({ stood: true })
    const requests = gzipSync('{"metric":"http_req_duration"}\n')
    await aFile(join(from, 'anchor-opening', 'attempt-1', 'summary.json'), summary)
    await aFile(join(from, 'anchor-opening', 'attempt-1', 'requests.json.gz'), requests)

    expect(await moveToArchive(from, join(to, 'session-1'))).toBe(2)
    expect(await readFile(join(to, 'session-1', 'anchor-opening', 'attempt-1', 'requests.json.gz'))).toEqual(requests)
    expect(await sameContent(Buffer.from(summary), await readFile(join(to, 'session-1', 'anchor-opening', 'attempt-1', 'summary.json.gz')), true)).toBe(true)
    await expect(readFile(join(from, 'anchor-opening', 'attempt-1', 'summary.json'))).rejects.toThrow('ENOENT')
  })

  it('refuses two files that would land on the same archived name, before copying anything', async () => {
    const [from, to] = await Promise.all([aTemporaryDirectory(), aTemporaryDirectory()])
    await aFile(join(from, 'stats.json'), '{}')
    await aFile(join(from, 'stats.json.gz'), gzipSync('{}'))

    await expect(moveToArchive(from, join(to, 'session-1'))).rejects.toThrow('would both be archived as stats.json.gz')
    expect(await readdir(to)).toEqual([])
    expect((await readdir(from)).sort()).toEqual(['stats.json', 'stats.json.gz'])
  })

  it('leaves no partial copy and keeps the source when a copy fails partway, and tells a copy that does not match', async () => {
    const [from, to] = await Promise.all([aTemporaryDirectory(), aTemporaryDirectory()])
    await aFile(join(from, 'a.json'), '{"first":true}')
    await aFile(join(from, 'b.json'), '{"second":true}')
    let checked = 0
    const failsOnTheSecond = (original: Buffer, stored: Buffer, gzipped: boolean) =>
      ++checked === 2 ? Promise.resolve(false) : sameContent(original, stored, gzipped)

    expect(await sameContent(Buffer.from('{"stood":true}'), gzipSync('{"stood":false}'), true)).toBe(false)
    await expect(moveToArchive(from, join(to, 'session-1'), failsOnTheSecond)).rejects.toThrow("doesn't match it, so")
    expect(await readdir(to)).toEqual([])
    expect((await readdir(from)).sort()).toEqual(['a.json', 'b.json'])
  })

  it('refuses a target that exists already', async () => {
    const [from, to] = await Promise.all([aTemporaryDirectory(), aTemporaryDirectory()])
    await aFile(join(from, 'a.json'), '{}')
    await mkdir(join(to, 'session-1'))

    await expect(moveToArchive(from, join(to, 'session-1'))).rejects.toThrow('exists already')
    expect(await readdir(from)).toEqual(['a.json'])
  })

  it('refuses to start a session when the archive has no room for its raw records', async () => {
    const root = join(await aTemporaryDirectory(), 'keymaker-raw')

    await expect(checkArchiveRoom(root, 1)).resolves.toBeUndefined()
    await expect(checkArchiveRoom(root, 2 ** 60)).rejects.toThrow(`${root} has`)
  })
})

describe('the end of a session', () => {
  it('lists the processes the lab left behind, and treats an empty answer as unknown, not as none', () => {
    expect(parseLeftoverProcesses('[{"pid":4120,"command":"typeperf \\"\\\\Memory\\\\Available MBytes\\" -si 5"}]')).toEqual([
      '4120 typeperf "\\Memory\\Available MBytes" -si 5',
    ])
    expect(parseLeftoverProcesses('[]')).toEqual([])
    expect(() => parseLeftoverProcesses('')).toThrow('the process list came back empty')
  })
})
