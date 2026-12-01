import { decodeZookie } from '@keymaker/zookie'
import type { CheckAnswer, TraceNode } from './keymaker.ts'
import { shortNameOf } from './names.ts'

export interface ShownStep {
  question: string
  answer: string
  where: string
  children: ShownStep[]
}

export interface ShownWalk {
  summary: string
  root: ShownStep | undefined
}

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

export function questionOf(step: TraceNode, sandbox: string): string {
  const objects = step.objectIds.map((id) => shortNameOf(sandbox, id))
  const named = objects.join(', ')
  return `${step.type}:${objects.length > 1 ? `{${named}}` : named}#${step.relation}`
}

export function answerOf(step: TraceNode, sandbox: string): string {
  if (step.allowed.length === 0) return 'no'
  if (step.allowed.length === step.objectIds.length) return 'yes'
  return `yes for ${step.allowed.map((id) => shortNameOf(sandbox, id)).join(', ')}`
}

function shownStepOf(step: TraceNode, sandbox: string): ShownStep {
  const sources = sourcesOf(step)
  return {
    question: questionOf(step, sandbox),
    answer: answerOf(step, sandbox),
    where: `${sources.length > 0 ? `from ${sources.join(', ')}, ` : ''}${step.ms.toFixed(2)} ms`,
    children: step.children.map((child) => shownStepOf(child, sandbox)),
  }
}

export function shownWalkOf(answer: CheckAnswer, sandbox: string): ShownWalk {
  return { summary: summaryOf(answer), root: answer.trace === undefined ? undefined : shownStepOf(answer.trace, sandbox) }
}
