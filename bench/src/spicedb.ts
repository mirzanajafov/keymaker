import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import type { Writable } from 'node:stream'
import { v1 } from '@authzed/authzed-node'
import { parseCheck } from '@keymaker/service/api/requests'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import type { SubjectRef, Tuple } from '@keymaker/service/store/tuples'
import type { BuildTarget, ServiceForLoading } from './templates.ts'
import type { Question } from './worlds.ts'

export const spiceDbAddress = '127.0.0.1:3175'
const relationshipsPerMessage = 1000
export const bulkImportEnvironment = { SPICEDB_STREAMING_API_RESPONSE_DELAY_TIMEOUT: '10m' }

const fullyConsistent = v1.Consistency.create({ requirement: { oneofKind: 'fullyConsistent', fullyConsistent: true } })

const objectOf = (type: string, id: string) => v1.ObjectReference.create({ objectType: type, objectId: id })
const subjectOf = ({ type, id, relation }: SubjectRef) => v1.SubjectReference.create({ object: objectOf(type, id), optionalRelation: relation })

export function relationshipOf({ objectType, objectId, relation, subjectType, subjectId, subjectRelation }: Tuple): v1.Relationship {
  return v1.Relationship.create({
    resource: objectOf(objectType, objectId),
    relation,
    subject: subjectOf({ type: subjectType, id: subjectId, relation: subjectRelation }),
  })
}

export const spiceDbClient = (token: string, address = spiceDbAddress) => v1.NewClient(token, address, v1.ClientSecurity.INSECURE_PLAINTEXT_CREDENTIALS)

function* messagesOf(tuples: Iterable<Tuple>): Generator<v1.Relationship[]> {
  let message: v1.Relationship[] = []
  for (const tuple of tuples) {
    message.push(relationshipOf(tuple))
    if (message.length === relationshipsPerMessage) {
      yield message
      message = []
    }
  }
  if (message.length > 0) yield message
}

export interface BulkImporter {
  importBulkRelationships(answered: (error: Error | null, response?: v1.ImportBulkRelationshipsResponse) => void): Writable
}

function openImport(client: BulkImporter) {
  const { promise, resolve, reject } = Promise.withResolvers<v1.ImportBulkRelationshipsResponse>()
  const call = client.importBulkRelationships((error, response) => {
    if (response === undefined) reject(error ?? new Error('the bulk import ended without an answer'))
    else resolve(response)
  })
  return { call, answer: promise }
}

export async function importRelationships(client: BulkImporter, tuples: Iterable<Tuple>): Promise<number> {
  const { call, answer } = openImport(client)
  let sent = 0
  for (const relationships of messagesOf(tuples)) {
    sent += relationships.length
    if (!call.write(v1.ImportBulkRelationshipsRequest.create({ relationships }))) await Promise.race([once(call, 'drain'), answer])
  }
  call.end()
  const { numLoaded } = await answer
  if (Number(numLoaded) !== sent) throw new Error(`SpiceDB loaded ${numLoaded} of the ${String(sent)} relationships sent`)
  return sent
}

export function loadIntoSpiceDb(service: ServiceForLoading, token: string, tuples: () => Iterable<Tuple>): (target: BuildTarget) => Promise<void> {
  return async (target) => {
    try {
      const client = spiceDbClient(token, await service.start(target))
      try {
        await client.promises.writeSchema(v1.WriteSchemaRequest.create({ schema: await readFile(documentsSchemaFile, 'utf8') }))
        await importRelationships(client, tuples())
      } finally {
        client.close()
      }
    } finally {
      await service.stop()
    }
  }
}

export async function allowedBy(client: v1.ZedClientInterface, question: Question): Promise<boolean> {
  const { objectType, objectId, permission, subject } = parseCheck(question).question
  const { permissionship } = await client.promises.checkPermission(
    v1.CheckPermissionRequest.create({
      resource: objectOf(objectType, objectId),
      permission,
      subject: subjectOf(subject),
      consistency: fullyConsistent,
    }),
  )
  if (permissionship === v1.CheckPermissionResponse_Permissionship.HAS_PERMISSION) return true
  if (permissionship === v1.CheckPermissionResponse_Permissionship.NO_PERMISSION) return false
  throw new Error(`SpiceDB answered ${question.resource}#${question.permission}@${question.subject} with permissionship ${String(permissionship)}`)
}

export async function touchInSpiceDb(client: v1.ZedClientInterface, tuples: readonly Tuple[]): Promise<void> {
  await client.promises.writeRelationships(
    v1.WriteRelationshipsRequest.create({
      updates: tuples.map((tuple) => v1.RelationshipUpdate.create({ operation: v1.RelationshipUpdate_Operation.TOUCH, relationship: relationshipOf(tuple) })),
    }),
  )
}

export async function documentsHeld(client: v1.ZedClientInterface, idPrefix: string): Promise<Tuple[]> {
  const responses = await client.promises.readRelationships(
    v1.ReadRelationshipsRequest.create({
      consistency: fullyConsistent,
      relationshipFilter: v1.RelationshipFilter.create({ resourceType: 'document', optionalResourceIdPrefix: idPrefix }),
    }),
  )
  return responses.map(({ relationship }) => {
    const resource = relationship?.resource
    const subject = relationship?.subject?.object
    if (relationship === undefined || resource === undefined || subject === undefined)
      throw new Error('SpiceDB read back a relationship without its resource or subject')
    return {
      objectType: resource.objectType,
      objectId: resource.objectId,
      relation: relationship.relation,
      subjectType: subject.objectType,
      subjectId: subject.objectId,
      subjectRelation: relationship.subject?.optionalRelation ?? '',
    }
  })
}
