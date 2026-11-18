import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { explainWalk } from '../src/explain.ts'
import { copyIntoTuples } from '../src/load.ts'
import { type OrgSizes, orgWorld } from '../src/worlds.ts'

const smallOrg: OrgSizes = { users: 200, groups: 120, folders: 150, documents: 400 }

describe("EXPLAIN of the walk's statements", () => {
  it("runs each of the walk's statements cold and warm on an org and keeps its plan", async () => {
    const url = await aMigratedDatabase()
    await copyIntoTuples(url, orgWorld(5, smallOrg))

    const explained = await explainWalk(url)

    expect(explained.map(({ statement }) => statement)).toHaveLength(6)
    for (const { cold, warm, plan } of explained) {
      expect(cold.executionMs).toBeGreaterThanOrEqual(0)
      expect(warm.nodes.length).toBeGreaterThan(0)
      expect(Array.isArray(plan)).toBe(true)
    }
    expect(explained[3]?.warm.rows).toBeGreaterThan(0)
  })
})
