import { describe, expect, it } from 'vitest'
import { findComments } from '../comments.ts'

const commentsIn = (path: string, text: string) => findComments(path, Buffer.from(text))

describe('the comment check', () => {
  it.each([
    ['0001_revision_head.sql', 'SELECT 1 -- why'],
    ['0001_revision_head.sql', '/* why */'],
    ['documents.zed', 'relation owner: user // why'],
    ['documents.zed', '/** why */'],
    ['globals.css', 'body { margin: 0 } /* why */'],
    ['icon.svg', '<svg><!-- why --></svg>'],
    ['icon.svg', '<style>svg { stroke: #000 } /* why */</style>'],
    ['README.md', '<!-- why -->'],
    ['README.md', '[//]: # (why)'],
    ['README.md', '   [//]: # (why)'],
    ['ci.sh', '#!/bin/sh # why'],
    ['ci.sh', 'pnpm install;# why'],
    ['ci.sh', 'pnpm test&&# why'],
    ['docker-compose.yml', 'image: postgres # why'],
    ['pnpm-workspace.yaml', '# why'],
    ['process-rss.awk', 'NR > 1 { print } # why'],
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
    expect(commentsIn(path, text)).not.toEqual([])
  })

  it.each([
    ['ci.sh', '#!/bin/sh\necho done'],
    ['README.md', '[docs]: https://example.com/#top'],
    ['package.json', '{ "name": "a" }'],
    ['globals.css', 'a[href^="https://"] { color: inherit }'],
    ['samples.jsonl', '{ "minute": 1 }\n{ "minute": 2 }\n'],
    ['bench/results/e8/2026-11-30/long-run-samples.log', '2026-11-30T18:23:00Z driver_memory=408.4MiB'],
    ['bench/results/e8/2026-11-30/long-run-memory.events', 'low 0\noom_kill 0\n'],
  ])('passes %s without comments: %s', (path, text) => {
    expect(commentsIn(path, text)).toEqual([])
  })

  it('names the line of a JSON Lines file that holds a comment key', () => {
    expect(commentsIn('samples.jsonl', '{ "minute": 1 }\n{ "//": "why" }\n')).toEqual(['line 2: a "//" key, which is a comment written as JSON'])
  })

  it('names the line of a JSON Lines file that is not strict JSON', () => {
    expect(commentsIn('samples.jsonl', '{ "minute": 1 }\n\n{ "minute": 2 } // why\n')).toEqual(['line 3: not strict JSON, so it may hold comments'])
  })

  it('skips the blank and whitespace-only lines of a JSON Lines file', () => {
    expect(commentsIn('samples.jsonl', '{ "minute": 1 }\r\n\r\n  \t\n{ "minute": 2 }\r\n')).toEqual([])
  })

  it('takes .log and .events files as data only under bench/results', () => {
    expect(commentsIn('bench/results/e8/2026-11-30/long-run-samples.log', 'driver_memory=408.4MiB # not a comment')).toEqual([])
    expect(commentsIn('apps/keymaker/server.log', 'driver_memory=408.4MiB')).toEqual(['no comment rule for this file type'])
    expect(commentsIn('memory.events', 'low 0')).toEqual(['no comment rule for this file type'])
  })

  it('treats every # in a file where # starts comments as one, even inside quotes', () => {
    expect(commentsIn('docker-compose.yml', 'color: "#fff"')).not.toEqual([])
  })

  it('leaves TypeScript and JavaScript to ESLint', () => {
    expect(commentsIn('main.ts', '// why')).toEqual([])
    expect(commentsIn('load.mjs', '// why')).toEqual([])
  })

  it('refuses a file type it has no rule for', () => {
    expect(commentsIn('postgresql.conf', 'max_connections = 100')).toEqual(['no comment rule for this file type'])
  })

  it('passes a PNG that holds only image chunks', () => {
    expect(findComments('race-light.png', aPng())).toEqual([])
  })

  it('finds each text chunk in a PNG, where an image keeps its comments', () => {
    expect(findComments('race-light.png', aPng('tEXt', 'iTXt'))).toEqual([
      'a text chunk (tEXt), which can hold a comment',
      'a text chunk (iTXt), which can hold a comment',
    ])
  })

  it('refuses a .png file that is not a PNG', () => {
    expect(commentsIn('race-light.png', 'why')).toEqual(['not a PNG file'])
  })
})

function aPng(...textChunks: string[]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    return Buffer.concat([length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)])
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.alloc(13)),
    ...textChunks.map((type) => chunk(type, Buffer.from('Comment\0why', 'latin1'))),
    chunk('IDAT', Buffer.alloc(16)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
