import { describe, expect, it } from 'vitest'
import type { ExpandNode } from '../src/server/keymaker.ts'
import { accessOf } from '../src/server/reasons.ts'

function holders(object: string, relation: string, subjects: string[], usersets: ExpandNode[] = []): ExpandNode {
  return { kind: 'relation', object, relation, subjects, usersets, truncated: false }
}

const engBackend = holders('group:k7f2q9/eng-backend', 'member', ['user:k7f2q9/bob'])
const eng = holders('group:k7f2q9/eng', 'member', ['user:k7f2q9/charlie'], [engBackend, { kind: 'cycle', object: 'group:k7f2q9/eng', relation: 'member' }])
const contractors = holders('group:k7f2q9/contractors', 'member', ['user:k7f2q9/dana'])
const plansOwner = holders('folder:k7f2q9/plans', 'owner', ['user:k7f2q9/alice'])
const plansViewers = holders('folder:k7f2q9/plans', 'viewer', [], [eng, contractors])
const plansRewrite: ExpandNode = { kind: 'union', children: [plansOwner, plansViewers] }
const plansView: ExpandNode = { kind: 'permission', object: 'folder:k7f2q9/plans', permission: 'view', rewrite: plansRewrite }
const inPlans: ExpandNode = { kind: 'arrow', tupleset: 'folder', target: 'view', through: [plansView], truncated: false }
const budgetView: ExpandNode = {
  kind: 'permission',
  object: 'document:k7f2q9/budget',
  permission: 'view',
  rewrite: {
    kind: 'exclusion',
    base: {
      kind: 'union',
      children: [holders('document:k7f2q9/budget', 'editor', ['user:k7f2q9/charlie']), inPlans],
    },
    subtracted: holders('document:k7f2q9/budget', 'banned', [], [contractors]),
  },
}

describe('who has access to a document and why', () => {
  it('names each person with every path that grants or bans them, in words and without the sandbox', () => {
    expect(accessOf(budgetView, 'k7f2q9').people).toEqual([
      { person: 'alice', granted: ['the owner of plans'], banned: [] },
      { person: 'bob', granted: ['through eng-backend, a member of eng, a viewer of plans'], banned: [] },
      { person: 'charlie', granted: ['an editor of budget', 'through eng, a viewer of plans'], banned: [] },
      { person: 'dana', granted: ['through contractors, a viewer of plans'], banned: ['through contractors, banned from budget'] },
    ])
  })

  it('says where the walk cut a cycle or Expand stopped at its cap', () => {
    const capped: ExpandNode = { kind: 'union', children: [budgetView, { kind: 'truncated', object: 'group:k7f2q9/eng-backend', relation: 'member' }] }

    expect(accessOf(capped, 'k7f2q9').notes).toEqual([
      "eng's member leads back to itself, so the walk cut it there",
      "the tree stops at eng-backend's member, at Expand's cap",
    ])
  })

  it('refuses to explain an intersection rather than read one branch as enough', () => {
    const both: ExpandNode = { kind: 'intersection', children: [plansView, holders('document:k7f2q9/budget', 'editor', ['user:k7f2q9/charlie'])] }

    expect(() => accessOf(both, 'k7f2q9')).toThrow("the demo's schema has none")
  })
})
