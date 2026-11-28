import { describe, expect, it } from 'vitest'
import { parseVmReading, vmSamples } from '../src/vm.ts'
import { parseBusyProcesses, parseProcessorLimit, parseTypeperf, typeperfReader } from '../src/windows.ts'

describe('the Windows sampler', () => {
  it("dates a typeperf line by typeperf's own clock, and reads the clock speed, the CPU outside the VM, the VM's cores and the free memory", () => {
    const header =
      '"(PDH-CSV 4.0)","\\\\host\\Processor Information(_Total)\\% Processor Performance","\\\\host\\Processor(_Total)\\% Processor Time","\\\\host\\Process(vmmemWSL)\\% Processor Time","\\\\host\\Memory\\Available MBytes"'

    expect(parseTypeperf(header, 0, 16)).toBeUndefined()
    expect(parseTypeperf('"11/18/2026 15:50:30.708","147.5","14.0","64.0","8192.0"', 5, 16)).toEqual({
      at: new Date(2026, 10, 18, 15, 50, 30, 708).getTime(),
      receivedAt: 5,
      processorPerformance: 147.5,
      outsideVmPercent: 10,
      vmCores: 0.64,
      availableMb: 8192,
    })
    expect(parseTypeperf('"11/18/2026 15:50:30.708","147.5"," ","64.0","8192.0"', 5, 16)).toEqual({
      missing: [String.raw`\Processor(_Total)\% Processor Time`],
    })
  })

  it('skips a line where typeperf had no value for a counter, which it prints as -1, and ends loudly when a counter stays missing', () => {
    const read = typeperfReader(16)
    const missingVm = (second: number) => `"11/18/2026 23:58:${String(second).padStart(2, '0')}.112","150.0","14.0","-1","8192.0"`
    const full = '"11/18/2026 23:58:30.112","150.0","14.0","64.0","8192.0"'

    expect(parseTypeperf(missingVm(1), 5, 16)).toEqual({ missing: [String.raw`\Process(vmmemWSL)\% Processor Time`] })
    expect([read(missingVm(1), 1), read(missingVm(6), 6), read(full, 30), read(missingVm(36), 36), read(missingVm(41), 41)]).toEqual([
      undefined,
      undefined,
      expect.objectContaining({ vmCores: 0.64 }),
      undefined,
      undefined,
    ])
    expect(() => read(missingVm(46), 46)).toThrow(String.raw`typeperf read nothing for \Process(vmmemWSL)\% Processor Time in 3 lines in a row`)
  })

  it('refuses a time or a number in a format it would misread, naming the value', () => {
    expect(() => parseTypeperf('"11/18/2026 15:50:30.708","147,5","14,0","64,0","8192"', 5, 16)).toThrow(
      'typeperf printed "147,5", not a number with a point for decimals',
    )
    expect(() => parseTypeperf('"18.11.2026 15:50:30","147.5","14.0","64.0","8192.0"', 5, 16)).toThrow(
      'typeperf printed the time "18.11.2026 15:50:30", not as MM/DD/YYYY HH:MM:SS.mmm',
    )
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
  it("reads the uptime, the whole VM's CPU ticks and disk sectors, the lab's CPU and IO, the pressure, the other cgroups' CPU in all and each, and each lab container's memory", () => {
    expect(parseVmReading('100.00 10000 2000 5000000 4096 0.50 1.25 700000 /docker=600000 /init.scope=100000 abc123=104857600 def456=52428800', 7)).toEqual({
      at: 7,
      uptimeSeconds: 100,
      busyTicks: 10_000,
      diskSectors: 2000,
      labUsec: 5_000_000,
      labIoBytes: 4096,
      cpuSome: 0.5,
      ioSome: 1.25,
      othersUsec: 700_000,
      othersUsecByCgroup: { '/docker': 600_000, '/init.scope': 100_000 },
      labMemory: { abc123: 104_857_600, def456: 52_428_800 },
      labMemoryCounters: {},
    })
    expect(parseVmReading('100.00 10000 2000 5000000', 7)).toBeUndefined()
  })

  it("reads each lab container's anonymous memory, its limit, the times it hit that limit, its OOMs and its time fully stalled on memory, apart from its memory in all", () => {
    const line =
      '100 10000 0 0 0 0 0 0 abc=1610612736 abc:anon=1400000000 abc:max=37 abc:oom=0 abc:oom_kill=0 abc:pressure_full=412000 abc:limit=1610612736 abc:peak=1610612736 def:anon=5 def:limit=max'

    expect(parseVmReading(line, 7)).toMatchObject({
      labMemory: { abc: 1_610_612_736 },
      labMemoryCounters: {
        abc: { anon: 1_400_000_000, max: 37, oom: 0, oom_kill: 0, pressure_full: 412_000, limit: 1_610_612_736, peak: 1_610_612_736 },
        def: { anon: 5 },
      },
    })
  })

  it("skips an entry whose value isn't a number or whose name isn't a plain path, rather than reading it as zero", () => {
    expect(parseVmReading('100 10000 0 0 0 0 0 600000 /docker=600000 /gone= /odd=12x / =5 abc123=1 def456=', 7)).toMatchObject({
      othersUsecByCgroup: { '/docker': 600_000 },
      labMemory: { abc123: 1 },
    })
  })

  it("counts the VM's other cgroups as the load outside the lab, names the busiest of them, and counts what neither the lab nor they account for as unattributed", () => {
    const first = parseVmReading('100 10000 0 0 0 0 0 0 /docker=0 /init.scope=0', 1)
    const second = parseVmReading('105 10500 20000 1500000 240000 2.5 0 500000 /docker=400000 /init.scope=100000 abc=1', 2)
    if (first === undefined || second === undefined) throw new Error('a reading failed to parse')

    expect(vmSamples([first, second])).toEqual([
      {
        at: 2,
        vmCores: 1,
        othersCores: 0.1,
        unattributedCores: 0.6,
        busiestOther: { cgroup: '/docker', cores: 0.08 },
        othersVanished: false,
        othersIoMBps: 2,
        cpuSome: 2.5,
        ioSome: 0,
        labMemory: { abc: 1 },
        labMemoryCounters: {},
      },
    ])
  })

  describe('over five seconds between two readings', () => {
    const interval = (first: string, second: string) =>
      vmSamples([`100 0 0 0 0 0 0 ${first}`, `105 0 0 0 0 0 0 ${second}`].flatMap((line, index) => parseVmReading(line, index) ?? []))[0]

    it('counts a cgroup that appeared from zero, since a new cgroup starts its usage there', () => {
      expect(interval('0 /init.scope=0', '500000 /init.scope=100000 /docker=400000')).toMatchObject({
        othersCores: 0.1,
        busiestOther: { cgroup: '/docker', cores: 0.08 },
        othersVanished: false,
      })
    })

    it('marks the interval when a cgroup went away, or came back under its name with a lower count, since its last part is lost', () => {
      expect(interval('0 /docker=400000 /neighbour=300000', '0 /docker=600000')).toMatchObject({
        othersCores: 0.04,
        busiestOther: { cgroup: '/docker', cores: 0.04 },
        othersVanished: true,
      })
      expect(interval('0 /neighbour=900000', '0 /neighbour=100000')).toMatchObject({
        othersCores: 0.02,
        busiestOther: { cgroup: '/neighbour', cores: 0.02 },
        othersVanished: true,
      })
    })

    it('names no cgroup as the busiest when none of them did any work', () => {
      expect(interval('50 /idle=50', '50 /idle=50')).toMatchObject({ othersCores: 0, busiestOther: undefined, othersVanished: false })
    })

    it('falls back to the summed load for lines recorded before the per-cgroup entries', () => {
      expect(interval('0', '500000')).toMatchObject({ othersCores: 0.1, busiestOther: undefined, othersVanished: false })
    })
  })
})
