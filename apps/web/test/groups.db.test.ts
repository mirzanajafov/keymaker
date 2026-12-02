import { serviceToken } from '@keymaker/service/test-support/apps'
import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'
import { type Group, Groups } from '../src/server/groups.ts'
import { Keymaker, type Read, type TupleUpdate } from '../src/server/keymaker.ts'
import { shown } from '../src/server/names.ts'
import {
  acting,
  aDemo,
  afterItsWrites,
  aSandbox,
  aSandboxOfThirtyGroups,
  type Demo,
  idleFor,
  nesting,
  sweepOverTwoMinutes,
  teams,
  tuplesOf,
} from './support/demo.ts'

class WritingAfterItsFirstRead extends Keymaker {
  private readonly written = Promise.withResolvers<undefined>()
  private first = true

  constructor(
    url: string,
    private readonly between: TupleUpdate,
  ) {
    super(url, serviceToken)
  }

  override async tuplesOn(...asked: Parameters<Keymaker['tuplesOn']>): Promise<Read> {
    if (!this.first) {
      await this.written.promise
      return super.tuplesOn(...asked)
    }
    this.first = false
    const read = await super.tuplesOn(...asked)
    await this.write([this.between])
    this.written.resolve(undefined)
    return read
  }
}

async function holdingGroupCaps(demo: Demo, sandbox: string): Promise<void> {
  const holder = new pg.Client(demo.url)
  await holder.connect()
  onTestFinished(() => holder.end())
  await holder.query("SELECT pg_advisory_lock(hashtext('demo.caps:' || $1))", [sandbox])
}

const listed = (groups: Group[]): string[] => groups.map(({ name, members }) => `${name}: ${members.map(shown).sort().join(', ')}`)

describe("the demo's groups", () => {
  it("lists the sandbox's groups with their members, people and groups alike", async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    expect(listed(await demo.groups.of(sandbox))).toEqual(['contractors: user:dana', 'eng: group:eng-backend, user:charlie', 'eng-backend: user:bob'])
  })

  it('lists every group from one snapshot, though a member is added after the first group is read', async () => {
    const demo = await aDemo({ service: { quantumMs: 1 } })
    const { sandbox } = await aSandbox(demo)
    const dana = `group:${sandbox.id}/eng-backend#member@user:${sandbox.id}/dana`
    const racing = new Groups(demo.pool, new WritingAfterItsFirstRead(demo.keymakerUrl, { op: 'touch', tuple: dana }))

    expect(listed(await racing.of(sandbox))).toEqual(['contractors: user:dana', 'eng: group:eng-backend, user:charlie', 'eng-backend: user:bob'])
    expect((await demo.keymaker.tuplesOn({ objectType: 'group', objectId: `${sandbox.id}/eng-backend` })).tuples).toContain(dana)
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

  it('lists groups and their members in natural order, so team-2 comes before team-10, and names equal as numbers by their bytes', async () => {
    const demo = await aDemo()
    const { token, sandbox } = await aSandbox(demo)
    for (const team of ['team-10', 'team-2', 'team-1', 'team-01']) expect(await demo.groups.create(sandbox, team)).toBe('changed')
    for (const member of ['team-10', 'team-2']) expect(await demo.groups.change(sandbox, 'team-1', 'touch', { type: 'group', group: member })).toBe('changed')
    expect(await demo.groups.change(sandbox, 'team-1', 'touch', { type: 'user', person: 'alice' })).toBe('changed')

    const groups = await demo.groups.of(await afterItsWrites(demo, token))

    expect(groups.map(({ name }) => name)).toEqual(['contractors', 'eng', 'eng-backend', 'team-01', 'team-1', 'team-2', 'team-10'])
    expect(groups.find(({ name }) => name === 'team-1')?.members.map(shown)).toEqual(['group:team-2', 'group:team-10', 'user:alice'])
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
      expect((await demo.keymaker.tuplesOn(designersOf(sandbox.id))).tuples).toHaveLength(1)
    }

    await demo.sandboxes.reset(token)
    await idleFor(demo.url, expired.id, '2 hours 1 second')

    expect(await sweepOverTwoMinutes(demo.sandboxes, demo.url)).toEqual([])
    for (const gone of [reset.id, expired.id]) {
      expect((await demo.keymaker.tuplesOn(designersOf(gone))).tuples).toEqual([])
      expect(await tuplesOf(demo.keymaker, gone)).toEqual([])
    }
  })

  it('takes a 30th group and refuses a 31st', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    for (const team of teams.slice(0, 26)) expect(await demo.groups.create(sandbox, team)).toBe('changed')

    expect(await demo.groups.create(sandbox, 'the-thirtieth')).toBe('changed')
    expect(await demo.groups.create(sandbox, 'one-more')).toBe('groups-full')
    expect(await demo.groups.of(sandbox)).toHaveLength(30)
  })

  it('takes a 100th group inside a group and refuses a 101st, but still takes one already there and frees a place on removal', async () => {
    const demo = await aDemo()
    const sandbox = await aSandboxOfThirtyGroups(demo)
    const pairs = teams.flatMap((outer, place) => teams.slice(place + 1).map((inner) => [outer, inner] as const))
    await demo.keymaker.write(pairs.slice(0, 98).map(([outer, inner]): TupleUpdate => ({ op: 'touch', tuple: nesting(sandbox.id, outer, inner) })))
    const [firstHeld] = pairs
    const [hundredth, refused] = pairs.slice(98)
    if (firstHeld === undefined || hundredth === undefined || refused === undefined) throw new Error('27 teams give enough pairs')
    const nest = ([outer, inner]: readonly [string, string], op: 'touch' | 'delete' = 'touch') =>
      demo.groups.change(sandbox, outer, op, { type: 'group', group: inner })

    expect(await nest(hundredth)).toBe('changed')
    expect(await nest(refused)).toBe('nesting-full')
    expect(await nest(firstHeld)).toBe('changed')
    expect(await nest(firstHeld, 'delete')).toBe('changed')
    expect(await nest(refused)).toBe('changed')
  })

  it("answers busy at once, without a second connection waiting, while another change holds the sandbox's group caps", async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    await holdingGroupCaps(demo, sandbox.id)

    const started = Date.now()
    const outcomes = [
      await demo.groups.create(sandbox, 'designers'),
      await demo.groups.change(sandbox, 'eng-backend', 'touch', { type: 'group', group: 'contractors' }),
    ]

    expect(outcomes).toEqual(['busy', 'busy'])
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(await demo.groups.change(sandbox, 'contractors', 'touch', { type: 'user', person: 'bob' })).toBe('changed')
  })
})
