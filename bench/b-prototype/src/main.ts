import { createHash, timingSafeEqual } from 'node:crypto'
import Fastify from 'fastify'
import { BStore, type UpdateB } from './store.ts'
import { InvalidInput, parseNameB, parseObjectB, parseTupleB } from './tuples.ts'

function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

function poolSize(): number {
  const raw = process.env.DATABASE_POOL_SIZE
  if (raw === undefined || raw === '') return 10
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value < 1 || value > 1000) throw new Error(`DATABASE_POOL_SIZE must be an integer between 1 and 1000, got "${raw}"`)
  return value
}

const digest = (presented: string) => createHash('sha256').update(presented).digest()
const expected = digest(required('SERVICE_TOKEN'))
const store = new BStore(required('DATABASE_URL'), poolSize())
await store.migrate()
const app = Fastify()

function authorized(authorization = ''): boolean {
  const presented = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : ''
  return timingSafeEqual(digest(presented), expected)
}

function parseUpdates(body: unknown): UpdateB[] {
  const updates: unknown = typeof body === 'object' && body !== null && 'updates' in body ? body.updates : undefined
  if (!Array.isArray(updates) || updates.length === 0) throw new InvalidInput('updates must be a non-empty list')
  return updates.map((update: unknown): UpdateB => {
    if (typeof update !== 'object' || update === null || !('op' in update) || !('tuple' in update)) throw new InvalidInput('an update needs op and tuple')
    const { op, tuple } = update
    if ((op !== 'touch' && op !== 'delete') || typeof tuple !== 'string') throw new InvalidInput('an update is a touch or a delete of a tuple string')
    return { op, tuple: parseTupleB(tuple) }
  })
}

app.setErrorHandler(async (error, _request, reply) => {
  if (error instanceof InvalidInput) return reply.code(400).send({ error: error.message })
  throw error
})

app.addHook('onRequest', async (request, reply) => {
  if (request.url !== '/health' && !authorized(request.headers.authorization)) await reply.code(401).send()
})

app.get('/health', () => ({ status: 'ok' }))

app.post('/v1/write', async (request) => ({ writtenAt: await store.write(parseUpdates(request.body)) }))

app.get<{ Querystring: Record<string, unknown> }>('/v1/read', async (request) => {
  const { object, relation, snapshot } = request.query
  if (typeof object !== 'string' || typeof relation !== 'string' || typeof snapshot !== 'string') {
    throw new InvalidInput('object, relation and snapshot are each required once')
  }
  const { type, id } = parseObjectB(object)
  return { subjects: await store.read(type, id, parseNameB(relation, 'relation'), snapshot) }
})

app.get('/internal/stats', () => {
  const { user, system } = process.cpuUsage()
  return { cpuMicros: user + system }
})

await app.listen({ port: Number(process.env.PORT ?? '3172'), host: '0.0.0.0' })
