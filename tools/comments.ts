import { basename } from 'node:path'

interface CommentRule {
  name: RegExp
  comment: RegExp
  shebang?: true
}

const lintedByEslint = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/
const generatedDataFolder = 'bench/results/'
const dataWithoutCommentSyntax = /\.(log|events)$/
const license = 'LICENSE'
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const pngImageChunkTypes = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'pHYs', 'gAMA', 'cHRM', 'sRGB', 'sBIT', 'bKGD'])

const rules: CommentRule[] = [
  { name: /\.sql$/, comment: /--|\/\*/ },
  { name: /\.zed$/, comment: /\/\/|\/\*/ },
  { name: /\.css$/, comment: /\/\*/ },
  { name: /\.svg$/, comment: /<!--|\/\*/ },
  { name: /\.md$/, comment: /<!--|^ {0,3}\[[^\]]*\]:\s*(#|<>)/ },
  { name: /\.sh$/, comment: /#/, shebang: true },
  { name: /\.ya?ml$|\.awk$|Dockerfile|^\.env|^\.(gitignore|dockerignore|prettierignore|gitattributes)$/, comment: /#/ },
]

export function findComments(path: string, content: Buffer): string[] {
  const name = basename(path)
  if (lintedByEslint.test(name)) return []
  if (path.startsWith(generatedDataFolder) && dataWithoutCommentSyntax.test(name)) return []
  if (path === license) return []
  if (name.endsWith('.png')) return pngProblems(content)
  const text = content.toString('utf8')
  if (name.endsWith('.json')) return jsonComments(text)
  if (name.endsWith('.jsonl')) return jsonLinesComments(text)
  const rule = rules.find((candidate) => candidate.name.test(name))
  if (!rule) return ['no comment rule for this file type']
  return problemsByLine(text, (line, number) => {
    const isShebang = rule.shebang && number === 1 && /^#![^#]*$/.test(line)
    return !isShebang && rule.comment.test(line) ? [line.trim()] : []
  })
}

function pngProblems(png: Buffer): string[] {
  if (!png.subarray(0, pngSignature.length).equals(pngSignature)) return ['not a PNG file']
  const problems: string[] = []
  let at = pngSignature.length
  while (at + 8 <= png.length) {
    const type = png.toString('latin1', at + 4, at + 8)
    const end = at + 12 + png.readUInt32BE(at)
    if (end > png.length) return [...problems, `a chunk of type ${type} that runs past the end of the file`]
    if (!pngImageChunkTypes.has(type)) problems.push(`a chunk of type ${type}, which an image does not need and which can hold a comment`)
    if (type === 'IEND') return end === png.length ? problems : [...problems, 'data after the IEND chunk']
    at = end
  }
  return [...problems, 'no IEND chunk at the end']
}

function jsonLinesComments(text: string): string[] {
  return problemsByLine(text, (line) => (line.trim() === '' ? [] : jsonComments(line)))
}

function problemsByLine(text: string, problemsIn: (line: string, number: number) => string[]): string[] {
  return text.split('\n').flatMap((line, index) => {
    const number = index + 1
    return problemsIn(line, number).map((problem) => `line ${String(number)}: ${problem}`)
  })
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
