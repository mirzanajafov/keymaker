import { serviceToken } from '@keymaker/service/test-support/apps'
import { describe, expect, it } from 'vitest'
import { type CheckAnswer, type ExpandNode, Keymaker, type Read, type TupleUpdate } from '../src/server/keymaker.ts'
import { seedTuples } from '../src/server/seed.ts'
import { type DocumentSharing, Sharing } from '../src/server/sharing.ts'
import {
  acting,
  aDemo,
  afterItsWrites,
  aSandbox,
  aSandboxOfThirtyGroups,
  type Demo,
  HoldingItsFirstWrite,
  nesting,
  RefusingWrites,
  teams,
  tuplesOf,
  untilOneWaitsOnALockOr,
} from './support/demo.ts'

class WritingAroundExpand extends Keymaker {
  private readonly expanded = Promise.withResolvers<undefined>()

  constructor(
    url: string,
    private readonly writes: { afterTheCheck: TupleUpdate; afterExpand: TupleUpdate },
  ) {
    super(url, serviceToken)
  }

  override async check(...asked: Parameters<Keymaker['check']>): Promise<CheckAnswer> {
    const answer = await super.check(...asked)
    await this.write([this.writes.afterTheCheck])
    return answer
  }

  override async expand(...asked: Parameters<Keymaker['expand']>): Promise<ExpandNode> {
    const tree = await super.expand(...asked)
    await this.write([this.writes.afterExpand])
    this.expanded.resolve(undefined)
    return tree
  }

  override async tuplesOn(...asked: Parameters<Keymaker['tuplesOn']>): Promise<Read> {
    await this.expanded.promise
    return super.tuplesOn(...asked)
  }
}

function seenByAnEditor(sharing: DocumentSharing | 'unknown' | 'refused'): DocumentSharing {
  if (typeof sharing === 'string') throw new Error(`an editor should see the sharing, not ${sharing}`)
  return sharing
}

async function folderOf(demo: Demo, sandbox: string, document: string): Promise<{ label: string | null | undefined; tuples: string[] }> {
  const { rows } = await demo.pool.query<{ folder: string | null }>('SELECT folder FROM demo.documents WHERE sandbox_id = $1 AND name = $2', [
    sandbox,
    document,
  ])
  const { tuples } = await demo.keymaker.tuplesOn({ objectType: 'document', objectId: `${sandbox}/${document}` })
  return { label: rows[0]?.folder, tuples: tuples.filter((tuple) => tuple.includes('#folder@')).map((tuple) => tuple.slice(tuple.indexOf('@') + 1)) }
}

const bob = { type: 'user', person: 'bob' } as const
const roadmapAccess = {
  people: [
    { person: 'alice', granted: ['the owner of plans'], banned: [] },
    { person: 'bob', granted: ['through eng-backend, a member of eng, a viewer of plans'], banned: [] },
    { person: 'charlie', granted: ['through eng, a viewer of plans'], banned: [] },
    { person: 'dana', granted: ['through contractors, a viewer of plans'], banned: [] },
  ],
  notes: [],
}
const contractors = { type: 'group', group: 'contractors' } as const

describe("the demo's sharing", () => {
  it('shows an editor who can view the document and why, in words from Expand, beside its tuples, folders and groups', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    const sharing = seenByAnEditor(await demo.sharing.of(acting(sandbox, 'alice'), 'roadmap'))

    expect(sharing.access).toEqual(roadmapAccess)
    expect(sharing.tuples).toEqual([{ text: 'document:roadmap#folder@folder:plans-2027', grant: undefined }])
    expect([sharing.title, sharing.folder, sharing.folders, sharing.groups]).toEqual([
      'Roadmap',
      'plans-2027',
      ['plans', 'plans-2027'],
      ['contractors', 'eng', 'eng-backend'],
    ])
  })

  it('shows who can view and the tuples at the snapshot of its edit check, though one write lands before Expand and another before Read', async () => {
    const demo = await aDemo({ service: { quantumMs: 1 } })
    const { sandbox } = await aSandbox(demo)
    const onRoadmap = (relation: string, person: string): TupleUpdate => ({
      op: 'touch',
      tuple: `document:${sandbox.id}/roadmap#${relation}@user:${sandbox.id}/${person}`,
    })
    const writes = { afterTheCheck: onRoadmap('banned', 'bob'), afterExpand: onRoadmap('editor', 'charlie') }
    const racing = new Sharing(demo.pool, new WritingAroundExpand(demo.keymakerUrl, writes))

    const sharing = seenByAnEditor(await racing.of(acting(sandbox, 'alice'), 'roadmap'))

    expect(sharing.access).toEqual(roadmapAccess)
    expect(sharing.tuples.map(({ text }) => text)).toEqual(['document:roadmap#folder@folder:plans-2027'])
    const { tuples } = await demo.keymaker.tuplesOn({ objectType: 'document', objectId: `${sandbox.id}/roadmap` })
    expect(tuples).toEqual(expect.arrayContaining([writes.afterTheCheck.tuple, writes.afterExpand.tuple]))
  })

  it('refuses someone who cannot edit the document the sharing itself and every change to it, and writes nothing', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const viewer = acting(sandbox, 'bob')

    expect(await demo.sharing.of(viewer, 'roadmap')).toBe('refused')
    expect(await demo.sharing.change(viewer, 'roadmap', 'touch', { relation: 'editor', subject: bob })).toBe('refused')
    expect(await demo.sharing.change(viewer, 'roadmap', 'delete', { relation: 'viewer', subject: bob })).toBe('refused')
    expect(await demo.sharing.move(viewer, 'roadmap', 'plans')).toBe('refused')
    expect(await tuplesOf(demo.keymaker, sandbox.id)).toEqual(seedTuples(sandbox.id).sort())
    expect(await folderOf(demo, sandbox.id, 'roadmap')).toEqual({ label: 'plans-2027', tuples: [`folder:${sandbox.id}/plans-2027`] })
  })

  it('shares with a group and bans a person, shows both at once, and lifts the ban again', async () => {
    const demo = await aDemo()
    const { token, sandbox } = await aSandbox(demo)
    const alice = acting(sandbox, 'alice')

    expect(await demo.sharing.change(alice, 'roadmap', 'touch', { relation: 'editor', subject: contractors })).toBe('changed')
    expect(await demo.sharing.change(alice, 'roadmap', 'touch', { relation: 'banned', subject: bob })).toBe('changed')
    const shared = await afterItsWrites(demo, token)
    const sharing = seenByAnEditor(await demo.sharing.of(acting(shared, 'alice'), 'roadmap'))

    expect(sharing.access.people.filter(({ person }) => person === 'bob' || person === 'dana')).toEqual([
      { person: 'bob', granted: ['through eng-backend, a member of eng, a viewer of plans'], banned: ['banned from roadmap'] },
      { person: 'dana', granted: ['through contractors, an editor of roadmap', 'through contractors, a viewer of plans'], banned: [] },
    ])
    expect(sharing.tuples.filter(({ grant }) => grant !== undefined)).toEqual([
      { text: 'document:roadmap#banned@user:bob', grant: { relation: 'banned', subject: bob } },
      { text: 'document:roadmap#editor@group:contractors#member', grant: { relation: 'editor', subject: contractors } },
    ])
    expect((await demo.documents.open(acting(shared, 'dana'), 'roadmap'))?.readable?.canEdit).toBe(true)
    expect((await demo.documents.open(acting(shared, 'bob'), 'roadmap'))?.view.allowed).toBe(false)

    expect(await demo.sharing.change(alice, 'roadmap', 'delete', { relation: 'banned', subject: bob })).toBe('changed')
    expect((await demo.documents.open(acting(await afterItsWrites(demo, token), 'bob'), 'roadmap'))?.view.allowed).toBe(true)
  })

  it('moves a document, keeping its folder label and its folder tuple in step', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const alice = acting(sandbox, 'alice')

    expect(await demo.sharing.move(alice, 'roadmap', 'plans-2027')).toBe('changed')
    expect(await folderOf(demo, sandbox.id, 'roadmap')).toEqual({ label: 'plans-2027', tuples: [`folder:${sandbox.id}/plans-2027`] })
    expect(await demo.sharing.move(alice, 'roadmap', 'plans')).toBe('changed')
    expect(await folderOf(demo, sandbox.id, 'roadmap')).toEqual({ label: 'plans', tuples: [`folder:${sandbox.id}/plans`] })
    expect(await demo.sharing.move(alice, 'roadmap', null)).toBe('changed')
    expect(await folderOf(demo, sandbox.id, 'roadmap')).toEqual({ label: null, tuples: [] })
  })

  it("refuses to move a document into a folder the mover can't edit, as a drive would, and leaves both as they were", async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    expect(await demo.sharing.move(acting(sandbox, 'charlie'), 'budget', 'plans-2027')).toBe('folder-refused')
    expect(await folderOf(demo, sandbox.id, 'budget')).toEqual({ label: 'plans', tuples: [`folder:${sandbox.id}/plans`] })
  })

  it('lets an editor press Move on the folder the document is already in, checking no folder and writing nothing', async () => {
    const demo = await aDemo()
    const { token, sandbox } = await aSandbox(demo)

    expect(await demo.sharing.move(acting(sandbox, 'charlie'), 'budget', 'plans')).toBe('changed')
    expect(await folderOf(demo, sandbox.id, 'budget')).toEqual({ label: 'plans', tuples: [`folder:${sandbox.id}/plans`] })
    expect((await afterItsWrites(demo, token)).writtenAt).toBe(sandbox.writtenAt)
  })

  it('leaves the folder label as it was when the Write fails', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const refusing = new Sharing(demo.pool, new RefusingWrites(demo.keymakerUrl, serviceToken))

    await expect(refusing.move(acting(sandbox, 'alice'), 'roadmap', 'plans')).rejects.toThrow('keymaker refused the write')
    expect(await folderOf(demo, sandbox.id, 'roadmap')).toEqual({ label: 'plans-2027', tuples: [`folder:${sandbox.id}/plans-2027`] })
  })

  it('holds the document from before its Write until its label is updated, so a second move waits and the two end in agreement', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const holding = new HoldingItsFirstWrite(demo.keymakerUrl, serviceToken)

    const first = new Sharing(demo.pool, holding).move(acting(sandbox, 'alice'), 'roadmap', 'plans')
    await holding.writing.promise
    const second = demo.sharing.move(acting(sandbox, 'alice'), 'roadmap', null)
    await untilOneWaitsOnALockOr(demo, second)
    holding.released.resolve(undefined)

    expect(await Promise.all([first, second])).toEqual(['changed', 'changed'])
    expect(await folderOf(demo, sandbox.id, 'roadmap')).toEqual({ label: null, tuples: [] })
  })

  it('refuses a group or a folder the sandbox does not have, and a document it does not have', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const alice = acting(sandbox, 'alice')

    expect(await demo.sharing.change(alice, 'roadmap', 'touch', { relation: 'viewer', subject: { type: 'group', group: 'designers' } })).toBe('invalid')
    expect(await demo.sharing.move(alice, 'roadmap', 'archive')).toBe('invalid')
    expect(await demo.sharing.of(alice, 'missing')).toBe('unknown')
    expect(await demo.sharing.change(alice, 'missing', 'touch', { relation: 'viewer', subject: bob })).toBe('unknown')
    expect(await tuplesOf(demo.keymaker, sandbox.id)).toEqual(seedTuples(sandbox.id).sort())
  })

  it('says where the walk cut a cycle once the groups loop, and still names everyone who can view', async () => {
    const demo = await aDemo()
    const { token, sandbox } = await aSandbox(demo)
    await demo.groups.change(sandbox, 'eng-backend', 'touch', { type: 'group', group: 'eng' })

    const sharing = seenByAnEditor(await demo.sharing.of(acting(await afterItsWrites(demo, token), 'alice'), 'roadmap'))

    expect(sharing.access.notes).toEqual(["eng's member leads back to itself, so the walk cut it there"])
    expect(sharing.access.people.map(({ person }) => person)).toEqual(['alice', 'bob', 'charlie', 'dana'])
  })

  it('notes where Expand stopped at its cap on nine layers of three groups inside each other, instead of failing', async () => {
    const demo = await aDemo()
    const sandbox = await aSandboxOfThirtyGroups(demo)
    const layers = Array.from({ length: 9 }, (_, layer) => teams.slice(layer * 3, layer * 3 + 3))
    const outersOf = (layer: number): string[] => (layer === 0 ? ['eng'] : (layers[layer - 1] ?? []))
    const edges = layers.flatMap((inner, layer) => outersOf(layer).flatMap((outer) => inner.map((team) => nesting(sandbox.id, outer, team))))
    const writtenAt = await demo.keymaker.write(edges.map((tuple): TupleUpdate => ({ op: 'touch', tuple })))

    const sharing = seenByAnEditor(await demo.sharing.of({ ...acting(sandbox, 'alice'), writtenAt }, 'roadmap'))

    expect(edges).toHaveLength(75)
    expect(sharing.access.notes.some((note) => note.endsWith("at Expand's cap"))).toBe(true)
    expect(sharing.access.people.map(({ person }) => person)).toContain('alice')
  })
})
