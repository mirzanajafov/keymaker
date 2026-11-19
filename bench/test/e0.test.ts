import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it, onTestFinished } from 'vitest'
import { summarizePlan } from '../src/explain.ts'
import { exactFloor, parseFloorTimes } from '../src/floors.ts'
import { cpuMicrosIn } from '../src/k6.ts'
import { runName } from '../src/session-rules.ts'

async function aFreePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve()
    }),
  )
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

async function answering(url: string): Promise<Response> {
  for (let tries = 0; tries < 100; tries += 1) {
    try {
      return await fetch(url)
    } catch {
      await sleep(100)
    }
  }
  throw new Error(`${url} never answered`)
}

describe('E0', () => {
  it('takes exact percentiles of the SELECT 1 floor, and refuses a reading that is not a list of times', () => {
    const times = Array.from({ length: 2000 }, (_, n) => (n + 1) / 100)

    expect(exactFloor(times)).toEqual({ count: 2000, p50Ms: 10, p99Ms: 19.8, p999Ms: 19.98 })
    expect(parseFloorTimes('[0.12,0.2]')).toEqual([0.12, 0.2])
    expect(() => parseFloorTimes('{"error":"no database"}')).toThrow('the SELECT 1 floor read back as')
  })

  it("reads the serving process's CPU from the service's stats or the bare app's answer, and refuses anything else", () => {
    expect(cpuMicrosIn('{"checks":{},"cpuMicros":1250000}')).toBe(1_250_000)
    expect(cpuMicrosIn('{"cpuMicros":42}')).toBe(42)
    expect(() => cpuMicrosIn('{"code":"unauthenticated"}')).toThrow("the serving process's CPU read back as")
  })

  it('names the empty-endpoint runs by the stack they go through', () => {
    expect([runName({ empty: 'nest' }), runName({ empty: 'fastify' })]).toEqual(['empty-nest', 'empty-fastify'])
  })

  it('reads a plan into its timings, its rows and buffers, and the nodes it ran with their indexes', () => {
    const explained = [
      {
        Plan: {
          'Node Type': 'Bitmap Heap Scan',
          'Actual Rows': 42,
          'Shared Hit Blocks': 7,
          'Shared Read Blocks': 3,
          Plans: [{ 'Node Type': 'Bitmap Index Scan', 'Index Name': 'tuples_by_object' }],
        },
        'Planning Time': 0.2,
        'Execution Time': 1.5,
      },
    ]

    expect(summarizePlan(explained)).toEqual({
      planningMs: 0.2,
      executionMs: 1.5,
      rows: 42,
      sharedHit: 7,
      sharedRead: 3,
      nodes: ['Bitmap Heap Scan', 'Bitmap Index Scan on tuples_by_object'],
    })
    expect(() => summarizePlan([{ Plan: {} }])).toThrow('EXPLAIN returned no timings')
  })

  it('answers the bare Fastify empty endpoint and its CPU behind the same token check as the service', async () => {
    const port = await aFreePort()
    const bare = spawn(process.execPath, ['bench/bare/src/main.ts'], {
      env: { ...process.env, PORT: String(port), SERVICE_TOKEN: 'bare-test-token' },
      stdio: 'ignore',
    })
    onTestFinished(() => {
      bare.kill()
    })

    expect((await answering(`http://127.0.0.1:${String(port)}/empty`)).status).toBe(401)
    expect((await fetch(`http://127.0.0.1:${String(port)}/empty`, { headers: { authorization: 'Bearer bare-test-token' } })).status).toBe(204)
    expect((await fetch(`http://127.0.0.1:${String(port)}/cpu`)).status).toBe(401)
    const cpu = await fetch(`http://127.0.0.1:${String(port)}/cpu`, { headers: { authorization: 'Bearer bare-test-token' } })
    expect(cpuMicrosIn(await cpu.text())).toBeGreaterThan(0)
  })
})
