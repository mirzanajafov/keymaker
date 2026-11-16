import { readFileSync } from 'node:fs'
import { compileSchema } from '@keymaker/service/schema/compile'
import { describe, expect, it } from 'vitest'
import { evaluate, type StoredTuple } from '../src/reference.ts'

const documents = readFileSync(new URL('../../apps/keymaker/schemas/documents.zed', import.meta.url), 'utf8')
const groupsAndDocuments = [
  'definition user {}',
  'definition group {',
  '  relation member: user | group#member',
  '}',
  'definition document {',
  '  relation viewer: user | group#member',
  '  relation staff: user',
  '  permission view = viewer',
  '  permission staff_view = viewer & staff',
  '}',
].join('\n')

function tuple(text: string): StoredTuple {
  const [resource = '', subject = ''] = text.split('@')
  const [object = '', relation = ''] = resource.split('#')
  const [objectType = '', objectId = ''] = object.split(':')
  const [subjectObject = '', subjectRelation = ''] = subject.split('#')
  const [subjectType = '', subjectId = ''] = subjectObject.split(':')
  return { objectType, objectId, relation, subjectType, subjectId, subjectRelation }
}

function answers(source: string, tuples: readonly string[]): (question: string) => boolean {
  const model = evaluate(compileSchema(source), tuples.map(tuple))
  return (question) => {
    const { objectType, objectId, relation, subjectType, subjectId, subjectRelation } = tuple(question)
    return model.allows(objectType, objectId, relation, { type: subjectType, id: subjectId, relation: subjectRelation })
  }
}

describe('the reference evaluator', () => {
  const company = answers(documents, [
    'group:eng#member@user:alice',
    'group:eng#member@group:eng-backend#member',
    'group:eng-backend#member@user:bob',
    'group:contractors#member@group:agency#member',
    'group:agency#member@group:agency-design#member',
    'group:agency-design#member@user:dana',
    'group:eng#member@user:dana',
    'folder:plans#owner@user:charlie',
    'folder:plans#viewer@group:eng#member',
    'folder:plans-2027#parent@folder:plans',
    'document:roadmap#folder@folder:plans-2027',
    'document:roadmap#banned@group:contractors#member',
  ])

  it.each([
    { question: 'document:roadmap#view@user:bob', allowed: true, why: 'bob is in eng-backend, inside eng, which views the folder above the parent folder' },
    { question: 'document:roadmap#edit@user:charlie', allowed: true, why: 'owning the top folder means editing everything below it' },
    { question: 'document:roadmap#view@user:charlie', allowed: true, why: 'edit implies view' },
    { question: 'document:roadmap#edit@user:alice', allowed: false, why: 'alice only views' },
    { question: 'document:roadmap#view@user:dana', allowed: false, why: 'dana is in eng but also three groups deep in contractors, who are banned' },
    { question: 'folder:plans-2027#view@user:dana', allowed: true, why: 'the ban is on the document, not the folder' },
    { question: 'group:eng#member@group:eng-backend#member', allowed: true, why: 'a userset is a subject in its own right' },
    { question: 'document:unknown#view@user:bob', allowed: false, why: 'an object with no tuples has no members' },
  ])('answers $allowed for $question: $why', ({ question, allowed }) => {
    expect(company(question)).toBe(allowed)
  })

  it('needs every part of an intersection', () => {
    const allows = answers(groupsAndDocuments, ['document:roadmap#viewer@user:bob', 'document:roadmap#staff@user:bob', 'document:roadmap#viewer@user:erin'])

    expect(allows('document:roadmap#staff_view@user:bob')).toBe(true)
    expect(allows('document:roadmap#staff_view@user:erin')).toBe(false)
  })

  it('finds members through groups that contain each other, and nobody else', () => {
    const allows = answers(groupsAndDocuments, [
      'group:aaa#member@group:bbb#member',
      'group:bbb#member@group:aaa#member',
      'group:aaa#member@group:ccc#member',
      'group:ccc#member@user:una',
      'document:roadmap#viewer@group:bbb#member',
    ])

    expect(allows('group:aaa#member@user:una')).toBe(true)
    expect(allows('group:bbb#member@user:una')).toBe(true)
    expect(allows('document:roadmap#view@user:una')).toBe(true)
    expect(allows('group:aaa#member@user:vic')).toBe(false)
  })

  it('follows folders whose parents loop to the viewer on the other side', () => {
    const allows = answers(documents, [
      'folder:xxx#parent@folder:yyy',
      'folder:yyy#parent@folder:xxx',
      'folder:yyy#viewer@user:una',
      'document:roadmap#folder@folder:xxx',
    ])

    expect(allows('document:roadmap#view@user:una')).toBe(true)
    expect(allows('document:roadmap#view@user:vic')).toBe(false)
  })

  it('finishes a lower stratum before subtracting it, so a ban found late still applies', () => {
    const allows = answers(documents, [
      'document:roadmap#viewer@user:una',
      'document:roadmap#banned@group:g0#member',
      ...Array.from({ length: 6 }, (_, level) => `group:g${String(level)}#member@group:g${String(level + 1)}#member`),
      'group:g6#member@user:una',
    ])

    expect(allows('group:g0#member@user:una')).toBe(true)
    expect(allows('document:roadmap#view@user:una')).toBe(false)
  })
})
