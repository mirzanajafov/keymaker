import { createHash, timingSafeEqual } from 'node:crypto'
import Fastify from 'fastify'

const token = process.env.SERVICE_TOKEN
if (token === undefined || token === '') throw new Error('SERVICE_TOKEN is required')
const digest = (presented: string) => createHash('sha256').update(presented).digest()
const expected = digest(token)
const app = Fastify()

app.get('/empty', async (request, reply) => {
  const { authorization = '' } = request.headers
  const presented = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : ''
  await reply.code(timingSafeEqual(digest(presented), expected) ? 204 : 401).send()
})

await app.listen({ port: Number(process.env.PORT ?? '3170'), host: '0.0.0.0' })
