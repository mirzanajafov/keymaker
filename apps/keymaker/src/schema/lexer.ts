import { type Position, SchemaError } from './schema-error.ts'

export interface Token {
  kind: 'name' | 'symbol' | 'end'
  text: string
  at: Position
}

export interface Tokens {
  list: Token[]
  end: Token
}

const byteOrderMark = '\uFEFF'
const visible = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u

function describeCharacter(character: string): string {
  if (visible.test(character)) return `'${character}'`
  return `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`
}

export function tokenize(source: string): Tokens {
  const text = source.startsWith(byteOrderMark) ? source.slice(byteOrderMark.length) : source
  const tokenPattern = /([ \t]+)|(\r?\n)|(->|[{}():|#=+&-])|([A-Za-z0-9_]+)/y
  const tokens: Token[] = []
  let line = 1
  let lineStart = 0
  while (tokenPattern.lastIndex < text.length) {
    const start = tokenPattern.lastIndex
    const at = { line, column: start - lineStart + 1 }
    const match = tokenPattern.exec(text)
    if (!match) {
      const [character = ''] = text.slice(start, start + 2)
      throw new SchemaError([{ at, message: `unexpected character ${describeCharacter(character)}` }])
    }
    const [matched, space, newline, symbol] = match
    if (newline !== undefined) {
      line += 1
      lineStart = tokenPattern.lastIndex
    } else if (space === undefined) {
      tokens.push({ kind: symbol === undefined ? 'name' : 'symbol', text: matched, at })
    }
  }
  return { list: tokens, end: { kind: 'end', text: '', at: { line, column: text.length - lineStart + 1 } } }
}
