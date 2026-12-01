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
    ['samples.jsonl', '{ "minute": 1 }\n{ "minute": 2 } // why'],
  ])('finds the comment in %s: %s', (path, text) => {
    expect(findComments(path, text)).not.toEqual([])
  })

  it.each([
    ['ci.sh', '#!/bin/sh\necho done'],
    ['README.md', '[docs]: https://example.com/#top'],
    ['package.json', '{ "name": "a" }'],
    ['samples.jsonl', '{ "minute": 1 }\n{ "minute": 2 }\n'],
    ['bench/results/e8/2026-11-30/long-run-samples.log', '2026-11-30T18:23:00Z driver_memory=408.4MiB'],
    ['bench/results/e8/2026-11-30/long-run-memory.events', 'low 0\noom_kill 0\n'],
  ])('passes %s without comments: %s', (path, text) => {
    expect(findComments(path, text)).toEqual([])
  })

  it('names the line of a JSON Lines file that holds a comment key', () => {
    expect(findComments('samples.jsonl', '{ "minute": 1 }\n{ "//": "why" }\n')).toEqual(['line 2: a "//" key, which is a comment written as JSON'])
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
