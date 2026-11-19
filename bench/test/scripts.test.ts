import { describe, expect, it } from 'vitest'
import { anchor, churnLoad, experiment, floor } from '../src/experiments.ts'
import { k6Environment } from '../src/k6.ts'
import { checksScript, churnScript, emptyScript, orgScript, scriptOf, sessionScripts, stepOf, writesScript } from '../src/scripts.ts'

const readsDir = '/shared/org-questions'

describe("a run's k6 settings", () => {
  it("ask a check cell's question at its rate, and add the token, the warm-up and the length", () => {
    const k6 = checksScript(anchor)

    expect(k6).toEqual({
      script: 'check.ts',
      settings: { SERVICE_URL: 'http://keymaker:3160', RESOURCE: 'document:doc', PERMISSION: 'view', SUBJECT: 'user:alice', ALLOWED: 'true', RATE: '800' },
      seconds: 70,
    })
    expect(Object.keys(k6Environment(k6))).toEqual([...Object.keys(k6.settings), 'SERVICE_TOKEN', 'WARM_UP_SECONDS', 'SECONDS'])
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
      settings: { URL: 'http://bare:3170/empty', CPU_URL: 'http://bare:3170/cpu', RATE: '100' },
      seconds: floor.seconds,
    })
    expect(() => orgScript({ rate: 150, seconds: 70, quantumMs: 1000, dedup: true }, readsDir)).toThrow('a multiple of 100')
  })

  it("turn each ladder step into the run the ladder climbs, at the step's rate", () => {
    const [ladder] = experiment('e4l').runs

    expect(ladder !== undefined && 'ladder' in ladder && scriptOf(stepOf(ladder.ladder, 400), readsDir).settings).toMatchObject({
      READS_DIR: readsDir,
      RATE: '400',
      WRITES_RATE: '4',
    })
  })
})

describe('the k6 starts ci.sh inspects', () => {
  const scripts = sessionScripts(readsDir)

  it('include the anchor and every script a session runs', () => {
    expect(scripts).toContainEqual(checksScript(anchor))
    expect(new Set(scripts.map(({ script }) => script))).toEqual(new Set(['check.ts', 'empty.ts', 'write.ts', 'churn.ts', 'org.ts']))
  })

  it('check every distinct start, not one per script and set of names', () => {
    const count = (script: string) => scripts.filter((k6) => k6.script === script).length

    expect([count('write.ts'), count('churn.ts'), count('org.ts'), count('empty.ts')]).toEqual([experiment('e6').runs.length, 8, 6, 2])
    expect(new Set(scripts.map((k6) => JSON.stringify(k6Environment(k6)))).size).toBe(scripts.length)
  })
})
