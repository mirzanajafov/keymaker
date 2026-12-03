import { describe, expect, it } from 'vitest'
import { light, type LineChart, lineChart, type Series } from '../src/line-chart.ts'

function aChart(...series: Series[]): LineChart {
  return {
    title: 'Check latency',
    subtitle: 'p50',
    x: { title: 'depth', ticks: [1, 8, 32].map((at) => ({ at, label: String(at) })) },
    y: { title: 'ms', step: 5 },
    series,
    value: (ms) => `${ms.toPrecision(3)} ms`,
  }
}

const aSeries = (name: string, deepest: number): Series => ({
  name,
  points: [
    { x: 1, y: 3 },
    { x: 32, y: deepest },
  ],
})

describe('the line chart', () => {
  it('labels the last point of each series with its name and value', () => {
    const svg = lineChart(aChart(aSeries('walk', 17.91), aSeries('index', 3.7)), light)
    expect(svg).toContain('>walk</tspan><tspan fill="#52514e"> 17.9 ms</tspan>')
    expect(svg).toContain('>index</tspan><tspan fill="#52514e"> 3.70 ms</tspan>')
  })

  it('runs the y axis from zero to the first whole step at or above the highest point', () => {
    const svg = lineChart(aChart(aSeries('walk', 20.1)), light)
    expect(svg).toMatch(/>0<\/text>/)
    expect(svg).toMatch(/>25<\/text>/)
    expect(svg).not.toMatch(/>30<\/text>/)

    const exact = lineChart(aChart(aSeries('walk', 20)), light)
    expect(exact).toMatch(/>20<\/text>/)
    expect(exact).not.toMatch(/>25<\/text>/)
  })

  it('escapes the text it writes into the SVG', () => {
    const svg = lineChart({ ...aChart(aSeries('walk & index', 10)), title: 'p50 < 20 ms' }, light)
    expect(svg).toContain('<title>p50 &lt; 20 ms</title>')
    expect(svg).toContain('>walk &amp; index</tspan>')
    expect(svg).not.toContain('walk & index')
  })

  it('refuses end labels that would overlap', () => {
    expect(() => lineChart(aChart(aSeries('walk', 10), aSeries('SpiceDB', 10.5)), light)).toThrow(/end labels of SpiceDB and walk would overlap/)
  })
})
