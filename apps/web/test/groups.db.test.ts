import { describe, expect, it } from 'vitest'
import type { Group } from '../src/server/groups.ts'
import { shown } from '../src/server/names.ts'
import type { Sandbox } from '../src/server/sandboxes.ts'
import { acting, aDemo, aSandbox, type Demo, idleFor, sweepOverTwoMinutes, tuplesOf } from './support/demo.ts'

const listed = (groups: Group[]): string[] => groups.map(({ name, members }) => `${name}: ${members.map(shown).sort().join(', ')}`)

async function afterItsWrites(demo: Demo, token: string): Promise<Sandbox> {
  const sandbox = await demo.sandboxes.ofSession(token)
  if (sandbox === undefined) throw new Error('the session should still reach its sandbox')
  return sandbox
}

describe("the demo's groups", () => {
  it("lists the sandbox's groups with their members, people and groups alike", async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    expect(listed(await demo.groups.of(sandbox))).toEqual(['contractors: user:dana', 'eng: group:eng-backend, user:charlie', 'eng-backend: user:bob'])
  })

  it('creates a group once, then adds and removes people and groups, and lists each change as soon as it is written', async () => {
    const demo = await aDemo()
    const { token, sandbox } = await aSandbox(demo)

    expect(await demo.groups.create(sandbox, 'designers')).toBe('changed')
    expect(await demo.groups.create(sandbox, 'designers')).toBe('exists')
    expect(await demo.groups.change(sandbox, 'designers', 'touch', { type: 'user', person: 'alice' })).toBe('changed')
    expect(await demo.groups.change(sandbox, 'designers', 'touch', { type: 'group', group: 'contractors' })).toBe('changed')
    expect(await demo.groups.change(sandbox, 'eng', 'touch', { type: 'group', group: 'designers' })).toBe('changed')
    expect(await demo.groups.change(sandbox, 'designers', 'delete', { type: 'user', person: 'alice' })).toBe('changed')

    expect(listed(await demo.groups.of(await afterItsWrites(demo, token)))).toEqual([
      'contractors: user:dana',
      'designers: group:contractors',
      'eng: group:designers, group:eng-backend, user:charlie',
      'eng-backend: user:bob',
    ])
  })

  it('refuses a group the sandbox does not have, and a member that is neither one of the four people nor one of its groups', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const { sandbox: theirs } = await aSandbox(demo)
    await demo.groups.create(theirs, 'designers')

    expect(await demo.groups.change(sandbox, 'designers', 'touch', { type: 'user', person: 'bob' })).toBe('unknown')
    expect(await demo.groups.change(sandbox, 'eng', 'touch', { type: 'group', group: 'designers' })).toBe('invalid')
    expect(listed(await demo.groups.of(sandbox))).toEqual(['contractors: user:dana', 'eng: group:eng-backend, user:charlie', 'eng-backend: user:bob'])
  })

  it('takes a cycle of groups, which every check cuts without letting anyone in who is not a member', async () => {
    const demo = await aDemo()
    const { token, sandbox } = await aSandbox(demo)

    expect(await demo.groups.change(sandbox, 'eng-backend', 'touch', { type: 'group', group: 'eng' })).toBe('changed')
    const cycled = await afterItsWrites(demo, token)
    const isMember = async (person: string) => {
      const question = { resource: `group:${sandbox.id}/eng-backend`, permission: 'member', subject: `user:${sandbox.id}/${person}` }
      return (await demo.keymaker.check(question, { mode: 'at_least_as_fresh', zookie: cycled.writtenAt })).allowed
    }

    expect([await isMember('bob'), await isMember('charlie'), await isMember('dana')]).toEqual([true, true, false])
    expect((await demo.documents.open(acting(cycled, 'bob'), 'roadmap'))?.view.allowed).toBe(true)
  })

  it('leaves no tuple behind on a group a visitor made, once its sandbox is reset or expires', async () => {
    const demo = await aDemo()
    const { token, sandbox: reset } = await aSandbox(demo)
    const { sandbox: expired } = await aSandbox(demo)
    const designersOf = (sandbox: string) => ({ objectType: 'group', objectId: `${sandbox}/designers` })
    for (const sandbox of [reset, expired]) {
      await demo.groups.create(sandbox, 'designers')
      await demo.groups.change(sandbox, 'designers', 'touch', { type: 'user', person: 'dana' })
      await demo.groups.change(sandbox, 'eng', 'touch', { type: 'group', group: 'designers' })
      expect(await demo.keymaker.tuplesOn(designersOf(sandbox.id))).toHaveLength(1)
    }

    await demo.sandboxes.reset(token)
    await idleFor(demo.url, expired.id, '2 hours 1 second')

    expect(await sweepOverTwoMinutes(demo.sandboxes, demo.url)).toEqual([])
    for (const gone of [reset.id, expired.id]) {
      expect(await demo.keymaker.tuplesOn(designersOf(gone))).toEqual([])
      expect(await tuplesOf(demo.keymaker, gone)).toEqual([])
    }
  })
})
