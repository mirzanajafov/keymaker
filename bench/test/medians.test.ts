import { describe, expect, it } from 'vitest'
import { medianOf, type Session, sessionOf } from '../src/medians.ts'

const walk = { world: 'depth-8', subject: 'allowed', switches: { checkCaches: false, groupMode: 'walk' } }
const spiceDb = { ...walk, spiceDb: { transport: 'grpc', setup: 'matched' } }
const p50 = ['client', 'p50Ms']

function aCell(check: object, p50Ms: number, { contaminated = false, valid = true } = {}) {
  return {
    run: { check },
    contaminated,
    attempts: [
      { valid: true, client: { p50Ms: 999 } },
      { valid, client: { p50Ms } },
    ],
  }
}

const aSession = (...cells: object[]): Session => sessionOf('e7s/2026-11-29/session-1.json', { cells })

describe('medians of the committed sessions', () => {
  it('takes the median of the sessions, each from the attempt its run counted', () => {
    const sessions = [aSession(aCell(walk, 7)), aSession(aCell(walk, 5)), aSession(aCell(walk, 9))]
    expect(medianOf(sessions, { check: walk }, p50)).toBe(7)
  })

  it('averages the middle two of an even number of sessions', () => {
    expect(medianOf([aSession(aCell(walk, 4)), aSession(aCell(walk, 6))], { check: walk }, p50)).toBe(5)
  })

  it('leaves out a contaminated run and a counted attempt that is not valid', () => {
    const sessions = [aSession(aCell(walk, 7, { contaminated: true }), aCell(walk, 8, { valid: false }))]
    expect(() => medianOf(sessions, { check: walk }, p50)).toThrow(/has 0 valid runs/)
  })

  it('takes a field the pattern sets to undefined as one the run must not have', () => {
    const sessions = [aSession(aCell(walk, 7), aCell(spiceDb, 3))]
    expect(medianOf(sessions, { check: { ...walk, spiceDb: undefined } }, p50)).toBe(7)
    expect(medianOf(sessions, { check: { spiceDb: { transport: 'grpc' } } }, p50)).toBe(3)
  })

  it('refuses a pattern that matches two runs in one session', () => {
    expect(() => medianOf([aSession(aCell(walk, 7), aCell(spiceDb, 3))], { check: walk }, p50)).toThrow(/has 2 valid runs/)
  })

  it('refuses a metric the counted attempt does not hold', () => {
    expect(() => medianOf([aSession(aCell(walk, 7))], { check: walk }, ['client', 'p99Ms'])).toThrow(/no number at client\.p99Ms/)
  })
})
