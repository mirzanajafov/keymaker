import { serviceToken } from '@keymaker/service/test-support/apps'
import { describe, expect, it } from 'vitest'
import { Documents } from '../src/server/documents.ts'
import { type CheckAnswer, Keymaker, revisionOf } from '../src/server/keymaker.ts'
import type { Sandbox } from '../src/server/sandboxes.ts'
import { type Person, seedDocuments } from '../src/server/seed.ts'
import { aDemo, type Demo, idleFor, sweepOverTwoMinutes, tuplesOf } from './support/demo.ts'

async function aSandbox(demo: Demo): Promise<{ token: string; sandbox: Sandbox }> {
  const token = await demo.sandboxes.open()
  const sandbox = await demo.sandboxes.ofSession(token)
  if (sandbox === undefined) throw new Error('a new session should reach its sandbox')
  return { token, sandbox }
}

const acting = (sandbox: Sandbox, actingAs: Person): Sandbox => ({ ...sandbox, actingAs })

const firstBody = (name: string): string | undefined => seedDocuments().find((document) => document.name === name)?.body

class HoldingItsFirstCheck extends Keymaker {
  readonly checked = Promise.withResolvers<undefined>()
  readonly released = Promise.withResolvers<undefined>()
  private holding = true

  override async check(...asked: Parameters<Keymaker['check']>): Promise<CheckAnswer> {
    const answer = await super.check(...asked)
    if (this.holding) {
      this.holding = false
      this.checked.resolve(undefined)
      await this.released.promise
    }
    return answer
  }
}

async function versionsOf(demo: Demo, sandbox: string, document: string): Promise<{ number: number; body: string; zookie: string }[]> {
  const { rows } = await demo.pool.query<{ number: number; body: string; zookie: string }>(
    'SELECT number, body, zookie FROM demo.versions WHERE sandbox_id = $1 AND document = $2 ORDER BY number',
    [sandbox, document],
  )
  return rows
}

async function rowsLeft(demo: Demo, sandbox: string): Promise<{ document: string }[]> {
  const { rows } = await demo.pool.query<{ document: string }>(
    'SELECT document FROM demo.versions WHERE sandbox_id = $1 UNION ALL SELECT name FROM demo.documents WHERE sandbox_id = $1',
    [sandbox],
  )
  return rows
}

describe("the demo's documents", () => {
  it('lists what each person can view, by folder, and marks where Check says they can edit', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const listed = async (person: Person) =>
      (await demo.documents.sharedWith(acting(sandbox, person))).map(({ name, folder, canEdit }) => `${folder ?? '-'}/${name}${canEdit ? ' (can edit)' : ''}`)

    expect(await listed('alice')).toEqual(['plans/budget (can edit)', 'plans-2027/roadmap (can edit)'])
    expect(await listed('bob')).toEqual(['plans/budget', 'plans-2027/roadmap', '-/notes'])
    expect(await listed('charlie')).toEqual(['plans/budget (can edit)', 'plans-2027/roadmap'])
    expect(await listed('dana')).toEqual(['plans-2027/roadmap', '-/notes (can edit)'])
  })

  it('opens a document with its newest version and the walk that allowed it, at least as fresh as that version', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    const opened = await demo.documents.open(acting(sandbox, 'bob'), 'roadmap')

    expect(opened).toMatchObject({ title: 'Roadmap', folder: 'plans-2027', canEdit: false, view: { allowed: true } })
    expect(opened?.versions.map(({ number, author, body }) => ({ number, author, body }))).toEqual([{ number: 1, author: 'alice', body: firstBody('roadmap') }])
    expect(opened?.view.trace).toMatchObject({ type: 'document', relation: 'view', objectIds: [`${sandbox.id}/roadmap`], allowed: [`${sandbox.id}/roadmap`] })
    const [first] = opened?.versions ?? []
    if (first === undefined) throw new Error('the roadmap should have its first version')
    expect(revisionOf(opened?.view.checkedAt ?? '')).toBeGreaterThanOrEqual(revisionOf(first.zookie))
  })

  it('answers no access with the walk that denied it, and shows no version', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    const opened = await demo.documents.open(acting(sandbox, 'dana'), 'budget')

    expect(opened).toMatchObject({ title: 'Budget', canEdit: false, versions: [], view: { allowed: false } })
    expect(opened?.view.trace).toMatchObject({ type: 'document', relation: 'view', allowed: [] })
  })

  it("finds a document by its name only among the session's own sandbox's documents", async () => {
    const demo = await aDemo()
    const { sandbox: mine } = await aSandbox(demo)
    const { sandbox: theirs } = await aSandbox(demo)
    await demo.pool.query("INSERT INTO demo.documents (sandbox_id, name, title, folder) VALUES ($1, 'theirs-only', 'Theirs', NULL)", [theirs.id])

    expect(await demo.documents.open(acting(mine, 'alice'), 'theirs-only')).toBeUndefined()
    expect(await demo.documents.open(acting(mine, 'alice'), 'missing')).toBeUndefined()
    expect(await demo.documents.save(acting(mine, 'alice'), 'theirs-only', 'written into the wrong sandbox')).toBe('unknown')
  })

  it("saves an editor's version under the zookie of a fully consistent check, and shows it first", async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    expect(await demo.documents.save(acting(sandbox, 'alice'), 'roadmap', 'Sharing slips to April.')).toBe('saved')

    const opened = await demo.documents.open(acting(sandbox, 'bob'), 'roadmap')
    const [second, first] = opened?.versions ?? []
    if (second === undefined || first === undefined) throw new Error('the roadmap should have two versions')
    expect([second.number, second.author, second.body]).toEqual([2, 'alice', 'Sharing slips to April.'])
    expect(revisionOf(second.zookie)).toBeGreaterThanOrEqual(revisionOf(first.zookie))
  })

  it('numbers saves in the order of their checks, so a later version never carries an older zookie', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const holding = new HoldingItsFirstCheck(demo.keymakerUrl, serviceToken)

    const first = new Documents(demo.pool, holding).save(acting(sandbox, 'alice'), 'roadmap', 'Checked first.')
    await holding.checked.promise
    await demo.keymaker.write([{ op: 'touch', tuple: `folder:${sandbox.id}/plans-2027#viewer@user:${sandbox.id}/charlie` }])
    const second = demo.documents.save(acting(sandbox, 'alice'), 'roadmap', 'Checked second.')
    holding.released.resolve(undefined)

    expect(await Promise.all([first, second])).toEqual(['saved', 'saved'])
    const [, checkedFirst, checkedSecond] = await versionsOf(demo, sandbox.id, 'roadmap')
    if (checkedFirst === undefined || checkedSecond === undefined) throw new Error('both saves should have made a version')
    expect([checkedFirst.number, checkedFirst.body, checkedSecond.number, checkedSecond.body]).toEqual([2, 'Checked first.', 3, 'Checked second.'])
    expect(revisionOf(checkedSecond.zookie)).toBeGreaterThan(revisionOf(checkedFirst.zookie))
  })

  it('refuses a version from someone who cannot edit the document', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    expect(await demo.documents.save(acting(sandbox, 'bob'), 'roadmap', 'Bob was here.')).toBe('refused')
    expect((await demo.documents.open(acting(sandbox, 'alice'), 'roadmap'))?.versions).toHaveLength(1)
  })

  it('leaves no tuple, document or version behind once a sandbox whose documents were edited is reset or expires', async () => {
    const demo = await aDemo()
    const { token, sandbox: reset } = await aSandbox(demo)
    const { sandbox: expired } = await aSandbox(demo)
    await demo.documents.save(acting(reset, 'charlie'), 'budget', 'One more engineer, not two.')
    await demo.documents.save(acting(expired, 'dana'), 'notes', 'Bob reads these.')

    await demo.sandboxes.reset(token)
    await idleFor(demo.url, expired.id, '2 hours 1 second')

    expect(await sweepOverTwoMinutes(demo.sandboxes, demo.url)).toEqual([])
    for (const gone of [reset.id, expired.id]) {
      expect(await tuplesOf(demo.keymaker, gone)).toEqual([])
      expect(await rowsLeft(demo, gone)).toEqual([])
    }
  })
})
