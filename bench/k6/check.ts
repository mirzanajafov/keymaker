import { measuredOptions, summarize } from './measured.ts'
import { askerFor, questionFrom } from './service.ts'

export { edgeAfter, edgeBefore } from './service.ts'

export const ask = askerFor(questionFrom(''))

export const options = measuredOptions('ask')
export const handleSummary = summarize
