import { GroupIndex } from '@keymaker/service/groups/group-index'
import { nothingPlanted } from '@keymaker/service/planted/planted'
import { compileSchema } from '@keymaker/service/schema/compile'
import { aCheckerWith, documentsSchema, question } from '@keymaker/service/test-support/checks'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { copyIntoTuples } from '../src/load.ts'
import { smallWorld, smallWorldNames } from '../src/worlds.ts'

const groupLike = compileSchema(documentsSchema).groupLike

describe("E3's three arms", () => {
  it.each(smallWorldNames)('answer both questions of %s as the world says, through the index, the walk and the CTE alike', async (name) => {
    const world = smallWorld(name)
    const url = await aMigratedDatabase()
    const head = await copyIntoTuples(url, world.tuples)
    const arms = {
      index: aCheckerWith(url, { groups: new GroupIndex(groupLike, world.tuples, head, nothingPlanted) }).checker,
      walk: aCheckerWith(url, { groupMode: 'walk' }).checker,
      cte: aCheckerWith(url, { groupMode: 'cte' }).checker,
    }

    for (const subject of ['allowed', 'denied'] as const) {
      const { resource, permission, subject: who } = world.asked[subject]
      const asked = question(`${resource}#${permission}@${who}`)
      for (const [arm, checker] of Object.entries(arms)) {
        expect((await checker.check(asked, head)).allowed, `${name}, the ${subject} subject, through the ${arm}`).toBe(subject === 'allowed')
      }
    }
  })
})
