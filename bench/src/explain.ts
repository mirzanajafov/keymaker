import { holdingSql, subjectsSql } from '@keymaker/service/store/check-reads'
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
  cold: PlanSummary
  warm: PlanSummary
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

async function walkStatements(client: pg.Client): Promise<WalkStatement[]> {
  const ids = (prefix: string) => Array.from({ length: sample }, (_, n) => `${prefix}_${String(n)}`)
  const [head] = (await client.query<{ rev: string }>('SELECT rev FROM revision_head')).rows
  if (head === undefined) throw new Error('the world has no head revision')
  const widest = (
    await client.query<{ object_id: string }>(
      "SELECT object_id FROM tuples WHERE object_type = 'group' AND relation = 'member' AND subject_relation = 'member' GROUP BY object_id ORDER BY count(*) DESC, object_id LIMIT $1",
      [sample],
    )
  ).rows.map(({ object_id }) => object_id)
  const snapshot = head.rev
  return [
    { statement: "holding: one user among 100 documents' viewers", sql: holdingSql, params: ['document', ids('d'), 'viewer', snapshot, 'user', 'u_0', ''] },
    { statement: "subjects: the groups among 100 documents' viewers", sql: subjectsSql('usersets'), params: ['document', ids('d'), 'viewer', snapshot] },
    { statement: "subjects: who 100 documents' bans name", sql: subjectsSql('objects'), params: ['document', ids('d'), 'banned', snapshot] },
    { statement: 'subjects: the subgroups of the 100 widest groups', sql: subjectsSql('usersets'), params: ['group', widest, 'member', snapshot] },
    {
      statement: 'holding: one user among the members of the 100 widest groups',
      sql: holdingSql,
      params: ['group', widest, 'member', snapshot, 'user', 'u_0', ''],
    },
    { statement: 'subjects: the parents of 100 folders', sql: subjectsSql('objects'), params: ['folder', ids('f'), 'parent', snapshot] },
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
      const coldPlan = await explain()
      const warmPlan = await explain()
      explained.push({ statement, cold: summarizePlan(coldPlan), warm: summarizePlan(warmPlan), plan: warmPlan })
    }
    return explained
  } finally {
    await client.end()
  }
}
