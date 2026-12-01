import { describe, expect, it } from 'vitest'
import { grantChangeOf, memberChangeOf, moveOf } from '../src/server/forms.ts'

function formOf(fields: Record<string, string>): FormData {
  const form = new FormData()
  for (const [field, value] of Object.entries(fields)) form.set(field, value)
  return form
}

const refusedEach = (count: number): undefined[] => new Array<undefined>(count).fill(undefined)

describe('the forms of the sharing and groups pages', () => {
  it('takes a change to a grant with its document, its op, a relation it may share and a person or group', () => {
    const banning = formOf({ document: 'budget', op: 'delete', relation: 'banned', subject: 'group:contractors' })
    const banned = { relation: 'banned', subject: { type: 'group', group: 'contractors' } }

    expect(grantChangeOf(banning)).toEqual({ document: 'budget', op: 'delete', grant: banned })
  })

  it('refuses a grant change with an op, a relation, a subject or a document the pages never send', () => {
    const sent = { document: 'budget', op: 'touch', relation: 'viewer', subject: 'user:bob' }
    const broken: Record<string, string>[] = [
      { op: 'create' },
      { relation: 'owner' },
      { relation: 'folder' },
      { subject: 'user:mallory' },
      { document: '../budget' },
    ]

    expect(broken.map((field) => grantChangeOf(formOf({ ...sent, ...field })))).toEqual(refusedEach(broken.length))
    expect(grantChangeOf(formOf({ document: 'budget', op: 'touch', subject: 'user:bob' }))).toBeUndefined()
  })

  it('reads the empty folder as no folder, and refuses a folder in a shape the seed never gives or none at all', () => {
    const moves = [moveOf(formOf({ document: 'budget', folder: '' })), moveOf(formOf({ document: 'budget', folder: 'plans-2027' }))]

    expect(moves).toEqual([
      { document: 'budget', folder: null },
      { document: 'budget', folder: 'plans-2027' },
    ])
    expect([moveOf(formOf({ document: 'budget', folder: 'Plans' })), moveOf(formOf({ document: 'budget' }))]).toEqual(refusedEach(2))
  })

  it("takes a change to a group's members only with a group, its op and a person or group", () => {
    const sent = { group: 'eng', op: 'touch', member: 'group:eng' }
    const broken: Record<string, string>[] = [{ member: 'eng' }, { op: 'remove' }, { group: 'Eng' }]

    expect(memberChangeOf(formOf(sent))).toEqual({ group: 'eng', op: 'touch', member: { type: 'group', group: 'eng' } })
    expect(broken.map((field) => memberChangeOf(formOf({ ...sent, ...field })))).toEqual(refusedEach(broken.length))
  })
})
