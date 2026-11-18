import { describe, expect, it } from 'vitest'
import { parseVmReading, vmSamples } from '../src/vm.ts'
import { parseBusyProcesses, parseProcessorLimit, parseTypeperf } from '../src/windows.ts'

describe('the Windows sampler', () => {
  it('reads a typeperf line as the clock, the CPU outside the VM and the free memory, and skips the header', () => {
    const header =
      '"(PDH-CSV 4.0)","\\\\host\\Processor Information(_Total)\\% Processor Performance","\\\\host\\Processor(_Total)\\% Processor Time","\\\\host\\Process(vmmemWSL)\\% Processor Time","\\\\host\\Memory\\Available MBytes"'

    expect(parseTypeperf(header, 0, 16)).toBeUndefined()
    expect(parseTypeperf('"11/18/2026 15:50:30.708","147.5","14.0","64.0","8192.0"', 5, 16)).toEqual({
      at: 5,
      processorPerformance: 147.5,
      outsideVmPercent: 10,
      availableMb: 8192,
    })
    expect(parseTypeperf('"11/18/2026 15:50:30.708","147.5"," ","64.0","8192.0"', 5, 16)).toBeUndefined()
  })

  it("reads the AC processor limit from powercfg, and refuses output that doesn't have one", () => {
    const output =
      'Power Setting GUID: bc5038f7-23e0-4960-96da-33abaf5935ec  (Maximum processor state)\n    Current AC Power Setting Index: 0x00000064\n    Current DC Power Setting Index: 0x00000032'

    expect(parseProcessorLimit(output, 'PROCTHROTTLEMAX')).toBe(100)
    expect(() => parseProcessorLimit('nothing here', 'PROCTHROTTLEMAX1')).toThrow('powercfg printed no AC value for PROCTHROTTLEMAX1')
  })

  it('turns per-core process CPU into a share of the machine', () => {
    expect(parseBusyProcesses('[{"name":"msmpeng","cpu":48},{"name":"chrome#3","cpu":8}]', 16)).toEqual([
      { name: 'msmpeng', percentOfMachine: 3 },
      { name: 'chrome#3', percentOfMachine: 0.5 },
    ])
    expect(parseBusyProcesses('', 16)).toEqual([])
  })
})

describe('the VM sampler', () => {
  it('reads uptime, the CPU and IO outside the lab, pressure, and each lab container memory', () => {
    expect(parseVmReading('100.00 5000000 2000000 0.50 1.25 abc123=104857600 def456=52428800', 7)).toEqual({
      at: 7,
      uptimeSeconds: 100,
      othersUsec: 5_000_000,
      othersIoBytes: 2_000_000,
      cpuSome: 0.5,
      ioSome: 1.25,
      labMemory: { abc123: 104_857_600, def456: 52_428_800 },
    })
    expect(parseVmReading('100.00 5000000 2000000 0.50', 7)).toBeUndefined()
  })

  it('turns two readings into cores and MB/s used outside the lab over the time between them', () => {
    const first = parseVmReading('100 1000000 0 0 0', 1)
    const second = parseVmReading('105 3500000 10000000 2.5 0 abc=1', 2)
    if (first === undefined || second === undefined) throw new Error('a reading failed to parse')

    expect(vmSamples([first, second])).toEqual([{ at: 2, othersCores: 0.5, othersIoMBps: 2, cpuSome: 2.5, ioSome: 0, labMemory: { abc: 1 } }])
  })
})
