export function listIn<T>(dir: string, file: string, is: (item: unknown) => item is T): T[] {
  const parsed: unknown = JSON.parse(open(`${dir}/${file}`))
  if (!Array.isArray(parsed) || !parsed.every(is)) throw new Error(`${dir}/${file} isn't the list the runner writes`)
  return parsed
}

export function itemAt<T>(items: readonly T[], index: number): T {
  const item = items[index]
  if (item === undefined) throw new Error(`there is no item ${String(index)} among ${String(items.length)}`)
  return item
}

export const isAnswer = (item: unknown): item is boolean => typeof item === 'boolean'

export const isSample = (item: unknown): item is boolean | null => item === null || isAnswer(item)
