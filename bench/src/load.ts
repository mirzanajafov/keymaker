import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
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
    const body: unknown = await response.json()
    if (!response.ok || typeof body !== 'object' || body === null || !('writtenAt' in body) || typeof body.writtenAt !== 'string') {
      throw new Error(`a write of ${String(updates.length)} tuples failed with ${String(response.status)}: ${JSON.stringify(body)}`)
    }
    writtenAt = body.writtenAt
  }
  return writtenAt
}

function* copyLines(tuples: Iterable<Tuple>, revision: Revision): Generator<string> {
  let chunk: string[] = []
  for (const { objectType, objectId, relation, subjectType, subjectId, subjectRelation } of tuples) {
    chunk.push([objectType, objectId, relation, subjectType, subjectId, subjectRelation, String(revision)].join('\t'))
    if (chunk.length === linesPerChunk) {
      yield `${chunk.join('\n')}\n`
      chunk = []
    }
  }
  if (chunk.length > 0) yield `${chunk.join('\n')}\n`
}

export async function copyIntoTuples(databaseUrl: string, tuples: Iterable<Tuple>): Promise<Revision> {
  const client = new pg.Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    await client.query('BEGIN')
    const [head] = (await client.query<{ rev: string }>('UPDATE revision_head SET rev = rev + 1 RETURNING rev')).rows
    if (!head) throw new Error('taking a revision for the copy returned no row')
    const revision = BigInt(head.rev)
    await client.query('INSERT INTO revisions (rev, written_at) VALUES ($1, clock_timestamp())', [revision])
    const copy = client.query(copyFrom('COPY tuples (object_type, object_id, relation, subject_type, subject_id, subject_relation, created_rev) FROM STDIN'))
    await pipeline(Readable.from(copyLines(tuples, revision)), copy)
    await client.query('COMMIT')
    return revision
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    await client.end()
  }
}
