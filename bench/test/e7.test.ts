import { describe, expect, it } from 'vitest'
import { type Cell, cellServer } from '../src/cell.ts'
import { anchor, experiment, type MeasuredRun, type Run } from '../src/experiments.ts'
import { hotServer } from '../src/hot.ts'
import { orgServer } from '../src/org.ts'
import { stepOf } from '../src/scripts.ts'
import { cellName, runName } from '../src/session-rules.ts'
import { keymakerCacheBudgetBytes, type SpiceDbArm } from '../src/spicedb-arms.ts'
import type { Server } from '../src/stage.ts'
import { orgWorldName } from '../src/worlds.ts'

const matchedGrpc: SpiceDbArm = { transport: 'grpc', setup: 'matched' }
const shippedGrpc: SpiceDbArm = { transport: 'grpc', setup: 'shipped' }

const checksOf = (runs: readonly Run[]) => runs.flatMap((run) => ('check' in run ? [run.check] : []))
const measuredRunsOf = (runs: readonly Run[]): MeasuredRun[] =>
  runs.flatMap((run) => ('ladder' in run ? run.ladder.rates.map((rate) => stepOf(run.ladder, rate)) : [run]))
const armOf = ({ spiceDb, switches }: Pick<Cell, 'spiceDb' | 'switches'>) =>
  spiceDb === undefined ? switches.groupMode : `spicedb-${spiceDb.transport}-${spiceDb.setup}`
const bothSubjects = (worlds: Iterable<string>) => [...worlds].flatMap((world) => [`${world} allowed`, `${world} denied`]).sort()
const sameQuestion = (one: Cell, other: Cell) => one.world === other.world && one.subject === other.subject && one.rate === other.rate

function spiceDbOf(run: Run): SpiceDbArm | undefined {
  if ('check' in run) return run.check.spiceDb
  if ('org' in run) return run.org.spiceDb
  if ('hot' in run) return run.hot.spiceDb
  if ('ladder' in run) return 'org' in run.ladder ? run.ladder.org.spiceDb : run.ladder.cell.spiceDb
  return undefined
}

function questionOf(run: MeasuredRun): string {
  if ('check' in run) return JSON.stringify(['check', run.check.world, run.check.subject, run.check.rate])
  if ('org' in run) {
    const { rate, seconds, freshness, dedup, freshShare, settleMs } = run.org
    return JSON.stringify(['org', rate, seconds, freshness, dedup, freshShare, settleMs])
  }
  if ('hot' in run) return JSON.stringify(['hot', run.hot.target, run.hot.dedup])
  throw new Error(`${runName(run)} isn't a check, org or hot run`)
}

function serverOf(run: MeasuredRun): Exclude<Server, 'bare'> {
  if ('check' in run) return cellServer(run.check)
  if ('org' in run) return orgServer(run.org.freshness, run.org.dedup, run.org.spiceDb)
  if ('hot' in run) return hotServer(run.hot)
  throw new Error(`${runName(run)} isn't a check, org or hot run`)
}

function cachesOf(server: Exclude<Server, 'bare'>): boolean {
  if ('spicedb' in server) return server.spicedb.settings.dispatchCache
  if ('service' in server) return server.service.switches.checkCaches
  throw new Error("the b prototype isn't one of E7's arms")
}

function onSpiceDb(run: Run, spiceDb: SpiceDbArm): Run {
  if ('org' in run) return { org: { ...run.org, spiceDb } }
  if ('hot' in run) return { hot: { ...run.hot, spiceDb } }
  throw new Error(`${runName(run)} isn't an org or hot cell`)
}

describe("E7's arms", () => {
  const measured = ['e7s', 'e7l', 'e7o'].map((name): [string, MeasuredRun[]] => [name, measuredRunsOf(experiment(name).runs)])

  it("turn SpiceDB's dispatch cache on in a cell or ladder step exactly where Keymaker's caches are on for the same question, the session's anchor standing in where the experiment asks it of Keymaker nowhere else", () => {
    for (const [name, runs] of measured) {
      const keymaker = runs.filter((run) => spiceDbOf(run) === undefined)
      for (const run of runs.filter((candidate) => spiceDbOf(candidate) !== undefined)) {
        const asksTheSame = (twin: MeasuredRun) => questionOf(twin) === questionOf(run)
        const inExperiment = keymaker.filter(asksTheSame)
        const twins = inExperiment.length > 0 ? inExperiment : [{ check: anchor }].filter(asksTheSame)
        expect(twins.length, `${name} ${runName(run)}`).toBeGreaterThan(0)
        for (const twin of twins) expect(cachesOf(serverOf(run)), `${name} ${runName(run)}`).toBe(cachesOf(serverOf(twin)))
      }
    }
  })

  it("cap the matched setup's dispatch cache at Keymaker's cache budget wherever it is on", () => {
    const capped = measured
      .flatMap(([, runs]) => runs)
      .flatMap((run) => {
        const server = serverOf(run)
        return spiceDbOf(run)?.setup === 'matched' && 'spicedb' in server && server.spicedb.settings.dispatchCache ? [server.spicedb.settings] : []
      })

    expect(capped.length).toBeGreaterThan(0)
    expect(capped.every(({ dispatchCacheMaxCostBytes }) => dispatchCacheMaxCostBytes === keymakerCacheBudgetBytes)).toBe(true)
  })
})

describe('E7 on small worlds', () => {
  const { runs, relativeTo: reference } = experiment('e7s')
  const cells = checksOf(runs)
  const asked = (arm: string, rate: number) =>
    cells
      .filter((cell) => armOf(cell) === arm && cell.rate === rate)
      .map(({ world, subject }) => `${world} ${subject}`)
      .sort()

  it("asks E3's six worlds both ways through Keymaker's walk and index and SpiceDB over gRPC, the gateway on depth-1 and depth-32, all caches off at 50 a second, and the anchor's question on SpiceDB over both", () => {
    const e3Worlds = new Set(checksOf(experiment('e3').runs).map(({ world }) => world))

    expect(cells).toHaveLength(42)
    expect(new Set(cells.map((cell) => cellName(cell))).size).toBe(42)
    expect(asked('walk', 50)).toEqual(bothSubjects(e3Worlds))
    expect(asked('index', 50)).toEqual(bothSubjects(e3Worlds))
    expect(asked('spicedb-grpc-matched', 50)).toEqual(bothSubjects(e3Worlds))
    expect(asked('spicedb-http-matched', 50)).toEqual(bothSubjects(['depth-1', 'depth-32']))
    expect(cells.filter(({ rate }) => rate === 50).every(({ switches }) => !switches.checkCaches)).toBe(true)
    expect(cells.filter((cell) => sameQuestion(cell, anchor)).map(armOf)).toEqual(['spicedb-grpc-matched', 'spicedb-http-matched'])
    expect(reference).toBe('depth-1')
  })
})

describe('E7 ladders', () => {
  const { runs } = experiment('e7l')
  const [e4l] = experiment('e4l').runs
  if (e4l === undefined || !('ladder' in e4l) || !('org' in e4l.ladder)) throw new Error('e4l climbs one org ladder')
  const { ladder } = e4l
  const { org } = ladder

  it("climbs Keymaker's org ladder exactly as e4l planned it, and SpiceDB's matched and shipped beside it at the same steps and quantum", () => {
    const orgLadders = runs.filter((run) => 'ladder' in run && 'org' in run.ladder)

    expect(orgLadders).toEqual([
      { ladder },
      { ladder: { ...ladder, org: { ...org, spiceDb: matchedGrpc } } },
      { ladder: { ...ladder, org: { ...org, spiceDb: shippedGrpc } } },
    ])
    expect(orgLadders.map(runName)).toEqual(['org-1-q1000-ladder', 'org-1-q1000-spicedb-grpc-ladder', 'org-1-q1000-spicedb-grpc-shipped-ladder'])
  })

  it("climbs depth-1 and depth-32 allowed through Keymaker's walk and index and SpiceDB over gRPC with caches off, at e4l's steps", () => {
    const cellLadders = runs.flatMap((run) => ('ladder' in run && 'cell' in run.ladder ? [run.ladder] : []))

    expect(cellLadders.map(({ cell }) => `${armOf(cell)} ${cell.world} ${cell.subject}`).sort()).toEqual(
      ['walk', 'index', 'spicedb-grpc-matched'].flatMap((arm) => [`${arm} depth-1 allowed`, `${arm} depth-32 allowed`]).sort(),
    )
    expect(cellLadders.every(({ rates, cell }) => rates.join(' ') === ladder.rates.join(' ') && !cell.switches.checkCaches)).toBe(true)
    expect(new Set(runs.map(runName)).size).toBe(9)
  })
})

describe('E7 on org', () => {
  const { runs } = experiment('e7o')
  const keymaker = runs.filter((run) => spiceDbOf(run) === undefined)

  it("mirrors E4's and E5's cells with deduplication on for Keymaker and SpiceDB over gRPC, then adds SpiceDB over the gateway at 1 s and as it ships at 1 s and 5 s", () => {
    const e4AndE5 = [...experiment('e4').runs, ...experiment('e5').runs]
    const matched = runs.filter((run) => JSON.stringify(spiceDbOf(run)) === JSON.stringify(matchedGrpc))
    const others = runs.filter((run) => !keymaker.includes(run) && !matched.includes(run))

    expect(keymaker.map(runName)).toEqual([
      'org-1-q1000',
      'org-1-q5000',
      'org-1-fully-consistent',
      'hot-document',
      'hot-folder',
      'org-1-q1000-fresh-10',
      'org-1-q1000-fresh-50',
      'org-1-fully-consistent-fresh-50',
    ])
    for (const run of keymaker) expect(e4AndE5).toContainEqual(run)
    expect(matched).toEqual(keymaker.map((run) => onSpiceDb(run, matchedGrpc)))
    expect(others.map(runName)).toEqual(['org-1-q1000-spicedb-http', 'org-1-q1000-spicedb-grpc-shipped', 'org-1-q5000-spicedb-grpc-shipped'])
    expect(new Set(runs.map(runName)).size).toBe(19)
  })

  it('starts SpiceDB as it ships in the shipped cells, with every default of its own, its 5 s quantum included in the second', () => {
    const shipped = runs.flatMap((run) => ('org' in run && run.org.spiceDb?.setup === 'shipped' ? [run.org] : []))

    expect(shipped.map(({ freshness, dedup, spiceDb }) => orgServer(freshness, dedup, spiceDb))).toEqual([
      { spicedb: { world: orgWorldName, settings: { quantumMs: 1000, dispatchCache: true } } },
      { spicedb: { world: orgWorldName, settings: { quantumMs: 5000, dispatchCache: true } } },
    ])
  })
})
