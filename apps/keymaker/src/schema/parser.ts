import { type Token, type Tokens, tokenize } from './lexer.ts'
import { type Position, SchemaError } from './schema-error.ts'
import type { Definition, Member, Permission, Relation, Rewrite, Subject } from './schema.ts'

type Operator = '+' | '&' | '-'

const namePattern = /^[a-z][a-z0-9_]{1,62}[a-z0-9]$/
const spicedbKeywords = new Set(['definition', 'caveat', 'relation', 'permission', 'nil', 'with', 'self', 'expiration'])

export function parse(source: string): Definition[] {
  return new Parser(tokenize(source)).definitions()
}

function isOperator(text: string): text is Operator {
  return text === '+' || text === '&' || text === '-'
}

function describe(token: Token): string {
  return token.kind === 'end' ? 'the end of the schema' : `'${token.text}'`
}

function problemAt(token: Token, message: string): SchemaError {
  return new SchemaError([{ at: token.at, message }])
}

class Parser {
  private index = 0

  constructor(private readonly tokens: Tokens) {}

  definitions(): Definition[] {
    const definitions: Definition[] = []
    while (this.peek().kind !== 'end') {
      this.keyword('definition')
      const { name, at } = this.name()
      this.symbol('{')
      const members: Member[] = []
      while (!this.accept('}')) members.push(this.member())
      definitions.push({ name, members, at })
    }
    return definitions
  }

  private member(): Member {
    if (this.acceptKeyword('relation')) return this.relation()
    if (this.acceptKeyword('permission')) return this.permission()
    throw this.unexpected("'relation', 'permission' or '}'")
  }

  private relation(): Relation {
    const { name, at } = this.name()
    this.symbol(':')
    const subjects = [this.subject()]
    while (this.accept('|')) subjects.push(this.subject())
    return { kind: 'relation', name, subjects, at }
  }

  private subject(): Subject {
    const { name: type, at } = this.name()
    const relation = this.accept('#') ? this.name().name : undefined
    return { type, relation, at }
  }

  private permission(): Permission {
    const { name, at } = this.name()
    this.symbol('=')
    return { kind: 'permission', name, rewrite: this.expression(), at }
  }

  private expression(): Rewrite {
    const first = this.operand()
    const operator = this.operator()
    if (operator === undefined) return first
    this.index += 1
    if (operator === '-') {
      const exclusion: Rewrite = { kind: 'exclusion', base: first, subtracted: this.operand() }
      this.refuseAnotherOperator(operator)
      return exclusion
    }
    const children = [first, this.operand()]
    while (this.operator() === operator) {
      this.index += 1
      children.push(this.operand())
    }
    this.refuseAnotherOperator(operator)
    return { kind: operator === '+' ? 'union' : 'intersection', children }
  }

  private refuseAnotherOperator(operator: Operator): void {
    const next = this.operator()
    if (next === undefined) return
    throw problemAt(
      this.peek(),
      next === operator
        ? "a second '-' needs parentheses, as in (a - b) - c, so the grouping is never left to the parser"
        : `'${operator}' and '${next}' need parentheses to be mixed, so the meaning never depends on operator precedence`,
    )
  }

  private operand(): Rewrite {
    if (this.accept('(')) {
      const inner = this.expression()
      this.symbol(')')
      return inner
    }
    if (this.peek().kind !== 'name') throw this.unexpected("a name or '('")
    const { name, at } = this.name()
    if (!this.accept('->')) return { kind: 'computed', name, at }
    const target = this.name()
    if (this.lookingAt('->')) {
      throw problemAt(
        this.peek(),
        `arrows are one step, so instead of ${name}->${target.name}->... add a permission for the next step to the type ${name} reaches`,
      )
    }
    return { kind: 'arrow', tupleset: name, target: target.name, at, targetAt: target.at }
  }

  private operator(): Operator | undefined {
    const { kind, text } = this.peek()
    return kind === 'symbol' && isOperator(text) ? text : undefined
  }

  private name(): { name: string; at: Position } {
    const token = this.peek()
    if (token.kind !== 'name') throw this.unexpected('a name')
    if (!namePattern.test(token.text)) {
      throw problemAt(
        token,
        `'${token.text}' is not a valid name: names have 3 to 64 lowercase letters, digits and underscores, start with a letter and end with a letter or digit`,
      )
    }
    if (spicedbKeywords.has(token.text)) throw problemAt(token, `'${token.text}' is a keyword of SpiceDB's schema language, so it can't be a name`)
    this.index += 1
    return { name: token.text, at: token.at }
  }

  private keyword(word: string): void {
    if (!this.acceptKeyword(word)) throw this.unexpected(`'${word}'`)
  }

  private acceptKeyword(word: string): boolean {
    const { kind, text } = this.peek()
    if (kind !== 'name' || text !== word) return false
    this.index += 1
    return true
  }

  private symbol(symbol: string): void {
    if (!this.accept(symbol)) throw this.unexpected(`'${symbol}'`)
  }

  private accept(symbol: string): boolean {
    if (!this.lookingAt(symbol)) return false
    this.index += 1
    return true
  }

  private lookingAt(symbol: string): boolean {
    const { kind, text } = this.peek()
    return kind === 'symbol' && text === symbol
  }

  private peek(): Token {
    return this.tokens.list[this.index] ?? this.tokens.end
  }

  private unexpected(expected: string): SchemaError {
    return problemAt(this.peek(), `expected ${expected}, found ${describe(this.peek())}`)
  }
}
