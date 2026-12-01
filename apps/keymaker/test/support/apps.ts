import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { onTestFinished } from 'vitest'
import { createApp } from '../../src/bootstrap.ts'
import { defaultCacheCapacities } from '../../src/check/cache-capacities.ts'
import type { Config } from '../../src/config.ts'
import { documentsSchemaFile } from '../../src/schema/documents.ts'

export const serviceToken = 'test-only-service-token-not-a-secret'

export function aConfig(url: string, overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    databaseUrl: url,
    databasePoolSize: 10,
    serviceToken,
    schemaFile: documentsSchemaFile,
    quantumMs: 3_600_000,
    indexFullReadTimeoutMs: 10_000,
    gcWindowMs: 7_200_000,
    gcSweepMs: 60_000,
    checkCaches: true,
    checkDedup: true,
    cacheCapacities: defaultCacheCapacities,
    groupMode: 'index',
    ...overrides,
  }
}

export async function anApp(url: string, overrides: Partial<Config> = {}): Promise<NestFastifyApplication> {
  const app = await createApp(aConfig(url, overrides))
  onTestFinished(() => app.close())
  await app.init()
  await app.getHttpAdapter().getInstance().ready()
  return app
}

export interface Reply {
  status: number
  body: Record<string, unknown>
}

const authorized = (token: string | null) => (token === null ? {} : { authorization: `Bearer ${token}` })

export async function call(app: NestFastifyApplication, path: string, payload: unknown, token: string | null = serviceToken): Promise<Reply> {
  const response = await app.inject({
    method: 'POST',
    url: path,
    payload: JSON.stringify(payload),
    headers: { 'content-type': 'application/json', ...authorized(token) },
  })
  return { status: response.statusCode, body: response.json<Record<string, unknown>>() }
}

export async function getFrom(app: NestFastifyApplication, path: string, token: string | null = serviceToken): Promise<Reply> {
  const response = await app.inject({ method: 'GET', url: path, headers: authorized(token) })
  return { status: response.statusCode, body: response.json<Record<string, unknown>>() }
}
