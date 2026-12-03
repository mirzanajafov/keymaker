import { fileURLToPath } from 'node:url'

export interface SessionRoots {
  results: string
  raw: string
  archive: string
}

export const rawRoot = fileURLToPath(new URL('../raw/', import.meta.url))
export const roots: SessionRoots = { results: fileURLToPath(new URL('../results/', import.meta.url)), raw: rawRoot, archive: 'D:\\keymaker-raw\\' }

export const sessionFile = /session-(\d+)\.json$/
export const rawPath = (dir: string) => `${rawRoot}${dir}/`
export const isMissing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT'
