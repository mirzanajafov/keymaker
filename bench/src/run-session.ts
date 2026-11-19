import { parseArgs } from 'node:util'
import { checkArchiveRoom } from './archive.ts'
import { experiment } from './experiments.ts'
import { withLab } from './lab.ts'
import { roots } from './paths.ts'
import { withSampling } from './sampling.ts'
import { keepingTheRecord, newSession, runSession, sessionHistory } from './session.ts'
import { refuseLeftovers } from './stopped.ts'

const { values } = parseArgs({ options: { experiment: { type: 'string' } } })
if (values.experiment === undefined) throw new Error('usage: run-session.ts --experiment <name>')
const chosen = experiment(values.experiment)
await checkArchiveRoom(roots.archive)
const record = newSession(chosen, await sessionHistory(chosen.name, roots))
const finished = await keepingTheRecord(
  record,
  roots,
  () =>
    withLab((lab) => withSampling((sampling) => runSession(lab, sampling, chosen, record)), {
      bare: chosen.runs.some((run) => 'empty' in run && run.empty === 'fastify'),
      bPrototype: chosen.runs.some((run) => 'write' in run && run.write.scheme === 'b'),
    }),
  refuseLeftovers,
)
console.info(`session ${String(record.session)} of ${record.experiment} ${record.stood ? 'stood' : 'was sent back'}: ${JSON.stringify(finished)}`)
if (!record.stood) throw new Error(['the session was sent back:', ...record.problems].join('\n- '))
