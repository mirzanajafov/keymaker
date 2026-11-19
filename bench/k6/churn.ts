import { churnModeOf, churnModes, churnUpdates } from './keys.ts'
import { churnOptions, setting, summarizeChurn } from './measured.ts'
import { askerFor, questionFrom, toggledWriter } from './service.ts'

export { edgeAfter, edgeBefore } from './service.ts'

const asked = setting('CHURN')
const mode = churnModeOf(asked)
if (mode === undefined) throw new Error(`CHURN must be one of ${churnModes.join(', ')}, got "${asked}"`)
const group = setting('CHURN_GROUP')

export const options = churnOptions()
export const handleSummary = summarizeChurn
export const ask = askerFor(questionFrom(''))
export const askDenied = askerFor(questionFrom('DENIED_'))
export const write = toggledWriter((present) => churnUpdates(mode, __VU, group, present))
