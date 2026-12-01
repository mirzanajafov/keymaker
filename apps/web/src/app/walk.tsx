import type { CheckAnswer, TraceNode } from '../server/keymaker.ts'
import { answerOf, questionOf, sourcesOf, summaryOf } from '../server/trace.ts'

function Step({ step, sandbox }: { step: TraceNode; sandbox: string }) {
  const sources = sourcesOf(step)
  return (
    <li>
      <code>{questionOf(step, sandbox)}</code> <strong>{answerOf(step, sandbox)}</strong>{' '}
      <span className="where">
        {sources.length > 0 ? `from ${sources.join(', ')}, ` : ''}
        {step.ms.toFixed(2)} ms
      </span>
      {step.children.length > 0 && (
        <ol>
          {step.children.map((child, place) => (
            <Step key={`${questionOf(child, sandbox)} ${String(place)}`} step={child} sandbox={sandbox} />
          ))}
        </ol>
      )}
    </li>
  )
}

export function Walk({ answer, sandbox }: { answer: CheckAnswer; sandbox: string }) {
  return (
    <section className="walk">
      <h2>The check that answered</h2>
      <p className="summary">{summaryOf(answer)}</p>
      {answer.trace !== undefined && (
        <ol className="steps">
          <Step step={answer.trace} sandbox={sandbox} />
        </ol>
      )}
    </section>
  )
}
