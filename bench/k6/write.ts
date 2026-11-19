import { writeUpdates } from './keys.ts'
import { numberSetting, summarizeWrites, writeOptions } from './measured.ts'
import { askerFor, questionFrom, toggledWriter } from './service.ts'

export { edgeAfter, edgeBefore } from './service.ts'

const tuples = numberSetting('TUPLES')

export const options = writeOptions()
export const handleSummary = summarizeWrites
export const ask = askerFor(questionFrom(''))
export const write = toggledWriter((present) => writeUpdates(__VU, tuples, present))
