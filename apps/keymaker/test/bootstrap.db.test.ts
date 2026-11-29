import { Logger } from '@nestjs/common'
import { beforeAll, describe, expect, it } from 'vitest'
import { nothingPlanted, PLANTED } from '../src/planted/planted.ts'
import { anApp } from './support/apps.ts'
import { aMigratedDatabase } from './support/stores.ts'

describe('the production app', () => {
  beforeAll(() => {
    Logger.overrideLogger(false)
  })

  it('provides nothing planted, since only the harness composes an app with planted bugs', async () => {
    const app = await anApp(await aMigratedDatabase())

    expect(app.get(PLANTED)).toBe(nothingPlanted)
  })
})
