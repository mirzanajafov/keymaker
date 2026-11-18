import { createHash, timingSafeEqual } from 'node:crypto'
import Fastify from 'fastify'

const token = process.env.SERVICE_TOKEN
if (token === undefined || token === '') throw new Error('SERVICE_TOKEN is required')
const digest = (presented: string) => createHash('sha256').update(presented).digest()
const expected = digest(token)
const app = Fastify()

function authorized(authorization = ''): boolean {
  const presented = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : ''
  return timingSafeEqual(digest(presented), expected)
}

app.get('/empty', async (request, reply) => {
  await reply.code(authorized(request.headers.authorization) ? 204 : 401).send()
})

app.get('/cpu', async (request, reply) => {
  const { user, system } = process.cpuUsage()
  await (authorized(request.headers.authorization) ? reply.send({ cpuMicros: user + system }) : reply.code(401).send())
})

await app.listen({ port: Number(process.env.PORT ?? '3170'), host: '0.0.0.0' })
