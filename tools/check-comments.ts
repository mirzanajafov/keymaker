import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { findComments } from './comments.ts'

function* filesUnder(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* filesUnder(path)
    else yield path
  }
}

function filesToCheck(): string[] {
  if (!existsSync('.git')) return [...filesUnder('.')]
  const listed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' })
  return listed.split('\0').filter((file) => file !== '' && existsSync(file))
}

const found = filesToCheck().flatMap((file) => findComments(basename(file), readFileSync(file, 'utf8')).map((problem) => `${file}: ${problem}`))

if (found.length > 0) {
  console.error(['Comments found:', ...found].join('\n'))
  process.exitCode = 1
}
