import { askerFor, phasesOf, questionFrom, toggledWriter } from './client.ts'
import { churnModeOf, churnModes, churnUpdates } from './keys.ts'
import { churnOptions, setting, summarizeChurn } from './measured.ts'
import { keymaker } from './service.ts'

const service = keymaker()
const asked = setting('CHURN')
const mode = churnModeOf(asked)
if (mode === undefined) throw new Error(`CHURN must be one of ${churnModes.join(', ')}, got "${asked}"`)
const group = setting('CHURN_GROUP')

export const { edgeBefore, edgeAfter } = phasesOf(service)

export const options = churnOptions()
export const handleSummary = summarizeChurn
export const ask = askerFor(service, questionFrom(''))
export const askDenied = askerFor(service, questionFrom('DENIED_'))
export const write = toggledWriter(service, (present) => churnUpdates(mode, __VU, group, present))
