import { type CacheCapacities, defaultCacheCapacities } from './check/cache-capacities.ts'
import { documentsSchemaFile } from './schema/documents.ts'

export const groupModes = ['index', 'walk', 'cte'] as const

export type GroupMode = (typeof groupModes)[number]

export const defaultQuantumMs = 1000

export interface Config {
  port: number
  databaseUrl: string
  databasePoolSize: number
  serviceToken: string
  schemaFile: string
  quantumMs: number
  indexFullReadTimeoutMs: number
  gcWindowMs: number
  gcSweepMs: number
  checkCaches: boolean
  checkDedup: boolean
  cacheCapacities: CacheCapacities
  groupMode: GroupMode
}

const shortestServiceToken = 32
const shortestGcWindowInQuanta = 2
const largestCacheCapacity = 10_000_000
const cacheSettings = ['CHECK_DEDUP', 'ANSWER_CACHE_ENTRIES', 'SHARED_READ_CACHE_SUBJECTS']

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const serviceToken = readRequired(env, 'SERVICE_TOKEN')
  if (serviceToken.length < shortestServiceToken) throw new Error(`SERVICE_TOKEN must be at least ${String(shortestServiceToken)} characters`)
  const quantumMs = readInteger(env, 'QUANTUM_MS', defaultQuantumMs, 1, 3_600_000)
  const checkCaches = readSwitch(env, 'CHECK_CACHES')
  const cacheSettingWithoutCaches = checkCaches ? undefined : cacheSettings.find((name) => readOptional(env, name) !== undefined)
  if (cacheSettingWithoutCaches !== undefined) throw new Error(`${cacheSettingWithoutCaches} only applies with the check caches on, and CHECK_CACHES is off`)
  return {
    port: readInteger(env, 'PORT', 3160, 1, 65_535),
    databaseUrl: readRequired(env, 'DATABASE_URL'),
    databasePoolSize: readInteger(env, 'DATABASE_POOL_SIZE', 10, 1, 1000),
    serviceToken,
    schemaFile: readOptional(env, 'SCHEMA_FILE') ?? documentsSchemaFile,
    quantumMs,
    indexFullReadTimeoutMs: readInteger(env, 'INDEX_FULL_READ_TIMEOUT_MS', 60_000, 1000, 3_600_000),
    gcWindowMs: readInteger(env, 'GC_WINDOW_MS', 3_600_000, shortestGcWindowInQuanta * quantumMs, 604_800_000),
    gcSweepMs: readInteger(env, 'GC_SWEEP_MS', 60_000, 50, 3_600_000),
    checkCaches,
    checkDedup: checkCaches && readSwitch(env, 'CHECK_DEDUP'),
    cacheCapacities: {
      answers: readInteger(env, 'ANSWER_CACHE_ENTRIES', defaultCacheCapacities.answers, 1, largestCacheCapacity),
      sharedReads: readInteger(env, 'SHARED_READ_CACHE_SUBJECTS', defaultCacheCapacities.sharedReads, 1, largestCacheCapacity),
    },
    groupMode: readGroupMode(env),
  }
}

function readInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = readOptional(env, name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value < min || value > max) throw new Error(`${name} must be an integer between ${String(min)} and ${String(max)}, got "${raw}"`)
  return value
}

function readSwitch(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = readOptional(env, name)
  if (raw === undefined || raw === 'on') return true
  if (raw === 'off') return false
  throw new Error(`${name} must be "on" or "off", got "${raw}"`)
}

function readGroupMode(env: NodeJS.ProcessEnv): GroupMode {
  if (readOptional(env, 'GROUP_INDEX') !== undefined) throw new Error(`GROUP_INDEX is gone: set GROUP_MODE to ${groupModes.join(', ')} instead`)
  const raw = readOptional(env, 'GROUP_MODE')
  if (raw === undefined) return 'index'
  const mode = groupModes.find((candidate) => candidate === raw)
  if (mode === undefined) throw new Error(`GROUP_MODE must be one of ${groupModes.join(', ')}, got "${raw}"`)
  return mode
}

function readRequired(env: NodeJS.ProcessEnv, name: string): string {
  const value = readOptional(env, name)
  if (value === undefined) throw new Error(`${name} is required`)
  return value
}

function readOptional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]
  return value === '' ? undefined : value
}
