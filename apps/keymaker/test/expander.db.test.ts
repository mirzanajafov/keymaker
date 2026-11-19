import { describe, expect, it, onTestFinished } from 'vitest'
import { checkDeadlineMs } from '../src/check/checker.ts'
import { Expander, type ExpandNode, maxExpandNodes } from '../src/lookup/expander.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { compileSchema } from '../src/schema/compile.ts'
import { CheckReads } from '../src/store/check-reads.ts'
import { Database } from '../src/store/database.ts'
import { documentsSchema } from './support/checks.ts'
import { aMigratedDatabase, aStore, create, remove } from './support/stores.ts'

const schema = compileSchema(documentsSchema)

async function aWorld(tuples: readonly string[]) {
  const url = await aMigratedDatabase()
  const store = aStore(url)
  const head = await store.write(tuples.map(create))
  const database = new Database(url, checkDeadlineMs)
  onTestFinished(() => database.close())
  const reads = new CheckReads(database)
  return { store, head, reads, expander: new Expander(schema, reads, nothingPlanted) }
}

function relation(object: string, name: string, subjects: string[] = [], usersets: ExpandNode[] = []): ExpandNode {
  return { kind: 'relation', object, relation: name, subjects, usersets }
}

function noFolder(target: string): ExpandNode {
  return { kind: 'arrow', tupleset: 'folder', target, through: [] }
}

function documentEdit(object: string, { owners = [], editors = [], banned }: { owners?: string[]; editors?: ExpandNode[]; banned: ExpandNode }): ExpandNode {
  return {
    kind: 'permission',
    object,
    permission: 'edit',
    rewrite: {
      kind: 'exclusion',
      base: { kind: 'union', children: [relation(object, 'owner', owners), relation(object, 'editor', [], editors), noFolder('edit')] },
      subtracted: banned,
    },
  }
}

describe('expanding a permission', () => {
  it('gives the rewrite as a tree, each relation with its subjects and every userset expanded below it', async () => {
    const { expander, head } = await aWorld([
      'group:eng#member@user:alice',
      'group:eng#member@group:eng-backend#member',
      'group:eng-backend#member@user:bob',
      'document:roadmap#viewer@group:eng#member',
      'document:roadmap#owner@user:charlie',
      'document:roadmap#banned@user:dana',
    ])
    const banned = relation('document:roadmap', 'banned', ['user:dana'])
    const eng = relation('group:eng', 'member', ['user:alice'], [relation('group:eng-backend', 'member', ['user:bob'])])

    expect(await expander.expand('document', 'roadmap', 'view', head)).toEqual({
      truncated: false,
      tree: {
        kind: 'permission',
        object: 'document:roadmap',
        permission: 'view',
        rewrite: {
          kind: 'exclusion',
          base: {
            kind: 'union',
            children: [
              documentEdit('document:roadmap', { owners: ['user:charlie'], banned }),
              relation('document:roadmap', 'viewer', [], [eng]),
              noFolder('view'),
            ],
          },
          subtracted: banned,
        },
      },
    })
  })

  it('cuts a node already on its path, expands a node in full on every other path that reaches it, and reads each relation once', async () => {
    const { expander, reads, head } = await aWorld([
      'document:plan#editor@group:a#member',
      'document:plan#banned@group:b#member',
      'group:a#member@user:alice',
      'group:a#member@group:b#member',
      'group:b#member@user:bob',
      'group:b#member@group:a#member',
    ])
    const a = relation(
      'group:a',
      'member',
      ['user:alice'],
      [relation('group:b', 'member', ['user:bob'], [{ kind: 'cycle', object: 'group:a', relation: 'member' }])],
    )
    const b = relation(
      'group:b',
      'member',
      ['user:bob'],
      [relation('group:a', 'member', ['user:alice'], [{ kind: 'cycle', object: 'group:b', relation: 'member' }])],
    )

    expect((await expander.expand('document', 'plan', 'edit', head)).tree).toEqual(
      documentEdit('document:plan', { editors: [a], banned: relation('document:plan', 'banned', [], [b]) }),
    )
    expect(reads.queries).toBe(6)
  })

  it(`stops expanding after ${String(maxExpandNodes)} nodes, and says so`, async () => {
    const subgroups = Array.from({ length: maxExpandNodes + 1 }, (_, n) => `s${String(n).padStart(4, '0')}`)
    const { expander, reads, head } = await aWorld(subgroups.map((subgroup) => `group:all#member@group:${subgroup}#member`))

    const { tree, truncated } = await expander.expand('group', 'all', 'member', head)

    expect(truncated).toBe(true)
    expect(tree).toMatchObject({ kind: 'relation', truncated: true })
    expect(tree.kind === 'relation' && [tree.usersets.length, tree.usersets.at(-1)]).toEqual([maxExpandNodes - 1, relation('group:s0998', 'member')])
    expect(reads.queries).toBe(2)
  })

  it('reads a level of usersets in one query, and stops where the cap does when that read had to stop early', async () => {
    const members = (group: string) => Array.from({ length: 600 }, (_, n) => `group:${group}#member@user:${group}_${String(n).padStart(3, '0')}`)
    const { expander, reads, head } = await aWorld(['s0', 's1', 's2'].flatMap((group) => [`group:all#member@group:${group}#member`, ...members(group)]))

    const { tree, truncated } = await expander.expand('group', 'all', 'member', head)
    const shown = (node: ExpandNode) => node.kind === 'relation' && [node.object, node.subjects.length, node.subjects.at(-1), node.truncated]

    expect(truncated).toBe(true)
    expect(tree.kind === 'relation' && tree.usersets.map(shown)).toEqual([
      ['group:s0', 600, 'user:s0_599', undefined],
      ['group:s1', maxExpandNodes - 3 - 600, 'user:s1_396', true],
    ])
    expect(reads.queries).toBe(2)
  })

  it('counts subjects toward the cap too, and reads no more of them than it can show', async () => {
    const members = Array.from({ length: 1500 }, (_, n) => `group:all#member@user:u${String(n).padStart(4, '0')}`)
    const { expander, head } = await aWorld(members)

    const { tree, truncated } = await expander.expand('group', 'all', 'member', head)

    expect(truncated).toBe(true)
    expect(tree.kind === 'relation' && [tree.subjects.length, tree.subjects.at(-1), tree.truncated]).toEqual([maxExpandNodes - 1, 'user:u0998', true])
  })

  it('counts cycle leaves toward the cap, so groups that name all their ancestors still come back bounded', async () => {
    const groups = Array.from({ length: 51 }, (_, n) => `g${String(n).padStart(2, '0')}`)
    const chain = groups.slice(1).map((inner, n) => `group:${groups[n] ?? ''}#member@group:${inner}#member`)
    const backwards = groups.flatMap((group, n) => groups.slice(0, n).map((ancestor) => `group:${group}#member@group:${ancestor}#member`))
    const { expander, head } = await aWorld([...chain, ...backwards])

    const { tree, truncated } = await expander.expand('group', 'g00', 'member', head)
    const size = (node: ExpandNode): number =>
      1 + (node.kind === 'relation' ? node.subjects.length + node.usersets.reduce((sum, child) => sum + size(child), 0) : 0)

    expect(truncated).toBe(true)
    expect(size(tree)).toBeLessThanOrEqual(maxExpandNodes)
  })

  it('expands the snapshot it is given', async () => {
    const { expander, store, head } = await aWorld(['group:eng#member@user:alice'])
    await store.write([remove('group:eng#member@user:alice'), create('group:eng#member@user:bob')])

    expect((await expander.expand('group', 'eng', 'member', head)).tree).toEqual(relation('group:eng', 'member', ['user:alice']))
  })

  it('refuses a permission the type does not have', async () => {
    const { expander, head } = await aWorld(['group:eng#member@user:alice'])

    await expect(expander.expand('group', 'eng', 'view', head)).rejects.toMatchObject({
      code: 'invalid_argument',
      message: "type 'group' has no relation or permission 'view'",
    })
  })
})
