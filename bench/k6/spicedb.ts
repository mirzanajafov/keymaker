import exec from 'k6/execution'
import http, { type Response } from 'k6/http'
import { Counter, Rate } from 'k6/metrics'
import { Client, type Response as GrpcResponse, StatusDeadlineExceeded, StatusOK } from 'k6/net/grpc'
import { readAtEdge, type Target } from './client.ts'
import type { Answer } from './keys.ts'
import { setting } from './measured.ts'
import { answerOf, checkRequestOf, writeRequestOf, writtenTokenOf } from './spicedb-messages.ts'

const timeout = '5s'
const requestTimedOut = 1050
const permissions = 'authzed.api.v1.PermissionsService'

const grpcAnswerIn = (response: GrpcResponse): Answer => (response.status === StatusOK ? answerOf(response.message) : 'failed')

const gatewayAnswerIn = (response: Response): Answer => (response.status === 200 ? answerOf(response.json()) : 'failed')

const authorization = () => `Bearer ${setting('SERVICE_TOKEN')}`

export function spiceDbGrpc(): Target {
  const address = setting('SPICEDB_GRPC')
  const metricsUrl = setting('SPICEDB_METRICS')
  const metadata = { authorization: authorization() }
  const client = new Client()
  const requests = new Counter('grpc_reqs')
  const failed = new Rate('grpc_req_failed')
  let connected = false
  const counted = (response: GrpcResponse, tags: Record<string, string>) => {
    requests.add(1, tags)
    failed.add(response.status !== StatusOK, tags)
    return response
  }
  const refuseUnconnected = () => {
    if (!connected) exec.test.abort(`VU ${String(exec.vu.idInTest)} reached ${exec.scenario.name} with no gRPC connection, so the connect phase missed it`)
  }
  const invoke = (method: string, request: object, tags: Record<string, string>) => {
    refuseUnconnected()
    return counted(client.invoke(`${permissions}/${method}`, request, { metadata, timeout, tags }), tags)
  }
  return {
    protocol: 'grpc',
    connect: () => {
      client.connect(address, { plaintext: true, reflect: true })
      connected = true
    },
    check: (question, asked, tags = {}) => grpcAnswerIn(invoke('CheckPermission', checkRequestOf(question, asked), tags)),
    checkAll: async (questions) => {
      refuseUnconnected()
      const responses = await Promise.all(
        questions.map((question) => client.asyncInvoke(`${permissions}/CheckPermission`, checkRequestOf(question, undefined), { metadata, timeout })),
      )
      return responses.map((response) => grpcAnswerIn(counted(response, {})))
    },
    write: (updates, tags) => {
      const response = invoke('WriteRelationships', writeRequestOf(updates), tags)
      const ok = response.status === StatusOK
      return { ok, writtenAt: ok ? writtenTokenOf(response.message) : undefined, timedOut: response.status === StatusDeadlineExceeded }
    },
    edge: (edge) => {
      readAtEdge(metricsUrl, {}, edge)
    },
  }
}

export function spiceDbHttp(): Target {
  const gatewayUrl = setting('SPICEDB_HTTP')
  const metricsUrl = setting('SPICEDB_METRICS')
  const headers = { 'content-type': 'application/json', authorization: authorization() }
  const checkUrl = `${gatewayUrl}/v1/permissions/check`
  return {
    protocol: 'http',
    connect: () => undefined,
    check: (question, asked, tags = {}) => gatewayAnswerIn(http.post(checkUrl, JSON.stringify(checkRequestOf(question, asked)), { headers, tags, timeout })),
    checkAll: (questions) =>
      Promise.resolve(
        http
          .batch(
            questions.map((question) => ({
              method: 'POST',
              url: checkUrl,
              body: JSON.stringify(checkRequestOf(question, undefined)),
              params: { headers, timeout },
            })),
          )
          .map(gatewayAnswerIn),
      ),
    write: (updates, tags) => {
      const response = http.post(`${gatewayUrl}/v1/relationships/write`, JSON.stringify(writeRequestOf(updates)), { headers, tags, timeout })
      const ok = response.status === 200
      return { ok, writtenAt: ok ? writtenTokenOf(response.json()) : undefined, timedOut: response.error_code === requestTimedOut }
    },
    edge: (edge) => {
      readAtEdge(metricsUrl, {}, edge)
    },
  }
}
