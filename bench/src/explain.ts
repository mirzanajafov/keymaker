import { containingSql, holdingSql, subjectsSql } from '@keymaker/service/store/check-reads'
import pg from 'pg'
import { fieldsOf } from './json.ts'

export interface PlanSummary {
  planningMs: number
  executionMs: number
  rows: number
  sharedHit: number
  sharedRead: number
  nodes: string[]
}

export interface Explained {
  statement: string
  firstTouch: PlanSummary
  repeat: PlanSummary
  plan: unknown
}

interface WalkStatement {
  statement: string
  sql: string
  params: unknown[]
}

const sample = 100
const numberIn = (fields: Record<string, unknown>, name: string) => (typeof fields[name] === 'number' ? fields[name] : 0)

export function summarizePlan(explained: unknown): PlanSummary {
  const top = fieldsOf(Array.isArray(explained) ? explained[0] : undefined)
  const { 'Planning Time': planningMs, 'Execution Time': executionMs } = top
  if (typeof planningMs !== 'number' || typeof executionMs !== 'number')
    throw new Error(`EXPLAIN returned no timings: ${JSON.stringify(explained).slice(0, 200)}`)
  const root = fieldsOf(top.Plan)
  const nodes: string[] = []
  const visit = (node: unknown) => {
    const fields = fieldsOf(node)
    const type = typeof fields['Node Type'] === 'string' ? fields['Node Type'] : 'unknown'
    nodes.push(typeof fields['Index Name'] === 'string' ? `${type} on ${fields['Index Name']}` : type)
    if (Array.isArray(fields.Plans)) for (const child of fields.Plans) visit(child)
  }
  visit(root)
  return {
    planningMs,
    executionMs,
    rows: numberIn(root, 'Actual Rows'),
    sharedHit: numberIn(root, 'Shared Hit Blocks'),
    sharedRead: numberIn(root, 'Shared Read Blocks'),
    nodes,
  }
}

async function column(client: pg.Client, sql: string, params: unknown[] = []): Promise<string[]> {
  return (await client.query<Record<string, string>>(sql, params)).rows.map((row) => Object.values(row)[0] ?? '')
}

async function walkStatements(client: pg.Client): Promise<WalkStatement[]> {
  const [snapshot = ''] = await column(client, 'SELECT rev FROM revision_head')
  const taken = (where: string) => column(client, `SELECT object_id FROM tuples WHERE ${where} GROUP BY object_id ORDER BY object_id LIMIT $1`, [sample])
  const viewed = await taken("object_type = 'document' AND relation = 'viewer' AND subject_type = 'user'")
  const [viewer = ''] = await column(
    client,
    "SELECT subject_id FROM tuples WHERE object_type = 'document' AND object_id = $1 AND relation = 'viewer' AND subject_type = 'user'",
    [viewed[0]],
  )
  const sharedWithGroups = await taken("object_type = 'document' AND relation = 'viewer' AND subject_relation = 'member'")
  const banned = await taken("object_type = 'document' AND relation = 'banned' AND subject_relation = ''")
  const widest = await column(
    client,
    "SELECT object_id FROM tuples WHERE object_type = 'group' AND relation = 'member' AND subject_relation = 'member' GROUP BY object_id ORDER BY count(*) DESC, object_id LIMIT $1",
    [sample],
  )
  const [member = ''] = await column(
    client,
    "SELECT subject_id FROM tuples WHERE object_type = 'group' AND object_id = ANY($1) AND relation = 'member' AND subject_type = 'user' ORDER BY subject_id LIMIT 1",
    [widest],
  )
  const nested = await taken("object_type = 'folder' AND relation = 'parent'")
  return [
    { statement: "holding: one viewer among 100 documents' viewers", sql: holdingSql, params: ['document', viewed, 'viewer', snapshot, 'user', viewer, ''] },
    {
      statement: 'subjects: the groups 100 documents are shared with',
      sql: subjectsSql('usersets'),
      params: ['document', sharedWithGroups, 'viewer', snapshot],
    },
    { statement: 'subjects: the users 100 documents ban', sql: subjectsSql('objects'), params: ['document', banned, 'banned', snapshot] },
    { statement: 'subjects: the subgroups of the 100 widest groups', sql: subjectsSql('usersets'), params: ['group', widest, 'member', snapshot] },
    {
      statement: 'holding: one member among the members of the 100 widest groups',
      sql: holdingSql,
      params: ['group', widest, 'member', snapshot, 'user', member, ''],
    },
    { statement: 'subjects: the parents of 100 folders below the top layer', sql: subjectsSql('objects'), params: ['folder', nested, 'parent', snapshot] },
    {
      statement: 'containing: which of the 100 widest groups hold one of their members, climbing the nesting',
      sql: containingSql,
      params: ['group', 'member', snapshot, 'user', member, '', widest],
    },
  ]
}

export async function explainWalk(databaseUrl: string): Promise<Explained[]> {
  const client = new pg.Client({ connectionString: databaseUrl })
  client.on('error', () => undefined)
  await client.connect()
  try {
    const explained: Explained[] = []
    for (const { statement, sql, params } of await walkStatements(client)) {
      const explain = async () => {
        const [row] = (await client.query<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params)).rows
        return row?.['QUERY PLAN']
      }
      const firstPlan = await explain()
      const repeatPlan = await explain()
      explained.push({ statement, firstTouch: summarizePlan(firstPlan), repeat: summarizePlan(repeatPlan), plan: repeatPlan })
    }
    return explained
  } finally {
    await client.end()
  }
}
