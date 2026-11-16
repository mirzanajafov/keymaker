import { readFile } from 'node:fs/promises'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { deserialize } from './history.ts'
import { verify } from './verify.ts'

const [file] = process.argv.slice(2)
if (file === undefined) throw new Error('usage: reverify.ts <recorded history>')
const schema = compileSchema(await readFile(documentsSchemaFile, 'utf8'))
const { violations, coverage } = verify(schema, deserialize(await readFile(file, 'utf8')))
console.info(JSON.stringify(coverage))
for (const { message } of violations) console.info(message)
process.exitCode = violations.length > 0 ? 1 : 0
