import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { explainWalk } from '../src/explain.ts'
import { copyIntoTuples } from '../src/load.ts'
import { type OrgSizes, orgWorld } from '../src/worlds.ts'

const smallOrg: OrgSizes = { users: 200, groups: 120, folders: 150, documents: 400 }

describe("EXPLAIN of the walk's statements", () => {
  it("runs each of the walk's statements twice on an org, each on parameters that find rows, and keeps its plan", async () => {
    const url = await aMigratedDatabase()
    await copyIntoTuples(url, orgWorld(5, smallOrg))

    const explained = await explainWalk(url)

    expect(explained.map(({ statement }) => statement)).toHaveLength(7)
    for (const { statement, firstTouch, repeat, plan } of explained) {
      expect(firstTouch.executionMs, statement).toBeGreaterThanOrEqual(0)
      expect(repeat.rows, statement).toBeGreaterThan(0)
      expect(repeat.nodes.length, statement).toBeGreaterThan(0)
      expect(Array.isArray(plan), statement).toBe(true)
    }
  })
})
