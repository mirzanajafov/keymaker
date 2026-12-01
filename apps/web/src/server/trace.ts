import { decodeZookie } from '@keymaker/zookie'
import type { CheckAnswer, TraceNode } from './keymaker.ts'

const sources: readonly (readonly [label: string, answered: (step: TraceNode) => boolean])[] = [
  ['a tuple', (step) => step.direct.length > 0],
  ['the answer cache', (step) => step.cached.length > 0],
  ['a check in flight', (step) => step.joined.length > 0],
  ['the read cache', (step) => step.readCached.length > 0],
  ['a read in flight', (step) => step.readJoined.length > 0],
  ['the group index', (step) => step.index === 'covered'],
  ['a walk while the group index catches up', (step) => step.index === 'behind'],
  ['a walk below the pruned group index', (step) => step.index === 'pruned'],
  ['the group query', (step) => step.cte],
  ['a cut cycle', (step) => step.cut.length > 0],
]

const fromACache = (step: TraceNode): boolean => step.cached.length > 0 || step.readCached.length > 0

function stepsOf(step: TraceNode): TraceNode[] {
  return [step, ...step.children.flatMap(stepsOf)]
}

export function sourcesOf(step: TraceNode): string[] {
  return sources.filter(([, answered]) => answered(step)).map(([label]) => label)
}

export function summaryOf(answer: CheckAnswer): string {
  const verdict = `${answer.allowed ? 'allowed' : 'denied'} at revision ${String(decodeZookie(answer.checkedAt).revision)}`
  if (answer.trace === undefined) return verdict
  const steps = stepsOf(answer.trace)
  const counted = `${String(steps.filter(fromACache).length)} of ${String(steps.length)} ${steps.length === 1 ? 'step' : 'steps'} from a cache`
  return `${verdict} in ${answer.trace.ms.toFixed(1)} ms, ${counted}`
}

function withoutSandbox(id: string, sandbox: string): string {
  return id.startsWith(`${sandbox}/`) ? id.slice(sandbox.length + 1) : id
}

export function questionOf(step: TraceNode, sandbox: string): string {
  const objects = step.objectIds.map((id) => withoutSandbox(id, sandbox))
  const named = objects.join(', ')
  return `${step.type}:${objects.length > 1 ? `{${named}}` : named}#${step.relation}`
}

export function answerOf(step: TraceNode, sandbox: string): string {
  if (step.allowed.length === 0) return 'no'
  if (step.allowed.length === step.objectIds.length) return 'yes'
  return `yes for ${step.allowed.map((id) => withoutSandbox(id, sandbox)).join(', ')}`
}
