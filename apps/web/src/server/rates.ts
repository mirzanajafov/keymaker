import type { Rate } from './rate-limit.ts'

const minute = 60_000
const hour = 60 * minute

export const openRate: Rate = { limit: 10, windowMs: hour }
export const sessionWriteRate: Rate = { limit: 60, windowMs: minute }
export const addressWriteRate: Rate = { limit: 600, windowMs: hour }
export const sessionPlayRate: Rate = { limit: 10, windowMs: minute }
export const addressPlayRate: Rate = { limit: 60, windowMs: hour }
export const pageLoadRate: Rate = { limit: 120, windowMs: minute }
