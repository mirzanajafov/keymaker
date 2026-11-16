import { Logger } from '@nestjs/common'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { createApp } from '../src/bootstrap.ts'

describe('health', () => {
  beforeAll(() => {
    Logger.overrideLogger(false)
  })

  it('answers ok', async () => {
    const app = await createApp()
    onTestFinished(() => app.close())
    await app.init()

    const response = await app.inject({ method: 'GET', url: '/health' })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: 'ok' })
  })
})
