import { serviceToken } from '@keymaker/service/test-support/apps'
import { decodeZookie } from '@keymaker/zookie'
import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Documents } from '../src/server/documents.ts'
import { type CheckAnswer, Keymaker, type Lookup } from '../src/server/keymaker.ts'
import type { Person } from '../src/server/people.ts'
import { seedDocuments } from '../src/server/seed.ts'
import { noteWrite } from '../src/server/written.ts'
import { acting, aDemo, afterItsWrites, aSandbox, type Demo, idleFor, sweepOverTwoMinutes, tuplesOf, untilOneWaitsOnALockOr } from './support/demo.ts'

const firstBody = (name: string): string | undefined => seedDocuments().find((document) => document.name === name)?.body

class HoldingItsFirstCheck extends Keymaker {
  readonly checked = Promise.withResolvers<undefined>()
  readonly released = Promise.withResolvers<undefined>()
  private holding = true

  override async check(...asked: Parameters<Keymaker['check']>): Promise<CheckAnswer> {
    if (!this.holding) return super.check(...asked)
    this.holding = false
    try {
      return await super.check(...asked)
    } finally {
      this.checked.resolve(undefined)
      await this.released.promise
    }
  }
}

class HoldingLookupsAfterTheFirst extends Keymaker {
  readonly lookedUp = Promise.withResolvers<undefined>()
  readonly released = Promise.withResolvers<undefined>()
  private first = true

  override async lookupResources(...asked: Parameters<Keymaker['lookupResources']>): Promise<Lookup> {
    if (!this.first) {
      await this.released.promise
      return super.lookupResources(...asked)
    }
    this.first = false
    const answer = await super.lookupResources(...asked)
    this.lookedUp.resolve(undefined)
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

    expect(await listed('alice')).toEqual(['plans/budget (can edit)', 'plans-2027/roadmap (can edit)', '-/race (can edit)'])
    expect(await listed('bob')).toEqual(['plans/budget', 'plans-2027/roadmap', '-/notes', '-/race'])
    expect(await listed('charlie')).toEqual(['plans/budget (can edit)', 'plans-2027/roadmap'])
    expect(await listed('dana')).toEqual(['plans-2027/roadmap', '-/notes (can edit)'])
  })

  it('marks what a person can edit from the snapshot that listed what they can view, though a grant lands between the lookups', async () => {
    const demo = await aDemo({ service: { quantumMs: 1 } })
    const { sandbox } = await aSandbox(demo)
    const holding = new HoldingLookupsAfterTheFirst(demo.keymakerUrl, serviceToken)

    const listing = new Documents(demo.pool, holding).sharedWith(acting(sandbox, 'charlie'))
    await holding.lookedUp.promise
    await demo.keymaker.write([{ op: 'touch', tuple: `document:${sandbox.id}/roadmap#editor@user:${sandbox.id}/charlie` }])
    holding.released.resolve(undefined)

    expect((await listing).map(({ name, canEdit }) => `${name}${canEdit ? ' (can edit)' : ''}`)).toEqual(['budget (can edit)', 'roadmap'])
  })

  it('answers edit from the snapshot that answered view, though a grant lands between the two checks', async () => {
    const demo = await aDemo({ service: { quantumMs: 1 } })
    const { sandbox } = await aSandbox(demo)
    const holding = new HoldingItsFirstCheck(demo.keymakerUrl, serviceToken)

    const opening = new Documents(demo.pool, holding).open(acting(sandbox, 'bob'), 'roadmap')
    await holding.checked.promise
    await demo.keymaker.write([{ op: 'touch', tuple: `document:${sandbox.id}/roadmap#editor@user:${sandbox.id}/bob` }])
    holding.released.resolve(undefined)

    expect((await opening)?.readable?.canEdit).toBe(false)
  })

  it('opens a document with its newest version and the walk that allowed it, at least as fresh as that version', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    const opened = await demo.documents.open(acting(sandbox, 'bob'), 'roadmap')

    expect(opened?.readable).toMatchObject({ title: 'Roadmap', folder: 'plans-2027', body: firstBody('roadmap'), canEdit: false })
    expect(opened?.readable?.versions.map(({ number, author }) => ({ number, author }))).toEqual([{ number: 1, author: 'alice' }])
    expect(opened?.view.trace).toMatchObject({ type: 'document', relation: 'view', objectIds: [`${sandbox.id}/roadmap`], allowed: [`${sandbox.id}/roadmap`] })
    const [first] = opened?.readable?.versions ?? []
    if (first === undefined) throw new Error('the roadmap should have its first version')
    expect(decodeZookie(opened?.view.checkedAt ?? '').revision).toBeGreaterThanOrEqual(decodeZookie(first.zookie).revision)
  })

  it('answers no access with the walk that denied it, and returns no title, body or versions', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    const opened = await demo.documents.open(acting(sandbox, 'dana'), 'budget')

    expect(opened?.readable).toBeUndefined()
    expect(opened?.view).toMatchObject({ allowed: false, trace: { type: 'document', relation: 'view', allowed: [] } })
  })

  it("checks a document at least as fresh as the sandbox's newest write too, so access shared after its newest version shows at once", async () => {
    const demo = await aDemo()
    const { token, sandbox: beforeTheShare } = await aSandbox(demo)
    const writtenAt = await demo.keymaker.write([{ op: 'touch', tuple: `document:${beforeTheShare.id}/notes#viewer@user:${beforeTheShare.id}/charlie` }])
    await noteWrite(demo.pool, beforeTheShare.id, writtenAt)
    const afterTheShare = await afterItsWrites(demo, token)

    expect((await demo.documents.open(acting(afterTheShare, 'charlie'), 'notes'))?.readable?.title).toBe('Notes')
    expect((await demo.documents.open(acting(beforeTheShare, 'charlie'), 'notes'))?.view.allowed).toBe(false)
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

    const readable = (await demo.documents.open(acting(sandbox, 'bob'), 'roadmap'))?.readable
    const [second, first] = readable?.versions ?? []
    if (second === undefined || first === undefined) throw new Error('the roadmap should have two versions')
    expect([readable?.body, second.number, second.author]).toEqual(['Sharing slips to April.', 2, 'alice'])
    expect(decodeZookie(second.zookie).revision).toBeGreaterThanOrEqual(decodeZookie(first.zookie).revision)
  })

  it('numbers saves in the order of their checks, so a later version never carries an older zookie', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const holding = new HoldingItsFirstCheck(demo.keymakerUrl, serviceToken)

    const first = new Documents(demo.pool, holding).save(acting(sandbox, 'alice'), 'roadmap', 'Checked first.')
    await holding.checked.promise
    await demo.keymaker.write([{ op: 'touch', tuple: `folder:${sandbox.id}/plans-2027#viewer@user:${sandbox.id}/charlie` }])
    const second = demo.documents.save(acting(sandbox, 'alice'), 'roadmap', 'Checked second.')
    await untilOneWaitsOnALockOr(demo, second)
    holding.released.resolve(undefined)

    expect(await Promise.all([first, second])).toEqual(['saved', 'saved'])
    const [, checkedFirst, checkedSecond] = await versionsOf(demo, sandbox.id, 'roadmap')
    if (checkedFirst === undefined || checkedSecond === undefined) throw new Error('both saves should have made a version')
    expect([checkedFirst.number, checkedFirst.body, checkedSecond.number, checkedSecond.body]).toEqual([2, 'Checked first.', 3, 'Checked second.'])
    expect(decodeZookie(checkedSecond.zookie).revision).toBeGreaterThan(decodeZookie(checkedFirst.zookie).revision)
  })

  it('lists only the versions as fresh as the check that allowed them, though one is saved while the check runs', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    await demo.documents.save(acting(sandbox, 'alice'), 'roadmap', 'Version two.')
    const holding = new HoldingItsFirstCheck(demo.keymakerUrl, serviceToken)

    const opening = new Documents(demo.pool, holding).open(acting(sandbox, 'bob'), 'roadmap')
    await holding.checked.promise
    await demo.keymaker.write([{ op: 'delete', tuple: `group:${sandbox.id}/eng-backend#member@user:${sandbox.id}/bob` }])
    await demo.documents.save(acting(sandbox, 'alice'), 'roadmap', 'Version three, after Bob lost access.')
    holding.released.resolve(undefined)

    const readable = (await opening)?.readable
    expect(readable?.body).toBe('Version two.')
    expect(readable?.versions.map(({ number }) => number)).toEqual([2, 1])
  })

  it('keeps a version saved after Bob lost access from Bob, through the zookie of the check that allowed the save', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    expect((await demo.documents.open(acting(sandbox, 'bob'), 'roadmap'))?.view.allowed).toBe(true)

    await demo.keymaker.write([{ op: 'delete', tuple: `group:${sandbox.id}/eng-backend#member@user:${sandbox.id}/bob` }])
    expect(await demo.documents.save(acting(sandbox, 'alice'), 'roadmap', 'Bob must not read this.')).toBe('saved')
    const opened = await demo.documents.open(acting(sandbox, 'bob'), 'roadmap')

    expect(opened?.view.allowed).toBe(false)
    expect(opened?.readable).toBeUndefined()
    expect(JSON.stringify(opened)).not.toContain('Bob must not read this.')
  })

  it('answers busy after two seconds instead of holding a connection while another save holds the document', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const holder = new pg.Client(demo.url)
    await holder.connect()
    onTestFinished(() => holder.end())
    await holder.query('BEGIN')
    await holder.query("SELECT 1 FROM demo.documents WHERE sandbox_id = $1 AND name = 'roadmap' FOR UPDATE", [sandbox.id])

    expect(await demo.documents.save(acting(sandbox, 'alice'), 'roadmap', 'Waited two seconds at most.')).toBe('busy')
  })

  it('refuses a version from someone who cannot edit the document', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)

    expect(await demo.documents.save(acting(sandbox, 'bob'), 'roadmap', 'Bob was here.')).toBe('refused')
    expect((await demo.documents.open(acting(sandbox, 'alice'), 'roadmap'))?.readable?.versions).toHaveLength(1)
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

  it('refuses a 21st version of a document, even when two saves race for the 20th', async () => {
    const demo = await aDemo()
    const { sandbox } = await aSandbox(demo)
    const alice = acting(sandbox, 'alice')
    for (let number = 2; number <= 19; number += 1) expect(await demo.documents.save(alice, 'roadmap', `Version ${String(number)}.`)).toBe('saved')

    const racing = await Promise.all([demo.documents.save(alice, 'roadmap', 'The twentieth.'), demo.documents.save(alice, 'roadmap', 'Also the twentieth.')])

    expect(racing.sort()).toEqual(['saved', 'versions-full'])
    expect(await demo.documents.save(alice, 'roadmap', 'The twenty-first.')).toBe('versions-full')
    expect(await versionsOf(demo, sandbox.id, 'roadmap')).toHaveLength(20)
  })
})
