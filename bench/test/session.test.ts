import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, onTestFinished } from 'vitest'
import { checkArchiveRoom, moveToArchive, sameContent } from '../src/archive.ts'
import { anchor } from '../src/experiments.ts'
import { sessionHistory } from '../src/session.ts'
import { cellName, nextSessionNumber, sessionProblems, shuffled } from '../src/session-rules.ts'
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

describe('a session', () => {
  it('runs its cells in an order fixed by its number, and a different one for another number', () => {
    const cells = ['a', 'b', 'c', 'd', 'e', 'f']

    expect(shuffled(cells, 1)).toEqual(shuffled(cells, 1))
    expect(shuffled(cells, 1)).not.toEqual(shuffled(cells, 2))
    expect([...shuffled(cells, 3)].sort()).toEqual(cells)
  })

  it('names a cell by its world, its subject and the switches it turns off', () => {
    expect(cellName(anchor)).toBe('depth-1-allowed')
    expect(cellName({ ...anchor, world: 'depth-8', subject: 'denied', switches: { checkCaches: false, groupIndex: false } })).toBe(
      'depth-8-denied-no-caches-no-index',
    )
  })

  it('takes the next number after every session it finds, stood or sent back', () => {
    expect(nextSessionNumber(['2026-11-19', 'session-1.json', 'session-3', 'anchor-opening', 'session-2'])).toBe(4)
    expect(nextSessionNumber([])).toBe(1)
  })

  it('stands when its anchors hold and no cell was contaminated, and the first session stands on its own closing anchor', () => {
    expect(sessionProblems({ opening: 0.7, closing: 0.75, firstStood: 0.66 }, [])).toEqual([])
    expect(sessionProblems({ opening: 0.7, closing: 0.75, firstStood: undefined }, [])).toEqual([])
  })

  it('is sent back when an anchor drifts more than 10% or a run was contaminated', () => {
    expect(sessionProblems({ opening: 0.8, closing: 0.9, firstStood: 0.7 }, ['depth-8-denied-no-caches-no-index'])).toEqual([
      "the opening anchor's client p50 of 0.800 ms is 14.3% from the first session that stood (0.700 ms)",
      'these cells were contaminated: depth-8-denied-no-caches-no-index',
      "the closing anchor's client p50 of 0.900 ms is 12.5% from the opening one (0.800 ms)",
    ])
    expect(sessionProblems({ opening: 0.7, closing: undefined, firstStood: undefined }, [])).toEqual(['the closing anchor was contaminated'])
    expect(sessionProblems({ opening: undefined, closing: undefined, firstStood: 0.7 }, [])).toEqual(['the opening anchor was contaminated, so no cell ran'])
  })

  it('numbers itself from results, raw and the archive together, and reads its anchor from the first session that stood', async () => {
    const [results, raw, archive] = await Promise.all([aTemporaryDirectory(), aTemporaryDirectory(), aTemporaryDirectory()])
    await aFile(join(results, 'smoke', '2026-11-19', 'session-3.json'), JSON.stringify({ anchors: { opening: { p50Ms: 0.71 } } }))
    await aFile(join(results, 'smoke', '2026-11-20', 'session-5.json'), JSON.stringify({ anchors: { opening: { p50Ms: 0.9 } } }))
    await aFile(join(raw, 'smoke', '2026-11-20', 'session-6', 'session.json'), '{}')
    await aFile(join(archive, 'smoke', '2026-11-19', 'session-4', 'session.json.gz'), '')

    expect(await sessionHistory('smoke', { results, raw, archive })).toEqual({ next: 7, firstStoodAnchorP50Ms: 0.71 })
    expect(await sessionHistory('unknown', { results, raw, archive })).toEqual({ next: 1, firstStoodAnchorP50Ms: undefined })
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

  it("tells a copy that doesn't match its source, and keeps the source when a copy fails", async () => {
    const [from, to] = await Promise.all([aTemporaryDirectory(), aTemporaryDirectory()])
    await aFile(join(from, 'summary.json'), '{"stood":true}')
    await mkdir(join(to, 'session-1', 'summary.json.gz'), { recursive: true })

    expect(await sameContent(Buffer.from('{"stood":true}'), gzipSync('{"stood":false}'), true)).toBe(false)
    await expect(moveToArchive(from, join(to, 'session-1'))).rejects.toThrow()
    expect(await readFile(join(from, 'summary.json'), 'utf8')).toBe('{"stood":true}')
  })

  it('refuses to start a session when the archive has no room for its raw records', async () => {
    const root = join(await aTemporaryDirectory(), 'keymaker-raw')

    await expect(checkArchiveRoom(root, 1)).resolves.toBeUndefined()
    await expect(checkArchiveRoom(root, 2 ** 60)).rejects.toThrow(`${root} has`)
  })
})

describe('the end of a session', () => {
  it('lists the processes the lab left behind', () => {
    expect(parseLeftoverProcesses('[{"pid":4120,"command":"typeperf \\"\\\\Memory\\\\Available MBytes\\" -si 5"}]')).toEqual([
      '4120 typeperf "\\Memory\\Available MBytes" -si 5',
    ])
    expect(parseLeftoverProcesses('')).toEqual([])
  })
})
