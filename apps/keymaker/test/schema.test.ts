import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { compileSchema } from '../src/schema/compile.ts'
import { documentsSchemaFile } from '../src/schema/documents.ts'

const lines = (...rows: string[]) => rows.join('\n')
const users = 'definition user {}'
const groups = lines(users, 'definition group {', '  relation member: user | group#member', '}')
const keyword = "is a keyword of SpiceDB's schema language, so it can't be a name"
const invalidName = 'is not a valid name: names have 3 to 64 lowercase letters, digits and underscores, start with a letter and end with a letter or digit'

describe('compiling a schema', () => {
  it('compiles the documents schema, with group#member as its only group-like relation', async () => {
    const schema = compileSchema(await readFile(documentsSchemaFile, 'utf8'))

    expect([...schema.types.keys()]).toEqual(['user', 'group', 'folder', 'document'])
    expect(schema.groupLike).toEqual([{ type: 'group', relation: 'member' }])
    expect(schema.types.get('document')?.members.get('edit')).toMatchObject({
      kind: 'permission',
      rewrite: {
        kind: 'exclusion',
        base: {
          kind: 'union',
          children: [
            { kind: 'computed', name: 'owner' },
            { kind: 'computed', name: 'editor' },
            { kind: 'arrow', tupleset: 'folder', target: 'edit' },
          ],
        },
        subtracted: { kind: 'computed', name: 'banned' },
      },
    })
  })

  it('accepts types used before they are defined, and different operators kept apart by parentheses', () => {
    const schema = compileSchema(
      lines(
        'definition document {',
        '  relation folder: folder',
        '  relation viewer: user',
        '  relation staff: user',
        '  permission view = (viewer + folder->view) & staff',
        '}',
        'definition folder {',
        '  relation viewer: user',
        '  permission view = viewer',
        '}',
        users,
      ),
    )

    expect(schema.types.get('document')?.members.get('view')).toMatchObject({
      rewrite: { kind: 'intersection', children: [{ kind: 'union' }, { kind: 'computed', name: 'staff' }] },
    })
  })

  it('accepts recursion on the left side of - and through usersets and arrows', () => {
    expect(() =>
      compileSchema(
        lines(
          groups,
          'definition folder {',
          '  relation parent: folder',
          '  relation viewer: user | group#member',
          '  relation banned: user',
          '  permission view = (viewer + parent->view) - banned',
          '}',
        ),
      ),
    ).not.toThrow()
  })

  it('reports the same positions for a schema saved with CRLF line endings', () => {
    const source = lines(users, 'definition document {', '  relation viewer: usr', '}').replaceAll('\n', '\r\n')

    expect(() => compileSchema(source)).toThrow(expect.objectContaining({ message: "3:20: unknown type 'usr'" }))
  })

  it('ignores a byte order mark, so the columns on the first line stay right', () => {
    expect(() => compileSchema(`\uFEFF${users} ${users}`)).toThrow(expect.objectContaining({ message: "1:31: type 'user' is already defined at 1:12" }))
  })

  it('treats a relation as group-like only when it allows just plain types without relations and usersets of itself', () => {
    const schema = compileSchema(
      lines(
        users,
        'definition team {',
        '  relation member: user | team#member',
        '  relation owner: user',
        '}',
        'definition group {',
        '  relation member: user | group#member | team#member',
        '}',
        'definition org {',
        '  relation member: user | team | org#member',
        '}',
      ),
    )

    expect(schema.groupLike).toEqual([{ type: 'team', relation: 'member' }])
  })
})

describe('schema errors', () => {
  it.each([
    { problem: 'a comment', source: 'definition user {} // people', error: "1:20: unexpected character '/'" },
    {
      problem: 'a wildcard subject',
      source: lines(users, 'definition document {', '  relation viewer: user:*', '}'),
      error: "3:25: unexpected character '*'",
    },
    { problem: 'a carriage return without a line feed', source: `${users}\rdefinition group {}`, error: '1:19: unexpected character U+000D' },
    { problem: 'a Unicode line separator', source: `${users}\u2028definition group {}`, error: '1:19: unexpected character U+2028' },
    { problem: 'a character outside the basic plane', source: `${users} \u{1D465}`, error: "1:20: unexpected character '\u{1D465}'" },
    { problem: 'a caveat', source: 'caveat ip_allowed {}', error: "1:1: expected 'definition', found 'caveat'" },
    { problem: 'an uppercase name', source: 'definition User {}', error: `1:12: 'User' ${invalidName}` },
    { problem: 'a name shorter than 3', source: 'definition id {}', error: `1:12: 'id' ${invalidName}` },
    { problem: 'a name ending in an underscore', source: 'definition team_ {}', error: `1:12: 'team_' ${invalidName}` },
    { problem: 'a name longer than 64', source: `definition ${'a'.repeat(65)} {}`, error: `1:12: '${'a'.repeat(65)}' ${invalidName}` },
    { problem: 'a keyword as a type name', source: 'definition definition {}', error: `1:12: 'definition' ${keyword}` },
    {
      problem: 'nil as a relation name',
      source: lines(users, 'definition document {', '  relation nil: user', '  permission view = nil', '}'),
      error: `3:12: 'nil' ${keyword}`,
    },
    {
      problem: 'self, which SpiceDB reads as a keyword in context, as a permission name',
      source: lines(users, 'definition document {', '  relation viewer: user', '  permission self = viewer', '}'),
      error: `4:14: 'self' ${keyword}`,
    },
    { problem: 'a definition without a body', source: lines('definition user', 'definition group {}'), error: "2:1: expected '{', found 'definition'" },
    {
      problem: 'an unknown kind of member',
      source: lines(users, 'definition group {', '  relations member: user', '}'),
      error: "3:3: expected 'relation', 'permission' or '}', found 'relations'",
    },
    {
      problem: 'a relation without a colon',
      source: lines(users, 'definition group {', '  relation member user', '}'),
      error: "3:19: expected ':', found 'user'",
    },
    {
      problem: 'a relation without a subject type',
      source: lines(users, 'definition group {', '  relation member: | user', '}'),
      error: "3:20: expected a name, found '|'",
    },
    {
      problem: 'a permission without an equals sign',
      source: lines(users, 'definition document {', '  relation viewer: user', '  permission view: viewer', '}'),
      error: "4:18: expected '=', found ':'",
    },
    {
      problem: 'a missing operand',
      source: lines(users, 'definition document {', '  relation viewer: user', '  permission view = + viewer', '}'),
      error: "4:21: expected a name or '(', found '+'",
    },
    {
      problem: 'an unclosed parenthesis',
      source: lines(users, 'definition document {', '  relation viewer: user', '  relation editor: user', '  permission view = (viewer + editor', '}'),
      error: "6:1: expected ')', found '}'",
    },
    {
      problem: 'different operators without parentheses',
      source: lines(
        users,
        'definition document {',
        '  relation viewer: user',
        '  relation editor: user',
        '  relation banned: user',
        '  permission view = viewer + editor - banned',
        '}',
      ),
      error: "6:37: '+' and '-' need parentheses to be mixed, so the meaning never depends on operator precedence",
    },
    {
      problem: 'two exclusions without parentheses',
      source: lines(
        users,
        'definition document {',
        '  relation viewer: user',
        '  relation banned: user',
        '  relation blocked: user',
        '  permission view = viewer - banned - blocked',
        '}',
      ),
      error: "6:37: a second '-' needs parentheses, as in (a - b) - c, so the grouping is never left to the parser",
    },
    {
      problem: 'a chain of arrows',
      source: lines('definition folder {', '  relation parent: folder', '  permission view = parent->parent->view', '}'),
      error: '3:35: arrows are one step, so instead of parent->parent->... add a permission for the next step to the type parent reaches',
    },
    { problem: 'an unfinished definition', source: 'definition user {', error: "1:18: expected 'relation', 'permission' or '}', found the end of the schema" },
    { problem: 'a type defined twice', source: lines(users, users), error: "2:12: type 'user' is already defined at 1:12" },
    {
      problem: 'a relation and a permission with the same name',
      source: lines(users, 'definition document {', '  relation view: user', '  permission view = view', '}'),
      error: "4:14: 'view' is already defined in type 'document' at 3:12",
    },
    {
      problem: 'an unknown subject type',
      source: lines(users, 'definition document {', '  relation viewer: usr', '}'),
      error: "3:20: unknown type 'usr'",
    },
    {
      problem: 'an unknown relation in a userset',
      source: lines(groups, 'definition document {', '  relation viewer: group#members', '}'),
      error: "6:20: type 'group' has no relation or permission 'members'",
    },
    {
      problem: 'a subject type listed twice',
      source: lines(groups, 'definition document {', '  relation viewer: user | group#member | user', '}'),
      error: "6:42: 'user' is listed twice in relation 'document#viewer'",
    },
    {
      problem: 'an unknown name in a permission',
      source: lines(users, 'definition document {', '  relation viewer: user', '  permission view = viewer + editor', '}'),
      error: "4:30: type 'document' has no relation or permission 'editor'",
    },
    {
      problem: 'an unknown relation on the left of an arrow',
      source: lines(users, 'definition document {', '  relation viewer: user', '  permission view = viewer + folder->view', '}'),
      error: "4:30: type 'document' has no relation or permission 'folder'",
    },
    {
      problem: 'a permission on the left of an arrow',
      source: lines('definition folder {', '  relation parent: folder', '  permission ancestor = parent', '  permission view = ancestor->view', '}'),
      error: "4:21: the left side of an arrow must be a relation, and 'ancestor' is a permission",
    },
    {
      problem: 'a userset allowed on the left of an arrow',
      source: lines(groups, 'definition folder {', '  relation parent: folder | group#member', '  permission view = parent->view', '}'),
      error: "7:21: the left side of an arrow must allow only plain types, and 'folder#parent' allows 'group#member'",
    },
    {
      problem: 'a type listed twice on the left of an arrow, with the arrow error given once',
      source: lines(users, 'definition folder {', '  relation parent: user | user', '  permission view = parent->view', '}'),
      error: lines(
        "3:27: 'user' is listed twice in relation 'folder#parent'",
        "4:29: type 'user' has no relation or permission 'view', which parent->view needs because 'folder#parent' allows 'user'",
      ),
    },
    {
      problem: 'an arrow whose target is missing on one of the types it reaches',
      source: lines(
        users,
        'definition folder {',
        '  relation parent: folder | user',
        '  relation viewer: user',
        '  permission view = viewer + parent->view',
        '}',
      ),
      error: "5:38: type 'user' has no relation or permission 'view', which parent->view needs because 'folder#parent' allows 'user'",
    },
    {
      problem: 'a permission that refers to itself',
      source: lines(users, 'definition document {', '  relation viewer: user', '  permission view = viewer + view', '}'),
      error: '4:14: permission document#view refers to itself',
    },
    {
      problem: 'a permission that subtracts itself, once rather than also as a cycle through -',
      source: lines(users, 'definition document {', '  relation viewer: user', '  permission view = viewer - view', '}'),
      error: '4:14: permission document#view refers to itself',
    },
    {
      problem: 'two permissions that refer to each other',
      source: lines(users, 'definition document {', '  relation owner: user', '  permission edit = owner + view', '  permission view = edit', '}'),
      error: '4:14: permissions document#edit and document#view refer to each other in a cycle: document#edit -> document#view -> document#edit',
    },
    {
      problem: 'a cycle that also holds a self-reference, naming every permission in it',
      source: lines('definition document {', '  permission aaa = bbb', '  permission bbb = aaa + bbb', '}'),
      error: '2:14: permissions document#aaa and document#bbb refer to each other in a cycle: document#aaa -> document#bbb -> document#aaa',
    },
    {
      problem: 'two cycles through one permission, once for the whole group',
      source: lines('definition document {', '  permission aaa = bbb + ccc', '  permission bbb = aaa', '  permission ccc = aaa', '}'),
      error: '2:14: permissions document#aaa, document#bbb, and document#ccc refer to each other in a cycle: document#aaa -> document#bbb -> document#aaa',
    },
    {
      problem: 'a cycle through the right side of -',
      source: lines(
        users,
        'definition group {',
        '  relation member: user | document#view',
        '}',
        'definition document {',
        '  relation viewer: user',
        '  relation banned: group#member',
        '  permission view = viewer - banned',
        '}',
      ),
      error: "8:30: a cycle runs through the right side of '-': document#view -> document#banned -> group#member -> document#view",
    },
    {
      problem: 'several problems at once, reported in source order',
      source: lines(users, 'definition document {', '  relation viewer: usr', '  relation editor: user | user', '  permission view = viewer + owner', '}'),
      error: lines(
        "3:20: unknown type 'usr'",
        "4:27: 'user' is listed twice in relation 'document#editor'",
        "5:30: type 'document' has no relation or permission 'owner'",
      ),
    },
  ])('refuses $problem', ({ source, error }) => {
    expect(() => compileSchema(source)).toThrow(expect.objectContaining({ name: 'SchemaError', message: error }))
  })
})
