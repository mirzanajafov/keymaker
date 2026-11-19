import { writeUpdates } from './keys.ts'
import { setting, summarizeWrites, writeOptions } from './measured.ts'
import { toggledWriter } from './service.ts'

export { ask, edgeAfter, edgeBefore } from './service.ts'

const tuples = Number(setting('TUPLES'))

export const options = writeOptions()
export const handleSummary = summarizeWrites
export const write = toggledWriter((present) => writeUpdates(__VU, tuples, present))
