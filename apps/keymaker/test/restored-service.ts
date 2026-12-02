import { decodeZookie, encodeZookie } from '@keymaker/zookie'

const token = process.env.SERVICE_TOKEN ?? ''

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

async function call(path: string, payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:3160/v1/${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body: unknown = await response.json()
  if (!isRecord(body)) throw new Error(`${path} answered ${JSON.stringify(body)}`)
  return { status: response.status, body }
}

function charlie(consistency: unknown) {
  return call('check', { resource: 'document:k7f2q9/roadmap', permission: 'view', subject: 'user:k7f2q9/charlie', consistency })
}

function named(zookie: unknown): string {
  const { epoch, revision } = decodeZookie(String(zookie))
  return `${String(epoch)}:${String(revision)}`
}

const asked = process.argv.slice(2)
const current = await charlie({ mode: 'fully_consistent' })
const verdicts = [`charlie ${String(current.body.allowed)} at ${named(current.body.checkedAt)}`]
if (asked.includes('--write')) {
  const written = await call('write', { updates: [{ op: 'touch', tuple: 'document:k7f2q9/roadmap#viewer@user:k7f2q9/dana' }] })
  verdicts.push(`wrote ${named(written.body.writtenAt)}`)
}
for (const zookie of asked.filter((argument) => argument !== '--write')) {
  const [epoch = '', revision = ''] = zookie.split(':')
  const answer = await charlie({ mode: 'at_least_as_fresh', zookie: encodeZookie({ epoch: Number(epoch), revision: BigInt(revision) }) })
  verdicts.push(answer.status === 200 ? `${zookie} ${String(answer.status)}` : `${zookie} ${String(answer.status)} ${String(answer.body.code)}`)
}
console.log(verdicts.join(', '))
