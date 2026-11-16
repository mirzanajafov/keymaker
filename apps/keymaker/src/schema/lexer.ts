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

export function tokenize(source: string): Tokens {
  const tokenPattern = /(\s+)|(->|[{}():|#=+&-])|([A-Za-z0-9_]+)/y
  const tokens: Token[] = []
  let line = 1
  let lineStart = 0
  while (tokenPattern.lastIndex < source.length) {
    const start = tokenPattern.lastIndex
    const at = { line, column: start - lineStart + 1 }
    const match = tokenPattern.exec(source)
    if (!match) throw new SchemaError([{ at, message: `unexpected character '${source.charAt(start)}'` }])
    const [text, space, symbol] = match
    if (space === undefined) {
      tokens.push({ kind: symbol === undefined ? 'name' : 'symbol', text, at })
      continue
    }
    const newlines = space.split('\n').length - 1
    if (newlines > 0) {
      line += newlines
      lineStart = start + space.lastIndexOf('\n') + 1
    }
  }
  return { list: tokens, end: { kind: 'end', text: '', at: { line, column: source.length - lineStart + 1 } } }
}
