import { describe, expect, it } from 'vitest'
import { anchor, churnLoad, experiment, experiments, floor, type MeasuredRun } from '../src/experiments.ts'
import { k6Environment } from '../src/k6.ts'
import { shortestRunSeconds } from '../src/sampling.ts'
import { checksScript, churnScript, emptyScript, hotScript, orgScript, scriptOf, sessionScripts, stepOf, writesScript } from '../src/scripts.ts'
import { anOrgCell } from './builders.ts'

const readsDir = '/shared/org-questions'

describe("a run's k6 settings", () => {
  it("ask a check cell's question at its rate, and add the token, the warm-up and the length", () => {
    const k6 = checksScript(anchor)

    expect(k6).toEqual({
      script: 'check.ts',
      settings: {
        TARGET: 'keymaker',
        SERVICE_URL: 'http://keymaker:3160',
        RESOURCE: 'document:doc',
        PERMISSION: 'view',
        SUBJECT: 'user:alice',
        ALLOWED: 'true',
        RATE: '800',
      },
      seconds: 70,
      warmUpSeconds: 2,
    })
    expect(new Set(Object.keys(k6Environment(k6)))).toEqual(new Set([...Object.keys(k6.settings), 'SERVICE_TOKEN', 'WARM_UP_SECONDS', 'SECONDS']))
    expect(k6Environment(k6)).toMatchObject({ WARM_UP_SECONDS: '2', SECONDS: '70' })
  })

  it('point a write run at the server its scheme names, and a churn run at the group on its world', () => {
    expect(writesScript({ scheme: 'b', writers: 4, tuplesPerWrite: 10, seconds: 70 }).settings).toMatchObject({
      SERVICE_URL: 'http://bprototype:3172',
      READS_RATE: '0',
    })
    expect(churnScript(churnLoad('depth-8', 'nesting')).settings).toMatchObject({ CHURN: 'nesting', CHURN_GROUP: 'level_7', DENIED_SUBJECT: 'user:outsider' })
  })

  it("run a floor at the floor's rate and length, and refuse an org rate whose writes wouldn't be whole", () => {
    expect(emptyScript('fastify')).toEqual({
      script: 'empty.ts',
      settings: { URL: 'http://bare:3170/empty', CPU_URL: 'http://bare:3170/cpu', RATE: String(floor.rate) },
      seconds: floor.seconds,
      warmUpSeconds: 2,
    })
    expect(() => orgScript(anOrgCell({ rate: 150 }), readsDir)).toThrow('a multiple of 100')
  })

  it("send an org cell's freshness as its checks' consistency, and give the hot folder its batch rate and a 10 s warm-up while the hot document drains bursts", () => {
    const freshnessOf = (freshness: 'fully_consistent' | { quantumMs: number }) => orgScript(anOrgCell({ rate: 400, freshness }), readsDir).settings.CONSISTENCY

    expect([freshnessOf('fully_consistent'), freshnessOf({ quantumMs: 100 })]).toEqual(['fully_consistent', 'minimize_latency'])
    expect(hotScript({ target: 'document', dedup: true }, readsDir)).toEqual({
      script: 'hot.ts',
      settings: { TARGET: 'keymaker', SERVICE_URL: 'http://keymaker:3160', READS_DIR: readsDir, HOT: 'document' },
      seconds: shortestRunSeconds,
      warmUpSeconds: 2,
    })
    expect(hotScript({ target: 'folder', dedup: false }, readsDir)).toMatchObject({ settings: { HOT: 'folder', RATE: '1' }, seconds: 70, warmUpSeconds: 10 })
  })

  it("turn each ladder step into the run the ladder climbs, at the step's rate", () => {
    const [run] = experiment('e4l').runs
    if (run === undefined || !('ladder' in run)) throw new Error('e4l climbs one ladder')

    expect(scriptOf(stepOf(run.ladder, 400), readsDir).settings).toMatchObject({ READS_DIR: readsDir, RATE: '400', WRITES_RATE: '4' })
  })
})

describe('the k6 starts ci.sh inspects', () => {
  const scripts = sessionScripts(readsDir)

  it("include every run a session can start, the anchor, each step of every ladder and e4's cells included, once each", () => {
    const planned = experiments.flatMap(({ runs }) => runs)
    const runs = [
      { check: anchor },
      ...planned.flatMap((run): MeasuredRun[] => ('ladder' in run ? run.ladder.rates.map((rate) => stepOf(run.ladder, rate)) : [run])),
    ]

    for (const run of runs) expect(scripts).toContainEqual(scriptOf(run, readsDir))
    expect(new Set(scripts.map(({ script }) => script))).toEqual(new Set(['check.ts', 'empty.ts', 'write.ts', 'churn.ts', 'org.ts', 'hot.ts']))
    expect(new Set(scripts.map((k6) => JSON.stringify([k6.script, k6Environment(k6)]))).size).toBe(scripts.length)
  })
})
