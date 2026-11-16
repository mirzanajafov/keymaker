import { fileURLToPath } from 'node:url'

export const documentsSchemaFile = fileURLToPath(new URL('../../schemas/documents.zed', import.meta.url))
