import { basename } from 'node:path'

interface CommentRule {
  name: RegExp
  comment: RegExp
  shebang?: true
}

const lintedByEslint = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/
const generatedData = /^bench\/results\//
const dataWithoutCommentSyntax = /\.(log|events)$/

const rules: CommentRule[] = [
  { name: /\.sql$/, comment: /--|\/\*/ },
  { name: /\.zed$/, comment: /\/\/|\/\*/ },
  { name: /\.md$/, comment: /<!--|^ {0,3}\[[^\]]*\]:\s*(#|<>)/ },
  { name: /\.sh$/, comment: /#/, shebang: true },
  { name: /\.ya?ml$|Dockerfile|^\.env|^\.(gitignore|dockerignore|prettierignore|gitattributes)$/, comment: /#/ },
]

export function findComments(path: string, text: string): string[] {
  const name = basename(path)
  if (lintedByEslint.test(name)) return []
  if (generatedData.test(path) && dataWithoutCommentSyntax.test(name)) return []
  if (name.endsWith('.json')) return jsonComments(text)
  if (name.endsWith('.jsonl')) return jsonLinesComments(text)
  const rule = rules.find((candidate) => candidate.name.test(name))
  if (!rule) return ['no comment rule for this file type']
  return text
    .split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line, number }) => !(rule.shebang && number === 1 && /^#![^#]*$/.test(line)) && rule.comment.test(line))
    .map(({ line, number }) => `line ${String(number)}: ${line.trim()}`)
}

function jsonLinesComments(text: string): string[] {
  return text.split('\n').flatMap((line, index) => (line.trim() === '' ? [] : jsonComments(line).map((problem) => `line ${String(index + 1)}: ${problem}`)))
}

function jsonComments(text: string): string[] {
  const commentKeys: string[] = []
  try {
    JSON.parse(text, (key, value: unknown) => {
      if (key.startsWith('//')) commentKeys.push(key)
      return value
    })
  } catch {
    return ['not strict JSON, so it may hold comments']
  }
  return commentKeys.map((key) => `a "${key}" key, which is a comment written as JSON`)
}
