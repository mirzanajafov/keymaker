import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { type Counted, medianOf, type Session, sessionOf } from '../src/medians.ts'
import { stoodSessions } from '../src/session.ts'

const walk = { world: 'depth-8', subject: 'allowed', rate: 50, seconds: 70, switches: { checkCaches: false, groupMode: 'walk' } }
const spiceDb = { ...walk, spiceDb: { transport: 'grpc', setup: 'matched' } }

const walkP50 = ({ run, attempt }: Counted) => ('check' in run && 'client' in attempt && run.check.spiceDb === undefined ? attempt.client.p50Ms : undefined)
const anyP50 = ({ attempt }: Counted) => ('client' in attempt ? attempt.client.p50Ms : undefined)

function aCell(check: object, p50Ms: number, { contaminated = false, valid = true } = {}) {
  return {
    name: 'depth-8-allowed',
    run: { check },
    contaminated,
    attempts: [
      { valid: true, client: { p50Ms: 999 } },
      { valid, client: { p50Ms } },
    ],
  }
}

async function someSessions(...sessions: object[][]): Promise<Session[]> {
  const results = await mkdtemp(join(tmpdir(), 'keymaker-medians-'))
  onTestFinished(() => rm(results, { recursive: true, force: true }))
  await mkdir(join(results, 'e7s', '2026-11-29'), { recursive: true })
  await Promise.all(
    sessions.map((cells, index) => {
      const session = index + 1
      const record = { experiment: 'e7s', session, stood: true, anchors: {}, cells }
      return writeFile(join(results, 'e7s', '2026-11-29', `session-${String(session)}.json`), JSON.stringify(record))
    }),
  )
  return (await stoodSessions('e7s', { results })).map(sessionOf)
}

describe('medians of the committed sessions', () => {
  it('takes the median of the sessions, each from the attempt its run counted', async () => {
    const sessions = await someSessions([aCell(walk, 7)], [aCell(walk, 5)], [aCell(walk, 9)])
    expect(medianOf(sessions, 'walk', walkP50)).toBe(7)
  })

  it('averages the middle two of an even number of sessions', async () => {
    expect(medianOf(await someSessions([aCell(walk, 4)], [aCell(walk, 6)]), 'walk', walkP50)).toBe(5)
  })

  it('leaves out a contaminated run, a counted attempt that is not valid and the steps of a ladder', async () => {
    const ladder = { name: 'depth-8-allowed-ladder', run: { ladder: {} }, contaminated: false, steps: [aCell(walk, 6)], outcome: {} }
    const sessions = await someSessions([aCell(walk, 7, { contaminated: true }), aCell(walk, 8, { valid: false }), ladder])
    expect(() => medianOf(sessions, 'walk', walkP50)).toThrow(/session-1\.json has 0 valid runs of walk/)
  })

  it('takes only the runs the metric picks, and refuses one that picks two runs in a session', async () => {
    const sessions = await someSessions([aCell(walk, 7), aCell(spiceDb, 3)])
    expect(medianOf(sessions, 'walk', walkP50)).toBe(7)
    expect(() => medianOf(sessions, 'any p50', anyP50)).toThrow(/has 2 valid runs of any p50/)
  })
})
