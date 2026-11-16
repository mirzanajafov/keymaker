import { describe, expect, it } from 'vitest'
import { findComments } from '../comments.ts'

describe('the comment check', () => {
  it.each([
    ['0001_revision_head.sql', 'SELECT 1 -- why'],
    ['0001_revision_head.sql', '/* why */'],
    ['documents.zed', 'relation owner: user // why'],
    ['documents.zed', '/** why */'],
    ['README.md', '<!-- why -->'],
    ['README.md', '[//]: # (why)'],
    ['README.md', '   [//]: # (why)'],
    ['ci.sh', '#!/bin/sh # why'],
    ['ci.sh', 'pnpm install;# why'],
    ['ci.sh', 'pnpm test&&# why'],
    ['docker-compose.yml', 'image: postgres # why'],
    ['pnpm-workspace.yaml', '# why'],
    ['Dockerfile', 'RUN a &&# why'],
    ['prod.Dockerfile', '# why'],
    ['.env', '# why'],
    ['.env.example', '#! why'],
    ['.gitignore', '# why'],
    ['.dockerignore', '# why'],
    ['tsconfig.json', '{ // why\n}'],
    ['package.json', '{ "//": "why" }'],
  ])('finds the comment in %s: %s', (name, text) => {
    expect(findComments(name, text)).not.toEqual([])
  })

  it.each([
    ['ci.sh', '#!/bin/sh\necho done'],
    ['README.md', '[docs]: https://example.com/#top'],
    ['package.json', '{ "name": "a" }'],
  ])('passes %s without comments: %s', (name, text) => {
    expect(findComments(name, text)).toEqual([])
  })

  it('treats every # in a file where # starts comments as one, even inside quotes', () => {
    expect(findComments('docker-compose.yml', 'color: "#fff"')).not.toEqual([])
  })

  it('leaves TypeScript and JavaScript to ESLint', () => {
    expect(findComments('main.ts', '// why')).toEqual([])
    expect(findComments('load.mjs', '// why')).toEqual([])
  })

  it('refuses a file type it has no rule for', () => {
    expect(findComments('postgresql.conf', 'max_connections = 100')).toEqual(['no comment rule for this file type'])
  })
})
