import { expect } from 'vitest'
import type { Coverage } from '../src/verify.ts'

export const notApplyingToTheIndex = ['cteAnswers']

export function expectCoverage(coverage: Coverage, notApplying: readonly string[]): void {
  for (const [counter, count] of Object.entries(coverage)) {
    if (notApplying.includes(counter)) expect(count, counter).toBe(0)
    else expect(count, counter).toBeGreaterThan(0)
  }
}
