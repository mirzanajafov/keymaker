import { askerFor, phasesOf, questionFrom } from './client.ts'
import { measuredOptions, summarize } from './measured.ts'
import { targetFromSettings } from './target.ts'

const target = targetFromSettings()

export const { connect, edgeBefore, edgeAfter } = phasesOf(target)

export const ask = askerFor(target, questionFrom(''))

export const options = measuredOptions('ask', target.protocol)
export const handleSummary = summarize(target.protocol)
