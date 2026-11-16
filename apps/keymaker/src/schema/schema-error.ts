export interface Position {
  line: number
  column: number
}

export interface SchemaProblem {
  at: Position
  message: string
}

export function where({ line, column }: Position): string {
  return `${String(line)}:${String(column)}`
}

export class SchemaError extends Error {
  constructor(readonly problems: readonly SchemaProblem[]) {
    super(problems.map(({ at, message }) => `${where(at)}: ${message}`).join('\n'))
    this.name = 'SchemaError'
  }
}
