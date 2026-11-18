import { fileURLToPath } from 'node:url'

export const rawRoot = fileURLToPath(new URL('../raw/', import.meta.url))
export const resultsRoot = fileURLToPath(new URL('../results/', import.meta.url))
export const archiveRoot = 'D:\\keymaker-raw\\'

export const rawPath = (dir: string) => `${rawRoot}${dir}/`
