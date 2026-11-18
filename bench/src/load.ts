import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Queryable } from '@keymaker/service/store/database'
import { recordRevision, takeRevision } from '@keymaker/service/store/tuple-store'
import { formatTuple, type Revision, type Tuple } from '@keymaker/service/store/tuples'
import pg from 'pg'
import { from as copyFrom } from 'pg-copy-streams'

const updatesPerWrite = 1000
const linesPerChunk = 1000

export async function loadThroughWrite(baseUrl: string, serviceToken: string, tuples: readonly Tuple[]): Promise<string> {
  let writtenAt = ''
  for (let start = 0; start < tuples.length; start += updatesPerWrite) {
    const updates = tuples.slice(start, start + updatesPerWrite).map((tuple) => ({ op: 'touch', tuple: formatTuple(tuple) }))
    const response = await fetch(`${baseUrl}/v1/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${serviceToken}` },
      body: JSON.stringify({ updates }),
    })
    const batch = `the write of tuples ${String(start)} to ${String(start + updates.length - 1)}`
    if (!response.ok) throw new Error(`${batch} answered ${String(response.status)}: ${await response.text()}`)
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null || !('writtenAt' in body) || typeof body.writtenAt !== 'string') {
      throw new Error(`${batch} answered without a zookie: ${JSON.stringify(body)}`)
    }
    writtenAt = body.writtenAt
  }
  return writtenAt
}

const copyEscapes: Partial<Record<string, string>> = { '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' }

function copyField(field: string): string {
  return field.replace(/[\\\t\n\r]/g, (character) => copyEscapes[character] ?? character)
}

function* copyLines(tuples: Iterable<Tuple>, revision: Revision): Generator<string> {
  let chunk: string[] = []
  for (const { objectType, objectId, relation, subjectType, subjectId, subjectRelation } of tuples) {
    chunk.push([objectType, objectId, relation, subjectType, subjectId, subjectRelation].map(copyField).concat(String(revision)).join('\t'))
    if (chunk.length === linesPerChunk) {
      yield `${chunk.join('\n')}\n`
      chunk = []
    }
  }
  if (chunk.length > 0) yield `${chunk.join('\n')}\n`
}

export async function copyIntoTuples(databaseUrl: string, tuples: Iterable<Tuple>): Promise<Revision> {
  const client = new pg.Client({ connectionString: databaseUrl })
  client.on('error', () => undefined)
  await client.connect()
  const transaction: Queryable = {
    query: async <Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await client.query<Row>(sql, params)).rows,
  }
  try {
    await client.query('BEGIN')
    const revision = await takeRevision(transaction)
    const copy = client.query(copyFrom('COPY tuples (object_type, object_id, relation, subject_type, subject_id, subject_relation, created_rev) FROM STDIN'))
    await pipeline(Readable.from(copyLines(tuples, revision)), copy)
    await recordRevision(transaction, revision)
    await client.query('COMMIT')
    return revision
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await client.end()
  }
}
