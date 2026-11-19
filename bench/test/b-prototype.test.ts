import { parseObjectB, parseTupleB } from '@keymaker/b-prototype/tuples'
import { parseTuple } from '@keymaker/service/api/requests'
import { describe, expect, it } from 'vitest'

const longest = { name: `a${'b'.repeat(62)}c`, id: 'i'.repeat(128) }

const tuples = [
  'document:plan#viewer@user:ann',
  'document:plan#viewer@group:eng#member',
  'folder:a/b_c-D9#parent@folder:x',
  `${longest.name}:${longest.id}#${longest.name}@${longest.name}:${longest.id}#${longest.name}`,
  'abc:1#abc@abc:2',
  'document:plan@user:ann',
  'document:plan#viewer',
  'document:plan#viewer@',
  'document:a:b#viewer@user:ann',
  'document:plan#viewer#editor@user:ann',
  'document:plan#viewer@user:ann#member#owner',
  'document:plan#viewer@user:ann@user:ben',
  'document:plan#viewer@user:ann#',
  'document:plan#viewer@user:',
  'document:#viewer@user:ann',
  'Document:plan#viewer@user:ann',
  'do:plan#viewer@user:ann',
  'document:plan#viewer_@user:ann',
  'document:plan#9viewer@user:ann',
  'document:pl an#viewer@user:ann',
  'document:plan.v2#viewer@user:ann',
  `a${'b'.repeat(63)}c:plan#viewer@user:ann`,
  `document:${'i'.repeat(129)}#viewer@user:ann`,
  '',
]

function verdict<T>(parse: () => T): T | 'refused' {
  try {
    return parse()
  } catch {
    return 'refused'
  }
}

describe("the B prototype's input", () => {
  it.each(tuples)('takes %j exactly as the service does', (text) => {
    expect(verdict(() => parseTupleB(text))).toEqual(verdict(() => parseTuple(text)))
  })

  it('reads an object of the form type:id and refuses anything else', () => {
    expect(parseObjectB('document:plan')).toEqual({ type: 'document', id: 'plan' })
    expect(() => parseObjectB('document:plan:v2')).toThrow("'document:plan:v2' isn't an object of the form type:id")
    expect(() => parseObjectB('document')).toThrow("'document' isn't an object of the form type:id")
  })
})
