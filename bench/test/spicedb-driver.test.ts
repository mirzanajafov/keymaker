import { defaultQuantumMs } from '@keymaker/service/config'
import { describe, expect, it } from 'vitest'
import { answeredAs, orgCheck } from '../k6/keys.ts'
import { poolOf } from '../k6/schedules.ts'
import { answerOf, checkRequestOf, consistencyOf, writeRequestOf, writtenTokenOf } from '../k6/spicedb-messages.ts'
import { cellServer } from '../src/cell.ts'
import { spiceDbEnvironment } from '../src/lab.ts'
import { orgServer } from '../src/org.ts'
import { checksScript, hotScript, inspectedScripts, orgScript } from '../src/scripts.ts'
import { cellName, orgName } from '../src/session-rules.ts'
import { keymakerCacheBudgetBytes, type SpiceDbArm } from '../src/spicedb-arms.ts'
import { parseSpiceDbMetrics, spiceDbStatsDuring } from '../src/spicedb-metrics.ts'
import { aCell, anOrgCell } from './builders.ts'

const grpc: SpiceDbArm = { transport: 'grpc', setup: 'matched' }

describe("SpiceDB's view of a question", () => {
  it('asks about the same object, permission and subject, a userset subject kept whole', () => {
    expect(checkRequestOf(orgCheck(['d_1', 'u_2']), undefined)).toEqual({
      consistency: { minimizeLatency: true },
      resource: { objectType: 'document', objectId: 'd_1' },
      permission: 'view',
      subject: { object: { objectType: 'user', objectId: 'u_2' }, optionalRelation: '' },
    })
    expect(checkRequestOf({ resource: 'folder:f_3', permission: 'edit', subject: 'group:g_4#member' }, undefined).subject).toEqual({
      object: { objectType: 'group', objectId: 'g_4' },
      optionalRelation: 'member',
    })
    expect(() => checkRequestOf({ resource: 'group:g_4#member', permission: 'view', subject: 'user:u_2' }, undefined)).toThrow('is a userset')
  })

  it("carries each consistency Keymaker's cells ask for, a zookie as the token to be at least as fresh as", () => {
    expect([
      consistencyOf({ mode: 'minimize_latency' }),
      consistencyOf({ mode: 'fully_consistent' }),
      consistencyOf({ mode: 'at_least_as_fresh', zookie: 'GhUKEzE3NjQwMDAwMDAwMDAwMDAwMDA=' }),
    ]).toEqual([{ minimizeLatency: true }, { fullyConsistent: true }, { atLeastAsFresh: { token: 'GhUKEzE3NjQwMDAwMDAwMDAwMDAwMDA=' } }])
  })

  it('writes a touch and a delete of the same tuples, and refuses a tuple it cannot read', () => {
    expect(
      writeRequestOf([
        { op: 'touch', tuple: 'folder:f_1#viewer@user:writer_3' },
        { op: 'delete', tuple: 'group:g_2#member@group:side_3#member' },
      ]),
    ).toEqual({
      updates: [
        {
          operation: 'OPERATION_TOUCH',
          relationship: {
            resource: { objectType: 'folder', objectId: 'f_1' },
            relation: 'viewer',
            subject: { object: { objectType: 'user', objectId: 'writer_3' }, optionalRelation: '' },
          },
        },
        {
          operation: 'OPERATION_DELETE',
          relationship: {
            resource: { objectType: 'group', objectId: 'g_2' },
            relation: 'member',
            subject: { object: { objectType: 'group', objectId: 'side_3' }, optionalRelation: 'member' },
          },
        },
      ],
    })
    expect(() => writeRequestOf([{ op: 'touch', tuple: 'folder:f_1@user:u_1' }])).toThrow('names no relation')
    expect(() => writeRequestOf([{ op: 'touch', tuple: 'folder:f_1#viewer' }])).toThrow("isn't a tuple")
  })
})

describe("SpiceDB's answers", () => {
  it('count as allowed or denied only when SpiceDB says has or no permission, so a conditional or missing answer is a wrong one', () => {
    const answers = [
      'PERMISSIONSHIP_HAS_PERMISSION',
      'PERMISSIONSHIP_NO_PERMISSION',
      'PERMISSIONSHIP_CONDITIONAL_PERMISSION',
      'PERMISSIONSHIP_UNSPECIFIED',
    ].map((permissionship) => answerOf({ checkedAt: { token: 't' }, permissionship }))

    expect([...answers, answerOf({}), answerOf('<html>bad gateway</html>')]).toEqual([true, false, 'neither', 'neither', 'neither', 'neither'])
    expect([answeredAs(true, true), answeredAs(false, true), answeredAs('neither', false), answeredAs('failed', true)]).toEqual([true, false, false, true])
  })

  it("take a write's token for the fresh check that follows it, and none from a write without one", () => {
    expect(writtenTokenOf({ writtenAt: { token: 'GhUKEzE3NjQ=' } })).toBe('GhUKEzE3NjQ=')
    expect([writtenTokenOf({}), writtenTokenOf({ writtenAt: {} }), writtenTokenOf(null)]).toEqual([undefined, undefined, undefined])
  })
})

const metricsAt = ({ cpu, checks, hits, queries, reflections, readAcquires, readEmpty, writeAcquires, acquired }: Record<string, number>) =>
  [
    '# HELP process_cpu_seconds_total Total user and system CPU time spent in seconds.',
    '# TYPE process_cpu_seconds_total counter',
    `process_cpu_seconds_total ${String(cpu)}`,
    `grpc_server_handled_total{grpc_code="OK",grpc_method="CheckPermission",grpc_service="authzed.api.v1.PermissionsService",grpc_type="unary"} ${String(checks)}`,
    `grpc_server_handled_total{grpc_code="OK",grpc_method="WriteRelationships",grpc_service="authzed.api.v1.PermissionsService",grpc_type="unary"} 7`,
    `grpc_server_handled_total{grpc_code="OK",grpc_method="ServerReflectionInfo",grpc_service="grpc.reflection.v1.ServerReflection",grpc_type="bidi_stream"} ${String(reflections)}`,
    `spicedb_cache_hits_total{cache="dispatch"} ${String(hits)}`,
    'spicedb_cache_misses_total{cache="dispatch"} 40',
    'spicedb_cache_hits_total{cache="namespace"} 9000',
    `spicedb_datastore_query_latency_count{operation="QueryRelationships",query_shape="resource-and-relation"} ${String(queries)}`,
    'spicedb_datastore_query_latency_count{operation="QueryRelationships",query_shape="subject-type"} 5',
    'spicedb_services_dispatches_sum{method="CheckPermission",cached="false"} 120',
    'spicedb_datastore_gc_duration_seconds_count 2',
    `pgxpool_acquire_count{db_name="spicedb",pool_usage="read"} ${String(readAcquires)}`,
    `pgxpool_empty_acquire{db_name="spicedb",pool_usage="read"} ${String(readEmpty)}`,
    'pgxpool_empty_acquire_wait_time_ns{db_name="spicedb",pool_usage="read"} 3000000',
    `pgxpool_acquired_conns{db_name="spicedb",pool_usage="read"} ${String(acquired)}`,
    `pgxpool_acquire_count{db_name="spicedb",pool_usage="write"} ${String(writeAcquires)}`,
    'pgxpool_empty_acquire{db_name="spicedb",pool_usage="write"} 0',
    'pgxpool_empty_acquire_wait_time_ns{db_name="spicedb",pool_usage="write"} 0',
    'pgxpool_acquired_conns{db_name="spicedb",pool_usage="write"} 0',
    '',
  ].join('\n')

describe("SpiceDB's metrics at the edges of the measured part", () => {
  it('give its CPU, checks, dispatch cache, queries, GC runs and reflection calls between the edges, and each pool on its own', () => {
    const before = parseSpiceDbMetrics(
      metricsAt({ cpu: 10.5, checks: 100, hits: 10, queries: 300, reflections: 252, readAcquires: 1000, readEmpty: 2, writeAcquires: 20, acquired: 1 }),
    )
    const after = parseSpiceDbMetrics(
      metricsAt({ cpu: 14, checks: 3600, hits: 1500, queries: 9300, reflections: 252, readAcquires: 10_000, readEmpty: 5, writeAcquires: 90, acquired: 3 }),
    )

    expect(spiceDbStatsDuring(before, after)).toEqual({
      cpuSeconds: 3.5,
      checks: 3500,
      dispatches: 0,
      dispatchCache: { hits: 1490, misses: 0 },
      datastoreQueries: 9000,
      gcRuns: 0,
      reflectionCalls: 0,
      pools: {
        read: { acquires: 9000, emptyAcquires: 3, emptyAcquireWaitMs: 0, acquired: { before: 1, after: 3 } },
        write: { acquires: 70, emptyAcquires: 0, emptyAcquireWaitMs: 0, acquired: { before: 0, after: 0 } },
      },
    })
  })

  it('refuse a page that lacks the process CPU or a pool, rather than read either as zero', () => {
    const page = metricsAt({ cpu: 1, checks: 1, hits: 1, queries: 1, reflections: 1, readAcquires: 1, readEmpty: 0, writeAcquires: 1, acquired: 0 })
    const without = (name: string) =>
      page
        .split('\n')
        .filter((line) => !line.startsWith(name))
        .join('\n')

    expect(() => parseSpiceDbMetrics(without('process_cpu_seconds_total'))).toThrow('no process_cpu_seconds_total')
    expect(() => parseSpiceDbMetrics(without('pgxpool_acquire_count{db_name="spicedb",pool_usage="write"}'))).toThrow('no pgxpool_acquire_count')
    expect(() => parseSpiceDbMetrics('process_cpu_seconds_total')).toThrow("isn't a sample")
  })
})

describe('the connect phase', () => {
  it('connects as many VUs as the later scenarios ever need at once, counting a scenario until its graceful stop ends', () => {
    expect(
      poolOf([
        { startMs: 0, endMs: 32_000, vus: 50 },
        { startMs: 2000, endMs: 102_000, vus: 200 },
        { startMs: 2000, endMs: 632_000, vus: 1 },
        { startMs: 72_200, endMs: 702_200, vus: 1 },
      ]),
    ).toBe(251)
    expect(
      poolOf([
        { startMs: 0, endMs: 2000, vus: 200 },
        { startMs: 3000, endMs: 15_000, vus: 200 },
        { startMs: 15_000, endMs: 27_000, vus: 200 },
      ]),
    ).toBe(200)
  })
})

describe('a SpiceDB run', () => {
  it("matches Keymaker's read pool, its cache budget and a revision no staler than the quantum, or keeps all of SpiceDB's defaults as shipped", () => {
    const matched = orgServer({ quantumMs: 1000 }, true, { transport: 'http', setup: 'matched' })
    const uncached = cellServer({ ...aCell('depth-8', 'denied'), switches: { checkCaches: false, groupMode: 'walk', quantumMs: 1000 }, spiceDb: grpc })

    expect(keymakerCacheBudgetBytes).toBe(100_000 * 368 + 200_000 * (360 + 202))
    expect(matched).toEqual({
      spicedb: { world: 'org-1', settings: { quantumMs: 1000, dispatchCache: true, readConnections: 10, maxStalenessPercent: 0, dispatchCacheMaxCostBytes: 149_200_000 } },
    })
    expect(uncached).toEqual({ spicedb: { world: 'depth-8', settings: { quantumMs: 1000, dispatchCache: false, readConnections: 10, maxStalenessPercent: 0 } } })
    expect(orgServer('fully_consistent', true, { transport: 'http', setup: 'shipped' })).toEqual({
      spicedb: { world: 'org-1', settings: { quantumMs: defaultQuantumMs, dispatchCache: true } },
    })
    expect(cellServer({ ...aCell('depth-8', 'denied'), spiceDb: grpc })).toMatchObject({ spicedb: { settings: { quantumMs: defaultQuantumMs } } })
  })

  it('hands those settings to the lab as the variables the compose file passes on to SpiceDB, empty where SpiceDB keeps its default', () => {
    expect(spiceDbEnvironment({ quantumMs: 1000, dispatchCache: true, readConnections: 10, maxStalenessPercent: 0, dispatchCacheMaxCostBytes: 149_200_000 })).toEqual({
      QUANTUM: '1000ms',
      DISPATCH_CACHE: 'true',
      DISPATCH_CACHE_MAX_COST: '149200000',
      READ_CONNECTIONS: '10',
      MAX_STALENESS: '0',
    })
    expect(spiceDbEnvironment({ quantumMs: 5000, dispatchCache: true })).toEqual({
      QUANTUM: '5000ms',
      DISPATCH_CACHE: 'true',
      DISPATCH_CACHE_MAX_COST: '',
      READ_CONNECTIONS: '',
      MAX_STALENESS: '',
    })
  })

  it("refuses what SpiceDB can't do: a group index or deduplication off", () => {
    expect(() => cellServer({ ...aCell('depth-8', 'denied'), switches: { checkCaches: false, groupMode: 'index' }, spiceDb: grpc })).toThrow('walks its groups')
    expect(() => orgServer({ quantumMs: 1000 }, false, grpc)).toThrow("can't turn deduplication off")
  })

  it("points k6 at SpiceDB's gRPC port or its gateway and at its metrics, and is named by how SpiceDB served it", () => {
    const cell = { ...aCell('depth-1', 'allowed'), switches: { checkCaches: false, groupMode: 'walk' as const, quantumMs: 1000 }, spiceDb: grpc }

    expect(checksScript(cell).settings).toMatchObject({ TARGET: 'spicedb-grpc', SPICEDB_GRPC: 'spicedb:50051', SPICEDB_METRICS: 'http://spicedb:9090/metrics' })
    expect(checksScript(cell).settings).not.toHaveProperty('SERVICE_URL')
    expect(orgScript(anOrgCell({ spiceDb: { transport: 'http', setup: 'matched' } }), '/reads').settings).toMatchObject({
      TARGET: 'spicedb-http',
      SPICEDB_HTTP: 'http://spicedb:8443',
    })
    expect(cellName(cell)).toBe('depth-1-allowed-no-caches-no-index-q1000-spicedb-grpc')
    expect(orgName(anOrgCell({ spiceDb: { transport: 'http', setup: 'shipped' } }))).toBe('org-1-q1000-spicedb-http-shipped')
  })

  it('is among the k6 starts ci.sh inspects, for each transport and each of the check, org and hot scripts', () => {
    const targets = inspectedScripts('/shared/org-questions').map(({ script, settings }) => `${script} ${settings.TARGET ?? 'none'}`)

    for (const target of ['spicedb-grpc', 'spicedb-http']) {
      for (const script of ['check.ts', 'org.ts', 'hot.ts']) expect(targets).toContain(`${script} ${target}`)
    }
    expect(hotScript({ target: 'folder', dedup: true, spiceDb: grpc }, '/reads').settings).toMatchObject({ TARGET: 'spicedb-grpc', HOT: 'folder' })
  })
})
