import { askerFor, phasesOf, questionFrom, toggledWriter } from './client.ts'
import { writeUpdates } from './keys.ts'
import { countSetting, summarizeWrites, writeOptions } from './measured.ts'
import { keymaker } from './service.ts'

const service = keymaker()
const tuples = countSetting('TUPLES')

export const { edgeBefore, edgeAfter } = phasesOf(service)

export const options = writeOptions()
export const handleSummary = summarizeWrites
export const ask = askerFor(service, questionFrom(''))
export const write = toggledWriter(service, (present) => writeUpdates(__VU, tuples, present))
