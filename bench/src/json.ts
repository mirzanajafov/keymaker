export function fieldsOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? { ...value } : {}
}

export function numberIn(fields: Record<string, unknown>, name: string, what: string): number {
  const value = fields[name]
  if (typeof value !== 'number') throw new Error(`${what} has no number ${name}: ${JSON.stringify(fields)}`)
  return value
}
