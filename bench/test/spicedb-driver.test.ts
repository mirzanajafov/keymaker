import { defaultQuantumMs } from '@keymaker/service/config'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { answeredAs, orgCheck } from '../k6/keys.ts'
import { answerOf, checkRequestOf, consistencyOf, writeRequestOf, writtenTokenOf } from '../k6/spicedb-messages.ts'
import { cellServer, serverSummariesOf } from '../src/cell.ts'
import { spiceDbEnvironment } from '../src/lab.ts'
import { orgServer } from '../src/org.ts'
import { checksScript, hotScript, inspectedScripts, orgScript } from '../src/scripts.ts'
import { cellName, orgName } from '../src/session-rules.ts'
import { bulkImportEnvironment } from '../src/spicedb.ts'
import { keymakerCacheBudgetBytes, type SpiceDbArm } from '../src/spicedb-arms.ts'
import { parseSpiceDbMetrics, spiceDbStatsDuring } from '../src/spicedb-metrics.ts'
import { aCell, anOrgCell, aSpiceDbSummary } from './builders.ts'

const grpc: SpiceDbArm = { transport: 'grpc', setup: 'matched' }
const everySetting = { quantumMs: 1000, dispatchCache: true, readConnections: 10, maxStalenessPercent: 0, dispatchCacheMaxCostBytes: 149_200_000 }
const [spiceDbService = ''] = /\n {2}spicedb:\n(?: {4}.*\n)*/.exec(readFileSync(new URL('../docker-compose.lab.yml', import.meta.url), 'utf8')) ?? []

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
    `grpc_server_started_total{grpc_method="ServerReflectionInfo",grpc_service="grpc.reflection.v1.ServerReflection",grpc_type="bidi_stream"} ${String(reflections)}`,
    'grpc_server_handled_total{grpc_code="OK",grpc_method="ServerReflectionInfo",grpc_service="grpc.reflection.v1.ServerReflection",grpc_type="bidi_stream"} 1',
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
    'pgxpool_max_conns{db_name="spicedb",pool_usage="read"} 10',
    `pgxpool_acquire_count{db_name="spicedb",pool_usage="write"} ${String(writeAcquires)}`,
    'pgxpool_empty_acquire{db_name="spicedb",pool_usage="write"} 0',
    'pgxpool_empty_acquire_wait_time_ns{db_name="spicedb",pool_usage="write"} 0',
    'pgxpool_acquired_conns{db_name="spicedb",pool_usage="write"} 0',
    'pgxpool_max_conns{db_name="spicedb",pool_usage="write"} 10',
    '',
  ].join('\n')

describe("SpiceDB's metrics at the edges of the measured part", () => {
  it('give its CPU, checks, dispatch cache, queries, GC runs and reflection streams started between the edges, and each pool on its own', () => {
    const before = parseSpiceDbMetrics(
      metricsAt({ cpu: 10.5, checks: 100, hits: 10, queries: 300, reflections: 252, readAcquires: 1000, readEmpty: 2, writeAcquires: 20, acquired: 1 }),
    )
    const after = parseSpiceDbMetrics(
      metricsAt({ cpu: 14, checks: 3600, hits: 1500, queries: 9300, reflections: 253, readAcquires: 10_000, readEmpty: 5, writeAcquires: 90, acquired: 3 }),
    )

    expect(spiceDbStatsDuring(before, after)).toEqual({
      cpuSeconds: 3.5,
      checks: 3500,
      dispatches: 0,
      dispatchCache: { hits: 1490, misses: 0 },
      datastoreQueries: 9000,
      gcRuns: 0,
      reflectionsStarted: 1,
      pools: {
        read: { acquires: 9000, emptyAcquires: 3, emptyAcquireWaitMs: 0, acquired: { before: 1, after: 3 }, maxConns: { before: 10, after: 10 } },
        write: { acquires: 70, emptyAcquires: 0, emptyAcquireWaitMs: 0, acquired: { before: 0, after: 0 }, maxConns: { before: 10, after: 10 } },
      },
    })
  })

  it('refuse a page that lacks a counter every run has, the process CPU, CheckPermission handled, datastore queries or a pool, rather than read it as zero', () => {
    const page = metricsAt({ cpu: 1, checks: 1, hits: 1, queries: 1, reflections: 1, readAcquires: 1, readEmpty: 0, writeAcquires: 1, acquired: 0 })
    const without = (name: string) =>
      page
        .split('\n')
        .filter((line) => !line.startsWith(name))
        .join('\n')

    expect(() => parseSpiceDbMetrics(without('process_cpu_seconds_total'))).toThrow('no process_cpu_seconds_total')
    expect(() => parseSpiceDbMetrics(without('grpc_server_handled_total{grpc_code="OK",grpc_method="CheckPermission"'))).toThrow('no grpc_server_handled_total')
    expect(() => parseSpiceDbMetrics(without('spicedb_datastore_query_latency_count'))).toThrow('no spicedb_datastore_query_latency_count')
    expect(() => parseSpiceDbMetrics(without('pgxpool_acquire_count{db_name="spicedb",pool_usage="write"}'))).toThrow('no pgxpool_acquire_count')
    expect(() => parseSpiceDbMetrics(without('pgxpool_max_conns{db_name="spicedb",pool_usage="read"}'))).toThrow('no pgxpool_max_conns')
    expect(() => parseSpiceDbMetrics('process_cpu_seconds_total')).toThrow("isn't a sample")
  })

  it('read the counters every run must have, none of them zero, from a whole page SpiceDB served at the edge of a gate run', () => {
    const recorded: unknown = JSON.parse(readFileSync(new URL('./recordings/spicedb-metrics.json', import.meta.url), 'utf8'))
    if (!Array.isArray(recorded) || !recorded.every((line) => typeof line === 'string')) throw new Error("the SpiceDB metrics recording isn't a list of lines")
    const { cpuSeconds, checks, datastoreQueries, reflectionsStarted, pools } = parseSpiceDbMetrics(recorded.join('\n'))

    expect({ cpuSeconds, checks, datastoreQueries, reflectionsStarted }).toEqual({ cpuSeconds: 2, checks: 201, datastoreQueries: 282, reflectionsStarted: 251 })
    expect([pools.read.acquires, pools.write.acquires, pools.read.maxConns, pools.write.maxConns]).toEqual([84, 19, 10, 10])
  })
})

describe('a SpiceDB run', () => {
  it("matches Keymaker's read pool, its cache budget and a revision no staler than the quantum, or keeps all of SpiceDB's defaults as shipped", () => {
    const matched = orgServer({ quantumMs: 1000 }, true, { transport: 'http', setup: 'matched' })
    const uncached = cellServer({ ...aCell('depth-8', 'denied'), switches: { checkCaches: false, groupMode: 'walk', quantumMs: 1000 }, spiceDb: grpc })

    expect(keymakerCacheBudgetBytes).toBe(100_000 * 368 + 200_000 * (360 + 202))
    expect(matched).toEqual({
      spicedb: {
        world: 'org-1',
        settings: { quantumMs: 1000, dispatchCache: true, readConnections: 10, maxStalenessPercent: 0, dispatchCacheMaxCostBytes: 149_200_000 },
      },
    })
    expect(uncached).toEqual({
      spicedb: { world: 'depth-8', settings: { quantumMs: 1000, dispatchCache: false, readConnections: 10, maxStalenessPercent: 0 } },
    })
    expect(orgServer('fully_consistent', true, { transport: 'http', setup: 'shipped' })).toEqual({
      spicedb: { world: 'org-1', settings: { quantumMs: defaultQuantumMs, dispatchCache: true } },
    })
    expect(cellServer({ ...aCell('depth-8', 'denied'), spiceDb: grpc })).toMatchObject({ spicedb: { settings: { quantumMs: defaultQuantumMs } } })
  })

  it("hands SpiceDB only the settings an arm sets, under SpiceDB's own names, so whatever an arm leaves unset is never passed at all", () => {
    expect(spiceDbEnvironment(everySetting)).toEqual({
      SPICEDB_DATASTORE_REVISION_QUANTIZATION_INTERVAL: '1000ms',
      SPICEDB_DISPATCH_CACHE_ENABLED: 'true',
      SPICEDB_DISPATCH_CACHE_MAX_COST: '149200000',
      SPICEDB_DATASTORE_CONN_POOL_READ_MAX_OPEN: '10',
      SPICEDB_DATASTORE_CONN_POOL_READ_MIN_OPEN: '10',
      SPICEDB_DATASTORE_REVISION_QUANTIZATION_MAX_STALENESS_PERCENT: '0',
    })
    expect(spiceDbEnvironment({ quantumMs: 5000, dispatchCache: true })).toEqual({
      SPICEDB_DATASTORE_REVISION_QUANTIZATION_INTERVAL: '5000ms',
      SPICEDB_DISPATCH_CACHE_ENABLED: 'true',
    })
  })

  it("declares each of those variables and the bulk import's timeout in the compose file without a value, so compose passes one on only when the lab sets it, never as an empty string SpiceDB would read as 0", () => {
    for (const name of Object.keys({ ...spiceDbEnvironment(everySetting), ...bulkImportEnvironment })) {
      expect(spiceDbService).toMatch(new RegExp(`\\n {6}${name}:\\n`))
    }
  })

  it('starts SpiceDB with telemetry off and warnings only, so it neither calls out nor writes a line for every call it serves', () => {
    expect(spiceDbService).toMatch(/\n {4}command: \[serve, --telemetry-endpoint=, --http-enabled, --log-level=warn\]\n/)
  })

  it('keeps in its record the variables the lab handed SpiceDB, the proof of its settings now that it logs only warnings', () => {
    const readings = { stats: undefined, spiceDb: aSpiceDbSummary(), serverMemoryBytes: 5e7 }

    expect(serverSummariesOf(cellServer({ ...aCell('depth-8', 'allowed'), spiceDb: grpc }), readings).spiceDb?.environment).toEqual({
      SPICEDB_DATASTORE_REVISION_QUANTIZATION_INTERVAL: '1000ms',
      SPICEDB_DISPATCH_CACHE_ENABLED: 'false',
      SPICEDB_DATASTORE_CONN_POOL_READ_MAX_OPEN: '10',
      SPICEDB_DATASTORE_CONN_POOL_READ_MIN_OPEN: '10',
      SPICEDB_DATASTORE_REVISION_QUANTIZATION_MAX_STALENESS_PERCENT: '0',
    })
    expect(serverSummariesOf(cellServer(aCell('depth-8', 'allowed')), readings).spiceDb).toBeUndefined()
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
