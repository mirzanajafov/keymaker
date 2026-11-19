import { churnMode, churnUpdates } from './keys.ts'
import { churnOptions, setting, summarizeChurn } from './measured.ts'
import { askerFor, toggledWriter } from './service.ts'

export { ask, edgeAfter, edgeBefore } from './service.ts'

const mode = churnMode(setting('CHURN'))
const group = setting('CHURN_GROUP')

export const options = churnOptions()
export const handleSummary = summarizeChurn
export const askDenied = askerFor('DENIED_', false)
export const write = toggledWriter((present) => churnUpdates(mode, __VU, group, present))
