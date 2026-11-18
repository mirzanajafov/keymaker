import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { checkArchiveRoom, moveToArchive } from './archive.ts'
import { experiment } from './experiments.ts'
import { withLab } from './lab.ts'
import { archiveRoot, rawPath } from './paths.ts'
import { withSampling } from './sampling.ts'
import { keepSession, runSession, sessionHistory } from './session.ts'
import { refuseLeftovers } from './stopped.ts'

const { values } = parseArgs({ options: { experiment: { type: 'string' } } })
if (values.experiment === undefined) throw new Error('usage: run-session.ts --experiment <name>')
const chosen = experiment(values.experiment)
await checkArchiveRoom(archiveRoot)
const history = await sessionHistory(chosen.name)
const record = await withLab((lab) => withSampling((sampling) => runSession(lab, sampling, chosen, history)))
await refuseLeftovers()
const kept = await keepSession(record)
const archived = await moveToArchive(rawPath(record.dir), join(archiveRoot, record.dir))
console.info(
  `session ${String(record.session)} of ${record.experiment} ${record.stood ? 'stood' : 'was sent back'}: ${kept}, ${String(archived)} raw files moved to ${join(archiveRoot, record.dir)}`,
)
if (!record.stood) throw new Error(['the session was sent back:', ...record.problems].join('\n- '))
