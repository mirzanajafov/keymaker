import { createHash, timingSafeEqual } from 'node:crypto'
import Fastify from 'fastify'
import pg from 'pg'
import { BStore, parseTupleB, type UpdateB } from './store.ts'

function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

const digest = (presented: string) => createHash('sha256').update(presented).digest()
const expected = digest(required('SERVICE_TOKEN'))
const store = new BStore(new pg.Pool({ connectionString: required('DATABASE_URL') }))
await store.migrate()
const app = Fastify()

function authorized(authorization = ''): boolean {
  const presented = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : ''
  return timingSafeEqual(digest(presented), expected)
}

function parseUpdates(body: unknown): UpdateB[] {
  const updates: unknown = typeof body === 'object' && body !== null && 'updates' in body ? body.updates : undefined
  if (!Array.isArray(updates) || updates.length === 0) throw new Error('updates must be a non-empty list')
  return updates.map((update: unknown): UpdateB => {
    if (typeof update !== 'object' || update === null || !('op' in update) || !('tuple' in update)) throw new Error('an update needs op and tuple')
    const { op, tuple } = update
    if ((op !== 'touch' && op !== 'delete') || typeof tuple !== 'string') throw new Error('an update is a touch or a delete of a tuple string')
    return { op, tuple: parseTupleB(tuple) }
  })
}

app.addHook('onRequest', async (request, reply) => {
  if (request.url !== '/health' && !authorized(request.headers.authorization)) await reply.code(401).send()
})

app.get('/health', () => ({ status: 'ok' }))

app.post('/v1/write', async (request, reply) => {
  let updates: UpdateB[]
  try {
    updates = parseUpdates(request.body)
  } catch (error) {
    return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) })
  }
  return reply.send({ writtenAt: await store.write(updates) })
})

app.get<{ Querystring: { object?: string; relation?: string; snapshot?: string } }>('/v1/read', async (request, reply) => {
  const { object = '', relation = '', snapshot = '' } = request.query
  const [type = '', id = ''] = object.split(':')
  if (type === '' || id === '' || relation === '' || snapshot === '') return reply.code(400).send({ error: 'object, relation and snapshot are required' })
  return reply.send({ subjects: await store.read(type, id, relation, snapshot) })
})

app.get('/internal/stats', () => {
  const { user, system } = process.cpuUsage()
  return { cpuMicros: user + system }
})

await app.listen({ port: Number(process.env.PORT ?? '3172'), host: '0.0.0.0' })
